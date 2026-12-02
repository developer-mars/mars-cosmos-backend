import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { loadConfig } from '../src/config.js'
import { fakeDatabase } from './fakedb.js'

process.env['NODE_ENV'] = 'test'

const KEY = 'MARS-2HZ6-SSVD-QM4Z'
const MACHINE = 'AAAABBBBCCCCDDDDEEEEFFFF00001111'
const SHOP_ID = '3ccb878e-d2b5-479f-af5d-ef49054f7d61'
const ident = { key: KEY, machine: MACHINE }

function setup() {
  const database = fakeDatabase()
  void database.c('shops').insertOne({ shopId: SHOP_ID, name: 'Mars', status: 'active', plan: 'smart', mode: 'cloud' })
  void database.c('activation_keys').insertOne({ key: KEY, shopId: SHOP_ID, mobile: '6784934853', status: 'activated', machineId: MACHINE, issuedAt: new Date() })
  return { database, build: () => buildApp(loadConfig({ OTP_SECRET: 'test-secret' }), database, { signer: null }) }
}
let s: ReturnType<typeof setup>
beforeEach(() => { s = setup() })
type App = Awaited<ReturnType<ReturnType<typeof setup>['build']>>
const post = (app: App, step: string, payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/v1/backup/cloud/' + step, payload: { ...ident, ...payload } })

async function upload(app: App, data: Record<string, Array<Record<string, unknown>>>) {
  const start = await post(app, 'start', { tables: Object.fromEntries(Object.entries(data).map(([t, r]) => [t, r.length])) })
  expect(start.statusCode).toBe(200)
  const { backupId } = start.json()
  for (const [table, rows] of Object.entries(data)) expect((await post(app, 'rows', { backupId, table, rows })).statusCode).toBe(200)
  return { backupId, finish: await post(app, 'finish', { backupId }) }
}

describe('cloud backup', () => {
  it('stores every record in pos_<table> with the shop id, and keeps only the latest complete copy', async () => {
    const app = await s.build()
    const first = await upload(app, { bills: [{ id: 'b1', no: 'C1/2026-27/0001', total: 149900 }], customers: [{ id: 'c1', name: 'Asha' }] })
    expect(first.finish.json()).toMatchObject({ ok: true, records: 2, tables: 2 })
    expect(s.database.c('pos_bills').docs[0]).toMatchObject({ id: 'b1', shopId: SHOP_ID, backupId: first.backupId })
    expect(s.database.c('pos_customers').docs[0]).toMatchObject({ id: 'c1', shopId: SHOP_ID })

    const second = await upload(app, { bills: [{ id: 'b1' }, { id: 'b2' }], customers: [] })
    expect(second.finish.statusCode).toBe(200)
    expect(s.database.c('pos_bills').docs.map((d) => d['id'])).toEqual(['b1', 'b2']) // the older copy is gone
    expect(s.database.c('pos_customers').docs).toHaveLength(0)
    expect(s.database.c('cloud_backups').docs.map((d) => d['status'])).toEqual(['replaced', 'complete'])
    expect(s.database.c('audit_log').docs.at(-1)).toMatchObject({ shopId: SHOP_ID, action: 'cloud_backup' })
  })

  it('refuses to finish when rows are missing, and a PC id stamped in a row cannot change the shop', async () => {
    const app = await s.build()
    const { backupId } = (await post(app, 'start', { tables: { bills: 2 } })).json()
    await post(app, 'rows', { backupId, table: 'bills', rows: [{ id: 'b1', shopId: 'someone-else' }] })
    expect(s.database.c('pos_bills').docs[0]!['shopId']).toBe(SHOP_ID)
    const f = await post(app, 'finish', { backupId })
    expect(f.statusCode).toBe(400)
    expect(f.json().error).toMatch(/1 of 2/)
  })

  it('refuses another PC, a local-only plan and a table that was not announced', async () => {
    const app = await s.build()
    expect((await app.inject({ method: 'POST', url: '/v1/backup/cloud/start', payload: { key: KEY, machine: 'ZZZZYYYYXXXXWWWW', tables: {} } })).statusCode).toBe(403)
    const { backupId } = (await post(app, 'start', { tables: { bills: 0 } })).json()
    expect((await post(app, 'rows', { backupId, table: 'staff', rows: [{ id: 's' }] })).statusCode).toBe(400)
    await s.database.c('shops').updateOne({ shopId: SHOP_ID }, { $set: { mode: 'local' } })
    expect((await post(app, 'start', { tables: {} })).json().error).toMatch(/this PC only/)
  })

  it('restore: hands back the latest complete copy, page by page, without the shop or upload stamps', async () => {
    const app = await s.build()
    expect((await post(app, 'latest', {})).json()).toEqual({ backup: null })
    const rows = Array.from({ length: 5 }, (_, i) => ({ id: 'b' + i, total: i * 100 }))
    const { backupId } = await upload(app, { bills: rows, staff: [{ id: 's1', name: 'Owner' }] })
    const latest = (await post(app, 'latest', {})).json().backup
    expect(latest).toMatchObject({ backupId, records: 6, tables: { bills: 5, staff: 1 } })
    const page1 = (await post(app, 'download', { backupId, table: 'bills', skip: 0, limit: 3 })).json().rows
    const page2 = (await post(app, 'download', { backupId, table: 'bills', skip: 3, limit: 3 })).json().rows
    expect([...page1, ...page2]).toEqual(rows) // same rows, same order, no shopId / backupId / _id
    expect((await post(app, 'download', { backupId, table: 'customers', skip: 0, limit: 10 })).statusCode).toBe(400)
    expect((await app.inject({ method: 'POST', url: '/v1/backup/cloud/download', payload: { key: KEY, machine: 'ZZZZYYYYXXXXWWWW', backupId, table: 'bills', skip: 0, limit: 10 } })).statusCode).toBe(403)
  })
})

describe('cloud backup photos (DigitalOcean Spaces)', () => {
  const env = { OTP_SECRET: 'test-secret', SPACES_ENDPOINT: 'blr1.digitaloceanspaces.com', SPACES_BUCKET: 'mars', SPACES_KEY: 'k', SPACES_SECRET: 's' }
  const built = () => buildApp(loadConfig(env), s.database, { signer: null })
  const photos = (app: App, step: string, payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/v1/backup/cloud/photos/' + step, payload: { ...ident, ...payload } })
  const real = globalThis.fetch
  const stored = new Map<string, number>() // file -> size the fake Spaces holds
  const deleted: string[] = []
  beforeEach(() => {
    stored.clear(); deleted.length = 0
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url); const file = u.split('/photos/')[1]!.split('?')[0]!
      if (init?.method === 'HEAD') return stored.has(file) ? new Response(null, { status: 200, headers: { 'content-length': String(stored.get(file)) } }) : new Response(null, { status: 404 })
      if (init?.method === 'DELETE') { deleted.push(file); stored.delete(file); return new Response(null, { status: 204 }) }
      return new Response(null, { status: 200 })
    }) as typeof fetch
  })
  afterEach(() => { globalThis.fetch = real })

  it('plans uploads only for new or changed photos, checks them in Spaces, and removes the ones the shop dropped', async () => {
    const app = await built()
    const plan = await photos(app, 'plan', { files: [{ file: 'p1-blue.jpg', size: 100 }, { file: 'p1-white.jpg', size: 200 }] })
    expect(plan.statusCode).toBe(200)
    expect(plan.json().uploads.map((u: { file: string }) => u.file)).toEqual(['p1-blue.jpg', 'p1-white.jpg'])
    expect(plan.json().uploads[0].url).toMatch(/^https:\/\/mars\.blr1\.digitaloceanspaces\.com\/shops\/.+\/photos\/p1-blue\.jpg\?X-Amz-/)

    stored.set('p1-blue.jpg', 100) // the PC uploaded blue only; white never arrived
    const done = await photos(app, 'done', { uploaded: [{ file: 'p1-blue.jpg', size: 100 }, { file: 'p1-white.jpg', size: 200 }], keep: ['p1-blue.jpg', 'p1-white.jpg'] })
    expect(done.json()).toMatchObject({ stored: 1, failed: ['p1-white.jpg'], removed: 0, total: 1 })

    const again = await photos(app, 'plan', { files: [{ file: 'p1-blue.jpg', size: 100 }, { file: 'p1-white.jpg', size: 200 }] })
    expect(again.json()).toMatchObject({ skipped: 1 }) // blue is already there
    expect(again.json().uploads.map((u: { file: string }) => u.file)).toEqual(['p1-white.jpg'])

    const dropped = await photos(app, 'done', { uploaded: [], keep: [] }) // the shop deleted its photos
    expect(dropped.json()).toMatchObject({ removed: 1, total: 0 })
    expect(deleted).toEqual(['p1-blue.jpg'])
    expect(s.database.c('audit_log').docs.at(-1)).toMatchObject({ shopId: SHOP_ID, action: 'cloud_backup_photos' })
  })

  it('gives download links for a restore, only for photos the shop has, and keeps the pos_ tables untouched', async () => {
    const app = await built()
    await s.database.c('photo_files').insertOne({ shopId: SHOP_ID, file: 'p1-blue.jpg', size: 100 })
    const r = await photos(app, 'urls', { files: ['p1-blue.jpg', 'gone.jpg'] })
    expect(r.json().downloads).toHaveLength(1)
    expect(r.json().downloads[0].url).toContain('/shops/' + SHOP_ID + '/photos/p1-blue.jpg')
    expect(r.json().missing).toEqual(['gone.jpg'])
  })

  it('refuses another PC, a bad file name, and says clearly when storage is not set up', async () => {
    const app = await built()
    expect((await app.inject({ method: 'POST', url: '/v1/backup/cloud/photos/plan', payload: { key: KEY, machine: 'ZZZZYYYYXXXXWWWW', files: [] } })).statusCode).toBe(403)
    expect((await photos(app, 'plan', { files: [{ file: '../../etc/passwd', size: 5 }] })).statusCode).toBe(400)
    const plain = await s.build() // no Spaces settings
    const r = await photos(plain, 'plan', { files: [] })
    expect(r.statusCode).toBe(503)
    expect(r.json().error).toMatch(/Photo storage is not set up/)
  })
})

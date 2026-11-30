import { beforeEach, describe, expect, it } from 'vitest'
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

import { beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { loadConfig } from '../src/config.js'
import { makeSessionToken } from '../src/routes/admin.js'
import { fakeDatabase } from './fakedb.js'

process.env['NODE_ENV'] = 'test'

const KEY = 'MARS-2HZ6-SSVD-QM4Z'
const MACHINE = 'AAAABBBBCCCCDDDDEEEEFFFF00001111'
const SHOP_ID = '3ccb878e-d2b5-479f-af5d-ef49054f7d61'
const ADMIN = 'mars_admin=' + makeSessionToken('test-secret', { email: 'boss@example.com', name: 'Boss', role: 'Admin' })
const entry = (over: Record<string, unknown> = {}) => ({
  id: '00000000000000a1', at: '2026-12-14T10:00:00.000Z', code: 'E-4F2A', source: 'ipc', where: 'cat:create', message: 'x is undefined', stack: 'TypeError: x\n  at f (a.js:1:1)',
  version: '1.0.0', fingerprint: '4f2a000000000001', ...over
})

async function setup(mode = 'cloud') {
  const database = fakeDatabase()
  await database.c('shops').insertMany([
    { shopId: SHOP_ID, name: 'Mars Store', status: 'active', plan: 'smart', mode },
    { shopId: 'S2', name: 'Other Shop', status: 'active', plan: 'smart', mode: 'cloud' }
  ])
  await database.c('activation_keys').insertOne({ key: KEY, shopId: SHOP_ID, mobile: '6784934853', status: 'activated', machineId: MACHINE, issuedAt: new Date() })
  await database.c('admin_users').insertOne({ email: 'boss@example.com', name: 'Boss', role: 'Admin', active: true })
  const app = await buildApp(loadConfig({ OTP_SECRET: 'test-secret' }), database, { signer: null })
  const send = (entries: unknown[], over: Record<string, unknown> = {}) => app.inject({ method: 'POST', url: '/v1/errors/report', payload: { key: KEY, machine: MACHINE, entries, ...over } })
  const list = async (query = '') => (await app.inject({ method: 'GET', url: '/v1/admin/errors' + query, headers: { cookie: ADMIN } })).json()
  return { database, app, send, list }
}
let s: Awaited<ReturnType<typeof setup>>
beforeEach(async () => { s = await setup() })

describe('error reports from the desktop app', () => {
  it('keeps every entry, one record each, stamped with the shop', async () => {
    expect((await s.send([entry(), entry({ id: '00000000000000a2', at: '2026-12-14T11:00:00.000Z' }), entry({ id: '00000000000000a3', fingerprint: '9999000000000002', code: 'E-9999' })])).json()).toEqual({ ok: true, received: 3 })
    const docs = s.database.c('app_errors').docs
    expect(docs).toHaveLength(3)
    expect(docs[0]).toMatchObject({ shopId: SHOP_ID, id: '00000000000000a1', code: 'E-4F2A', machineId: MACHINE, message: 'x is undefined' })
    expect(docs[0]!['at']).toBeInstanceOf(Date)
  })

  it('keeps an entry sent twice (a dropped connection) once', async () => {
    await s.send([entry()])
    expect((await s.send([entry()])).json()).toEqual({ ok: true, received: 0 })
    expect(s.database.c('app_errors').docs).toHaveLength(1)
  })

  it('refuses a PC that is not activated and a badly formed report, and keeps an offline-mode shop\'s errors too', async () => {
    expect((await s.send([entry()], { machine: 'ZZZZZZZZZZZZZZZZ' })).statusCode).toBe(403)
    const off = await setup('local')
    expect((await off.send([entry()])).statusCode).toBe(200)
    expect(off.database.c('app_errors').docs).toHaveLength(1)
    expect((await s.send([])).statusCode).toBe(400)
    expect((await s.send([entry({ source: 'other' })])).statusCode).toBe(400)
  })

  it('shows the whole log newest first with the shop name, one shop at a time on request, and pages back', async () => {
    await s.send([entry(), entry({ id: '00000000000000a2', at: '2026-12-14T12:00:00.000Z', code: 'E-9999', message: 'database is locked', fingerprint: '9999000000000002' })])
    // another shop's entry
    await s.database.c('app_errors').insertOne({ shopId: 'S2', id: '00000000000000c1', at: new Date('2026-12-14T11:00:00.000Z'), code: 'E-AAAA', where: '#stock', source: 'renderer', message: 'oops', stack: '', version: '1.0.0' })
    const all = await s.list()
    expect(all.errors.map((e: { code: string }) => e.code)).toEqual(['E-9999', 'E-AAAA', 'E-4F2A'])
    expect(all.errors[0]).toMatchObject({ shop: 'Mars Store', shopId: SHOP_ID, message: 'database is locked', version: '1.0.0', stack: expect.stringContaining('TypeError') })
    expect(all.more).toBe(false)
    expect((await s.list('?shop=S2')).errors.map((e: { code: string }) => e.code)).toEqual(['E-AAAA'])
    expect((await s.list('?q=other')).errors.map((e: { code: string }) => e.code)).toEqual(['E-AAAA']) // by shop name
    expect((await s.list(`?shop=${SHOP_ID}&q=locked`)).errors.map((e: { code: string }) => e.code)).toEqual(['E-9999'])
    const page = await s.list('?limit=2')
    expect(page.errors).toHaveLength(2)
    expect(page.more).toBe(true)
    expect((await s.list(`?limit=2&before=${page.errors[1].at}`)).errors.map((e: { code: string }) => e.code)).toEqual(['E-4F2A'])
  })

  it('needs a signed-in admin with access', async () => {
    expect((await s.app.inject({ method: 'GET', url: '/v1/admin/errors' })).statusCode).toBe(401)
  })
})

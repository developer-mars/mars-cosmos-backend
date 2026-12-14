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
  await database.c('shops').insertOne({ shopId: SHOP_ID, name: 'Mars Store', status: 'active', plan: 'smart', mode })
  await database.c('activation_keys').insertOne({ key: KEY, shopId: SHOP_ID, mobile: '6784934853', status: 'activated', machineId: MACHINE, issuedAt: new Date() })
  await database.c('admin_users').insertOne({ email: 'boss@example.com', name: 'Boss', role: 'Admin', active: true })
  const app = await buildApp(loadConfig({ OTP_SECRET: 'test-secret' }), database, { signer: null })
  const send = (entries: unknown[], over: Record<string, unknown> = {}) => app.inject({ method: 'POST', url: '/v1/errors/report', payload: { key: KEY, machine: MACHINE, entries, ...over } })
  return { database, app, send }
}
let s: Awaited<ReturnType<typeof setup>>
beforeEach(async () => { s = await setup() })

describe('error reports from the desktop app', () => {
  it('keeps one record per shop and problem, and counts a repeat', async () => {
    expect((await s.send([entry(), entry({ id: '00000000000000a2', at: '2026-12-14T11:00:00.000Z' }), entry({ id: '00000000000000a3', fingerprint: '9999000000000002', code: 'E-9999' })])).json()).toEqual({ ok: true, received: 3 })
    const docs = s.database.c('app_errors').docs
    expect(docs).toHaveLength(2)
    expect(docs.find((d) => d['fingerprint'] === '4f2a000000000001')).toMatchObject({ shopId: SHOP_ID, count: 2, code: 'E-4F2A', message: 'x is undefined' })
    expect((docs.find((d) => d['fingerprint'] === '4f2a000000000001')!['lastAt'] as Date).toISOString()).toBe('2026-12-14T11:00:00.000Z')
  })

  it('counts an entry sent twice (a dropped connection) once', async () => {
    await s.send([entry()])
    expect((await s.send([entry()])).json()).toEqual({ ok: true, received: 0 })
    expect(s.database.c('app_errors').docs[0]).toMatchObject({ count: 1 })
  })

  it('refuses a PC that is not activated, a shop on the offline mode, and a badly formed report', async () => {
    expect((await s.send([entry()], { machine: 'ZZZZZZZZZZZZZZZZ' })).statusCode).toBe(403)
    const off = await setup('local')
    expect((await off.send([entry()])).statusCode).toBe(403)
    expect(off.database.c('app_errors').docs).toHaveLength(0)
    expect((await s.send([])).statusCode).toBe(400)
    expect((await s.send([entry({ source: 'other' })])).statusCode).toBe(400)
  })

  it('shows the problems to the team, newest first with the shop name, and not to someone without access', async () => {
    await s.send([entry()])
    await s.send([entry({ id: '00000000000000b1', fingerprint: '9999000000000002', code: 'E-9999', at: '2026-12-15T10:00:00.000Z', message: 'database is locked' })])
    const list = (await s.app.inject({ method: 'GET', url: '/v1/admin/errors', headers: { cookie: ADMIN } })).json().errors
    expect(list.map((e: { code: string }) => e.code)).toEqual(['E-9999', 'E-4F2A'])
    expect(list[0]).toMatchObject({ shop: 'Mars Store', message: 'database is locked', count: 1, version: '1.0.0' })
    expect((await s.app.inject({ method: 'GET', url: '/v1/admin/errors', headers: { cookie: ADMIN } })).statusCode).toBe(200)
    expect((await s.app.inject({ method: 'GET', url: '/v1/admin/errors' })).statusCode).toBe(401)
  })
})

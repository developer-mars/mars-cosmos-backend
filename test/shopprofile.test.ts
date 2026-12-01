import { beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { loadConfig } from '../src/config.js'
import { fakeDatabase } from './fakedb.js'

process.env['NODE_ENV'] = 'test'

const KEY = 'MARS-2HZ6-SSVD-QM4Z'
const MACHINE = 'AAAABBBBCCCCDDDDEEEEFFFF00001111'
const SHOP_ID = '3ccb878e-d2b5-479f-af5d-ef49054f7d61'

function setup() {
  const database = fakeDatabase()
  void database.c('shops').insertOne({ shopId: SHOP_ID, name: 'Mars', contactNumber: '9876500045', status: 'active', plan: 'smart', mode: 'local', counters: 1 })
  void database.c('activation_keys').insertOne({ key: KEY, shopId: SHOP_ID, mobile: '9876500045', status: 'activated', machineId: MACHINE, issuedAt: new Date() })
  return { database, build: () => buildApp(loadConfig({ OTP_SECRET: 'test-secret' }), database) }
}

let s: ReturnType<typeof setup>
beforeEach(() => { s = setup() })
type App = Awaited<ReturnType<ReturnType<typeof setup>['build']>>
const send = (app: App, payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/v1/shop/profile', payload: { key: KEY, machine: MACHINE, ...payload } })
const shop = () => s.database.c('shops').findOne({ shopId: SHOP_ID })

describe('POST /v1/shop/profile', () => {
  it('saves the shop name and phone typed in the app (offline-mode shops too) and writes the audit log', async () => {
    const app = await s.build()
    const r = await send(app, { name: 'Nikita Fashion', phone: '9123456780' })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({ ok: true, changed: ['name', 'contactNumber'] })
    expect(await shop()).toMatchObject({ name: 'Nikita Fashion', contactNumber: '9123456780' })
    const log = await s.database.c('audit_log').findOne({ shopId: SHOP_ID, action: 'shop_profile_updated' })
    expect(log?.['details']).toEqual({ name: { from: 'Mars', to: 'Nikita Fashion' }, contactNumber: { from: '9876500045', to: '9123456780' } })
  })

  it('keeps the contact number when the app has no phone, and changes nothing when nothing changed', async () => {
    const app = await s.build()
    expect((await send(app, { name: 'Nikita', phone: '' })).json()).toEqual({ ok: true, changed: ['name'] })
    expect(await shop()).toMatchObject({ name: 'Nikita', contactNumber: '9876500045' })
    expect((await send(app, { name: 'Nikita' })).json()).toEqual({ ok: true, changed: [] })
  })

  it('refuses another PC, an unknown key, a suspended shop and bad values', async () => {
    const app = await s.build()
    expect((await send(app, { name: 'X Shop', machine: 'ZZZZYYYYXXXXWWWW' })).statusCode).toBe(403)
    expect((await send(app, { name: 'X Shop', key: 'MARS-AAAA-BBBB-CCCC' })).statusCode).toBe(403)
    expect((await send(app, { name: 'X' })).statusCode).toBe(400)
    expect((await send(app, { name: 'X Shop', phone: '12345' })).statusCode).toBe(400)
    await s.database.c('shops').updateOne({ shopId: SHOP_ID }, { $set: { status: 'suspended' } })
    expect((await send(app, { name: 'X Shop' })).json().error).toMatch(/suspended/)
    expect(await shop()).toMatchObject({ name: 'Mars' })
  })
})

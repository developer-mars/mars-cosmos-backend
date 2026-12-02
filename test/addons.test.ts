import { describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { loadConfig } from '../src/config.js'
import { makeSessionToken } from '../src/routes/admin.js'
import { fakeDatabase } from './fakedb.js'

process.env['NODE_ENV'] = 'test'
const as = (email: string, name: string, role: 'Admin' | 'Support' | 'Sales') => 'mars_admin=' + makeSessionToken('test-secret', { email, name, role })
const ADMIN = as('boss@example.com', 'Boss', 'Admin')
const SUPPORT = as('help@example.com', 'Helper', 'Support')

async function setup() {
  const database = fakeDatabase()
  const app = await buildApp(loadConfig({ OTP_SECRET: 'test-secret' }), database, { signer: null })
  await database.c('admin_users').insertMany([
    { email: 'boss@example.com', name: 'Boss', role: 'Admin', active: true },
    { email: 'help@example.com', name: 'Helper', role: 'Support', active: true }
  ])
  const call = (method: string, url: string, cookie: string, payload?: unknown) => app.inject({ method: method as any, url, headers: { cookie }, ...(payload ? { payload } : {}) })
  return { database, call }
}

describe('add-ons', () => {
  it('needs a sign-in and lists the default add-ons from the database', async () => {
    const { call, database } = await setup()
    expect((await call('GET', '/v1/admin/addons', '')).statusCode).toBe(401)
    const r = await call('GET', '/v1/admin/addons', SUPPORT)
    expect(r.statusCode).toBe(200)
    expect(r.json().addons.map((a: any) => a.key)).toEqual(['whatsapp_bill', 'whatsapp_store', 'alterations', 'coins', 'serial', 'extra_counter'])
    expect(r.json().addons[0]).toEqual({ key: 'whatsapp_bill', name: 'WhatsApp bill', description: 'Bill sent to the customer automatically after billing', monthlyPrice: 299, needsInternet: true })
    expect(database.c('addons').docs).toHaveLength(6)
  })

  it('lets only an Admin add an add-on, with a key made from the name', async () => {
    const { call, database } = await setup()
    const body = { name: 'Gift cards', description: 'Sell and redeem gift cards', monthlyPrice: 249, needsInternet: false }
    expect((await call('POST', '/v1/admin/addons', SUPPORT, body)).statusCode).toBe(403)
    expect((await call('POST', '/v1/admin/addons', ADMIN, { ...body, name: 'X' })).json().error).toContain('at least 2 characters')
    expect((await call('POST', '/v1/admin/addons', ADMIN, { ...body, monthlyPrice: -5 })).json().error).toContain('cannot be negative')
    const r = await call('POST', '/v1/admin/addons', ADMIN, body)
    expect(r.statusCode).toBe(201)
    expect(r.json().added).toBe('gift_cards')
    expect(r.json().addons.at(-1)).toMatchObject({ key: 'gift_cards', name: 'Gift cards', monthlyPrice: 249 })
    expect((await call('POST', '/v1/admin/addons', ADMIN, { ...body, name: 'gift CARDS' })).statusCode).toBe(409)
    expect(database.c('audit_log').docs.at(-1)).toMatchObject({ action: 'addon_added', by: 'Boss' })
  })

  it('changes the price, description and internet need of an add-on and records it', async () => {
    const { call, database } = await setup()
    expect((await call('PUT', '/v1/admin/addons/serial', SUPPORT, { monthlyPrice: 10 })).statusCode).toBe(403)
    expect((await call('PUT', '/v1/admin/addons/serial', ADMIN, {})).json().error).toBe('Nothing to change.')
    expect((await call('PUT', '/v1/admin/addons/nothing', ADMIN, { monthlyPrice: 10 })).statusCode).toBe(404)
    expect((await call('PUT', '/v1/admin/addons/serial', ADMIN, { name: 'Coins (loyalty)' })).statusCode).toBe(409)
    const r = await call('PUT', '/v1/admin/addons/serial', ADMIN, { monthlyPrice: 249, needsInternet: true, description: 'Unique QR on every piece' })
    expect(r.statusCode).toBe(200)
    expect(r.json().addons.find((a: any) => a.key === 'serial')).toMatchObject({ monthlyPrice: 249, needsInternet: true, description: 'Unique QR on every piece' })
    expect(database.c('audit_log').docs.at(-1)).toMatchObject({ action: 'addon_changed', by: 'Boss', details: { addon: 'Serial-number stock' } })
  })

  it('never overwrites a stored add-on with its default', async () => {
    const { call } = await setup()
    await call('PUT', '/v1/admin/addons/whatsapp_bill', ADMIN, { monthlyPrice: 349 })
    const r = await call('GET', '/v1/admin/addons', ADMIN)
    expect(r.json().addons.find((a: any) => a.key === 'whatsapp_bill').monthlyPrice).toBe(349)
  })
  it('deletes an add-on (Admin only), takes it out of the plans that included it and does not bring a deleted default back', async () => {
    const { call, database } = await setup()
    expect((await call('DELETE', '/v1/admin/addons/coins', SUPPORT)).statusCode).toBe(403)
    expect((await call('DELETE', '/v1/admin/addons/nothing', ADMIN)).statusCode).toBe(404)
    // the default plans include alterations / coins / serial
    const r = await call('DELETE', '/v1/admin/addons/coins', ADMIN)
    expect(r.statusCode).toBe(200)
    expect(r.json().addons.map((a: any) => a.key)).toEqual(['whatsapp_bill', 'whatsapp_store', 'alterations', 'serial', 'extra_counter'])
    expect(r.json().plans.map((p: any) => [p.key, p.includes])).toEqual([['basic', ['alterations']], ['smart', ['alterations']], ['pro', ['alterations', 'serial']]])
    expect(database.c('audit_log').docs.at(-1)).toMatchObject({ action: 'addon_deleted', by: 'Boss', details: { addon: 'Coins (loyalty)', removedFromPlans: 'Smart, Pro' } })
    expect((await call('PUT', '/v1/admin/addons/coins', ADMIN, { monthlyPrice: 5 })).statusCode).toBe(404)
    expect((await call('DELETE', '/v1/admin/addons/coins', ADMIN)).statusCode).toBe(404)
    // listing again does not recreate it
    expect((await call('GET', '/v1/admin/addons', ADMIN)).json().addons.some((a: any) => a.key === 'coins')).toBe(false)
  })

  it('lets a deleted name be used again without a key clash', async () => {
    const { call } = await setup()
    await call('POST', '/v1/admin/addons', ADMIN, { name: 'Gift cards', monthlyPrice: 249 })
    await call('DELETE', '/v1/admin/addons/gift_cards', ADMIN)
    const r = await call('POST', '/v1/admin/addons', ADMIN, { name: 'Gift cards', monthlyPrice: 199 })
    expect(r.statusCode).toBe(201)
    expect(r.json().added).toBe('gift_cards_2')
    expect(r.json().addons.filter((a: any) => a.name === 'Gift cards')).toHaveLength(1)
  })
})

import { describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { loadConfig } from '../src/config.js'
import { makeSessionToken } from '../src/routes/admin.js'
import { fakeDatabase } from './fakedb.js'

process.env['NODE_ENV'] = 'test'
const as = (role: 'Admin' | 'Support' | 'Sales') => 'mars_admin=' + makeSessionToken('test-secret', { email: role.toLowerCase() + '@example.com', name: role + ' Person', role })
const URL = '/v1/admin/shops/shop-0001'

async function setup(status: 'pending' | 'active' = 'pending') {
  const database = fakeDatabase()
  const app = await buildApp(loadConfig({ OTP_SECRET: 'test-secret' }), database, { signer: null })
  await database.c('shops').insertOne({ shopId: 'shop-0001', name: 'Raj Fashion', status, plan: 'smart', contactNumber: '9876500001', address: { line: '1 Road', city: 'Surat', state: 'Gujarat', pincode: '395001' }, createdAt: new Date() })
  await database.c('owners').insertOne({ shopId: 'shop-0001', fullName: 'Raj Patel', mobile: '9876500001', email: 'raj@example.com' })
  const call = (method: string, url: string, cookie: string, payload?: unknown) => app.inject({ method: method as any, url, headers: { cookie }, ...(payload ? { payload } : {}) })
  return { database, call }
}

describe('suspend and switch on a shop', () => {
  it('is for Admins only', async () => {
    const { call } = await setup()
    expect((await call('POST', URL + '/suspend', '', { reason: 'Payment pending' })).statusCode).toBe(401)
    for (const role of ['Support', 'Sales'] as const) {
      expect((await call('POST', URL + '/suspend', as(role), { reason: 'Payment pending' })).statusCode).toBe(403)
      expect((await call('POST', URL + '/resume', as(role))).statusCode).toBe(403)
    }
    expect((await call('GET', URL, as('Admin'))).json().canSuspend).toBe(true)
    expect((await call('GET', URL, as('Sales'))).json().canSuspend).toBe(false)
  })

  it('needs a reason, suspends the shop, shows who and why, and writes the audit log', async () => {
    const { call, database } = await setup('active')
    expect((await call('POST', URL + '/suspend', as('Admin'), {})).json().error).toContain('reason')
    expect((await call('POST', URL + '/suspend', as('Admin'), { reason: 'ab' })).json().error).toContain('at least 3')
    expect((await call('POST', '/v1/admin/shops/nobody/suspend', as('Admin'), { reason: 'Payment pending' })).statusCode).toBe(404)
    const r = await call('POST', URL + '/suspend', as('Admin'), { reason: '  Payment pending 60 days ' })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ status: 'Suspended', suspension: { reason: 'Payment pending 60 days', by: 'Admin Person' } })
    expect(database.c('shops').docs[0]).toMatchObject({ status: 'suspended', statusBeforeSuspend: 'active', suspendedBy: 'Admin Person' })
    expect(database.c('audit_log').docs.at(-1)).toMatchObject({ shopId: 'shop-0001', action: 'shop_suspended', by: 'Admin Person', details: { reason: 'Payment pending 60 days' } })
    expect((await call('POST', URL + '/suspend', as('Admin'), { reason: 'Again' })).statusCode).toBe(409)
    expect((await call('POST', URL + '/key/new', as('Admin'))).json().error).toContain('suspended')
  })

  it('switches an active shop back to active and a never-activated one back to waiting', async () => {
    for (const [before, shown] of [['active', 'Active'], ['pending', 'Waiting']] as const) {
      const { call, database } = await setup(before)
      expect((await call('POST', URL + '/resume', as('Admin'))).statusCode).toBe(409)
      await call('POST', URL + '/suspend', as('Admin'), { reason: 'Payment pending' })
      const r = await call('POST', URL + '/resume', as('Admin'))
      expect(r.statusCode).toBe(200)
      expect(r.json()).toMatchObject({ status: shown, suspension: null })
      expect(database.c('shops').docs[0]).toMatchObject({ status: before })
      expect(database.c('shops').docs[0]).not.toHaveProperty('suspendedReason')
      expect(database.c('audit_log').docs.at(-1)).toMatchObject({ action: 'shop_resumed', by: 'Admin Person', details: { reason: 'Payment pending' } })
    }
  })
})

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

describe('delete a plan', () => {
  it('is Admin only, removes the plan, writes the audit log and does not bring a deleted default back', async () => {
    const { call, database } = await setup()
    expect((await call('DELETE', '/v1/admin/plans/basic', SUPPORT)).statusCode).toBe(403)
    expect((await call('DELETE', '/v1/admin/plans/nothing', ADMIN)).statusCode).toBe(404)
    const r = await call('DELETE', '/v1/admin/plans/basic', ADMIN)
    expect(r.statusCode).toBe(200)
    expect(r.json().plans.map((p: any) => p.key)).toEqual(['smart', 'pro'])
    expect((await call('GET', '/v1/admin/plans', SUPPORT)).json().plans.map((p: any) => p.key)).toEqual(['smart', 'pro'])
    expect((await call('DELETE', '/v1/admin/plans/basic', ADMIN)).statusCode).toBe(404)
    expect((await call('PUT', '/v1/admin/plans/basic', ADMIN, { yearPrice: 1 })).statusCode).toBe(404)
    expect(database.c('audit_log').docs.some((d: any) => d.action === 'plan_deleted' && d.details.plan === 'Basic' && d.by === 'Boss')).toBe(true)
  })

  it('is refused while shops are on the plan, and for the last plan', async () => {
    const { call, database } = await setup()
    await call('GET', '/v1/admin/plans', ADMIN)
    await database.c('shops').insertMany([{ shopId: 's1', name: 'A', plan: 'smart' }, { shopId: 's2', name: 'B', plan: 'smart' }])
    const r = await call('DELETE', '/v1/admin/plans/smart', ADMIN)
    expect(r.statusCode).toBe(409)
    expect(r.json().error).toBe('2 shops are on the Smart plan. Move them to another plan first.')
    expect((await call('DELETE', '/v1/admin/plans/basic', ADMIN)).statusCode).toBe(200)
    expect((await call('DELETE', '/v1/admin/plans/pro', ADMIN)).statusCode).toBe(200)
    const last = await call('DELETE', '/v1/admin/plans/smart', ADMIN)
    expect(last.statusCode).toBe(409)
  })
})

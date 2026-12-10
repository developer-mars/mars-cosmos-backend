import { describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { loadConfig } from '../src/config.js'
import { makeSessionToken } from '../src/routes/admin.js'
import { fakeDatabase } from './fakedb.js'

process.env['NODE_ENV'] = 'test'
const ADMIN = 'mars_admin=' + makeSessionToken('test-secret', { email: 'boss@example.com', name: 'Boss', role: 'Admin' })

describe('edit a plan', () => {
  it('changes the name, price, counters and included add-ons, and refuses a name another plan has', async () => {
    const database = fakeDatabase()
    const app = await buildApp(loadConfig({ OTP_SECRET: 'test-secret' }), database, { signer: null })
    await database.c('admin_users').insertMany([{ email: 'boss@example.com', name: 'Boss', role: 'Admin', active: true }])
    const put = (key: string, payload: unknown) => app.inject({ method: 'PUT', url: `/v1/admin/plans/${key}`, headers: { cookie: ADMIN }, payload: payload as any })
    const r = await put('basic', { name: 'Starter', yearPrice: 5500, counters: 2, includes: ['alterations', 'coins'] })
    expect(r.statusCode).toBe(200)
    const p = r.json().plans.find((x: any) => x.key === 'basic')
    expect(p).toMatchObject({ name: 'Starter', yearPrice: 5500, counters: 2, includes: ['alterations', 'coins'] })
    expect((await put('basic', { name: 'smart' })).statusCode).toBe(409)
    expect((await put('basic', { name: 'Starter', counters: 3 })).statusCode).toBe(200)
    expect(database.c('audit_log').docs.some((d: any) => d.action === 'plan_changed' && d.details.changes.includes('name: Basic → Starter'))).toBe(true)
  })
})

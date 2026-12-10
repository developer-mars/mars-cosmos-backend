import { describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { loadConfig } from '../src/config.js'
import { makeSessionToken } from '../src/routes/admin.js'
import { fakeDatabase } from './fakedb.js'

process.env['NODE_ENV'] = 'test'
const as = (email: string, name: string, role: string) => 'mars_admin=' + makeSessionToken('test-secret', { email, name, role })
const ADMIN = as('boss@example.com', 'Boss', 'Admin')

async function setup() {
  const database = fakeDatabase()
  const app = await buildApp(loadConfig({ OTP_SECRET: 'test-secret' }), database, { signer: null })
  await database.c('admin_users').insertMany([{ email: 'boss@example.com', name: 'Boss', role: 'Admin', active: true }])
  const call = (method: string, url: string, cookie: string, payload?: unknown) => app.inject({ method: method as any, url, headers: { cookie }, ...(payload ? { payload } : {}) })
  return { database, call }
}

describe('roles', () => {
  it('lists the three starting roles; Admin cannot be changed or deleted', async () => {
    const { call } = await setup()
    const r = (await call('GET', '/v1/admin/roles', ADMIN)).json()
    expect(r.roles.map((x: any) => x.name)).toEqual(['Admin', 'Support', 'Sales'])
    expect((await call('PUT', '/v1/admin/roles/admin', ADMIN, { permissions: [] })).statusCode).toBe(409)
    expect((await call('DELETE', '/v1/admin/roles/admin', ADMIN)).statusCode).toBe(409)
  })

  it('a new role gives exactly the access it was created with, and a team member can hold it', async () => {
    const { call } = await setup()
    const made = await call('POST', '/v1/admin/roles', ADMIN, { name: 'Accounts', permissions: ['dashboard', 'payments'] })
    expect(made.statusCode).toBe(201)
    expect((await call('POST', '/v1/admin/roles', ADMIN, { name: 'accounts', permissions: [] })).statusCode).toBe(409)
    expect((await call('POST', '/v1/admin/roles', ADMIN, { name: 'Odd', permissions: ['nope'] })).statusCode).toBe(400)
    const add = await call('POST', '/v1/admin/team', ADMIN, { name: 'Anita', email: 'anita@example.com', role: 'Accounts', password: 'longpassword1' })
    expect(add.statusCode).toBe(201)
    expect((await call('POST', '/v1/admin/team', ADMIN, { name: 'Bad', email: 'bad@example.com', role: 'Nothing', password: 'longpassword1' })).statusCode).toBe(400)
    const anita = as('anita@example.com', 'Anita', 'Accounts')
    expect((await call('GET', '/v1/admin/me', anita)).json().can).toEqual(['dashboard', 'payments'])
    expect((await call('GET', '/v1/admin/payments', anita)).statusCode).not.toBe(403)
    expect((await call('GET', '/v1/admin/audit', anita)).statusCode).toBe(403)
  })

  it('editing a role applies at once, a rename moves its people, and a role with people cannot be deleted', async () => {
    const { call } = await setup()
    await call('POST', '/v1/admin/roles', ADMIN, { name: 'Accounts', permissions: ['dashboard'] })
    await call('POST', '/v1/admin/team', ADMIN, { name: 'Anita', email: 'anita@example.com', role: 'Accounts', password: 'longpassword1' })
    const anita = as('anita@example.com', 'Anita', 'Accounts')
    expect((await call('GET', '/v1/admin/audit', anita)).statusCode).toBe(403)
    const put = await call('PUT', '/v1/admin/roles/accounts', ADMIN, { name: 'Finance', permissions: ['dashboard', 'audit'] })
    expect(put.statusCode).toBe(200)
    expect(put.json().roles.find((x: any) => x.name === 'Finance').people).toBe(1)
    const financeCookie = as('anita@example.com', 'Anita', 'Finance')
    expect((await call('GET', '/v1/admin/audit', financeCookie)).statusCode).toBe(200)
    expect((await call('DELETE', '/v1/admin/roles/accounts', ADMIN)).statusCode).toBe(409)
    await call('PUT', '/v1/admin/team/anita@example.com', ADMIN, { role: 'Support' })
    expect((await call('DELETE', '/v1/admin/roles/accounts', ADMIN)).statusCode).toBe(200)
  })

  it('only someone who may manage the team can see or change roles', async () => {
    const { call, database } = await setup()
    await database.c('admin_users').insertMany([{ email: 'help@example.com', name: 'Helper', role: 'Support', active: true }])
    const support = as('help@example.com', 'Helper', 'Support')
    expect((await call('GET', '/v1/admin/roles', support)).statusCode).toBe(403)
    expect((await call('POST', '/v1/admin/roles', support, { name: 'Sneaky', permissions: ['team'] })).statusCode).toBe(403)
  })
})

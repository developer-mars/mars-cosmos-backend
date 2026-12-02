import { describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { loadConfig } from '../src/config.js'
import type { Messenger } from '../src/lib/messenger.js'
import { hashPassword } from '../src/lib/secrets.js'
import { makeSessionToken } from '../src/routes/admin.js'
import { fakeDatabase } from './fakedb.js'

process.env['NODE_ENV'] = 'test'
const OLD = 'old-password-1'
const SESSION = (email = 'boss@example.com', issuedAt = Date.now()) => 'mars_admin=' + makeSessionToken('test-secret', { email, name: 'Boss', role: 'Admin' }, issuedAt)

async function setup() {
  const mails: Array<{ kind: 'reset' | 'changed'; to: string; name: string; link?: string }> = []
  const messenger: Messenger = {
    async sendCode() { /* unused */ }, async sendActivationKey() { return {} }, async sendActivationKeyEmail() { return {} },
    async sendPinResetEmail() { /* unused */ }, async sendPinChangedEmail() { /* unused */ },
    async sendStaffPasswordResetEmail(to, name, link) { mails.push({ kind: 'reset', to, name, link }) },
    async sendStaffPasswordChangedEmail(to, name) { mails.push({ kind: 'changed', to, name }) }
  }
  const database = fakeDatabase()
  const app = await buildApp(loadConfig({ OTP_SECRET: 'test-secret', WEB_URL: 'https://admin.example.test/' }), database, { signer: null, messenger })
  const users = database.c('admin_users')
  await users.insertOne({ email: 'boss@example.com', name: 'Boss', role: 'Admin', active: true, passwordHash: await hashPassword(OLD), createdAt: new Date() })
  await users.insertOne({ email: 'off@example.com', name: 'Off', role: 'Support', active: false, passwordHash: await hashPassword(OLD), createdAt: new Date() })
  const post = (url: string, payload: unknown, cookie = '') => app.inject({ method: 'POST', url, headers: { cookie }, payload: payload as any })
  const get = (url: string, cookie = '') => app.inject({ method: 'GET', url, headers: { cookie } })
  const login = (email: string, password: string) => post('/v1/admin/login', { email, password })
  const tokenOf = (link: string | undefined) => new URL(link!).searchParams.get('token')!
  return { app, database, users, mails, post, get, login, tokenOf }
}

describe('forgot password', () => {
  it('answers the same for any email and only emails a real, active member', async () => {
    const { post, mails } = await setup()
    const known = await post('/v1/admin/forgot-password', { email: ' Boss@Example.com ' })
    const unknown = await post('/v1/admin/forgot-password', { email: 'nobody@example.com' })
    const off = await post('/v1/admin/forgot-password', { email: 'off@example.com' })
    expect([known.statusCode, unknown.statusCode, off.statusCode]).toEqual([200, 200, 200])
    expect(unknown.json()).toEqual(known.json())
    expect(off.json()).toEqual(known.json())
    expect(mails).toHaveLength(1)
    expect(mails[0]).toMatchObject({ kind: 'reset', to: 'boss@example.com', name: 'Boss' })
    expect(mails[0]!.link).toMatch(/^https:\/\/admin\.example\.test\/reset-password\?token=[\w-]{20,}$/)
    expect((await post('/v1/admin/forgot-password', {})).statusCode).toBe(400)
  })

  it('sends at most 3 emails an hour per member and a newer link replaces the older one', async () => {
    const { post, mails, get, tokenOf } = await setup()
    for (let i = 0; i < 4; i++) await post('/v1/admin/forgot-password', { email: 'boss@example.com' })
    expect(mails.filter((m) => m.kind === 'reset')).toHaveLength(3)
    expect((await get('/v1/admin/reset-password/validate?token=' + tokenOf(mails[0]!.link))).statusCode).toBe(410)
    expect((await get('/v1/admin/reset-password/validate?token=' + tokenOf(mails[2]!.link))).statusCode).toBe(200)
  })
})

describe('reset password', () => {
  it('checks the link, saves the password once, signs old sessions out and unlocks the account', async () => {
    const { post, get, login, mails, tokenOf, database, users } = await setup()
    await post('/v1/admin/forgot-password', { email: 'boss@example.com' })
    const token = tokenOf(mails[0]!.link)
    const v = await get('/v1/admin/reset-password/validate?token=' + token)
    expect(v.json()).toMatchObject({ email: 'bo•••@example.com' })
    expect((await get('/v1/admin/reset-password/validate?token=' + 'x'.repeat(30))).statusCode).toBe(410)
    expect((await post('/v1/admin/reset-password', { token, password: 'short' })).json().error).toContain('at least 8')
    expect((await post('/v1/admin/reset-password', { token: 'y'.repeat(30), password: 'brand-new-pass' })).statusCode).toBe(410)

    const oldSession = SESSION('boss@example.com', Date.now() - 60_000)
    expect((await get('/v1/admin/me', oldSession)).statusCode).toBe(200)
    await users.updateOne({ email: 'boss@example.com' }, { $set: { failedLogins: 3, lockedUntil: new Date(Date.now() + 600_000) } })

    const r = await post('/v1/admin/reset-password', { token, password: 'brand-new-pass' })
    expect(r.statusCode).toBe(200)
    expect(mails.at(-1)).toMatchObject({ kind: 'changed', to: 'boss@example.com' })
    expect(database.c('audit_log').docs.at(-1)).toMatchObject({ action: 'password_reset_completed', by: 'Boss' })
    expect((await login('boss@example.com', OLD)).statusCode).toBe(401)
    expect((await login('boss@example.com', 'brand-new-pass')).statusCode).toBe(200)
    expect((await get('/v1/admin/me', oldSession)).statusCode).toBe(401)
    expect((await post('/v1/admin/reset-password', { token, password: 'another-pass-1' })).statusCode).toBe(410) // the link worked once
  })

  it('refuses an expired link', async () => {
    const { post, mails, tokenOf, database } = await setup()
    await post('/v1/admin/forgot-password', { email: 'boss@example.com' })
    database.c('admin_password_resets').docs[0]!['expiresAt'] = new Date(Date.now() - 1000)
    expect((await post('/v1/admin/reset-password', { token: tokenOf(mails[0]!.link), password: 'brand-new-pass' })).statusCode).toBe(410)
  })
})

describe('change password', () => {
  it('needs a sign-in, the right current password and a different new one', async () => {
    const { post } = await setup()
    expect((await post('/v1/admin/change-password', { currentPassword: OLD, newPassword: 'new-password-2' })).statusCode).toBe(401)
    const wrong = await post('/v1/admin/change-password', { currentPassword: 'nope-nope', newPassword: 'new-password-2' }, SESSION())
    expect(wrong.statusCode).toBe(400)
    expect(wrong.json().fields.currentPassword).toContain('not right')
    expect((await post('/v1/admin/change-password', { currentPassword: OLD, newPassword: 'short' }, SESSION())).json().fields.newPassword).toContain('at least 8')
    expect((await post('/v1/admin/change-password', { currentPassword: OLD, newPassword: OLD }, SESSION())).json().fields.newPassword).toContain('different')
    expect((await post('/v1/admin/change-password', { newPassword: 'new-password-2' }, SESSION())).json().fields.currentPassword).toBeTruthy()
  })

  it('changes it, keeps this session alive with a fresh cookie and ends the others', async () => {
    const { post, get, login, mails, database } = await setup()
    const old = SESSION('boss@example.com', Date.now() - 60_000)
    const r = await post('/v1/admin/change-password', { currentPassword: OLD, newPassword: 'new-password-2' }, old)
    expect(r.statusCode).toBe(200)
    const fresh = /mars_admin=([^;]+)/.exec(String(r.headers['set-cookie']))?.[1]
    expect(fresh).toBeTruthy()
    expect((await get('/v1/admin/me', 'mars_admin=' + fresh)).statusCode).toBe(200)
    expect((await get('/v1/admin/me', old)).statusCode).toBe(401)
    expect((await login('boss@example.com', OLD)).statusCode).toBe(401)
    expect((await login('boss@example.com', 'new-password-2')).statusCode).toBe(200)
    expect(mails.at(-1)).toMatchObject({ kind: 'changed', to: 'boss@example.com' })
    expect(database.c('audit_log').docs.at(-1)).toMatchObject({ action: 'password_changed', by: 'Boss' })
  })

  it('locks after 5 wrong current passwords, like sign-in', async () => {
    const { post } = await setup()
    for (let i = 0; i < 5; i++) await post('/v1/admin/change-password', { currentPassword: 'wrong-wrong', newPassword: 'new-password-2' }, SESSION())
    const locked = await post('/v1/admin/change-password', { currentPassword: OLD, newPassword: 'new-password-2' }, SESSION())
    expect(locked.statusCode).toBe(429)
  })
})

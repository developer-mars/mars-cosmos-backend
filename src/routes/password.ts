import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { Messenger } from '../lib/messenger.js'
import { hashPassword, hashStaffToken, newToken } from '../lib/secrets.js'
import { maskEmail } from './pinreset.js'

/**
 * Staff forgot-password (admin portal). The new password is chosen on the website, opened from an email sent to the member's address on file.
 *   web -> POST /v1/admin/forgot-password       (email)           -> emails a link; always answers the same, so nobody can find out which emails exist
 *   web -> GET  /v1/admin/reset-password/validate (token)         -> is the link good?
 *   web -> POST /v1/admin/reset-password         (token + password) -> saves the password, ends every other session of that member
 * The link works once and expires in 30 minutes. Only a hash of it is stored.
 */
export const STAFF_RESET_MINUTES = 30
const MAX_EMAILS_PER_HOUR = 3 // per member, however the requests are spread
const HOUR = 3_600_000
const SENT = `If this email belongs to a team member, a reset link has been sent. It works once and expires in ${STAFF_RESET_MINUTES} minutes.`
const DEAD_LINK = 'This link has expired or was already used. Ask for a new one.'

const Forgot = z.object({ email: z.string().trim().toLowerCase().min(1, 'Type your email address.').max(120) })
const Reset = z.object({
  token: z.string().min(20).max(200),
  password: z.string().min(8, 'The password needs at least 8 characters.').max(200, 'The password is too long.')
})

export function passwordRoutes(deps: { secret: string; messenger: Messenger; webUrl: string }) {
  const { secret, messenger } = deps
  const webUrl = deps.webUrl.replace(/\/+$/, '')
  return async function routes(app: FastifyInstance): Promise<void> {
    app.post('/v1/admin/forgot-password', async (req, reply) => {
      if (!app.database) return reply.code(503).send({ error: 'The database is not connected.' })
      const p = Forgot.safeParse(req.body)
      if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Type your email address.' })
      const db = app.database.db
      const email = p.data.email
      const user = await db.collection('admin_users').findOne({ email })
      if (user && user['active']) {
        const resets = db.collection('admin_password_resets')
        const now = new Date()
        const recent = await resets.countDocuments({ email, createdAt: { $gt: new Date(now.getTime() - HOUR) } })
        if (recent < MAX_EMAILS_PER_HOUR) {
          await resets.updateMany({ email, status: 'pending' }, { $set: { status: 'replaced' } }) // an older link stops working
          const token = newToken()
          const id = (await resets.insertOne({ email, tokenHash: hashStaffToken(secret, token), status: 'pending', expiresAt: new Date(now.getTime() + STAFF_RESET_MINUTES * 60_000), createdAt: now })).insertedId
          try {
            await messenger.sendStaffPasswordResetEmail(email, String(user['name']), `${webUrl}/reset-password?token=${token}`, STAFF_RESET_MINUTES)
            await db.collection('audit_log').insertOne({ action: 'password_reset_requested', at: now, by: String(user['name']), details: {} })
          } catch (e) {
            app.log.error({ err: e instanceof Error ? e.message : e }, 'staff password reset email failed')
            await resets.updateOne({ _id: id }, { $set: { status: 'expired' } })
          }
        }
      }
      return { ok: true, message: SENT } // the same answer whether or not the email is known
    })

    app.get('/v1/admin/reset-password/validate', async (req, reply) => {
      if (!app.database) return reply.code(503).send({ error: 'The database is not connected.' })
      const token = String((req.query as Record<string, unknown>)['token'] ?? '')
      const doc = token.length >= 20 ? await app.database.db.collection('admin_password_resets').findOne({ tokenHash: hashStaffToken(secret, token), status: 'pending', expiresAt: { $gt: new Date() } }) : null
      if (!doc) return reply.code(410).send({ error: DEAD_LINK })
      return { email: maskEmail(String(doc['email'])), minutesLeft: Math.max(1, Math.ceil((doc['expiresAt'].getTime() - Date.now()) / 60_000)) }
    })

    app.post('/v1/admin/reset-password', async (req, reply) => {
      if (!app.database) return reply.code(503).send({ error: 'The database is not connected.' })
      const p = Reset.safeParse(req.body)
      if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? DEAD_LINK })
      const db = app.database.db
      const resets = db.collection('admin_password_resets')
      const doc = await resets.findOne({ tokenHash: hashStaffToken(secret, p.data.token), status: 'pending', expiresAt: { $gt: new Date() } })
      if (!doc) return reply.code(410).send({ error: DEAD_LINK })
      const email = String(doc['email'])
      const users = db.collection('admin_users')
      const user = await users.findOne({ email })
      if (!user || !user['active']) return reply.code(410).send({ error: DEAD_LINK })
      const now = new Date()
      // passwordChangedAt ends every session issued before now; failed-login lock is cleared so the member can sign in at once
      await users.updateOne({ email }, { $set: { passwordHash: await hashPassword(p.data.password), passwordChangedAt: now, failedLogins: 0, updatedAt: now }, $unset: { lockedUntil: '' } })
      await resets.updateMany({ email, status: 'pending' }, { $set: { status: 'used', usedAt: now } })
      await db.collection('audit_log').insertOne({ action: 'password_reset_completed', at: now, by: String(user['name']), details: {} })
      try { await messenger.sendStaffPasswordChangedEmail(email, String(user['name'])) } catch (e) { app.log.error({ err: e instanceof Error ? e.message : e }, 'staff password changed email failed') }
      return { ok: true }
    })
  }
}

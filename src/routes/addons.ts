import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { loadAddons } from '../lib/addons.js'
import { loadPlans } from '../lib/plans.js'
import { requirePermission, sessionOf } from './admin.js'

const price = z.coerce.number({ invalid_type_error: 'Type the price in whole rupees.' }).int('Type the price in whole rupees.').min(0, 'The price cannot be negative.').max(1_000_000, 'That price is too high.')
const name = z.string().trim().min(2, 'The add-on name needs at least 2 characters.').max(40, 'The add-on name is too long.')
const description = z.string().trim().max(120, 'The description is too long (120 characters at most).')

const Add = z.object({ name, description: description.default(''), monthlyPrice: price, needsInternet: z.boolean().default(false) })
const Change = z.object({ name: name.optional(), description: description.optional(), monthlyPrice: price.optional(), needsInternet: z.boolean().optional() })
  .refine((b) => Object.keys(b).length > 0, 'Nothing to change.')

/** "WhatsApp store" -> "whatsapp_store": the short name an add-on is stored and looked up by (plans list these keys). */
const slug = (n: string): string => n.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30).replace(/_+$/, '') || 'addon'

/** GET /v1/admin/addons (any staff who see plans), POST /v1/admin/addons and PUT /v1/admin/addons/:key (Admin only): the add-on catalogue and monthly prices, kept in MongoDB. */
export function addonRoutes(secret: string) {
  return async function routes(app: FastifyInstance): Promise<void> {
    const view = { preHandler: requirePermission(secret, 'plans') }
    const edit = { preHandler: requirePermission(secret, 'plans.edit') }

    app.get('/v1/admin/addons', view, async (_req, reply) => {
      if (!app.database) return reply.code(503).send({ error: 'The database is not connected.' })
      return { addons: await loadAddons(app.database.db) }
    })

    app.post('/v1/admin/addons', edit, async (req, reply) => {
      if (!app.database) return reply.code(503).send({ error: 'The database is not connected.' })
      const who = sessionOf(secret, req)!
      const p = Add.safeParse(req.body)
      if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Check the values.' })
      const db = app.database.db
      const existing = await loadAddons(db) // also makes sure the defaults exist
      if (existing.some((x) => x.name.toLowerCase() === p.data.name.toLowerCase())) return reply.code(409).send({ error: 'An add-on with this name already exists.' })
      const base = slug(p.data.name)
      const taken = new Set((await db.collection('addons').find({}).toArray()).map((d) => d['key'] as string)) // deleted ones keep their key too
      let key = base
      for (let n = 2; taken.has(key); n++) key = base.slice(0, 30 - String(n).length - 1) + '_' + n
      const now = new Date()
      const last = (await db.collection('addons').find({}).sort({ order: -1 }).limit(1).toArray())[0]
      await db.collection('addons').insertOne({ key, ...p.data, order: ((last?.['order'] as number | undefined) ?? existing.length) + 1, createdAt: now, updatedAt: now })
      await db.collection('audit_log').insertOne({ action: 'addon_added', at: now, by: who.name, details: { addon: p.data.name, changes: `price ${p.data.monthlyPrice} a month` } })
      return reply.code(201).send({ addons: await loadAddons(db), added: key })
    })

    app.put<{ Params: { key: string } }>('/v1/admin/addons/:key', edit, async (req, reply) => {
      if (!app.database) return reply.code(503).send({ error: 'The database is not connected.' })
      const who = sessionOf(secret, req)!
      const p = Change.safeParse(req.body)
      if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Check the values.' })
      const db = app.database.db
      const all = await loadAddons(db) // make sure the defaults exist before editing one
      const found = await db.collection('addons').findOne({ key: req.params.key, deletedAt: { $exists: false } })
      if (!found) return reply.code(404).send({ error: 'No such add-on.' })
      const newName = p.data.name
      if (newName && all.some((x) => x.key !== req.params.key && x.name.toLowerCase() === newName.toLowerCase())) return reply.code(409).send({ error: 'An add-on with this name already exists.' })
      const before = { ...found }
      await db.collection('addons').updateOne({ key: req.params.key }, { $set: { ...p.data, updatedAt: new Date() } })
      const changes = Object.entries(p.data).map(([k, v]) => `${k}: ${String(before[k])} → ${String(v)}`).join(', ')
      await db.collection('audit_log').insertOne({ action: 'addon_changed', at: new Date(), by: who.name, details: { addon: before['name'], changes } })
      return { addons: await loadAddons(db) }
    })

    // DELETE /v1/admin/addons/:key: the add-on disappears from the catalogue and from every plan that included it
    app.delete<{ Params: { key: string } }>('/v1/admin/addons/:key', edit, async (req, reply) => {
      if (!app.database) return reply.code(503).send({ error: 'The database is not connected.' })
      const who = sessionOf(secret, req)!
      const db = app.database.db
      await loadAddons(db) // make sure the defaults exist, so a default is marked deleted rather than added back later
      const found = await db.collection('addons').findOne({ key: req.params.key, deletedAt: { $exists: false } })
      if (!found) return reply.code(404).send({ error: 'No such add-on.' })
      const now = new Date()
      const usedBy = (await loadPlans(db)).filter((pl) => pl.includes.includes(req.params.key))
      for (const pl of usedBy) await db.collection('plans').updateOne({ key: pl.key }, { $pull: { includes: req.params.key }, $set: { updatedAt: now } } as never)
      await db.collection('addons').updateOne({ key: req.params.key }, { $set: { deletedAt: now, deletedBy: who.name, updatedAt: now } })
      await db.collection('audit_log').insertOne({ action: 'addon_deleted', at: now, by: who.name, details: { addon: found['name'], removedFromPlans: usedBy.map((pl) => pl.name).join(', ') || 'none' } })
      return { addons: await loadAddons(db), plans: await loadPlans(db) }
    })
  }
}

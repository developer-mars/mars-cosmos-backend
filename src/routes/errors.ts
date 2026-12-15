import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requirePermission } from './admin.js'
import { shopFor } from './cloudbackup.js'

/**
 * The desktop app's error log, from every activated shop, online or offline mode (an offline shop's PC sends it whenever it has internet). The app keeps every problem in its own database first and sends the new
 * ones here (POST /v1/errors/report, 50 at a time, same identity as the cloud backup). Every entry is kept (collection `app_errors`,
 * never deleted automatically) so the admin portal can show the whole log of one shop; an entry sent twice (a dropped connection) is kept once.
 * The app removes mobile numbers, e-mail addresses and the Windows user name before anything is written.
 */
const KEY = z.string().transform((k) => k.trim().toUpperCase()).pipe(z.string().regex(/^MARS-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/))
const Entry = z.object({
  id: z.string().regex(/^[0-9a-f]{16}$/),
  at: z.string().datetime(),
  code: z.string().max(12),
  source: z.enum(['ipc', 'main', 'renderer', 'crash']),
  where: z.string().max(80),
  message: z.string().max(4000),
  stack: z.string().max(4000).default(''),
  version: z.string().max(30),
  fingerprint: z.string().regex(/^[0-9a-f]{16}$/)
})
const Report = z.object({ key: KEY, machine: z.string().trim().min(8).max(128), entries: z.array(Entry).min(1).max(50) })
const Query = z.object({
  q: z.string().trim().max(80).optional().default(''),
  /** only this shop */
  shop: z.string().trim().max(64).optional().default(''),
  /** time of the oldest row already shown: the next page is older than it */
  before: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50)
})
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function errorRoutes(secret: string) {
  return async function routes(app: FastifyInstance): Promise<void> {
    app.post('/v1/errors/report', async (req, reply) => {
      if (!app.database) return reply.code(503).send({ error: 'The MARS server is not ready yet. Try again later.' })
      const p = Report.safeParse(req.body)
      if (!p.success) return reply.code(400).send({ error: 'The error report was not in the expected form.' })
      const db = app.database.db
      let shopId: string
      try { shopId = (await shopFor(db, p.data.key, p.data.machine, { allowLocal: true })).shopId } catch (e) {
        const status = (e as { status?: number }).status ?? 403
        return reply.code(status).send({ error: e instanceof Error ? e.message : 'Refused.' })
      }
      const col = db.collection('app_errors')
      const receivedAt = new Date()
      let kept = 0
      for (const e of p.data.entries) {
        if (await col.findOne({ shopId, id: e.id })) continue // sent before
        await col.insertOne({ ...e, at: new Date(e.at), shopId, machineId: p.data.machine, receivedAt })
        kept++
      }
      return { ok: true, received: kept }
    })

    /** GET /v1/admin/errors: the error log, newest first, 50 at a time; `shop` shows one shop's whole log, `q` searches the shop, code, place and message. */
    app.get('/v1/admin/errors', { preHandler: requirePermission(secret, 'audit') }, async (req, reply) => {
      if (!app.database) return reply.code(503).send({ error: 'The database is not connected.' })
      const p = Query.safeParse(req.query)
      if (!p.success) return reply.code(400).send({ error: 'Check the search.' })
      const { q, shop, before, limit } = p.data
      const db = app.database.db
      const shops = await db.collection('shops').find({}).toArray()
      const name = new Map(shops.map((s) => [s['shopId'] as string, s['name'] as string]))
      const parts: Record<string, unknown>[] = []
      if (shop) parts.push({ shopId: shop })
      if (q) {
        const re = new RegExp(escape(q), 'i')
        parts.push({ $or: [{ code: { $regex: re } }, { message: { $regex: re } }, { where: { $regex: re } }, { shopId: { $in: shops.filter((s) => re.test(s['name'])).map((s) => s['shopId']) } }] })
      }
      if (before) parts.push({ at: { $lt: new Date(before) } })
      const where = parts.length === 0 ? {} : parts.length === 1 ? parts[0]! : { $and: parts }
      const docs = await db.collection('app_errors').find(where).sort({ at: -1 }).limit(limit + 1).toArray()
      return {
        errors: docs.slice(0, limit).map((d) => ({
          id: d['id'], shopId: d['shopId'], shop: name.get(d['shopId'] as string) ?? 'Unknown shop', code: d['code'], where: d['where'], source: d['source'],
          message: d['message'], stack: d['stack'] ?? '', version: d['version'], at: (d['at'] as Date).toISOString()
        })),
        more: docs.length > limit
      }
    })
  }
}

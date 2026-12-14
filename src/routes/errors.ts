import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requirePermission } from './admin.js'
import { shopFor } from './cloudbackup.js'

/**
 * The desktop app's error log, for shops in the online mode. The app keeps every problem in a file on the PC first and sends the new
 * ones here (POST /v1/errors/report, 50 at a time, same identity as the cloud backup). One record per shop and problem
 * (`fingerprint`); the same problem again raises `count`. An entry sent twice (a dropped connection) is counted once.
 * A shop on the offline mode is refused here: it never sends anything, its owner saves a report from Settings → Help.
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
const Query = z.object({ q: z.string().trim().max(80).optional().default(''), limit: z.coerce.number().int().min(1).max(200).default(100) })
const KEEP_IDS = 100
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function errorRoutes(secret: string) {
  return async function routes(app: FastifyInstance): Promise<void> {
    app.post('/v1/errors/report', async (req, reply) => {
      if (!app.database) return reply.code(503).send({ error: 'The MARS server is not ready yet. Try again later.' })
      const p = Report.safeParse(req.body)
      if (!p.success) return reply.code(400).send({ error: 'The error report was not in the expected form.' })
      const db = app.database.db
      let shopId: string
      try { shopId = (await shopFor(db, p.data.key, p.data.machine)).shopId } catch (e) {
        const status = (e as { status?: number }).status ?? 403
        return reply.code(status).send({ error: e instanceof Error ? e.message : 'Refused.' })
      }
      const col = db.collection('app_errors')
      let counted = 0
      for (const e of p.data.entries) {
        const where = { shopId, fingerprint: e.fingerprint }
        const have = await col.findOne(where)
        const ids = (have?.['ids'] as string[] | undefined) ?? []
        if (ids.includes(e.id)) continue // sent before
        const at = new Date(e.at)
        await col.updateOne(where, {
          $set: { code: e.code, where: e.where, source: e.source, message: e.message, stack: e.stack, version: e.version, machineId: p.data.machine, lastAt: have && (have['lastAt'] as Date) > at ? have['lastAt'] : at, ids: [...ids, e.id].slice(-KEEP_IDS) },
          $setOnInsert: { firstAt: at },
          $inc: { count: 1 }
        }, { upsert: true })
        counted++
      }
      return { ok: true, received: counted }
    })

    /** GET /v1/admin/errors: the problems shops had, newest first; `q` searches the shop, the code and the message. */
    app.get('/v1/admin/errors', { preHandler: requirePermission(secret, 'audit') }, async (req, reply) => {
      if (!app.database) return reply.code(503).send({ error: 'The database is not connected.' })
      const p = Query.safeParse(req.query)
      if (!p.success) return reply.code(400).send({ error: 'Check the search.' })
      const db = app.database.db
      const shops = await db.collection('shops').find({}).toArray()
      const name = new Map(shops.map((s) => [s['shopId'] as string, s['name'] as string]))
      const re = p.data.q ? new RegExp(escape(p.data.q), 'i') : null
      const where = re ? { $or: [{ code: { $regex: re } }, { message: { $regex: re } }, { where: { $regex: re } }, { shopId: { $in: shops.filter((s) => re.test(s['name'])).map((s) => s['shopId']) } }] } : {}
      const docs = await db.collection('app_errors').find(where).sort({ lastAt: -1 }).limit(p.data.limit).toArray()
      return {
        errors: docs.map((d) => ({
          code: d['code'], shop: name.get(d['shopId'] as string) ?? 'Unknown shop', where: d['where'], source: d['source'], message: d['message'], stack: d['stack'] ?? '',
          version: d['version'], count: d['count'], firstAt: (d['firstAt'] as Date).toISOString(), lastAt: (d['lastAt'] as Date).toISOString()
        }))
      }
    })
  }
}

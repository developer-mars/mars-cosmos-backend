import { randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Db } from 'mongodb'
import { z } from 'zod'

/**
 * Cloud backup: the desktop app uploads a full copy of its SQLite data, table by table, into MongoDB.
 * Every record is stored in `pos_<table>` with the shop's `shopId` (and the `backupId` of the upload it came from).
 * Steps: start (the PC says which tables and how many rows) -> rows (batches of up to 1000) -> finish.
 * Finish checks every row arrived, then removes that shop's older copy, so MongoDB always holds one complete, consistent copy.
 * Who is calling: the licence key + PC id, the same as /v1/refresh. Secrets (PINs, recovery code, licence) are never sent by the app.
 */
const NOT_ACTIVATED = 'This PC is not activated with MARS. Contact MARS support.'
const KEY = z.string().transform((k) => k.trim().toUpperCase()).pipe(z.string().regex(/^MARS-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/))
const Ident = { key: KEY, machine: z.string().trim().min(8).max(128) }
const TABLE = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/)
const BACKUP_ID = z.string().regex(/^[0-9a-f]{24}$/)
const Start = z.object({ ...Ident, tables: z.record(TABLE, z.number().int().min(0).max(5_000_000)), schema: z.number().int().min(0).max(100_000).optional() })
const Rows = z.object({ ...Ident, backupId: BACKUP_ID, table: TABLE, rows: z.array(z.record(z.string(), z.unknown())).max(1000) })
const Finish = z.object({ ...Ident, backupId: BACKUP_ID })
const Latest = z.object({ ...Ident })
const Download = z.object({ ...Ident, backupId: BACKUP_ID, table: TABLE, skip: z.number().int().min(0), limit: z.number().int().min(1).max(1000) })

export const cloudCollection = (table: string): string => 'pos_' + table

class Refused extends Error { constructor(readonly status: number, message: string) { super(message) } }

/** The shop behind an activated key on this PC; refuses a suspended shop and a local-only plan. */
export async function shopFor(db: Db, key: string, machine: string): Promise<{ shopId: string; shop: Record<string, unknown> }> {
  const k = await db.collection('activation_keys').findOne({ key })
  if (!k || k['status'] !== 'activated' || k['machineId'] !== machine) throw new Refused(403, NOT_ACTIVATED)
  const shopId = k['shopId'] as string
  const shop = await db.collection('shops').findOne({ shopId })
  if (!shop) throw new Refused(403, NOT_ACTIVATED)
  if (shop['status'] === 'suspended') throw new Refused(403, 'This shop is suspended. Contact MARS support.')
  if (shop['mode'] === 'local') throw new Refused(403, 'Your plan keeps data on this PC only. Ask MARS to move you to a plan with cloud backup.')
  return { shopId, shop }
}

export function cloudBackupRoutes() {
  return async function routes(app: FastifyInstance): Promise<void> {
    const handle = <T extends z.ZodTypeAny>(schema: T, fn: (db: Db, body: z.infer<T>) => Promise<unknown>) =>
      async (req: { body: unknown }, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
        if (!app.database) return reply.code(503).send({ error: 'The MARS server is not ready yet. Try again later.' })
        const p = schema.safeParse(req.body)
        if (!p.success) return reply.code(400).send({ error: 'The backup data was not in the expected form. Update the app and try again.' })
        try { return await fn(app.database.db, p.data) } catch (e) {
          if (e instanceof Refused) return reply.code(e.status).send({ error: e.message })
          throw e
        }
      }

    app.post('/v1/backup/cloud/start', handle(Start, async (db, b) => {
      const { shopId } = await shopFor(db, b.key, b.machine)
      const backupId = randomBytes(12).toString('hex')
      const expected = Object.values(b.tables).reduce((a, n) => a + n, 0)
      await db.collection('cloud_backups').insertOne({ backupId, shopId, machineId: b.machine, status: 'uploading', tables: b.tables, schema: b.schema ?? null, expected, received: 0, startedAt: new Date() })
      return { backupId }
    }))

    app.post('/v1/backup/cloud/rows', { bodyLimit: 16 * 1024 * 1024 }, handle(Rows, async (db, b) => {
      const { shopId } = await shopFor(db, b.key, b.machine)
      const run = await db.collection('cloud_backups').findOne({ backupId: b.backupId, shopId, status: 'uploading' })
      if (!run) throw new Refused(400, 'This upload is no longer open. Start the cloud backup again.')
      if (!(b.table in (run['tables'] as Record<string, number>))) throw new Refused(400, `The table ${b.table} was not announced at the start.`)
      if (b.rows.length) {
        // the shop and the upload are stamped on every record; a column of the same name from the PC never overrides them
        await db.collection(cloudCollection(b.table)).insertMany(b.rows.map((r) => ({ ...r, shopId, backupId: b.backupId })))
        await db.collection('cloud_backups').updateOne({ backupId: b.backupId }, { $inc: { received: b.rows.length } })
      }
      return { ok: true, received: b.rows.length }
    }))

    app.post('/v1/backup/cloud/finish', handle(Finish, async (db, b) => {
      const { shopId } = await shopFor(db, b.key, b.machine)
      const run = await db.collection('cloud_backups').findOne({ backupId: b.backupId, shopId, status: 'uploading' })
      if (!run) throw new Refused(400, 'This upload is no longer open. Start the cloud backup again.')
      if (run['received'] !== run['expected']) throw new Refused(400, `Only ${run['received']} of ${run['expected']} records arrived. Start the cloud backup again.`)
      // the new copy is complete: drop the shop's older copies (and any half-finished upload) from every table
      const known = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => n.startsWith('pos_'))
      const tables = new Set([...known, ...Object.keys(run['tables'] as Record<string, number>).map(cloudCollection)])
      for (const name of tables) {
        await db.collection(name).createIndex({ shopId: 1, backupId: 1 })
        await db.collection(name).deleteMany({ shopId, backupId: { $ne: b.backupId } })
      }
      const now = new Date()
      await db.collection('cloud_backups').updateOne({ backupId: b.backupId }, { $set: { status: 'complete', finishedAt: now } })
      await db.collection('cloud_backups').updateMany({ shopId, backupId: { $ne: b.backupId }, status: { $in: ['uploading', 'complete'] } }, { $set: { status: 'replaced' } })
      await db.collection('audit_log').insertOne({ shopId, action: 'cloud_backup', at: now, details: { records: run['expected'], tables: Object.keys(run['tables'] as object).length, machineId: b.machine } })
      return { ok: true, records: run['expected'], tables: Object.keys(run['tables'] as object).length, at: now.toISOString() }
    }))

    /* ---------- restore: the latest complete copy, read back table by table ---------- */
    app.post('/v1/backup/cloud/latest', handle(Latest, async (db, b) => {
      const { shopId } = await shopFor(db, b.key, b.machine)
      const run = await db.collection('cloud_backups').findOne({ shopId, status: 'complete' }, { sort: { finishedAt: -1 } })
      if (!run) return { backup: null }
      return { backup: { backupId: run['backupId'], at: (run['finishedAt'] as Date).toISOString(), records: run['expected'], tables: run['tables'], schema: run['schema'] ?? null } }
    }))

    app.post('/v1/backup/cloud/download', handle(Download, async (db, b) => {
      const { shopId } = await shopFor(db, b.key, b.machine)
      const run = await db.collection('cloud_backups').findOne({ backupId: b.backupId, shopId, status: 'complete' })
      if (!run) throw new Refused(404, 'That cloud backup is no longer available. Check the latest one and try again.')
      if (!(b.table in (run['tables'] as Record<string, number>))) throw new Refused(400, `The table ${b.table} is not in that cloud backup.`)
      const rows = await db.collection(cloudCollection(b.table)).find({ shopId, backupId: b.backupId }, { projection: { _id: 0, shopId: 0, backupId: 0 } })
        .sort({ _id: 1 }).skip(b.skip).limit(b.limit).toArray()
      return { rows }
    }))
  }
}

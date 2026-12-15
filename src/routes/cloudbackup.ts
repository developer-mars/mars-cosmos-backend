import { randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Db } from 'mongodb'
import { z } from 'zod'
import { photoObjectKey, presign, type SpacesConfig } from '../lib/spaces.js'

/**
 * Cloud backup: the desktop app uploads a full copy of its SQLite data, table by table, into MongoDB.
 * Every record is stored in `pos_<table>` with the shop's `shopId` (and the `backupId` of the upload it came from).
 * Steps: start (the PC says which tables and how many rows) -> rows (batches of up to 1000) -> finish.
 * Finish checks every row arrived, then removes that shop's older copy, so MongoDB always holds one complete, consistent copy.
 * Who is calling: the licence key + PC id, the same as /v1/refresh. Secrets (PINs, recovery code, licence) are never sent by the app.
 * Product photos are not rows: they go to DigitalOcean Spaces (private bucket, shops/<shopId>/photos/<file>). The PC asks for signed
 * upload links (photos/plan), uploads the files straight to Spaces, then says which it uploaded (photos/done); the server checks each
 * file is really there, keeps a list per shop (photo_files) and removes photos the shop no longer has. photos/urls gives signed
 * download links for a restore. Without the Spaces settings these answer 503 and the data backup works as before.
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
const PHOTO = z.string().regex(/^[A-Za-z0-9-]{1,120}\.(jpg|pdf)$/) // product photos and supplier bills
const PhotoFile = z.object({ file: PHOTO, size: z.number().int().min(1).max(10_000_000) })
const PhotoPlan = z.object({ ...Ident, files: z.array(PhotoFile).max(5000) })
const PhotoDone = z.object({ ...Ident, uploaded: z.array(PhotoFile).max(5000), keep: z.array(PHOTO).max(5000) })
const PhotoUrls = z.object({ ...Ident, files: z.array(PHOTO).max(500) })
const NO_STORAGE = 'Photo storage is not set up on the MARS server yet. Your data was backed up; photos stay on this PC.'
const Download = z.object({ ...Ident, backupId: BACKUP_ID, table: TABLE, skip: z.number().int().min(0), limit: z.number().int().min(1).max(1000) })

export const cloudCollection = (table: string): string => 'pos_' + table

class Refused extends Error { constructor(readonly status: number, message: string) { super(message) } }

/** The shop behind an activated key on this PC; refuses a suspended shop and a local-only plan. */
export async function shopFor(db: Db, key: string, machine: string, opts: { allowLocal?: boolean } = {}): Promise<{ shopId: string; shop: Record<string, unknown> }> {
  const k = await db.collection('activation_keys').findOne({ key })
  if (!k || k['status'] !== 'activated' || k['machineId'] !== machine) throw new Refused(403, NOT_ACTIVATED)
  const shopId = k['shopId'] as string
  const shop = await db.collection('shops').findOne({ shopId })
  if (!shop) throw new Refused(403, NOT_ACTIVATED)
  if (shop['status'] === 'suspended') throw new Refused(403, 'This shop is suspended. Contact MARS support.')
  if (shop['mode'] === 'local' && !opts.allowLocal) throw new Refused(403, 'Your plan keeps data on this PC only. Ask MARS to move you to a plan with cloud backup.')
  return { shopId, shop }
}

export function cloudBackupRoutes(spaces: SpacesConfig | null = null) {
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

    /* ---------- product photos in DigitalOcean Spaces ---------- */
    const storage = (): SpacesConfig => { if (!spaces) throw new Refused(503, NO_STORAGE); return spaces }

    // which photos still have to go up (new ones, or a changed size), each with a signed upload link
    app.post('/v1/backup/cloud/photos/plan', handle(PhotoPlan, async (db, b) => {
      const { shopId } = await shopFor(db, b.key, b.machine)
      const sp = storage()
      const have = new Map((await db.collection('photo_files').find({ shopId }).toArray()).map((d) => [d['file'] as string, d['size'] as number]))
      const todo = b.files.filter((f) => have.get(f.file) !== f.size)
      return { uploads: todo.map((f) => ({ file: f.file, url: presign(sp, 'PUT', photoObjectKey(shopId, f.file), 900) })), skipped: b.files.length - todo.length }
    }))

    // the PC says what it uploaded: each file is checked in Spaces, listed for the shop, and photos the shop no longer has are removed
    app.post('/v1/backup/cloud/photos/done', handle(PhotoDone, async (db, b) => {
      const { shopId } = await shopFor(db, b.key, b.machine)
      const sp = storage()
      const failed: string[] = []
      let stored = 0
      for (const f of b.uploaded) {
        try {
          const r = await fetch(presign(sp, 'HEAD', photoObjectKey(shopId, f.file), 120), { method: 'HEAD' })
          if (!r.ok || Number(r.headers.get('content-length')) !== f.size) throw new Error('not found')
          await db.collection('photo_files').updateOne({ shopId, file: f.file }, { $set: { size: f.size, at: new Date() } }, { upsert: true })
          stored++
        } catch { failed.push(f.file) }
      }
      const keep = new Set(b.keep)
      let removed = 0
      for (const d of await db.collection('photo_files').find({ shopId }).toArray()) {
        if (keep.has(d['file'] as string)) continue
        await fetch(presign(sp, 'DELETE', photoObjectKey(shopId, d['file'] as string), 120), { method: 'DELETE' }).catch(() => undefined)
        await db.collection('photo_files').deleteMany({ shopId, file: d['file'] })
        removed++
      }
      const total = await db.collection('photo_files').countDocuments({ shopId })
      await db.collection('audit_log').insertOne({ shopId, action: 'cloud_backup_photos', at: new Date(), details: { uploaded: stored, failed: failed.length, removed, total } })
      return { stored, failed, removed, total }
    }))

    // restore: signed download links for the photos this shop has in the cloud
    app.post('/v1/backup/cloud/photos/urls', handle(PhotoUrls, async (db, b) => {
      const { shopId } = await shopFor(db, b.key, b.machine)
      const sp = storage()
      const have = new Set((await db.collection('photo_files').find({ shopId }).toArray()).map((d) => d['file'] as string))
      const files = b.files.filter((f) => have.has(f))
      return { downloads: files.map((f) => ({ file: f, url: presign(sp, 'GET', photoObjectKey(shopId, f), 900) })), missing: b.files.filter((f) => !have.has(f)) }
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

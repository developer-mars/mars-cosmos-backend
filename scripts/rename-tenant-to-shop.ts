/**
 * One-time migration (2026-11-27): the shop reference field was renamed from `tenantId` to `shopId`.
 * Renames the field in every document of every collection, and drops the old indexes on `tenantId`.
 * Safe to run again (documents that already have `shopId` are skipped). Afterwards run `npm run db:setup`
 * to apply the new validators and create the `shopId` indexes.
 *
 *   npm run db:rename-tenant
 */
import { COLLECTIONS } from '../src/collections.js'
import { loadConfig } from '../src/config.js'
import { connectDb } from '../src/db.js'

const config = loadConfig()
if (!config.MONGODB_URI) { console.error('Set MONGODB_URI in .env first.'); process.exit(1) }

const OLD = 'tenantId'
const { db, close } = await connectDb(config.MONGODB_URI, config.MONGODB_DB)
try {
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name))
  for (const name of Object.keys(COLLECTIONS)) {
    if (!existing.has(name)) continue
    const col = db.collection(name)
    // the old validator requires tenantId: switch validation off while renaming (db:setup puts the new one on)
    await db.command({ collMod: name, validator: {}, validationLevel: 'off' })
    for (const ix of await col.indexes()) {
      if (ix.name && Object.keys(ix.key).includes(OLD)) { await col.dropIndex(ix.name); console.log(`  dropped index ${name}.${ix.name}`) }
    }
    const r = await col.updateMany({ [OLD]: { $exists: true }, shopId: { $exists: false } }, { $rename: { [OLD]: 'shopId' } })
    const left = await col.countDocuments({ [OLD]: { $exists: true } })
    console.log(`${name}: renamed ${r.modifiedCount}${left ? `, ${left} still have tenantId (they already had shopId)` : ''}`)
  }
  console.log('\nDone. Now run: npm run db:setup')
} catch (e) {
  console.error('Failed:', e instanceof Error ? e.message : e)
  process.exitCode = 1
} finally {
  await close()
}

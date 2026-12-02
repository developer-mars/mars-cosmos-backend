import type { Db } from 'mongodb'

export interface AddonDoc { key: string; name: string; description: string; monthlyPrice: number; needsInternet: boolean }

/** Written to the `addons` collection when an add-on is missing. After that the database is the only source: staff edit them on the Plans page. */
export const DEFAULT_ADDONS: AddonDoc[] = [
  { key: 'whatsapp_bill', name: 'WhatsApp bill', description: 'Bill sent to the customer automatically after billing', monthlyPrice: 299, needsInternet: true },
  { key: 'whatsapp_store', name: 'WhatsApp store', description: 'Catalog with live stock and online orders', monthlyPrice: 799, needsInternet: true },
  { key: 'alterations', name: 'Alterations', description: 'Tailor jobs, tags and ready messages', monthlyPrice: 0, needsInternet: false },
  { key: 'coins', name: 'Coins (loyalty)', description: 'Customers earn and use coins', monthlyPrice: 0, needsInternet: false },
  { key: 'serial', name: 'Serial-number stock', description: 'Unique code on every piece', monthlyPrice: 199, needsInternet: false },
  { key: 'extra_counter', name: 'Extra counter', description: 'One more billing PC in the same shop', monthlyPrice: 167, needsInternet: false }
]

/** All add-ons in the order they were created, adding any default that is missing (never overwrites a stored add-on).
 *  A deleted add-on is only marked (`deletedAt`): it stays out of the list and a deleted default is not added back. */
export async function loadAddons(db: Db): Promise<AddonDoc[]> {
  const coll = db.collection('addons')
  const now = new Date()
  for (const [i, a] of DEFAULT_ADDONS.entries()) await coll.updateOne({ key: a.key }, { $setOnInsert: { ...a, order: i + 1, createdAt: now } }, { upsert: true })
  const docs = await coll.find({ deletedAt: { $exists: false } }).sort({ order: 1 }).toArray()
  return docs.map((d) => ({ key: d['key'] as string, name: d['name'] as string, description: (d['description'] as string | undefined) ?? '', monthlyPrice: d['monthlyPrice'] as number, needsInternet: d['needsInternet'] === true }))
}

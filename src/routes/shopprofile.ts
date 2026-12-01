import type { FastifyInstance } from 'fastify'
import { z } from 'zod'

const NOT_ACTIVATED = 'This PC is not activated with MARS. Contact MARS support.'

const Body = z.object({
  key: z.string().transform((k) => k.trim().toUpperCase()).pipe(z.string().regex(/^MARS-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/)),
  machine: z.string().trim().min(8).max(128),
  name: z.string().trim().min(2).max(80),
  /** the shop's phone: 10 digits, or empty when the shop has none (then contactNumber is left as it is) */
  phone: z.string().trim().regex(/^([6-9][0-9]{9})?$/).optional()
})

/**
 * POST /v1/shop/profile: the desktop app sends the shop name and phone after the owner saves Settings -> Shop,
 * so MongoDB (and the admin website) show what the shop typed. Same caller check as /v1/refresh: an activated key on this PC.
 * Works for online and offline-mode shops (it is the shop's own details, not its data). The next licence carries the new name.
 */
export function shopProfileRoutes() {
  return async function routes(app: FastifyInstance): Promise<void> {
    app.post('/v1/shop/profile', async (req, reply) => {
      if (!app.database) return reply.code(503).send({ error: 'The MARS server is not ready yet. Try again later.' })
      const p = Body.safeParse(req.body)
      if (!p.success) return reply.code(400).send({ error: 'Check the shop name (2 to 80 characters) and the phone (10-digit mobile).' })
      const { key, machine, name, phone } = p.data
      const db = app.database.db

      const doc = await db.collection('activation_keys').findOne({ key })
      if (!doc || doc['status'] !== 'activated' || doc['machineId'] !== machine) return reply.code(403).send({ error: NOT_ACTIVATED })
      const shopId = doc['shopId'] as string
      const shop = await db.collection('shops').findOne({ shopId })
      if (!shop) return reply.code(403).send({ error: NOT_ACTIVATED })
      if (shop['status'] === 'suspended') return reply.code(403).send({ error: 'This shop is suspended. Contact MARS support.' })

      const set: Record<string, unknown> = { name }
      if (phone) set['contactNumber'] = phone
      const changed = Object.entries(set).filter(([k, v]) => shop[k] !== v).map(([k]) => k)
      if (!changed.length) return { ok: true, changed: [] }
      const details = Object.fromEntries(changed.map((k) => [k, { from: shop[k] ?? null, to: set[k] }])) // read before the update
      await db.collection('shops').updateOne({ shopId }, { $set: { ...set, updatedAt: new Date() } })
      await db.collection('audit_log').insertOne({
        shopId, action: 'shop_profile_updated', at: new Date(), by: 'Shop app',
        details
      })
      return { ok: true, changed }
    })
  }
}

import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { ADMIN_ROLE, loadRoles, PERMISSIONS, type Permission } from '../lib/roles.js'
import { requirePermission, sessionOf } from './admin.js'

const name = z.string().trim().min(2, 'The role name needs at least 2 characters.').max(40, 'The role name is too long.')
const permissions = z.array(z.string()).max(40).transform((l) => [...new Set(l)]).refine((l) => l.every((p) => p in PERMISSIONS), 'Unknown permission.')
const Add = z.object({ name, permissions })
const Change = z.object({ name: name.optional(), permissions: permissions.optional() }).refine((b) => Object.keys(b).length > 0, 'Nothing to change.')

const slug = (n: string): string => n.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 28).replace(/_+$/, '') || 'role'

/** GET, POST /v1/admin/roles and PUT, DELETE /v1/admin/roles/:key: roles and what each may do. Only roles with the `team` permission. Admin is fixed. */
export function roleRoutes(secret: string) {
  return async function routes(app: FastifyInstance): Promise<void> {
    const guard = { preHandler: requirePermission(secret, 'team') }
    const withPeople = async () => {
      const db = app.database!.db
      const roles = await loadRoles(db)
      const members = await db.collection('admin_users').find({}).toArray()
      return roles.map((r) => ({ ...r, people: members.filter((m) => m['role'] === r.name).length }))
    }
    const audit = (by: string, action: string, details: Record<string, unknown>) => app.database!.db.collection('audit_log').insertOne({ action, at: new Date(), by, details })

    app.get('/v1/admin/roles', guard, async (_req, reply) => {
      if (!app.database) return reply.code(503).send({ error: 'The database is not connected.' })
      return { roles: await withPeople(), permissions: PERMISSIONS }
    })

    app.post('/v1/admin/roles', guard, async (req, reply) => {
      if (!app.database) return reply.code(503).send({ error: 'The database is not connected.' })
      const who = sessionOf(secret, req)!
      const p = Add.safeParse(req.body)
      if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Check the values.' })
      const db = app.database.db
      const existing = await loadRoles(db)
      if (existing.some((r) => r.name.toLowerCase() === p.data.name.toLowerCase())) return reply.code(409).send({ error: 'A role with this name already exists.' })
      const taken = new Set((await db.collection('roles').find({}).toArray()).map((d) => d['key'] as string))
      const base = slug(p.data.name)
      let key = base
      for (let n = 2; taken.has(key); n++) key = base.slice(0, 30 - String(n).length - 1) + '_' + n
      const now = new Date()
      await db.collection('roles').insertOne({ key, name: p.data.name, permissions: p.data.permissions, builtIn: false, createdAt: now, updatedAt: now })
      await audit(who.name, 'role_added', { role: p.data.name, permissions: p.data.permissions.join(', ') || 'none' })
      return reply.code(201).send({ roles: await withPeople() })
    })

    app.put<{ Params: { key: string } }>('/v1/admin/roles/:key', guard, async (req, reply) => {
      if (!app.database) return reply.code(503).send({ error: 'The database is not connected.' })
      const who = sessionOf(secret, req)!
      const p = Change.safeParse(req.body)
      if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message ?? 'Check the values.' })
      const db = app.database.db
      const all = await loadRoles(db)
      const found = all.find((r) => r.key === req.params.key)
      if (!found) return reply.code(404).send({ error: 'No such role.' })
      if (found.name === ADMIN_ROLE) return reply.code(409).send({ error: 'Admin always has full access and cannot be changed.' })
      const newName = p.data.name
      if (newName && all.some((r) => r.key !== found.key && r.name.toLowerCase() === newName.toLowerCase())) return reply.code(409).send({ error: 'A role with this name already exists.' })
      if (newName?.toLowerCase() === ADMIN_ROLE.toLowerCase()) return reply.code(409).send({ error: 'That name is kept for the Admin role.' })
      await db.collection('roles').updateOne({ key: found.key }, { $set: { ...p.data, updatedAt: new Date() } })
      // people hold the role by its name, so a rename moves them along
      if (newName && newName !== found.name) await db.collection('admin_users').updateMany({ role: found.name }, { $set: { role: newName, updatedAt: new Date() } })
      const changes = [
        newName && newName !== found.name ? `name ${found.name} → ${newName}` : '',
        p.data.permissions && p.data.permissions.slice().sort().join() !== [...found.permissions].sort().join() ? `access ${found.permissions.join(', ') || 'none'} → ${p.data.permissions.join(', ') || 'none'}` : ''
      ].filter(Boolean).join('; ')
      if (changes) await audit(who.name, 'role_changed', { role: found.name, changes })
      return { roles: await withPeople() }
    })

    app.delete<{ Params: { key: string } }>('/v1/admin/roles/:key', guard, async (req, reply) => {
      if (!app.database) return reply.code(503).send({ error: 'The database is not connected.' })
      const who = sessionOf(secret, req)!
      const db = app.database.db
      const found = (await loadRoles(db)).find((r) => r.key === req.params.key)
      if (!found) return reply.code(404).send({ error: 'No such role.' })
      if (found.name === ADMIN_ROLE) return reply.code(409).send({ error: 'The Admin role cannot be deleted.' })
      const people = await db.collection('admin_users').countDocuments({ role: found.name })
      if (people > 0) return reply.code(409).send({ error: `${people} ${people === 1 ? 'person has' : 'people have'} the ${found.name} role. Give ${people === 1 ? 'them' : 'them'} another role first.` })
      const now = new Date()
      await db.collection('roles').updateOne({ key: found.key }, { $set: { deletedAt: now, deletedBy: who.name, updatedAt: now } })
      await audit(who.name, 'role_deleted', { role: found.name })
      return { roles: await withPeople() }
    })
  }
}

export type { Permission }

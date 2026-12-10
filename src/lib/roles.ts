import type { Db } from 'mongodb'

/** What each staff role may do. The server checks these on every request; /v1/admin/me sends the list to the web app, which hides what the role cannot use. */
/** The three roles every install starts with; staff can add more, so a stored role is just its name. */
export type Role = 'Admin' | 'Support' | 'Sales'

export const PERMISSIONS = {
  dashboard: 'See the dashboard',
  shops: 'See shops',
  onboard: 'Onboard shops and send activation keys',
  'shops.suspend': 'Suspend a shop and switch it back on',
  plans: 'See plans and prices',
  'plans.edit': 'Add plans and change prices',
  payments: 'See payments',
  team: 'Manage the team',
  audit: 'See the audit log'
} as const
export type Permission = keyof typeof PERMISSIONS

const ALL = Object.keys(PERMISSIONS) as Permission[]

export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  Admin: ALL,
  Support: ['dashboard', 'shops', 'plans'],
  Sales: ['dashboard', 'shops', 'onboard', 'plans']
}

export const can = (role: string, p: Permission): boolean => (ROLE_PERMISSIONS[role as Role] ?? []).includes(p)

export interface RoleDoc { key: string; name: string; permissions: Permission[]; builtIn: boolean }

/** Admin always has every permission and cannot be edited or deleted, so someone can always manage the team. */
export const ADMIN_ROLE = 'Admin'

/** The roles written to the `roles` collection when missing. Support and Sales can be edited later; Admin is fixed. */
const DEFAULT_ROLES: RoleDoc[] = (['Admin', 'Support', 'Sales'] as const).map((n) => ({ key: n.toLowerCase(), name: n, permissions: ROLE_PERMISSIONS[n], builtIn: true }))

const clean = (p: unknown): Permission[] => (Array.isArray(p) ? p : []).filter((x): x is Permission => ALL.includes(x as Permission))

/** All roles, adding any default that is missing (never overwrites a stored role). A deleted role is only marked (`deletedAt`). */
export async function loadRoles(db: Db): Promise<RoleDoc[]> {
  const coll = db.collection('roles')
  const now = new Date()
  for (const r of DEFAULT_ROLES) await coll.updateOne({ key: r.key }, { $setOnInsert: { ...r, createdAt: now } }, { upsert: true })
  const docs = await coll.find({ deletedAt: { $exists: false } }).toArray()
  const out = docs.map((d): RoleDoc => ({ key: d['key'] as string, name: d['name'] as string, permissions: d['name'] === ADMIN_ROLE ? ALL : clean(d['permissions']), builtIn: d['builtIn'] === true }))
  return out.sort((a, b) => Number(b.builtIn) - Number(a.builtIn) || DEFAULT_ROLES.findIndex((r) => r.name === a.name) - DEFAULT_ROLES.findIndex((r) => r.name === b.name) || a.name.localeCompare(b.name))
}

/** What a role (by name) may do right now: Admin everything, a stored role its saved list, a default role not yet stored its default list. */
export async function permissionsFor(db: Db | undefined, roleName: string): Promise<Permission[]> {
  if (roleName === ADMIN_ROLE) return ALL
  const stored = await db?.collection('roles').findOne({ name: roleName, deletedAt: { $exists: false } })
  if (stored) return clean(stored['permissions'])
  return ROLE_PERMISSIONS[roleName as Role] ?? []
}

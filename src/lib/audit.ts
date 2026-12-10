/** How `audit_log` entries are shown to staff (Dashboard "Recent changes" and the Audit log page). */

/** Audit actions as staff read them. Unknown actions are shown as they are stored. */
export const ACTION_LABEL: Record<string, string> = {
  shop_onboarded: 'Shop created',
  licence_activated: 'Licence activated',
  pin_reset_email_sent: 'PIN reset email sent',
  pin_reset_completed: 'New PIN chosen',
  pin_reset_applied: 'PIN reset applied',
  plan_added: 'Plan added',
  plan_changed: 'Plan changed',
  plan_deleted: 'Plan deleted',
  shop_suspended: 'Shop suspended',
  shop_resumed: 'Shop switched on',
  password_reset_requested: 'Password reset requested',
  password_reset_completed: 'Password reset',
  password_changed: 'Password changed',
  addon_added: 'Add-on added',
  addon_changed: 'Add-on changed',
  addon_deleted: 'Add-on deleted',
  team_member_added: 'Team member added',
  team_member_changed: 'Team member changed',
  role_added: 'Role added',
  role_changed: 'Role changed',
  role_deleted: 'Role deleted',
  invoice_created: 'Invoice raised',
  invoice_paid: 'Payment received',
  invoice_cancelled: 'Invoice cancelled',
  key_emailed: 'Activation key emailed',
  key_issued: 'New activation key',
  shop_profile_updated: 'Shop profile updated',
  cloud_backup: 'Cloud backup',
  cloud_backup_photos: 'Cloud backup photos'
}

export const actionLabel = (action: string): string => ACTION_LABEL[action] ?? action

/** Action keys whose stored key or shown label contains `text` (for searching). */
export const actionsMatching = (text: string): string[] => {
  const t = text.toLowerCase()
  return Object.entries(ACTION_LABEL).filter(([k, l]) => k.includes(t) || l.toLowerCase().includes(t)).map(([k]) => k)
}

/** Names of the fields the shop app can change (shown before "from → to"). */
const FIELD_LABEL: Record<string, string> = { name: 'Shop name', contactNumber: 'Phone' }

const scalar = (v: unknown): string => (v == null || v === '' ? '(empty)' : typeof v === 'object' ? JSON.stringify(v) : String(v))

/** A nested value as text: { from, to } reads "from → to"; any other object reads "key: value, key: value" (never "[object Object]"). */
const nestedText = (o: Record<string, unknown>): string =>
  'from' in o || 'to' in o ? `${scalar(o['from'])} → ${scalar(o['to'])}` : Object.entries(o).map(([k, x]) => `${k}: ${scalar(x)}`).join(', ')

const detailText = (d: unknown): string =>
  d && typeof d === 'object'
    ? Object.entries(d as Record<string, unknown>).filter(([k, v]) => k !== 'shop' && v !== false && v != null).map(([k, v]) =>
        v === true ? k : v instanceof Date ? v.toISOString() : typeof v === 'object' ? `${FIELD_LABEL[k] ?? k}: ${nestedText(v as Record<string, unknown>)}` : String(v)).join(' · ')
    : ''

export interface AuditRow { id: string; at: string; by: string; action: string; shop: string | null; details: string }

/** One stored entry as a table row. Entries written by the app (no `by`) show "Shop". */
export function auditRow(a: Record<string, any>, shopName: (shopId: string) => string | undefined): AuditRow {
  return {
    id: String(a['_id']),
    at: (a['at'] as Date).toISOString(),
    by: (a['by'] as string | undefined) ?? (a['action'] === 'shop_onboarded' ? 'Staff' : 'Shop'),
    action: actionLabel(String(a['action'])),
    shop: a['shopId'] ? shopName(a['shopId']) ?? null : null,
    details: detailText(a['details'])
  }
}

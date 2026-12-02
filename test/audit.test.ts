import { describe, expect, it } from 'vitest'
import { actionLabel, auditRow } from '../src/lib/audit.js'

const row = (details: unknown, action = 'x') => auditRow({ _id: '1', at: new Date('2026-12-01T10:00:00Z'), action, shopId: 's1', details }, () => 'Nikkk store').details

describe('audit details as text', () => {
  it('reads what the shop app changed as "from → to", never [object Object]', () => {
    expect(row({ name: { from: 'Nikkk store', to: 'Nikkk Store' } })).toBe('Shop name: Nikkk store → Nikkk Store')
    expect(row({ name: { from: 'A', to: 'B' }, contactNumber: { from: null, to: '9876543210' } })).toBe('Shop name: A → B · Phone: (empty) → 9876543210')
  })

  it('writes any other nested value as key: value, and keeps plain values as they were', () => {
    expect(row({ box: { a: 1, b: null, c: { d: 2 } } })).toBe('box: a: 1, b: (empty), c: {"d":2}')
    expect(row({ no: 'MT/26-27/0001', amount: 7999 })).toBe('MT/26-27/0001 · 7999')
    expect(row({ resend: true, skipped: false, shop: 'hidden', gone: null })).toBe('resend')
    expect(row(undefined)).toBe('')
  })

  it('has readable names for the shop app and cloud backup actions', () => {
    expect(actionLabel('shop_profile_updated')).toBe('Shop profile updated')
    expect(actionLabel('cloud_backup')).toBe('Cloud backup')
  })
})

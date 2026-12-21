import { describe, expect, it } from 'vitest';
import {
  getVisibleTabsForRole,
  MOBILE_TAB_LABELS,
  resolveActiveTabForRole,
} from '../../src/navigation/index.js';

describe('Role-aware tab navigation', () => {
  it('returns 3 read-only tabs for member role (no record tab)', () => {
    expect(getVisibleTabsForRole('member')).toEqual(['balances', 'ledger', 'maintenance']);
  });

  it('includes the record tab for treasurer and admin roles', () => {
    expect(getVisibleTabsForRole('treasurer')).toEqual([
      'balances',
      'record',
      'ledger',
      'maintenance',
    ]);
    expect(getVisibleTabsForRole('admin')).toEqual([
      'balances',
      'record',
      'ledger',
      'maintenance',
    ]);
  });

  it('drops the record tab immediately when role changes from treasurer to member', () => {
    expect(resolveActiveTabForRole('record', 'treasurer')).toBe('record');
    expect(resolveActiveTabForRole('record', 'admin')).toBe('record');
    expect(resolveActiveTabForRole('record', 'member')).toBe('balances');
    expect(resolveActiveTabForRole('ledger', 'member')).toBe('ledger');
    expect(resolveActiveTabForRole('maintenance', 'member')).toBe('maintenance');
  });

  it('defines clear human-readable labels for all tabs', () => {
    expect(MOBILE_TAB_LABELS.balances).toBe('Balances');
    expect(MOBILE_TAB_LABELS.record).toBe('Record');
    expect(MOBILE_TAB_LABELS.ledger).toBe('Ledger');
    expect(MOBILE_TAB_LABELS.maintenance).toBe('Flats');
  });
});

import type { AppSettingsRow, CategoryRow, FlatOpenDueDto, FlatRow } from '@repo/shared';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { CachedUserProfile } from '../../src/contracts/index.js';
import {
  applyTransactionTypeChange,
  createInitialTransactionFormState,
  MaintenanceAllocationEditor,
  toggleSelectedBillingMonth,
  TransactionEditorForm,
  TreasurerManualEntryScreen,
} from '../../src/transactions/index.js';
import type {
  SupabaseTransactionClient,
  TransactionRepository,
} from '../../src/transactions/transaction-repository.js';

const FLAT_101_ID = '11111111-1111-4111-8111-111111111111';
const CAT_MAINT_ID = '22222222-2222-4222-8222-222222222222';
const CAT_REPAIR_ID = '33333333-3333-4333-8333-333333333333';
const CAT_INACTIVE_ID = '55555555-5555-4555-8555-555555555555';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const SAMPLE_CATEGORIES: CategoryRow[] = [
  {
    id: CAT_MAINT_ID,
    slug: 'monthly_maintenance',
    name: 'Monthly Maintenance',
    kind: 'credit',
    is_system: true,
    is_active: true,
    sort_order: 1,
  },
  {
    id: CAT_REPAIR_ID,
    slug: 'repairs',
    name: 'Repairs & Plumbing',
    kind: 'debit',
    is_system: false,
    is_active: true,
    sort_order: 2,
  },
  {
    id: CAT_INACTIVE_ID,
    slug: 'old_misc',
    name: 'Old Misc',
    kind: 'debit',
    is_system: false,
    is_active: false,
    sort_order: 3,
  },
];

const SAMPLE_FLATS: FlatRow[] = [
  {
    id: FLAT_101_ID,
    flat_number: '101',
    resident_name: 'Ramesh Sharma',
    is_vacant: false,
    fee_override_paise: null,
    sort_order: 1,
    updated_at: '2026-12-01T00:00:00.000Z',
  },
];

const SAMPLE_SETTINGS: AppSettingsRow = {
  id: 1,
  opening_cash_paise: 1000000,
  opening_bank_paise: 5000000,
  opening_balance_date: '2026-04-01',
  default_monthly_fee_paise: 250000,
  billing_start_month: '2026-04',
  high_amount_warning_paise: 2500000,
  updated_at: '2026-12-01T00:00:00.000Z',
};

const SAMPLE_OPEN_DUES: FlatOpenDueDto[] = [
  {
    flat_id: FLAT_101_ID,
    billing_month: '2026-11',
    due_paise: 250000,
    net_paid_paise: 0,
    pending_paise: 250000,
    is_vacant: false,
    is_exempt: false,
  },
  {
    flat_id: FLAT_101_ID,
    billing_month: '2026-12',
    due_paise: 250000,
    net_paid_paise: 0,
    pending_paise: 250000,
    is_vacant: false,
    is_exempt: false,
  },
];

const SAMPLE_PROFILE: CachedUserProfile = {
  user_id: USER_ID,
  email: 'treasurer@example.com',
  full_name: 'Suresh Nair',
  role: 'treasurer',
  flat_id: FLAT_101_ID,
  cached_at_iso: '2026-12-20T00:00:00.000Z',
};

describe('TransactionEditorForm state transitions', () => {
  it('supports prefilled initialValues for MOB-07 1-Tap Collect and Sprint 11 AI Preview', () => {
    const state = createInitialTransactionFormState('2026-12-20', {
      type: 'credit',
      paymentMode: 'upi_bank',
      amountInput: '2500',
      categoryId: CAT_MAINT_ID,
      flatId: FLAT_101_ID,
      selectedMonths: ['2026-12'],
      description: 'Flat 101 Dec maintenance',
    });

    expect(state.type).toBe('credit');
    expect(state.paymentMode).toBe('upi_bank');
    expect(state.amountInput).toBe('2500');
    expect(state.categoryId).toBe(CAT_MAINT_ID);
    expect(state.flatId).toBe(FLAT_101_ID);
    expect(state.selectedMonths).toEqual(['2026-12']);
    expect(state.transactionDate).toBe('2026-12-20');
  });

  it('clears category, flat, and selectedMonths when switching to Transfer mode', () => {
    const initial = createInitialTransactionFormState('2026-12-20', {
      type: 'credit',
      categoryId: CAT_MAINT_ID,
      flatId: FLAT_101_ID,
      selectedMonths: ['2026-12'],
    });

    const transferred = applyTransactionTypeChange(initial, 'transfer', SAMPLE_CATEGORIES);
    expect(transferred.type).toBe('transfer');
    expect(transferred.categoryId).toBeNull();
    expect(transferred.flatId).toBeNull();
    expect(transferred.selectedMonths).toEqual([]);
  });

  it('clears incompatible category when switching between credit and debit', () => {
    const initial = createInitialTransactionFormState('2026-12-20', {
      type: 'credit',
      categoryId: CAT_MAINT_ID,
      flatId: FLAT_101_ID,
      selectedMonths: ['2026-12'],
    });

    const switchedToDebit = applyTransactionTypeChange(initial, 'debit', SAMPLE_CATEGORIES);
    expect(switchedToDebit.type).toBe('debit');
    expect(switchedToDebit.categoryId).toBeNull();
    expect(switchedToDebit.flatId).toBeNull();
    expect(switchedToDebit.selectedMonths).toEqual([]);
  });

  it('toggles explicit billing months in chronological order', () => {
    const addedDec = toggleSelectedBillingMonth([], '2026-12');
    expect(addedDec).toEqual(['2026-12']);

    const addedNov = toggleSelectedBillingMonth(addedDec, '2026-11');
    expect(addedNov).toEqual(['2026-11', '2026-12']);

    const removedNov = toggleSelectedBillingMonth(addedNov, '2026-11');
    expect(removedNov).toEqual(['2026-12']);
  });
});

describe('MOB-06 UI component contracts & exports', () => {
  it('constructs MaintenanceAllocationEditor, TransactionEditorForm, and TreasurerManualEntryScreen elements with typed props', () => {
    const allocEl = React.createElement(MaintenanceAllocationEditor, {
      flatNumber: '101',
      amountPaise: 250000,
      openDues: SAMPLE_OPEN_DUES,
      currentIstMonth: '2026-12',
      selectedMonths: ['2026-12'],
      onSelectedMonthsChange: vi.fn(),
      testID: 'alloc-editor',
    });
    expect(allocEl.props.flatNumber).toBe('101');
    expect(allocEl.props.selectedMonths).toEqual(['2026-12']);

    const receiptSlot = vi.fn(() => React.createElement('View', { testID: 'mob08-receipt-slot' }));
    const formEl = React.createElement(TransactionEditorForm, {
      role: 'treasurer',
      todayIst: '2026-12-20',
      categories: SAMPLE_CATEGORIES,
      flats: SAMPLE_FLATS,
      appSettings: SAMPLE_SETTINGS,
      isOnline: true,
      initialValues: {
        type: 'debit',
        categoryId: CAT_INACTIVE_ID,
      },
      onSubmit: vi.fn(async () => {}),
      renderReceiptSection: receiptSlot,
      testID: 'tx-editor-form',
    });
    expect(formEl.props.renderReceiptSection).toBe(receiptSlot);
    expect(formEl.props.initialValues?.categoryId).toBe(CAT_INACTIVE_ID);

    const mockRepo = {} as unknown as TransactionRepository;
    const onSaved = vi.fn();
    const screenEl = React.createElement(TreasurerManualEntryScreen, {
      repository: mockRepo,
      profile: SAMPLE_PROFILE,
      isOnline: true,
      todayIst: '2026-12-20',
      renderReceiptSection: receiptSlot,
      onTransactionSaved: onSaved,
      testID: 'manual-entry-screen',
    });
    expect(screenEl.props.onTransactionSaved).toBe(onSaved);
    expect(screenEl.props.renderReceiptSection).toBe(receiptSlot);
    expect(typeof ({} as SupabaseTransactionClient)).toBe('object');
  });
});

import { STORAGE_OBJECT_NOT_FOUND } from '@repo/shared';
import { describe, expect, it } from 'vitest';
import {
  type AdminLedgerSettings,
  buildCreateTransactionPayload,
  filterSelectableManualCategories,
  getClosedMonthWarning,
  parseAttachReceiptError,
  parseCreateTransactionError,
  parseFlatOpenDues,
  parseManualAmountInr,
} from '@/lib/admin/manual-entry';
import {
  buildReceiptStoragePath,
  formatBytesLabel,
  isStorageObjectNotFoundError,
  isValidReceiptStoragePathForUser,
  validateReceiptMimeType,
} from '@/lib/admin/receipt-upload';
import type { LedgerCategoryOption } from '@/lib/member/ledger';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const FILE_UUID = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE';
const FLAT_ID = '22222222-2222-4222-8222-222222222222';

const SAMPLE_SETTINGS: AdminLedgerSettings = {
  opening_balance_date: '2026-04-01',
  billing_start_month: '2026-04',
  high_amount_warning_paise: 2_500_000, // ₹25,000
};

const SAMPLE_CATEGORIES: LedgerCategoryOption[] = [
  {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    slug: 'monthly_maintenance',
    name: 'Monthly Maintenance',
    kind: 'credit',
    is_active: true,
  },
  {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
    slug: 'other_income',
    name: 'Other Income',
    kind: 'credit',
    is_active: true,
  },
  {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
    slug: 'retired_credit',
    name: 'Retired Credit',
    kind: 'credit',
    is_active: false,
  },
  {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
    slug: 'water_tanker',
    name: 'Water Tanker',
    kind: 'debit',
    is_active: true,
  },
  {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
    slug: 'maintenance_refund',
    name: 'Maintenance Refund',
    kind: 'debit',
    is_active: true,
  },
  {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3',
    slug: 'retired_debit',
    name: 'Retired Debit',
    kind: 'debit',
    is_active: false,
  },
];

describe('receipt-upload helpers', () => {
  it('validates allowed receipt MIME types and rejects unsupported types', () => {
    expect(validateReceiptMimeType('image/jpeg')).toEqual({
      ok: true,
      contentType: 'image/jpeg',
      ext: 'jpg',
    });
    expect(validateReceiptMimeType('IMAGE/PNG')).toEqual({
      ok: true,
      contentType: 'image/png',
      ext: 'png',
    });
    expect(validateReceiptMimeType('image/webp')).toEqual({
      ok: true,
      contentType: 'image/webp',
      ext: 'webp',
    });

    const pdfCheck = validateReceiptMimeType('application/pdf');
    expect(pdfCheck.ok).toBe(false);
    const svgCheck = validateReceiptMimeType('image/svg+xml');
    expect(svgCheck.ok).toBe(false);
  });

  it('builds strictly lowercase bucket-relative storage paths and validates actor ownership', () => {
    const path = buildReceiptStoragePath(USER_ID.toUpperCase(), FILE_UUID, 'jpg');
    expect(path).toBe(`${USER_ID}/${FILE_UUID.toLowerCase()}.jpg`);
    expect(isValidReceiptStoragePathForUser(path, USER_ID)).toBe(true);
    expect(isValidReceiptStoragePathForUser(path, '99999999-9999-4999-8999-999999999999')).toBe(
      false,
    );
    expect(isValidReceiptStoragePathForUser(`${USER_ID}/../evil.jpg`, USER_ID)).toBe(false);
    expect(() => buildReceiptStoragePath('not-a-uuid', FILE_UUID, 'jpg')).toThrow();
    expect(() => buildReceiptStoragePath(USER_ID, 'not-a-uuid', 'jpg')).toThrow();
  });

  it('detects STORAGE_OBJECT_NOT_FOUND errors and formats byte sizes', () => {
    expect(
      isStorageObjectNotFoundError({
        code: 'P0002',
        message: `${STORAGE_OBJECT_NOT_FOUND}: receipt object does not exist`,
      }),
    ).toBe(true);
    expect(isStorageObjectNotFoundError({ code: '22023', message: 'Invalid amount' })).toBe(false);
    expect(formatBytesLabel(800)).toBe('800 B');
    expect(formatBytesLabel(256_000)).toBe('250 KB');
    expect(formatBytesLabel(1_048_576)).toBe('1.00 MB');
  });
});

describe('manual-entry helpers', () => {
  it('filters selectable manual categories by kind, active status, and excludes maintenance_refund', () => {
    const creditCats = filterSelectableManualCategories(SAMPLE_CATEGORIES, 'credit');
    expect(creditCats.map((c) => c.slug)).toEqual(['monthly_maintenance', 'other_income']);

    const debitCats = filterSelectableManualCategories(SAMPLE_CATEGORIES, 'debit');
    expect(debitCats.map((c) => c.slug)).toEqual(['water_tanker']);
  });

  it('detects closed-month backdated dates strictly prior to currentIstMonth', () => {
    const warning = getClosedMonthWarning('2026-11-15', '2026-12');
    expect(warning).not.toBeNull();
    expect(warning?.monthYm).toBe('2026-11');
    expect(warning?.monthLabel).toBe('Nov 2026');
    expect(warning?.message).toMatch(/Affects prior month Nov 2026/i);

    expect(getClosedMonthWarning('2026-12-01', '2026-12')).toBeNull();
    expect(getClosedMonthWarning('2027-01-01', '2026-12')).toBeNull();
    expect(getClosedMonthWarning('invalid-date', '2026-12')).toBeNull();
  });

  it('parses decimal INR strings to exact integer paise without floating-point drift', () => {
    expect(parseManualAmountInr('1250.50')).toEqual({ ok: true, amountPaise: 125_050 });
    expect(parseManualAmountInr('19.99')).toEqual({ ok: true, amountPaise: 1_999 });
    expect(parseManualAmountInr('0')).toMatchObject({ ok: false });
    expect(parseManualAmountInr('100.123')).toMatchObject({ ok: false });
    expect(parseManualAmountInr('-50')).toMatchObject({ ok: false });
    expect(parseManualAmountInr('10000001')).toMatchObject({ ok: false });
  });

  it('builds a valid transfer payload with null payment_mode and category_id', () => {
    const result = buildCreateTransactionPayload({
      draft: {
        type: 'transfer',
        transfer_direction: 'cash_to_bank',
        payment_mode: 'cash',
        category_id: SAMPLE_CATEGORIES[0]!.id,
        amount_inr: '30000',
        description: '  Cash deposited to HDFC  ',
        transaction_date: '2026-12-08',
      },
      categories: SAMPLE_CATEGORIES,
      settings: SAMPLE_SETTINGS,
      todayIst: '2026-12-08',
      receiptStoragePath: null,
      allocations: [],
      allocationError: null,
      isLoadingAllocations: false,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.fields).toEqual({
        type: 'transfer',
        transfer_direction: 'cash_to_bank',
        payment_mode: null,
        amount_paise: 3_000_000,
        category_id: null,
        description: 'Cash deposited to HDFC',
        transaction_date: '2026-12-08',
        receipt_storage_path: null,
      });
      expect(result.allocations).toEqual([]);
      expect(result.isHighAmount).toBe(true);
    }
  });

  it('requires matching allocations for monthly_maintenance credit entries', () => {
    const missingAlloc = buildCreateTransactionPayload({
      draft: {
        type: 'credit',
        transfer_direction: 'cash_to_bank',
        payment_mode: 'upi_bank',
        category_id: SAMPLE_CATEGORIES[0]!.id,
        amount_inr: '4000',
        description: 'Flat 101 maintenance',
        transaction_date: '2026-11-20',
      },
      categories: SAMPLE_CATEGORIES,
      settings: SAMPLE_SETTINGS,
      todayIst: '2026-12-08',
      receiptStoragePath: null,
      allocations: [],
      allocationError: null,
      isLoadingAllocations: false,
    });
    expect(missingAlloc.ok).toBe(false);
    if (!missingAlloc.ok) {
      expect(missingAlloc.fieldErrors.allocations).toBeDefined();
    }

    const validAlloc = buildCreateTransactionPayload({
      draft: {
        type: 'credit',
        transfer_direction: 'cash_to_bank',
        payment_mode: 'upi_bank',
        category_id: SAMPLE_CATEGORIES[0]!.id,
        amount_inr: '4000',
        description: 'Flat 101 maintenance',
        transaction_date: '2026-11-20',
      },
      categories: SAMPLE_CATEGORIES,
      settings: SAMPLE_SETTINGS,
      todayIst: '2026-12-08',
      receiptStoragePath: `${USER_ID}/${FILE_UUID.toLowerCase()}.jpg`,
      allocations: [
        { flat_id: FLAT_ID, billing_month: '2026-10', amount_paise: 200_000 },
        { flat_id: FLAT_ID, billing_month: '2026-11', amount_paise: 200_000 },
      ],
      allocationError: null,
      isLoadingAllocations: false,
    });
    expect(validAlloc.ok).toBe(true);
    if (validAlloc.ok) {
      expect(validAlloc.allocations).toHaveLength(2);
      expect(validAlloc.isHighAmount).toBe(false);
      expect(validAlloc.fields.receipt_storage_path).toBe(
        `${USER_ID}/${FILE_UUID.toLowerCase()}.jpg`,
      );
    }
  });

  it('rejects transaction dates outside [opening_balance_date, todayIst]', () => {
    const tooEarly = buildCreateTransactionPayload({
      draft: {
        type: 'debit',
        transfer_direction: 'cash_to_bank',
        payment_mode: 'cash',
        category_id: SAMPLE_CATEGORIES[3]!.id,
        amount_inr: '1200',
        description: 'Old tanker',
        transaction_date: '2026-03-31',
      },
      categories: SAMPLE_CATEGORIES,
      settings: SAMPLE_SETTINGS,
      todayIst: '2026-12-08',
      receiptStoragePath: null,
      allocations: [],
      allocationError: null,
      isLoadingAllocations: false,
    });
    expect(tooEarly.ok).toBe(false);
    if (!tooEarly.ok) {
      expect(tooEarly.fieldErrors.transaction_date).toMatch(/opening balance date/i);
    }

    const futureDate = buildCreateTransactionPayload({
      draft: {
        type: 'debit',
        transfer_direction: 'cash_to_bank',
        payment_mode: 'cash',
        category_id: SAMPLE_CATEGORIES[3]!.id,
        amount_inr: '1200',
        description: 'Future tanker',
        transaction_date: '2026-12-09',
      },
      categories: SAMPLE_CATEGORIES,
      settings: SAMPLE_SETTINGS,
      todayIst: '2026-12-08',
      receiptStoragePath: null,
      allocations: [],
      allocationError: null,
      isLoadingAllocations: false,
    });
    expect(futureDate.ok).toBe(false);
    if (!futureDate.ok) {
      expect(futureDate.fieldErrors.transaction_date).toMatch(/future/i);
    }
  });

  it('parses get_flat_open_dues payloads and RPC errors accurately', () => {
    const dues = parseFlatOpenDues([
      {
        flat_id: FLAT_ID,
        billing_month: '2026-11',
        due_paise: 200_000,
        net_paid_paise: 50_000,
        pending_paise: 150_000,
        is_vacant: false,
        is_exempt: false,
      },
    ]);
    expect(dues).toHaveLength(1);
    expect(dues[0]?.pending_paise).toBe(150_000);

    expect(
      parseCreateTransactionError({
        code: 'P0002',
        message: `${STORAGE_OBJECT_NOT_FOUND}: missing`,
      }).isStorageObjectNotFound,
    ).toBe(true);

    expect(
      parseAttachReceiptError({
        code: '40001',
        message: 'Version mismatch for transaction',
      }),
    ).toMatchObject({
      isVersionConflict: true,
      isStorageObjectNotFound: false,
    });

    expect(
      parseAttachReceiptError({
        code: 'P0002',
        message: `${STORAGE_OBJECT_NOT_FOUND}: missing`,
      }),
    ).toMatchObject({
      isVersionConflict: false,
      isStorageObjectNotFound: true,
    });
  });
});

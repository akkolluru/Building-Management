import { describe, expect, it } from 'vitest';
import {
  AdminUpdateFlatPatchSchema,
  AdminUpdateSettingsPatchSchema,
  AppVersionResponseSchema,
  CreateTransactionInputSchema,
  IsoDateSchema,
  LedgerCursorSchema,
  LedgerFilterSchema,
  MaintenanceAllocationSchema,
  NonZeroAllocationPaiseSchema,
  ParsedEntrySchema,
  ParseEntryRequestSchema,
  ParseEntryResponseSchema,
  PinnedApkUrlSchema,
  ReceiptStoragePathSchema,
  SafePaiseAmountSchema,
  Sha256HexSchema,
  SubmitAccessRequestSchema,
  UuidSchema,
  VoiceStoragePathSchema,
  YearMonthSchema,
} from '../src/schemas.js';

const UID_1 = '11111111-1111-4111-8111-111111111111';
const UID_2 = '22222222-2222-4222-8222-222222222222';
const UID_3 = '33333333-3333-4333-8333-333333333333';
const VALID_SHA256 = 'a'.repeat(64);
const VALID_APK_URL =
  'https://github.com/akkolluru/Building-Management/releases/download/v1.0.0/treasurer-v1.0.0.apk';

describe('primitive and path schemas', () => {
  it('validates UUID, ISO date, and YYYY-MM schemas', () => {
    expect(UuidSchema.safeParse(UID_1).success).toBe(true);
    expect(UuidSchema.safeParse('not-a-uuid').success).toBe(false);

    expect(IsoDateSchema.safeParse('2024-02-29').success).toBe(true);
    expect(IsoDateSchema.safeParse('2026-02-29').success).toBe(false);
    expect(IsoDateSchema.safeParse('2026-04-31').success).toBe(false);

    expect(YearMonthSchema.safeParse('2026-12').success).toBe(true);
    expect(YearMonthSchema.safeParse('2026-13').success).toBe(false);
  });

  it('validates integer paise bounds and rejects floats', () => {
    expect(SafePaiseAmountSchema.safeParse(1).success).toBe(true);
    expect(SafePaiseAmountSchema.safeParse(1_000_000_000).success).toBe(true);
    expect(SafePaiseAmountSchema.safeParse(0).success).toBe(false);
    expect(SafePaiseAmountSchema.safeParse(19.99).success).toBe(false);
    expect(SafePaiseAmountSchema.safeParse(1_000_000_001).success).toBe(false);

    expect(NonZeroAllocationPaiseSchema.safeParse(-250_000).success).toBe(true);
    expect(NonZeroAllocationPaiseSchema.safeParse(250_000).success).toBe(true);
    expect(NonZeroAllocationPaiseSchema.safeParse(0).success).toBe(false);
    expect(NonZeroAllocationPaiseSchema.safeParse(1.5).success).toBe(false);
  });

  it('rejects path traversal and malformed storage object paths', () => {
    expect(VoiceStoragePathSchema.safeParse(`${UID_1}/${UID_2}.m4a`).success).toBe(true);
    expect(VoiceStoragePathSchema.safeParse(`../${UID_1}/${UID_2}.m4a`).success).toBe(false);
    expect(VoiceStoragePathSchema.safeParse(`${UID_1}/../${UID_2}.m4a`).success).toBe(false);
    expect(VoiceStoragePathSchema.safeParse(`${UID_1}/${UID_2}.mp3`).success).toBe(false);
    expect(VoiceStoragePathSchema.safeParse(`/${UID_1}/${UID_2}.m4a`).success).toBe(false);

    expect(ReceiptStoragePathSchema.safeParse(`${UID_1}/${UID_2}.jpg`).success).toBe(true);
    expect(ReceiptStoragePathSchema.safeParse(`${UID_1}/${UID_2}.jpeg`).success).toBe(true);
    expect(ReceiptStoragePathSchema.safeParse(`${UID_1}/${UID_2}.png`).success).toBe(true);
    expect(ReceiptStoragePathSchema.safeParse(`${UID_1}/${UID_2}.webp`).success).toBe(true);
    expect(ReceiptStoragePathSchema.safeParse(`${UID_1}/${UID_2}.gif`).success).toBe(false);
    expect(ReceiptStoragePathSchema.safeParse(`../${UID_1}/${UID_2}.jpg`).success).toBe(false);
  });

  it('validates pinned GitHub Releases APK URL and 64-hex SHA-256', () => {
    expect(PinnedApkUrlSchema.safeParse(VALID_APK_URL).success).toBe(true);
    expect(
      PinnedApkUrlSchema.safeParse(
        'http://github.com/akkolluru/Building-Management/releases/download/v1.0.0/app.apk',
      ).success,
    ).toBe(false);
    expect(
      PinnedApkUrlSchema.safeParse('https://github.com/evil/repo/releases/download/v1.0.0/app.apk')
        .success,
    ).toBe(false);
    expect(
      PinnedApkUrlSchema.safeParse(
        'https://github.com/akkolluru/Building-Management/releases/download/v1.0.0/app.zip',
      ).success,
    ).toBe(false);
    expect(
      PinnedApkUrlSchema.safeParse(
        'https://github.com/akkolluru/Building-Management/releases/download/../evil.apk',
      ).success,
    ).toBe(false);
    expect(
      PinnedApkUrlSchema.safeParse(
        'https://github.com/akkolluru/Building-Management/releases/download/user@evil.apk',
      ).success,
    ).toBe(false);

    expect(Sha256HexSchema.safeParse(VALID_SHA256).success).toBe(true);
    expect(Sha256HexSchema.safeParse('A'.repeat(64)).success).toBe(false);
    expect(Sha256HexSchema.safeParse('a'.repeat(63)).success).toBe(false);
  });
});

describe('AI parse schemas', () => {
  const validEntry = {
    entry_index: 0,
    type: 'debit' as const,
    transfer_direction: null,
    amount_inr: '12000',
    payment_mode: 'cash' as const,
    category_slug: 'water_tanker',
    description: 'Water tanker payment',
    transaction_date: '2026-12-05',
    flat_number: null,
    maintenance_months: [],
    confidence: 0.92,
    ambiguity_notes: null,
  };

  it('allows nullable uncertain fields in ParsedEntrySchema and rejects invalid amount_inr', () => {
    expect(
      ParsedEntrySchema.safeParse({
        ...validEntry,
        type: null,
        amount_inr: null,
        payment_mode: null,
        category_slug: null,
        description: null,
        transaction_date: null,
        confidence: 0.4,
        ambiguity_notes: 'Unclear mode',
      }).success,
    ).toBe(true);

    expect(ParsedEntrySchema.safeParse({ ...validEntry, amount_inr: '12.345' }).success).toBe(
      false,
    );
    expect(ParsedEntrySchema.safeParse({ ...validEntry, amount_inr: '1e5' }).success).toBe(false);
    expect(ParsedEntrySchema.safeParse({ ...validEntry, confidence: 1.1 }).success).toBe(false);
  });

  it('enforces voice vs text rules in ParseEntryRequestSchema', () => {
    expect(
      ParseEntryRequestSchema.safeParse({
        client_request_id: UID_1,
        input_mode: 'voice',
        audio_storage_path: `${UID_2}/${UID_3}.m4a`,
        reference_date_ist: '2026-12-06',
      }).success,
    ).toBe(true);

    expect(
      ParseEntryRequestSchema.safeParse({
        client_request_id: UID_1,
        input_mode: 'text',
        raw_text_input: 'Paid 12000 cash for water tanker',
        reference_date_ist: '2026-12-06',
      }).success,
    ).toBe(true);

    expect(
      ParseEntryRequestSchema.safeParse({
        client_request_id: UID_1,
        input_mode: 'voice',
        reference_date_ist: '2026-12-06',
      }).success,
    ).toBe(false);

    expect(
      ParseEntryRequestSchema.safeParse({
        client_request_id: UID_1,
        input_mode: 'voice',
        audio_storage_path: `${UID_2}/${UID_3}.m4a`,
        raw_text_input: 'should not be here',
        reference_date_ist: '2026-12-06',
      }).success,
    ).toBe(false);

    expect(
      ParseEntryRequestSchema.safeParse({
        client_request_id: UID_1,
        input_mode: 'text',
        reference_date_ist: '2026-12-06',
      }).success,
    ).toBe(false);

    expect(
      ParseEntryRequestSchema.safeParse({
        client_request_id: UID_1,
        input_mode: 'text',
        raw_text_input: 'hello',
        audio_storage_path: `${UID_2}/${UID_3}.m4a`,
        reference_date_ist: '2026-12-06',
      }).success,
    ).toBe(false);

    expect(
      ParseEntryRequestSchema.safeParse({
        client_request_id: UID_1,
        input_mode: 'text',
        raw_text_input: 'x'.repeat(1001),
        reference_date_ist: '2026-12-06',
      }).success,
    ).toBe(false);
  });

  it('enforces 1..10 entries in ParseEntryResponseSchema', () => {
    const baseResponse = {
      ai_parse_log_id: UID_1,
      transcript: 'Paid 12000 cash for water tanker',
      parse_warnings: [],
      confirmed_entry_indices: [],
      skipped_entry_indices: [],
    };

    expect(ParseEntryResponseSchema.safeParse({ ...baseResponse, entries: [] }).success).toBe(
      false,
    );
    expect(
      ParseEntryResponseSchema.safeParse({ ...baseResponse, entries: [validEntry] }).success,
    ).toBe(true);
    expect(
      ParseEntryResponseSchema.safeParse({
        ...baseResponse,
        entries: Array.from({ length: 11 }, (_, idx) => ({ ...validEntry, entry_index: idx % 10 })),
      }).success,
    ).toBe(false);
  });
});

describe('transaction, filter, and config schemas', () => {
  it('validates transfer vs credit/debit invariants in CreateTransactionInputSchema', () => {
    expect(
      CreateTransactionInputSchema.safeParse({
        client_request_id: UID_1,
        type: 'transfer',
        transfer_direction: 'cash_to_bank',
        payment_mode: null,
        amount_paise: 500_000,
        category_id: null,
        description: 'Deposited cash into bank',
        transaction_date: '2026-12-05',
        allocations: [],
      }).success,
    ).toBe(true);

    // Transfer with non-null category_id, non-null payment_mode, null direction, or allocations fails
    expect(
      CreateTransactionInputSchema.safeParse({
        client_request_id: UID_1,
        type: 'transfer',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: 500_000,
        category_id: UID_2,
        description: 'Invalid transfer',
        transaction_date: '2026-12-05',
        allocations: [{ flat_id: UID_3, billing_month: '2026-12', amount_paise: 500_000 }],
      }).success,
    ).toBe(false);

    // Valid credit with allocations
    expect(
      CreateTransactionInputSchema.safeParse({
        client_request_id: UID_1,
        type: 'credit',
        transfer_direction: null,
        payment_mode: 'upi_bank',
        amount_paise: 500_000,
        category_id: UID_2,
        description: 'Flat 101 maintenance Nov & Dec',
        transaction_date: '2026-12-05',
        receipt_storage_path: `${UID_1}/${UID_2}.jpg`,
        allocations: [
          { flat_id: UID_3, billing_month: '2026-11', amount_paise: 250_000 },
          { flat_id: UID_3, billing_month: '2026-12', amount_paise: 250_000 },
        ],
        ai_parse_log_id: UID_1,
        ai_parse_entry_index: 0,
      }).success,
    ).toBe(true);

    // Valid debit without allocations
    expect(
      CreateTransactionInputSchema.safeParse({
        client_request_id: UID_1,
        type: 'debit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: 1_200_000,
        category_id: UID_2,
        description: 'Water tanker payment',
        transaction_date: '2026-12-05',
        allocations: [],
      }).success,
    ).toBe(true);

    // Debit cannot carry positive allocations; multi-flat, duplicate months, or sum mismatch fail
    expect(
      CreateTransactionInputSchema.safeParse({
        client_request_id: UID_1,
        type: 'debit',
        transfer_direction: 'cash_to_bank',
        payment_mode: null,
        amount_paise: 500_000,
        category_id: null,
        description: 'Bad debit',
        transaction_date: '2026-12-05',
        allocations: [
          { flat_id: UID_1, billing_month: '2026-12', amount_paise: 200_000 },
          { flat_id: UID_2, billing_month: '2026-12', amount_paise: 200_000 },
        ],
        ai_parse_log_id: UID_1,
      }).success,
    ).toBe(false);

    expect(
      CreateTransactionInputSchema.safeParse({
        client_request_id: UID_1,
        type: 'credit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: 500_000,
        category_id: UID_2,
        description: 'Duplicate months',
        transaction_date: '2026-12-05',
        allocations: [
          { flat_id: UID_3, billing_month: '2026-12', amount_paise: 250_000 },
          { flat_id: UID_3, billing_month: '2026-12', amount_paise: 250_000 },
        ],
      }).success,
    ).toBe(false);
  });

  it('validates filter, cursor, allocation, release, access request, and patch schemas', () => {
    expect(
      MaintenanceAllocationSchema.safeParse({
        flat_id: UID_1,
        billing_month: '2026-12',
        amount_paise: -100_000,
      }).success,
    ).toBe(true);

    expect(
      LedgerCursorSchema.safeParse({
        transaction_date: '2026-12-05',
        created_at: '2026-12-05T10:00:00Z',
        id: UID_1,
      }).success,
    ).toBe(true);

    expect(
      LedgerFilterSchema.safeParse({ date_from: '2026-12-01', date_to: '2026-12-31' }).success,
    ).toBe(true);
    expect(
      LedgerFilterSchema.safeParse({ date_from: '2026-12-31', date_to: '2026-12-01' }).success,
    ).toBe(false);

    expect(
      AppVersionResponseSchema.safeParse({
        latest_apk_version_code: 1,
        latest_apk_version_name: '1.0.0',
        latest_apk_url: VALID_APK_URL,
        latest_apk_sha256: VALID_SHA256,
        release_notes: 'Initial release',
      }).success,
    ).toBe(true);

    expect(
      SubmitAccessRequestSchema.safeParse({
        requested_name: 'Ramesh Rao',
        requested_flat_number: '201',
      }).success,
    ).toBe(true);

    expect(
      AdminUpdateSettingsPatchSchema.safeParse({
        default_monthly_fee_paise: 250_000,
      }).success,
    ).toBe(true);

    expect(
      AdminUpdateFlatPatchSchema.safeParse({
        fee_override_paise: null,
        is_vacant: true,
      }).success,
    ).toBe(true);
  });
});

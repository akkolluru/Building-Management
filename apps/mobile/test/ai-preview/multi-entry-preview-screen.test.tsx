import type { AppSettingsRow, CategoryRow, FlatRow } from '@repo/shared';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  type AiFieldValidationSummary,
  canDiscardDraft,
  getPreviewHeaderTitle,
  InMemoryAudioPlayerPort,
  MultiEntryPreviewScreen,
  shouldBlockLowConfidenceSubmit,
  type SupabaseAiPreviewRpcClient,
  type TransactionCreatorPort,
} from '../../src/ai-preview/index.js';
import {
  InMemoryFileSystemPort,
  InMemorySqliteExecutor,
  PendingDraftsRepository,
} from '../../src/storage/index.js';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DRAFT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const SAMPLE_CATEGORIES: CategoryRow[] = [
  {
    id: '22222222-2222-4222-8222-222222222222',
    slug: 'monthly_maintenance',
    name: 'Monthly Maintenance',
    kind: 'credit',
    is_system: true,
    is_active: true,
    sort_order: 1,
  },
];

const SAMPLE_FLATS: FlatRow[] = [
  {
    id: '11111111-1111-4111-8111-111111111111',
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
  opening_cash_paise: 1_000_000,
  opening_bank_paise: 5_000_000,
  opening_balance_date: '2026-04-01',
  default_monthly_fee_paise: 250_000,
  billing_start_month: '2026-04',
  high_amount_warning_paise: 2_500_000,
  updated_at: '2026-12-01T00:00:00.000Z',
};

describe('MultiEntryPreviewScreen stepper & guardrail helpers', () => {
  it('formats multi-entry and single-entry header titles accurately', () => {
    expect(getPreviewHeaderTitle(3, 1)).toBe('3 entries found — Reviewing 1 of 3');
    expect(getPreviewHeaderTitle(3, 2)).toBe('3 entries found — Reviewing 2 of 3');
    expect(getPreviewHeaderTitle(1, 1)).toBe('Review Entry');
    expect(getPreviewHeaderTitle(1, null)).toBe('Review Entry');
  });

  it('allows Discard ONLY when confirmedCount === 0', () => {
    expect(canDiscardDraft(0)).toBe(true);
    expect(canDiscardDraft(1)).toBe(false);
    expect(canDiscardDraft(2)).toBe(false);
  });

  it('blocks entries requiring explicit review ack regardless of diff until explicitly acknowledged', () => {
    const lowConfValidation: AiFieldValidationSummary = {
      confidence: 0.65,
      isLowConfidence: true,
      missingFields: [],
      missingFieldLabels: [],
      ambiguityNotes: 'Check amount',
      requiresAttention: true,
      requiresExplicitReviewAck: true,
    };

    expect(
      shouldBlockLowConfidenceSubmit({
        validation: lowConfValidation,
        hasReviewedLowConfidence: false,
        confirmedDiff: {},
      }),
    ).toBe(true);

    // Non-empty diff (e.g. silent default) must NOT bypass explicit review acknowledgment
    expect(
      shouldBlockLowConfidenceSubmit({
        validation: lowConfValidation,
        hasReviewedLowConfidence: false,
        confirmedDiff: { description: { parsed: null, confirmed: 'Repairs' } },
      }),
    ).toBe(true);

    expect(
      shouldBlockLowConfidenceSubmit({
        validation: lowConfValidation,
        hasReviewedLowConfidence: true,
        confirmedDiff: {},
      }),
    ).toBe(false);

    const highConfMissingFieldValidation: AiFieldValidationSummary = {
      confidence: 0.95,
      isLowConfidence: false,
      missingFields: ['payment_mode'],
      missingFieldLabels: ['Payment Mode'],
      ambiguityNotes: null,
      requiresAttention: true,
      requiresExplicitReviewAck: true,
    };

    expect(
      shouldBlockLowConfidenceSubmit({
        validation: highConfMissingFieldValidation,
        hasReviewedLowConfidence: false,
        confirmedDiff: { payment_mode: { parsed: null, confirmed: 'cash' } },
      }),
    ).toBe(true);

    expect(
      shouldBlockLowConfidenceSubmit({
        validation: highConfMissingFieldValidation,
        hasReviewedLowConfidence: true,
        confirmedDiff: { payment_mode: { parsed: null, confirmed: 'cash' } },
      }),
    ).toBe(false);

    const highConfCleanValidation: AiFieldValidationSummary = {
      ...lowConfValidation,
      confidence: 0.9,
      isLowConfidence: false,
      requiresAttention: false,
      requiresExplicitReviewAck: false,
    };

    expect(
      shouldBlockLowConfidenceSubmit({
        validation: highConfCleanValidation,
        hasReviewedLowConfidence: false,
        confirmedDiff: {},
      }),
    ).toBe(false);
  });

  it('constructs MultiEntryPreviewScreen element with receipt slot and undo callbacks', () => {
    const executor = new InMemorySqliteExecutor();
    const draftsRepo = new PendingDraftsRepository(executor);
    const fsPort = new InMemoryFileSystemPort();
    const audioPlayer = new InMemoryAudioPlayerPort();
    const txRepo: TransactionCreatorPort = {
      createTransaction: vi.fn(async () => ({
        id: 'tx-1',
        version: 1,
        is_duplicate: false,
        is_deleted: false,
      })),
    };
    const rpcClient: SupabaseAiPreviewRpcClient = {
      rpc: vi.fn(async () => ({ data: {}, error: null })),
    };

    const receiptSlot = vi.fn(() => React.createElement('View', { testID: 'mob08-receipt-slot' }));
    const onSaved = vi.fn();
    const onDiscarded = vi.fn();
    const onComplete = vi.fn();

    const screenEl = React.createElement(MultiEntryPreviewScreen, {
      userId: USER_ID,
      draftId: DRAFT_ID,
      role: 'treasurer',
      todayIst: '2026-12-20',
      categories: SAMPLE_CATEGORIES,
      flats: SAMPLE_FLATS,
      appSettings: SAMPLE_SETTINGS,
      isOnline: true,
      draftsRepo,
      transactionRepo: txRepo,
      rpcClient,
      fileSystemPort: fsPort,
      audioPlayer,
      renderReceiptSection: receiptSlot,
      onTransactionSaved: onSaved,
      onDraftDiscarded: onDiscarded,
      onComplete,
      testID: 'multi-entry-preview-screen',
    });

    expect(screenEl.props.draftId).toBe(DRAFT_ID);
    expect(screenEl.props.renderReceiptSection).toBe(receiptSlot);
    expect(screenEl.props.onTransactionSaved).toBe(onSaved);
    expect(screenEl.props.onDraftDiscarded).toBe(onDiscarded);
    expect(screenEl.props.onComplete).toBe(onComplete);
  });
});

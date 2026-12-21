import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Pressable } from 'react-native';
import type { PendingDraftRecord } from '../../src/contracts/index.js';
import {
  buildAdminShareMessage,
  countPendingDrafts,
  formatDraftInputModeLabel,
  formatPendingDraftsBadgeLabel,
  formatSyncCtaLabel,
  getDraftStatusBadgeConfig,
  InMemorySharePort,
  PendingDraftsBadge,
  PendingDraftsQueueScreen,
  PendingDraftsQueueView,
  type DraftQueueItem,
} from '../../src/draft-queue/index.js';
import { EmptyState, MIN_TOUCH_TARGET_DP, SeniorButton, StatusBadge } from '../../src/ui/index.js';

interface ElementNode {
  type: unknown;
  props: Record<string, unknown>;
}

function collectElementsByType(node: unknown, targetType: unknown): ElementNode[] {
  if (node === null || node === undefined || typeof node !== 'object') {
    return [];
  }
  if (Array.isArray(node)) {
    return node.flatMap((child) => collectElementsByType(child, targetType));
  }
  const el = node as Partial<ElementNode>;
  const matches: ElementNode[] = [];
  if (el.type === targetType && el.props !== undefined) {
    matches.push({ type: el.type, props: el.props });
  }
  if (el.props?.children !== undefined) {
    matches.push(...collectElementsByType(el.props.children, targetType));
  }
  return matches;
}

function collectElementsByTestId(node: unknown, testID: string): ElementNode[] {
  if (node === null || node === undefined || typeof node !== 'object') {
    return [];
  }
  if (Array.isArray(node)) {
    return node.flatMap((child) => collectElementsByTestId(child, testID));
  }
  const el = node as Partial<ElementNode>;
  const matches: ElementNode[] = [];
  if (el.props?.testID === testID && el.props !== undefined) {
    matches.push({ type: el.type, props: el.props });
  }
  if (el.props?.children !== undefined) {
    matches.push(...collectElementsByTestId(el.props.children, testID));
  }
  return matches;
}

function collectTextContent(node: unknown): string[] {
  if (typeof node === 'string' || typeof node === 'number') {
    return [String(node)];
  }
  if (node === null || node === undefined || typeof node !== 'object') {
    return [];
  }
  if (Array.isArray(node)) {
    return node.flatMap((child) => collectTextContent(child));
  }
  const el = node as Partial<ElementNode>;
  return collectTextContent(el.props?.children);
}

function makeDraft(overrides: Partial<PendingDraftRecord> = {}): PendingDraftRecord {
  return {
    id: 'draft-1',
    user_id: 'user-treasurer',
    client_request_id: 'req-1',
    input_mode: 'voice',
    status: 'captured_offline',
    local_audio_uri: 'file:///documents/pending_drafts/user-treasurer/draft-1.m4a',
    audio_storage_path: null,
    raw_text_input: null,
    reference_date_ist: '2026-12-19',
    ai_parse_log_id: null,
    transcript: null,
    parse_warnings: [],
    error_message: null,
    created_at_iso: '2026-12-19T10:00:00.000Z',
    updated_at_iso: '2026-12-19T10:00:00.000Z',
    ...overrides,
  };
}

describe('MOB-13 PendingDraftsBadge', () => {
  it('counts non-confirmed drafts and hides when count === 0', () => {
    const drafts = [
      makeDraft({ id: 'd1', status: 'captured_offline' }),
      makeDraft({ id: 'd2', status: 'parsed_ready' }),
      makeDraft({ id: 'd3', status: 'confirmed' }),
      makeDraft({ id: 'd4', status: 'parse_failed' }),
    ];
    expect(countPendingDrafts(drafts)).toBe(3);
    expect(formatPendingDraftsBadgeLabel(1)).toBe('1 Pending Draft');
    expect(formatPendingDraftsBadgeLabel(3)).toBe('3 Pending Drafts');

    expect(
      PendingDraftsBadge({
        pendingCount: 0,
        onPress: () => {},
      }),
    ).toBeNull();
  });

  it('renders >= 48dp Pressable badge with count label and wires onPress', () => {
    const onPress = vi.fn();
    const tree = PendingDraftsBadge({
      pendingCount: 3,
      onPress,
    });

    expect(tree).not.toBeNull();
    const pressables = collectElementsByType(tree, Pressable);
    expect(pressables).toHaveLength(1);
    expect(collectTextContent(tree)).toContain('3 Pending Drafts');

    const styleFn = pressables[0]?.props.style as (state: { pressed: boolean }) => unknown[];
    const evaluated = styleFn({ pressed: false }) as Array<Record<string, unknown> | false>;
    const minHeightEntry = evaluated.find(
      (item): item is { minHeight: number } =>
        Boolean(item) && typeof item === 'object' && 'minHeight' in item,
    );
    expect(minHeightEntry?.minHeight).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_DP);

    (pressables[0]?.props.onPress as () => void)();
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});

describe('MOB-13 PendingDraftsQueueScreen & View', () => {
  it('renders EmptyState when there are zero non-confirmed drafts', () => {
    const tree = PendingDraftsQueueView({
      items: [
        {
          draft: makeDraft({ id: 'done-1', status: 'confirmed' }),
        },
      ],
      role: 'treasurer',
      todayIst: '2026-12-20',
      openingBalanceDate: '2026-04-01',
      nowMs: Date.parse('2026-12-20T10:00:00.000Z'),
      isOnline: true,
      isSyncing: false,
      onSyncPendingDrafts: vi.fn(),
      onReviewAndConfirm: vi.fn(),
      onRetryDraft: vi.fn(),
      onEnterManually: vi.fn(),
      onShareToAdmin: vi.fn(),
      onDiscardDraft: vi.fn(),
    });

    const emptyStates = collectElementsByType(tree, EmptyState);
    expect(emptyStates).toHaveLength(1);
    expect(emptyStates[0]?.props.title).toBe('No Pending Drafts');
    expect(collectElementsByTestId(tree, 'sync-pending-drafts-button')).toHaveLength(0);
  });

  it('renders all active draft statuses with badges, mode labels, preview text, Sync CTA, and per-draft actions', () => {
    const onSync = vi.fn();
    const onReview = vi.fn();
    const onRetry = vi.fn();
    const onManual = vi.fn();
    const onDiscard = vi.fn();

    const items: DraftQueueItem[] = [
      {
        draft: makeDraft({
          id: 'd-ready',
          status: 'parsed_ready',
          input_mode: 'voice',
          transcript: 'Paid 850 cash for plumber',
          created_at_iso: '2026-12-20T06:00:00.000Z',
        }),
        entrySummary: 'Debit ₹850 · Cash · Repairs',
      },
      {
        draft: makeDraft({
          id: 'd-failed',
          status: 'parse_failed',
          input_mode: 'text',
          raw_text_input: 'Watchman salary 8000',
          error_message: 'Could not determine payment mode.',
          created_at_iso: '2026-12-20T07:00:00.000Z',
        }),
      },
      {
        draft: makeDraft({
          id: 'd-uploading',
          status: 'uploading',
          input_mode: 'voice',
          created_at_iso: '2026-12-20T08:00:00.000Z',
        }),
        inputModeLabel: 'Manual',
      },
    ];

    const tree = PendingDraftsQueueView({
      items,
      role: 'treasurer',
      todayIst: '2026-12-20',
      openingBalanceDate: '2026-04-01',
      nowMs: Date.parse('2026-12-20T10:00:00.000Z'),
      isOnline: true,
      isSyncing: false,
      onSyncPendingDrafts: onSync,
      onReviewAndConfirm: onReview,
      onRetryDraft: onRetry,
      onEnterManually: onManual,
      onShareToAdmin: vi.fn(),
      onDiscardDraft: onDiscard,
    });

    expect(formatDraftInputModeLabel(items[2]!.draft, 'Manual')).toBe('Manual');
    expect(getDraftStatusBadgeConfig('captured_offline').label).toBe('Saved Offline');
    expect(formatSyncCtaLabel(false, null)).toBe('Sync Pending Drafts');
    expect(
      formatSyncCtaLabel(true, {
        draftId: 'd-failed',
        currentIndex: 2,
        totalCount: 3,
        phase: 'starting',
      }),
    ).toBe('Syncing 2 of 3...');

    const badges = collectElementsByType(tree, StatusBadge);
    expect(badges.map((b) => b.props.label)).toEqual([
      'Ready to Review',
      'Needs Attention',
      'Uploading Audio...',
    ]);

    const allText = collectTextContent(tree);
    expect(allText).toContain('Paid 850 cash for plumber');
    expect(allText).toContain('Debit ₹850 · Cash · Repairs');
    expect(allText).toContain('Watchman salary 8000');
    expect(allText).toContain('Could not determine payment mode.');
    expect(allText).toContain('Manual');

    // Sync CTA enabled & wired
    const syncBtn = collectElementsByTestId(tree, 'sync-pending-drafts-button')[0];
    expect(syncBtn?.props.disabled).toBe(false);
    (syncBtn?.props.onPress as () => void)();
    expect(onSync).toHaveBeenCalledTimes(1);

    // Review & Confirm on parsed_ready
    const reviewBtn = collectElementsByTestId(tree, 'draft-review-btn-d-ready')[0];
    (reviewBtn?.props.onPress as () => void)();
    expect(onReview).toHaveBeenCalledWith('d-ready');

    // Retry Sync + Enter Manually on parse_failed
    const retryBtn = collectElementsByTestId(tree, 'draft-retry-btn-d-failed')[0];
    const manualBtn = collectElementsByTestId(tree, 'draft-manual-btn-d-failed')[0];
    (retryBtn?.props.onPress as () => void)();
    (manualBtn?.props.onPress as () => void)();
    expect(onRetry).toHaveBeenCalledWith('d-failed');
    expect(onManual).toHaveBeenCalledWith('d-failed');

    // Discard allowed on ready & failed, disallowed while uploading
    expect(collectElementsByTestId(tree, 'draft-discard-btn-d-ready')).toHaveLength(1);
    expect(collectElementsByTestId(tree, 'draft-discard-btn-d-failed')).toHaveLength(1);
    expect(collectElementsByTestId(tree, 'draft-discard-btn-d-uploading')).toHaveLength(0);

    const discardBtn = collectElementsByTestId(tree, 'draft-discard-btn-d-ready')[0];
    (discardBtn?.props.onPress as () => void)();
    expect(onDiscard).toHaveBeenCalledWith('d-ready');
  });

  it('disables Sync Pending Drafts offline and shows sequential progress indicator while syncing', () => {
    const items: DraftQueueItem[] = [
      {
        draft: makeDraft({ id: 'd-1', status: 'captured_offline' }),
      },
    ];

    const offlineTree = PendingDraftsQueueView({
      items,
      role: 'treasurer',
      todayIst: '2026-12-20',
      openingBalanceDate: '2026-04-01',
      nowMs: Date.parse('2026-12-20T10:00:00.000Z'),
      isOnline: false,
      isSyncing: false,
      onSyncPendingDrafts: vi.fn(),
      onReviewAndConfirm: vi.fn(),
      onRetryDraft: vi.fn(),
      onEnterManually: vi.fn(),
      onShareToAdmin: vi.fn(),
      onDiscardDraft: vi.fn(),
    });
    expect(
      collectElementsByTestId(offlineTree, 'sync-pending-drafts-button')[0]?.props.disabled,
    ).toBe(true);
    expect(collectElementsByTestId(offlineTree, 'queue-offline-cue')).toHaveLength(1);

    const syncingTree = PendingDraftsQueueView({
      items,
      role: 'treasurer',
      todayIst: '2026-12-20',
      openingBalanceDate: '2026-04-01',
      nowMs: Date.parse('2026-12-20T10:00:00.000Z'),
      isOnline: true,
      isSyncing: true,
      syncProgress: {
        draftId: 'd-1',
        currentIndex: 1,
        totalCount: 3,
        phase: 'starting',
      },
      onSyncPendingDrafts: vi.fn(),
      onReviewAndConfirm: vi.fn(),
      onRetryDraft: vi.fn(),
      onEnterManually: vi.fn(),
      onShareToAdmin: vi.fn(),
      onDiscardDraft: vi.fn(),
    });
    expect(
      collectElementsByTestId(syncingTree, 'sync-pending-drafts-button')[0]?.props.disabled,
    ).toBe(true);
    expect(collectElementsByTestId(syncingTree, 'sync-pending-drafts-button')[0]?.props.label).toBe(
      'Syncing 1 of 3...',
    );
    expect(
      collectTextContent(collectElementsByTestId(syncingTree, 'sync-progress-indicator')),
    ).toContain('Syncing 1 of 3...');
  });

  it('renders >24h amber banner and >7-day closed-month guided card with Share-to-Admin & Discard for Treasurer, while Admin stays unrestricted', async () => {
    const sharePort = new InMemorySharePort();
    const onDiscard = vi.fn();

    const items: DraftQueueItem[] = [
      {
        // >24h old in current open month (Dec 18 recorded, today Dec 20)
        draft: makeDraft({
          id: 'd-24h',
          status: 'parsed_ready',
          reference_date_ist: '2026-12-18',
          created_at_iso: '2026-12-18T08:00:00.000Z',
          transcript: 'Garden maintenance 1200 cash',
        }),
      },
      {
        // >7-day closed month (Nov 28 recorded, today Dec 08)
        draft: makeDraft({
          id: 'd-closed',
          status: 'parsed_ready',
          reference_date_ist: '2026-11-28',
          created_at_iso: '2026-11-28T08:00:00.000Z',
          transcript: 'Flat 202 Nov maintenance 2500 cash',
        }),
        entrySummary: 'Credit ₹2,500 · Cash · Flat 202',
      },
    ];

    const treasurerTree = PendingDraftsQueueView({
      items,
      role: 'treasurer',
      todayIst: '2026-12-20',
      openingBalanceDate: '2026-04-01',
      nowMs: Date.parse('2026-12-20T10:00:00.000Z'),
      isOnline: true,
      isSyncing: false,
      onSyncPendingDrafts: vi.fn(),
      onReviewAndConfirm: vi.fn(),
      onRetryDraft: vi.fn(),
      onEnterManually: vi.fn(),
      onShareToAdmin: (item) => {
        const message = buildAdminShareMessage({
          draft: item.draft,
          entrySummary: item.entrySummary,
          transactionDateIst: item.transactionDateIst,
        });
        void sharePort.shareText({ title: 'Pending Society Entry', message });
      },
      onDiscardDraft: onDiscard,
    });

    const stale24hText = collectTextContent(
      collectElementsByTestId(treasurerTree, 'draft-stale-24h-banner-d-24h'),
    );
    expect(stale24hText).toContain('Recorded on 18 Dec — verify transaction date');
    expect(collectElementsByTestId(treasurerTree, 'draft-closed-month-card-d-24h')).toHaveLength(0);
    expect(collectElementsByTestId(treasurerTree, 'draft-review-btn-d-24h')).toHaveLength(1);

    const closedCard = collectElementsByTestId(treasurerTree, 'draft-closed-month-card-d-closed');
    expect(closedCard).toHaveLength(1);
    expect(collectTextContent(closedCard)).toContain(
      'November 2026 is closed for direct entry. Share details with Admin to log for 28 Nov, then discard this draft.',
    );
    // Treasurer must NOT see Review & Confirm for closed month draft
    expect(collectElementsByTestId(treasurerTree, 'draft-review-btn-d-closed')).toHaveLength(0);

    const shareBtn = collectElementsByTestId(treasurerTree, 'draft-share-admin-btn-d-closed')[0];
    expect(shareBtn?.props.label).toBe('Share to Admin (WhatsApp/Copy)');
    (shareBtn?.props.onPress as () => void)();

    expect(sharePort.sharedPayloads).toHaveLength(1);
    expect(sharePort.sharedPayloads[0]?.message).toContain('28 Nov (2026-11-28)');
    expect(sharePort.sharedPayloads[0]?.message).toContain('Credit ₹2,500 · Cash · Flat 202');

    const discardClosedBtn = collectElementsByTestId(
      treasurerTree,
      'draft-discard-btn-d-closed',
    )[0];
    (discardClosedBtn?.props.onPress as () => void)();
    expect(onDiscard).toHaveBeenCalledWith('d-closed');

    // Admin sees Review & Confirm even on the Nov 28 draft on Dec 20
    const adminTree = PendingDraftsQueueView({
      items: [items[1]!],
      role: 'admin',
      todayIst: '2026-12-20',
      openingBalanceDate: '2026-04-01',
      nowMs: Date.parse('2026-12-20T10:00:00.000Z'),
      isOnline: true,
      isSyncing: false,
      onSyncPendingDrafts: vi.fn(),
      onReviewAndConfirm: vi.fn(),
      onRetryDraft: vi.fn(),
      onEnterManually: vi.fn(),
      onShareToAdmin: vi.fn(),
      onDiscardDraft: vi.fn(),
    });
    expect(collectElementsByTestId(adminTree, 'draft-closed-month-card-d-closed')).toHaveLength(0);
    expect(collectElementsByTestId(adminTree, 'draft-review-btn-d-closed')).toHaveLength(1);
  });

  it('constructs PendingDraftsQueueScreen element with typed props', () => {
    const el = React.createElement(PendingDraftsQueueScreen, {
      items: [],
      role: 'treasurer',
      todayIst: '2026-12-20',
      openingBalanceDate: '2026-04-01',
      isOnline: true,
      syncSingleDraft: async () => ({ status: 'parsed_ready' as const }),
      sharePort: new InMemorySharePort(),
      onReviewAndConfirm: vi.fn(),
      onEnterManually: vi.fn(),
      onDiscardDraft: vi.fn(),
      testID: 'queue-screen',
    });
    expect(el.props.role).toBe('treasurer');
    expect(el.props.testID).toBe('queue-screen');
    expect(typeof SeniorButton).toBe('function');
  });
});

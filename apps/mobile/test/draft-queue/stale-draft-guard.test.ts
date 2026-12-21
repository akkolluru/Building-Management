import { describe, expect, it, vi } from 'vitest';
import { Share } from 'react-native';
import type { PendingDraftRecord } from '../../src/contracts/index.js';
import {
  buildAdminShareMessage,
  evaluateDraftStaleness,
  formatIsoDateDayMonth,
  formatIsoDateMonthYear,
  formatIstDayMonthFromMs,
  InMemorySharePort,
  ReactNativeSharePort,
  STALE_DRAFT_WARNING_HOURS,
} from '../../src/draft-queue/stale-draft-guard.js';

function makeDraft(overrides: Partial<PendingDraftRecord> = {}): PendingDraftRecord {
  return {
    id: 'draft-1',
    user_id: 'user-treasurer',
    client_request_id: 'req-1',
    input_mode: 'voice',
    status: 'parsed_ready',
    local_audio_uri: 'file:///documents/pending_drafts/user-treasurer/draft-1.m4a',
    audio_storage_path: null,
    raw_text_input: null,
    reference_date_ist: '2026-11-28',
    ai_parse_log_id: 'log-1',
    transcript: 'Received 2500 cash maintenance from Flat 101',
    parse_warnings: [],
    error_message: null,
    created_at_iso: '2026-11-28T10:00:00.000Z',
    updated_at_iso: '2026-11-28T10:00:00.000Z',
    ...overrides,
  };
}

describe('MOB-13 stale-draft-guard', () => {
  it('exposes STALE_DRAFT_WARNING_HOURS = 24 and IST date formatters', () => {
    expect(STALE_DRAFT_WARNING_HOURS).toBe(24);
    // 2026-12-18T20:00:00.000Z is 2026-12-19 01:30 IST
    expect(formatIstDayMonthFromMs(Date.parse('2026-12-18T20:00:00.000Z'))).toBe('19 Dec');
    expect(formatIsoDateDayMonth('2026-12-18')).toBe('18 Dec');
    expect(formatIsoDateMonthYear('2026-11-28')).toBe('November 2026');
  });

  it('does not trigger >24h warning at or under 24 hours, and triggers strictly above 24 hours in IST', () => {
    const createdAtIso = '2026-12-18T04:00:00.000Z'; // 09:30 IST on 18 Dec
    const createdAtMs = Date.parse(createdAtIso);

    const exact24h = evaluateDraftStaleness({
      createdAtIso,
      transactionDateIst: '2026-12-18',
      role: 'treasurer',
      todayIst: '2026-12-19',
      openingBalanceDate: '2026-04-01',
      nowMs: createdAtMs + 24 * 60 * 60 * 1000,
    });
    expect(exact24h.isOver24Hours).toBe(false);
    expect(exact24h.over24HoursBanner).toBeNull();

    const over24h = evaluateDraftStaleness({
      createdAtIso,
      transactionDateIst: '2026-12-18',
      role: 'treasurer',
      todayIst: '2026-12-19',
      openingBalanceDate: '2026-04-01',
      nowMs: createdAtMs + 24 * 60 * 60 * 1000 + 1,
    });
    expect(over24h.isOver24Hours).toBe(true);
    expect(over24h.over24HoursBanner).toBe('Recorded on 18 Dec — verify transaction date');
    expect(over24h.isClosedMonthForTreasurer).toBe(false);
    expect(over24h.canConfirmDirectly).toBe(true);
  });

  it('formats >24h banner using IST calendar day across UTC midnight boundary', () => {
    // 2026-12-18T20:00:00.000Z === 2026-12-19 01:30 IST
    const createdAtIso = '2026-12-18T20:00:00.000Z';
    const result = evaluateDraftStaleness({
      createdAtIso,
      transactionDateIst: '2026-12-19',
      role: 'treasurer',
      todayIst: '2026-12-20',
      openingBalanceDate: '2026-04-01',
      nowMs: Date.parse('2026-12-20T05:00:00.000Z'),
    });

    expect(result.isOver24Hours).toBe(true);
    expect(result.over24HoursBanner).toBe('Recorded on 19 Dec — verify transaction date');
  });

  it('enforces >7-day closed-month rule for Treasurer (day 7 allowed vs day 8 closed) and leaves Admin unaffected', () => {
    // Draft recorded for Nov 28, 2026
    const createdAtIso = '2026-11-28T10:00:00.000Z';

    // Day 7 of Dec (2026-12-07): Nov is still open for Treasurer
    const treasurerDay7 = evaluateDraftStaleness({
      createdAtIso,
      transactionDateIst: '2026-11-28',
      role: 'treasurer',
      todayIst: '2026-12-07',
      openingBalanceDate: '2026-04-01',
      nowMs: Date.parse('2026-12-07T10:00:00.000Z'),
    });
    expect(treasurerDay7.isOver24Hours).toBe(true);
    expect(treasurerDay7.isClosedMonthForTreasurer).toBe(false);
    expect(treasurerDay7.closedMonthMessage).toBeNull();
    expect(treasurerDay7.canConfirmDirectly).toBe(true);

    // Day 8 of Dec (2026-12-08): Nov is closed for Treasurer
    const treasurerDay8 = evaluateDraftStaleness({
      createdAtIso,
      transactionDateIst: '2026-11-28',
      role: 'treasurer',
      todayIst: '2026-12-08',
      openingBalanceDate: '2026-04-01',
      nowMs: Date.parse('2026-12-08T10:00:00.000Z'),
    });
    expect(treasurerDay8.isOver24Hours).toBe(true);
    expect(treasurerDay8.isClosedMonthForTreasurer).toBe(true);
    expect(treasurerDay8.closedMonthMessage).toBe(
      'November 2026 is closed for direct entry. Share details with Admin to log for 28 Nov, then discard this draft.',
    );
    expect(treasurerDay8.canConfirmDirectly).toBe(false);

    // Admin on Day 8 (and even months later) is unaffected
    const adminDay8 = evaluateDraftStaleness({
      createdAtIso,
      transactionDateIst: '2026-11-28',
      role: 'admin',
      todayIst: '2026-12-08',
      openingBalanceDate: '2026-04-01',
      nowMs: Date.parse('2026-12-08T10:00:00.000Z'),
    });
    expect(adminDay8.isClosedMonthForTreasurer).toBe(false);
    expect(adminDay8.closedMonthMessage).toBeNull();
    expect(adminDay8.canConfirmDirectly).toBe(true);
  });

  it('builds a plain-English Admin share message with date, summary, transcript/raw text, and Admin Web note', () => {
    const draft = makeDraft({
      input_mode: 'text',
      reference_date_ist: '2026-11-28',
      transcript: 'Flat 101 paid Rs 2500 cash for November maintenance',
      raw_text_input: 'Flat 101 2500 cash Nov',
    });

    const message = buildAdminShareMessage({
      draft,
      entrySummary: 'Credit ₹2,500 · Cash · Flat 101 (Monthly Maintenance)',
      transactionDateIst: '2026-11-28',
    });

    expect(message).toContain('28 Nov (2026-11-28)');
    expect(message).toContain('Input Mode: Text');
    expect(message).toContain('Details: Credit ₹2,500 · Cash · Flat 101 (Monthly Maintenance)');
    expect(message).toContain('Transcript: Flat 101 paid Rs 2500 cash for November maintenance');
    expect(message).toContain('Notes: Flat 101 2500 cash Nov');
    expect(message).toContain('Admin Web');
  });

  it('invokes SharePort cleanly via InMemorySharePort and ReactNativeSharePort', async () => {
    const inMemory = new InMemorySharePort();
    const outcome = await inMemory.shareText({
      title: 'Share Draft with Admin',
      message: 'Sample message',
    });
    expect(outcome).toEqual({ action: 'sharedAction' });
    expect(inMemory.sharedPayloads).toEqual([
      { title: 'Share Draft with Admin', message: 'Sample message' },
    ]);

    const spy = vi
      .spyOn(Share, 'share')
      .mockResolvedValueOnce({ action: Share.sharedAction, activityType: undefined })
      .mockResolvedValueOnce({ action: Share.dismissedAction, activityType: undefined });

    const rnPort = new ReactNativeSharePort();
    const rnShared = await rnPort.shareText({ title: 'Admin Request', message: 'Details here' });
    expect(rnShared).toEqual({ action: 'sharedAction' });
    expect(spy).toHaveBeenCalledWith({ title: 'Admin Request', message: 'Details here' });

    const rnDismissed = await rnPort.shareText({ message: 'No title' });
    expect(rnDismissed).toEqual({ action: 'dismissedAction' });
    expect(spy).toHaveBeenCalledWith({ message: 'No title' });

    spy.mockRestore();
  });
});

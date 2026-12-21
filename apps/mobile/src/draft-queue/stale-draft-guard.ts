import {
  ACCOUNTING_TIMEZONE,
  assertValidIsoDate,
  compareIsoDate,
  getTodayIst,
  isWithinTreasurerBackdatingWindow,
  type UserRole,
} from '@repo/shared';
import { Share } from 'react-native';
import type { PendingDraftRecord } from '../contracts/index.js';

export const STALE_DRAFT_WARNING_HOURS = 24 as const;
export const STALE_DRAFT_WARNING_MS = STALE_DRAFT_WARNING_HOURS * 60 * 60 * 1000;

const IST_DAY_MONTH_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: ACCOUNTING_TIMEZONE,
  day: '2-digit',
  month: 'short',
});

const UTC_DAY_MONTH_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  day: '2-digit',
  month: 'short',
});

const UTC_FULL_MONTH_YEAR_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  month: 'long',
  year: 'numeric',
});

function extractDayAndMonth(parts: readonly Intl.DateTimeFormatPart[]): string {
  let day = '';
  let month = '';
  for (const part of parts) {
    if (part.type === 'day') {
      day = part.value;
    } else if (part.type === 'month') {
      month = part.value;
    }
  }
  return `${day} ${month}`.trim();
}

function pinIsoDateToUtcNoon(isoDate: string): Date {
  assertValidIsoDate(isoDate, 'isoDate');
  const year = Number(isoDate.slice(0, 4));
  const month = Number(isoDate.slice(5, 7));
  const day = Number(isoDate.slice(8, 10));
  return new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
}

/**
 * Formats an epoch timestamp (ms) into `"DD MMM"` in `Asia/Kolkata` (IST), e.g. `"18 Dec"`.
 */
export function formatIstDayMonthFromMs(timestampMs: number): string {
  if (!Number.isFinite(timestampMs)) {
    throw new RangeError(`Invalid timestampMs: ${String(timestampMs)}`);
  }
  return extractDayAndMonth(IST_DAY_MONTH_FORMATTER.formatToParts(new Date(timestampMs)));
}

/**
 * Formats an IST `YYYY-MM-DD` calendar date into `"DD MMM"` (e.g. `"18 Dec"`).
 */
export function formatIsoDateDayMonth(isoDate: string): string {
  const pinned = pinIsoDateToUtcNoon(isoDate);
  return extractDayAndMonth(UTC_DAY_MONTH_FORMATTER.formatToParts(pinned));
}

/**
 * Formats an IST `YYYY-MM-DD` calendar date into `"Month YYYY"` (e.g. `"November 2026"`).
 */
export function formatIsoDateMonthYear(isoDate: string): string {
  const pinned = pinIsoDateToUtcNoon(isoDate);
  return UTC_FULL_MONTH_YEAR_FORMATTER.format(pinned);
}

export interface EvaluateDraftStalenessInput {
  createdAtIso: string;
  transactionDateIst: string;
  role: UserRole;
  todayIst?: string | undefined;
  openingBalanceDate: string;
  nowMs?: number | undefined;
}

export interface DraftStalenessResult {
  isOver24Hours: boolean;
  ageHours: number;
  over24HoursBanner: string | null;
  isClosedMonthForTreasurer: boolean;
  closedMonthMessage: string | null;
  canConfirmDirectly: boolean;
  recordedDateLabelIst: string;
  transactionDateLabelIst: string;
  transactionMonthLabel: string;
}

/**
 * Evaluates whether an offline draft triggers:
 * 1. The >24h stale recording warning (`"Recorded on <DD MMM> — verify transaction date"` in IST)
 * 2. The >7-day closed-month block for Treasurers (Admin is unaffected).
 */
export function evaluateDraftStaleness({
  createdAtIso,
  transactionDateIst,
  role,
  todayIst,
  openingBalanceDate,
  nowMs,
}: EvaluateDraftStalenessInput): DraftStalenessResult {
  const resolvedNowMs = nowMs ?? Date.now();
  const resolvedTodayIst =
    todayIst !== undefined
      ? assertValidIsoDate(todayIst, 'todayIst')
      : getTodayIst(new Date(resolvedNowMs));
  const validTxDate = assertValidIsoDate(transactionDateIst, 'transactionDateIst');
  const validOpeningDate = assertValidIsoDate(openingBalanceDate, 'openingBalanceDate');

  const createdAtMs = Date.parse(createdAtIso);
  const hasValidCreatedAt = Number.isFinite(createdAtMs);
  const elapsedMs = hasValidCreatedAt ? resolvedNowMs - createdAtMs : 0;
  const ageHours = elapsedMs > 0 ? elapsedMs / (60 * 60 * 1000) : 0;
  const isOver24Hours = hasValidCreatedAt && elapsedMs > STALE_DRAFT_WARNING_MS;

  const transactionDateLabelIst = formatIsoDateDayMonth(validTxDate);
  const transactionMonthLabel = formatIsoDateMonthYear(validTxDate);
  const recordedDateLabelIst = hasValidCreatedAt
    ? formatIstDayMonthFromMs(createdAtMs)
    : transactionDateLabelIst;

  const over24HoursBanner = isOver24Hours
    ? `Recorded on ${recordedDateLabelIst} — verify transaction date`
    : null;

  const isFutureTxDate = compareIsoDate(validTxDate, resolvedTodayIst) > 0;
  const isClosedMonthForTreasurer =
    role === 'treasurer' &&
    !isFutureTxDate &&
    !isWithinTreasurerBackdatingWindow(validTxDate, resolvedTodayIst, validOpeningDate);

  const closedMonthMessage = isClosedMonthForTreasurer
    ? `${transactionMonthLabel} is closed for direct entry. Share details with Admin to log for ${transactionDateLabelIst}, then discard this draft.`
    : null;

  return {
    isOver24Hours,
    ageHours,
    over24HoursBanner,
    isClosedMonthForTreasurer,
    closedMonthMessage,
    canConfirmDirectly: !isClosedMonthForTreasurer,
    recordedDateLabelIst,
    transactionDateLabelIst,
    transactionMonthLabel,
  };
}

export interface BuildAdminShareMessageInput {
  draft: Pick<
    PendingDraftRecord,
    'id' | 'input_mode' | 'reference_date_ist' | 'raw_text_input' | 'transcript' | 'created_at_iso'
  >;
  entrySummary?: string | null | undefined;
  transactionDateIst?: string | undefined;
}

/**
 * Builds a clean, plain-English summary suitable for WhatsApp / clipboard sharing
 * when a Treasurer needs Admin to log a closed-month draft via Admin Web.
 */
export function buildAdminShareMessage({
  draft,
  entrySummary,
  transactionDateIst,
}: BuildAdminShareMessageInput): string {
  const effectiveDateIst = assertValidIsoDate(
    transactionDateIst ?? draft.reference_date_ist,
    'transactionDateIst',
  );
  const dateLabel = formatIsoDateDayMonth(effectiveDateIst);
  const modeLabel = draft.input_mode === 'voice' ? 'Voice' : 'Text';

  const lines: string[] = [
    'Pending Society Entry (Admin Web Logging Request)',
    `Transaction Date: ${dateLabel} (${effectiveDateIst})`,
    `Input Mode: ${modeLabel}`,
  ];

  const trimmedSummary = entrySummary?.trim();
  if (trimmedSummary && trimmedSummary.length > 0) {
    lines.push(`Details: ${trimmedSummary}`);
  }

  const trimmedTranscript = draft.transcript?.trim();
  if (trimmedTranscript && trimmedTranscript.length > 0) {
    lines.push(`Transcript: ${trimmedTranscript}`);
  }

  const trimmedRaw = draft.raw_text_input?.trim();
  if (trimmedRaw && trimmedRaw.length > 0 && trimmedRaw !== trimmedTranscript) {
    lines.push(`Notes: ${trimmedRaw}`);
  }

  lines.push('This month is closed for Treasurer entry. Please log this entry via Admin Web.');

  return lines.join('\n');
}

export interface SharePayload {
  title?: string | undefined;
  message: string;
}

export interface ShareOutcome {
  action: 'sharedAction' | 'dismissedAction';
}

export interface SharePort {
  shareText(payload: SharePayload): Promise<ShareOutcome>;
}

/**
 * Production SharePort backed by React Native's `Share.share`.
 */
export class ReactNativeSharePort implements SharePort {
  async shareText(payload: SharePayload): Promise<ShareOutcome> {
    const content =
      payload.title !== undefined && payload.title.trim().length > 0
        ? { title: payload.title, message: payload.message }
        : { message: payload.message };

    const result = await Share.share(content);
    if (result.action === Share.dismissedAction) {
      return { action: 'dismissedAction' };
    }
    return { action: 'sharedAction' };
  }
}

/**
 * Deterministic in-memory SharePort for Vitest tests.
 */
export class InMemorySharePort implements SharePort {
  readonly sharedPayloads: SharePayload[] = [];
  private nextAction: 'sharedAction' | 'dismissedAction';
  private nextError: Error | null = null;

  constructor(defaultAction: 'sharedAction' | 'dismissedAction' = 'sharedAction') {
    this.nextAction = defaultAction;
  }

  setNextAction(action: 'sharedAction' | 'dismissedAction'): void {
    this.nextAction = action;
  }

  setNextError(error: Error | null): void {
    this.nextError = error;
  }

  async shareText(payload: SharePayload): Promise<ShareOutcome> {
    if (this.nextError !== null) {
      const error = this.nextError;
      this.nextError = null;
      throw error;
    }
    this.sharedPayloads.push({
      ...(payload.title !== undefined ? { title: payload.title } : {}),
      message: payload.message,
    });
    return { action: this.nextAction };
  }
}

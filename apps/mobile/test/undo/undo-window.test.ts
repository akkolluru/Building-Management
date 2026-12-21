import { describe, expect, it } from 'vitest';
import {
  computeClockSkewMs,
  DEFAULT_QUICK_UNDO_REASON,
  formatUndoCountdownLabel,
  getUndoWindowState,
  POST_SAVE_BANNER_DURATION_MS,
  QUICK_UNDO_REASON_CHIPS,
  QUICK_UNDO_WINDOW_MS,
} from '../../src/undo/undo-window.js';

const TREASURER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_TREASURER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MEMBER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CREATED_AT_ISO = '2026-12-21T10:00:00.000Z';
const CREATED_AT_MS = Date.parse(CREATED_AT_ISO);

describe('MOB-09 undo-window constants and formatting', () => {
  it('defines exact window durations, chips, and default reason', () => {
    expect(QUICK_UNDO_WINDOW_MS).toBe(120_000);
    expect(POST_SAVE_BANNER_DURATION_MS).toBe(10_000);
    expect(QUICK_UNDO_REASON_CHIPS).toEqual([
      'Wrong amount',
      'Wrong flat',
      'Wrong mode',
      'Accidental tap',
    ]);
    expect(DEFAULT_QUICK_UNDO_REASON).toBe('Treasurer quick undo within 2-minute window');
  });

  it('formats countdown labels for >= 60s, < 60s, and expired', () => {
    expect(formatUndoCountdownLabel(120_000)).toBe('Undo Mistake (2m 0s left)');
    expect(formatUndoCountdownLabel(85_000)).toBe('Undo Mistake (1m 25s left)');
    expect(formatUndoCountdownLabel(60_000)).toBe('Undo Mistake (1m 0s left)');
    expect(formatUndoCountdownLabel(59_001)).toBe('Undo Mistake (1m 0s left)');
    expect(formatUndoCountdownLabel(59_000)).toBe('Undo Mistake (59s left)');
    expect(formatUndoCountdownLabel(45_000)).toBe('Undo Mistake (45s left)');
    expect(formatUndoCountdownLabel(1)).toBe('Undo Mistake (1s left)');
    expect(formatUndoCountdownLabel(0)).toBeNull();
    expect(formatUndoCountdownLabel(-5000)).toBeNull();
    expect(formatUndoCountdownLabel(Number.NaN)).toBeNull();
  });
});

describe('MOB-09 clock-skew-adjusted 2-minute window', () => {
  it('compensates when the device clock is 5 minutes fast', () => {
    // Device clock is 5 minutes ahead of server time when response arrives at server creation time.
    const localAtCreation = CREATED_AT_MS + 300_000;
    const skewMs = computeClockSkewMs(CREATED_AT_ISO, localAtCreation);
    expect(skewMs).toBe(-300_000);

    // 35 seconds after creation on the fast device clock:
    const state = getUndoWindowState({
      createdAtIso: CREATED_AT_ISO,
      nowMs: localAtCreation + 35_000,
      clockSkewMs: skewMs,
      actorUserId: TREASURER_ID,
      createdByUserId: TREASURER_ID,
      actorRole: 'treasurer',
    });

    expect(state.mode).toBe('undo');
    expect(state.canUndo).toBe(true);
    expect(state.canFlag).toBe(false);
    expect(state.remainingMs).toBe(85_000);
    expect(state.remainingSeconds).toBe(85);
    expect(state.undoLabel).toBe('Undo Mistake (1m 25s left)');
  });

  it('compensates when the device clock is 5 minutes slow', () => {
    // Device clock is 5 minutes behind server time.
    const localAtCreation = CREATED_AT_MS - 300_000;
    const skewMs = computeClockSkewMs(CREATED_AT_ISO, localAtCreation);
    expect(skewMs).toBe(300_000);

    // 75 seconds after creation on the slow device clock (45s left):
    const stateAt75s = getUndoWindowState({
      createdAtIso: CREATED_AT_ISO,
      nowMs: localAtCreation + 75_000,
      clockSkewMs: skewMs,
      actorUserId: TREASURER_ID,
      createdByUserId: TREASURER_ID,
      actorRole: 'treasurer',
    });

    expect(stateAt75s.mode).toBe('undo');
    expect(stateAt75s.remainingMs).toBe(45_000);
    expect(stateAt75s.undoLabel).toBe('Undo Mistake (45s left)');

    // Exactly at 120 seconds on the slow device clock -> transitions to flag:
    const stateAt120s = getUndoWindowState({
      createdAtIso: CREATED_AT_ISO,
      nowMs: localAtCreation + 120_000,
      clockSkewMs: skewMs,
      actorUserId: TREASURER_ID,
      createdByUserId: TREASURER_ID,
      actorRole: 'treasurer',
    });

    expect(stateAt120s.mode).toBe('flag');
    expect(stateAt120s.canUndo).toBe(false);
    expect(stateAt120s.canFlag).toBe(true);
    expect(stateAt120s.remainingMs).toBe(0);
    expect(stateAt120s.remainingSeconds).toBe(0);
    expect(stateAt120s.undoLabel).toBeNull();
  });

  it('falls back to 0 clock skew when server timestamp or local timestamp is invalid', () => {
    expect(computeClockSkewMs('not-a-timestamp', CREATED_AT_MS)).toBe(0);
    expect(computeClockSkewMs(CREATED_AT_ISO, Number.NaN)).toBe(0);
  });
});

describe('MOB-09 role, ownership, flag, and deletion transitions', () => {
  it('auto-transitions from mode: undo to mode: flag at exactly 120s for creator', () => {
    const beforeExpiry = getUndoWindowState({
      createdAtIso: CREATED_AT_ISO,
      nowMs: CREATED_AT_MS + 119_999,
      actorUserId: TREASURER_ID,
      createdByUserId: TREASURER_ID,
      actorRole: 'treasurer',
    });
    expect(beforeExpiry.mode).toBe('undo');
    expect(beforeExpiry.canUndo).toBe(true);
    expect(beforeExpiry.canFlag).toBe(false);
    expect(beforeExpiry.undoLabel).toBe('Undo Mistake (1s left)');

    const atExpiry = getUndoWindowState({
      createdAtIso: CREATED_AT_ISO,
      nowMs: CREATED_AT_MS + 120_000,
      actorUserId: TREASURER_ID,
      createdByUserId: TREASURER_ID,
      actorRole: 'treasurer',
    });
    expect(atExpiry.mode).toBe('flag');
    expect(atExpiry.canUndo).toBe(false);
    expect(atExpiry.canFlag).toBe(true);
    expect(atExpiry.undoLabel).toBeNull();
  });

  it('returns mode: none for members, pending, and revoked users', () => {
    for (const actorRole of ['member', 'pending', 'revoked'] as const) {
      const state = getUndoWindowState({
        createdAtIso: CREATED_AT_ISO,
        nowMs: CREATED_AT_MS + 10_000,
        actorUserId: MEMBER_ID,
        createdByUserId: MEMBER_ID,
        actorRole,
      });
      expect(state.mode).toBe('none');
      expect(state.canUndo).toBe(false);
      expect(state.canFlag).toBe(false);
      expect(state.undoLabel).toBeNull();
    }
  });

  it('returns mode: flag immediately when treasurer or admin views another user entry', () => {
    const treasurerState = getUndoWindowState({
      createdAtIso: CREATED_AT_ISO,
      nowMs: CREATED_AT_MS + 10_000,
      actorUserId: OTHER_TREASURER_ID,
      createdByUserId: TREASURER_ID,
      actorRole: 'treasurer',
    });
    expect(treasurerState.mode).toBe('flag');
    expect(treasurerState.canUndo).toBe(false);
    expect(treasurerState.canFlag).toBe(true);
    expect(treasurerState.undoLabel).toBeNull();

    const adminState = getUndoWindowState({
      createdAtIso: CREATED_AT_ISO,
      nowMs: CREATED_AT_MS + 10_000,
      actorUserId: OTHER_TREASURER_ID,
      createdByUserId: TREASURER_ID,
      actorRole: 'admin',
    });
    expect(adminState.mode).toBe('flag');
    expect(adminState.canUndo).toBe(false);
    expect(adminState.canFlag).toBe(true);
  });

  it('allows admin who created the entry to quick-undo within 2 minutes', () => {
    const state = getUndoWindowState({
      createdAtIso: CREATED_AT_ISO,
      nowMs: CREATED_AT_MS + 60_000,
      actorUserId: TREASURER_ID,
      createdByUserId: TREASURER_ID,
      actorRole: 'admin',
    });
    expect(state.mode).toBe('undo');
    expect(state.canUndo).toBe(true);
    expect(state.undoLabel).toBe('Undo Mistake (1m 0s left)');
  });

  it('returns mode: none for already-flagged entries outside undo window and soft-deleted entries', () => {
    const flaggedAfterWindow = getUndoWindowState({
      createdAtIso: CREATED_AT_ISO,
      nowMs: CREATED_AT_MS + 130_000,
      actorUserId: TREASURER_ID,
      createdByUserId: TREASURER_ID,
      actorRole: 'treasurer',
      isFlagged: true,
    });
    expect(flaggedAfterWindow.mode).toBe('none');
    expect(flaggedAfterWindow.canUndo).toBe(false);
    expect(flaggedAfterWindow.canFlag).toBe(false);

    const flaggedByOther = getUndoWindowState({
      createdAtIso: CREATED_AT_ISO,
      nowMs: CREATED_AT_MS + 10_000,
      actorUserId: OTHER_TREASURER_ID,
      createdByUserId: TREASURER_ID,
      actorRole: 'treasurer',
      isFlagged: true,
    });
    expect(flaggedByOther.mode).toBe('none');

    const softDeleted = getUndoWindowState({
      createdAtIso: CREATED_AT_ISO,
      nowMs: CREATED_AT_MS + 10_000,
      actorUserId: TREASURER_ID,
      createdByUserId: TREASURER_ID,
      actorRole: 'treasurer',
      isDeleted: true,
    });
    expect(softDeleted.mode).toBe('none');
    expect(softDeleted.canUndo).toBe(false);
    expect(softDeleted.canFlag).toBe(false);
    expect(softDeleted.undoLabel).toBeNull();
  });
});

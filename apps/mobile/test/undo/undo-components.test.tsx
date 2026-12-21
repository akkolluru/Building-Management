import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Pressable, TextInput } from 'react-native';
import { SeniorButton, SeniorCard, StatusBadge } from '../../src/ui/index.js';
import {
  DEFAULT_QUICK_UNDO_REASON,
  EMPTY_FLAG_NOTE_ERROR,
  FLAG_MISTAKE_REASON_CHIPS,
  FlagMistakeModalView,
  getUndoWindowState,
  POST_SAVE_BANNER_DURATION_MS,
  PostSaveUndoBannerView,
  QUICK_UNDO_REASON_CHIPS,
  resolvePostSaveBannerState,
  TransactionUndoFlagControlsView,
  UndoReasonModalView,
  validateFlagNoteInput,
} from '../../src/undo/index.js';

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
  const children = el.props?.children;
  if (children !== undefined) {
    matches.push(...collectElementsByType(children, targetType));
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

const CREATED_AT_ISO = '2026-12-21T10:00:00.000Z';
const CREATED_AT_MS = Date.parse(CREATED_AT_ISO);
const TREASURER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('MOB-09 PostSaveUndoBanner', () => {
  it('shows Saved! banner with skew-adjusted countdown for 10s, then auto-hides while Ledger undo stays active for 120s', () => {
    const localAtSave = CREATED_AT_MS + 120_000; // Device clock 2m ahead
    const clockSkewMs = -120_000;

    const at5s = resolvePostSaveBannerState({
      visible: true,
      createdAtIso: CREATED_AT_ISO,
      bannerShownAtMs: localAtSave,
      nowMs: localAtSave + 5_000,
      clockSkewMs,
    });
    expect(at5s.shouldShow).toBe(true);
    expect(at5s.undoLabel).toBe('Undo Mistake (1m 55s left)');
    expect(at5s.remainingBannerMs).toBe(5_000);

    const at10s = resolvePostSaveBannerState({
      visible: true,
      createdAtIso: CREATED_AT_ISO,
      bannerShownAtMs: localAtSave,
      nowMs: localAtSave + POST_SAVE_BANNER_DURATION_MS,
      clockSkewMs,
    });
    expect(at10s.shouldShow).toBe(false);
    expect(at10s.remainingBannerMs).toBe(0);

    // Persistent Ledger/Detail undo remains available for the remaining 110s!
    const ledgerStateAt10s = getUndoWindowState({
      createdAtIso: CREATED_AT_ISO,
      nowMs: localAtSave + POST_SAVE_BANNER_DURATION_MS,
      clockSkewMs,
      actorUserId: TREASURER_ID,
      createdByUserId: TREASURER_ID,
      actorRole: 'treasurer',
    });
    expect(ledgerStateAt10s.mode).toBe('undo');
    expect(ledgerStateAt10s.undoLabel).toBe('Undo Mistake (1m 50s left)');
  });

  it('renders Saved!, countdown Undo button, and Dismiss button and wires press handlers', () => {
    const onPressUndo = vi.fn();
    const onDismiss = vi.fn();

    const tree = PostSaveUndoBannerView({
      visible: true,
      undoLabel: 'Undo Mistake (1m 55s left)',
      summaryText: '₹3,500 · Flat 101 maintenance',
      onPressUndo,
      onDismiss,
      testID: 'post-save-banner',
    });

    expect(tree).not.toBeNull();
    const cards = collectElementsByType(tree, SeniorCard);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.props.title).toBe('Saved!');
    expect(cards[0]?.props.subtitle).toBe('₹3,500 · Flat 101 maintenance');

    const buttons = collectElementsByType(tree, SeniorButton);
    expect(buttons).toHaveLength(2);
    expect(buttons[0]?.props.label).toBe('Undo Mistake (1m 55s left)');
    expect(buttons[1]?.props.label).toBe('Dismiss');

    (buttons[0]?.props.onPress as () => void)();
    (buttons[1]?.props.onPress as () => void)();
    expect(onPressUndo).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('renders null when hidden or countdown expired', () => {
    expect(
      PostSaveUndoBannerView({
        visible: false,
        undoLabel: 'Undo Mistake (1m 55s left)',
        onPressUndo: () => {},
        onDismiss: () => {},
      }),
    ).toBeNull();

    expect(
      PostSaveUndoBannerView({
        visible: true,
        undoLabel: null,
        onPressUndo: () => {},
        onDismiss: () => {},
      }),
    ).toBeNull();
  });
});

describe('MOB-09 UndoReasonModal', () => {
  it('renders 4 keyboard-free 1-tap reason chips plus Undo Now fallback with zero TextInput', () => {
    const onSelectReason = vi.fn();
    const onCancel = vi.fn();

    const tree = UndoReasonModalView({
      visible: true,
      undoLabel: 'Undo Mistake (1m 25s left)',
      entrySummary: '₹850 · Plumber repair',
      onSelectReason,
      onCancel,
      testID: 'undo-reason-modal',
    });

    expect(tree).not.toBeNull();
    // Keyboard-free: no TextInput elements
    expect(collectElementsByType(tree, TextInput)).toHaveLength(0);

    const buttons = collectElementsByType(tree, SeniorButton);
    const labels = buttons.map((b) => b.props.label);
    expect(labels).toEqual([...QUICK_UNDO_REASON_CHIPS, 'Undo Now', 'Keep Entry']);

    // Tap "Wrong flat" chip
    const wrongFlatBtn = buttons.find((b) => b.props.label === 'Wrong flat');
    (wrongFlatBtn?.props.onPress as () => void)();
    expect(onSelectReason).toHaveBeenCalledWith('Wrong flat');

    // Tap "Undo Now" fallback
    const undoNowBtn = buttons.find((b) => b.props.label === 'Undo Now');
    (undoNowBtn?.props.onPress as () => void)();
    expect(onSelectReason).toHaveBeenCalledWith(DEFAULT_QUICK_UNDO_REASON);

    // Tap "Keep Entry"
    const cancelBtn = buttons.find((b) => b.props.label === 'Keep Entry');
    (cancelBtn?.props.onPress as () => void)();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('displays error feedback when errorMessage is present', () => {
    const tree = UndoReasonModalView({
      visible: true,
      errorMessage: 'The 2-minute quick undo window has expired.',
      onSelectReason: () => {},
      onCancel: () => {},
    });

    expect(collectTextContent(tree)).toContain('The 2-minute quick undo window has expired.');
  });
});

describe('MOB-09 FlagMistakeModal', () => {
  it('validates flag note non-emptiness and trims whitespace', () => {
    expect(validateFlagNoteInput('')).toBeNull();
    expect(validateFlagNoteInput('   \n  ')).toBeNull();
    expect(validateFlagNoteInput('  Wrong amount  ')).toBe('Wrong amount');
    expect(EMPTY_FLAG_NOTE_ERROR.length).toBeGreaterThan(0);
  });

  it('renders quick-fill chips, TextInput, and Submit Flag CTA', () => {
    const onChangeFlagNote = vi.fn();
    const onSelectQuickChip = vi.fn();
    const onSubmit = vi.fn();
    const onCancel = vi.fn();

    const tree = FlagMistakeModalView({
      visible: true,
      flagNote: 'Wrong amount',
      entrySummary: '₹500 · Electricity bill',
      onChangeFlagNote,
      onSelectQuickChip,
      onSubmit,
      onCancel,
      testID: 'flag-mistake-modal',
    });

    const inputs = collectElementsByType(tree, TextInput);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.props.value).toBe('Wrong amount');

    const chips = collectElementsByType(tree, Pressable);
    expect(chips).toHaveLength(FLAG_MISTAKE_REASON_CHIPS.length);
    (chips[1]?.props.onPress as () => void)();
    expect(onSelectQuickChip).toHaveBeenCalledWith(FLAG_MISTAKE_REASON_CHIPS[1]);

    const buttons = collectElementsByType(tree, SeniorButton);
    expect(buttons.map((b) => b.props.label)).toEqual(['Submit Flag', 'Cancel']);

    (buttons[0]?.props.onPress as () => void)();
    (buttons[1]?.props.onPress as () => void)();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});

describe('MOB-09 TransactionUndoFlagControls', () => {
  it('renders Undo Mistake countdown within 120s and auto-transitions to Flag Mistake at 120s', () => {
    const onPressUndo = vi.fn();
    const onPressFlag = vi.fn();

    const activeState = getUndoWindowState({
      createdAtIso: CREATED_AT_ISO,
      nowMs: CREATED_AT_MS + 35_000,
      actorUserId: TREASURER_ID,
      createdByUserId: TREASURER_ID,
      actorRole: 'treasurer',
    });

    const undoTree = TransactionUndoFlagControlsView({
      windowState: activeState,
      onPressUndo,
      onPressFlag,
    });
    const undoButtons = collectElementsByType(undoTree, SeniorButton);
    expect(undoButtons).toHaveLength(1);
    expect(undoButtons[0]?.props.label).toBe('Undo Mistake (1m 25s left)');
    (undoButtons[0]?.props.onPress as () => void)();
    expect(onPressUndo).toHaveBeenCalledTimes(1);

    const expiredState = getUndoWindowState({
      createdAtIso: CREATED_AT_ISO,
      nowMs: CREATED_AT_MS + 120_000,
      actorUserId: TREASURER_ID,
      createdByUserId: TREASURER_ID,
      actorRole: 'treasurer',
    });

    const flagTree = TransactionUndoFlagControlsView({
      windowState: expiredState,
      onPressUndo,
      onPressFlag,
    });
    const flagButtons = collectElementsByType(flagTree, SeniorButton);
    expect(flagButtons).toHaveLength(1);
    expect(flagButtons[0]?.props.label).toBe('Flag Mistake');
    (flagButtons[0]?.props.onPress as () => void)();
    expect(onPressFlag).toHaveBeenCalledTimes(1);
  });

  it('renders null for member or flagged entries unless showFlaggedBadge is enabled', () => {
    const memberState = getUndoWindowState({
      createdAtIso: CREATED_AT_ISO,
      nowMs: CREATED_AT_MS + 10_000,
      actorUserId: TREASURER_ID,
      createdByUserId: TREASURER_ID,
      actorRole: 'member',
    });
    expect(
      TransactionUndoFlagControlsView({
        windowState: memberState,
        onPressUndo: () => {},
        onPressFlag: () => {},
      }),
    ).toBeNull();

    const flaggedState = getUndoWindowState({
      createdAtIso: CREATED_AT_ISO,
      nowMs: CREATED_AT_MS + 130_000,
      actorUserId: TREASURER_ID,
      createdByUserId: TREASURER_ID,
      actorRole: 'treasurer',
      isFlagged: true,
    });
    expect(
      TransactionUndoFlagControlsView({
        windowState: flaggedState,
        isFlagged: true,
        onPressUndo: () => {},
        onPressFlag: () => {},
      }),
    ).toBeNull();

    const badgeTree = TransactionUndoFlagControlsView({
      windowState: flaggedState,
      isFlagged: true,
      showFlaggedBadge: true,
      onPressUndo: () => {},
      onPressFlag: () => {},
    });
    const badges = collectElementsByType(badgeTree, StatusBadge);
    expect(badges).toHaveLength(1);
    expect(badges[0]?.props.status).toBe('Flagged');
  });
});

// Keep React import used cleanly under strict TypeScript + JSX runtime checks
void React;

import {
  type FlatMaintenanceGridRowDto,
  type FlatOpenDueDto,
  parseInrStringToPaise,
  type UserRole,
} from '@repo/shared';
import React from 'react';
import { Text } from 'react-native';
import { describe, expect, it, vi } from 'vitest';
import {
  canShowCollectShortcut,
  COLLECT_BUTTON_LABEL,
  CollectShortcutButton,
  getCollectButtonState,
  loadMaintenanceCollectPrefill,
  type MaintenanceCollectRpcClient,
  OFFLINE_COLLECT_CUE,
} from '../../src/maintenance-collect/index.js';
import { resolveButtonMinHeight, SeniorButton } from '../../src/ui/index.js';

const FLAT_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_FLAT_ID = '33333333-3333-4333-8333-333333333333';

function makeGridRow(
  overrides: Partial<FlatMaintenanceGridRowDto> = {},
): FlatMaintenanceGridRowDto {
  return {
    flat_id: FLAT_ID,
    flat_number: '101',
    sort_order: 1,
    resident_name_snapshot: 'Ramesh Sharma',
    is_vacant: false,
    due_paise: 250000,
    net_paid_paise: 0,
    flat_collected_paise: 0,
    flat_pending_paise: 250000,
    is_exempt: false,
    status: 'Pending',
    cumulative_arrears_paise: 250000,
    ...overrides,
  };
}

function makeOpenDue(overrides: Partial<FlatOpenDueDto> = {}): FlatOpenDueDto {
  return {
    flat_id: FLAT_ID,
    billing_month: '2026-12',
    due_paise: 250000,
    net_paid_paise: 0,
    pending_paise: 250000,
    is_vacant: false,
    is_exempt: false,
    ...overrides,
  };
}

function collectElementsByType(
  node: React.ReactNode,
  targetType: unknown,
): React.ReactElement<Record<string, unknown>>[] {
  const results: React.ReactElement<Record<string, unknown>>[] = [];

  const visit = (current: React.ReactNode): void => {
    if (current === null || current === undefined || typeof current === 'boolean') {
      return;
    }
    if (Array.isArray(current)) {
      for (const child of current) {
        visit(child);
      }
      return;
    }
    if (React.isValidElement(current)) {
      const el = current as React.ReactElement<Record<string, unknown>>;
      if (el.type === targetType) {
        results.push(el);
      }
      visit(el.props.children as React.ReactNode);
    }
  };

  visit(node);
  return results;
}

describe('canShowCollectShortcut & getCollectButtonState', () => {
  it('allows Collect shortcut only for treasurer and admin roles', () => {
    const pendingRow = makeGridRow({ status: 'Pending', flat_pending_paise: 250000 });

    const allowedRoles: UserRole[] = ['treasurer', 'admin'];
    const deniedRoles: UserRole[] = ['member', 'pending', 'revoked'];

    for (const role of allowedRoles) {
      expect(canShowCollectShortcut(role, pendingRow)).toBe(true);
    }
    for (const role of deniedRoles) {
      expect(canShowCollectShortcut(role, pendingRow)).toBe(false);
    }
  });

  it('allows Collect shortcut only for Pending and Partial statuses with pending > 0', () => {
    expect(
      canShowCollectShortcut(
        'treasurer',
        makeGridRow({ status: 'Pending', flat_pending_paise: 250000 }),
      ),
    ).toBe(true);
    expect(
      canShowCollectShortcut(
        'admin',
        makeGridRow({
          status: 'Partial',
          net_paid_paise: 100000,
          flat_collected_paise: 100000,
          flat_pending_paise: 150000,
        }),
      ),
    ).toBe(true);

    expect(
      canShowCollectShortcut('treasurer', makeGridRow({ status: 'Paid', flat_pending_paise: 0 })),
    ).toBe(false);
    expect(
      canShowCollectShortcut(
        'admin',
        makeGridRow({ status: 'Exempt', due_paise: 0, flat_pending_paise: 0, is_exempt: true }),
      ),
    ).toBe(false);
    expect(
      canShowCollectShortcut(
        'treasurer',
        makeGridRow({ status: 'Pending', flat_pending_paise: 0 }),
      ),
    ).toBe(false);
    expect(canShowCollectShortcut('treasurer', { status: 'Partial', pending_paise: 50000 })).toBe(
      true,
    );
  });

  it('returns exact online, offline, and hidden button states', () => {
    const partialRow = makeGridRow({ status: 'Partial', flat_pending_paise: 125000 });

    expect(getCollectButtonState({ role: 'member', row: partialRow, isOnline: true })).toEqual({
      visible: false,
      disabled: true,
      offlineCue: null,
    });

    expect(getCollectButtonState({ role: 'treasurer', row: partialRow, isOnline: true })).toEqual({
      visible: true,
      disabled: false,
      offlineCue: null,
    });

    expect(getCollectButtonState({ role: 'admin', row: partialRow, isOnline: false })).toEqual({
      visible: true,
      disabled: true,
      offlineCue: OFFLINE_COLLECT_CUE,
    });
  });
});

describe('loadMaintenanceCollectPrefill', () => {
  it('rejects immediately when offline without calling RPC', async () => {
    const rpcSpy = vi.fn<MaintenanceCollectRpcClient['rpc']>();
    const client: MaintenanceCollectRpcClient = { rpc: rpcSpy };

    await expect(
      loadMaintenanceCollectPrefill({
        client,
        flatId: FLAT_ID,
        flatNumber: '101',
        selectedMonth: '2026-12',
        fallbackPendingPaise: 250000,
        isOnline: false,
      }),
    ).rejects.toThrow(OFFLINE_COLLECT_CUE);

    expect(rpcSpy).not.toHaveBeenCalled();
  });

  it('calls get_flat_open_dues, validates Zod payload, and builds exact decimal prefill', async () => {
    const openDuesPayload: FlatOpenDueDto[] = [
      makeOpenDue({ billing_month: '2026-11', pending_paise: 100000 }),
      makeOpenDue({ billing_month: '2026-12', due_paise: 250050, pending_paise: 250050 }),
    ];

    const rpcSpy = vi.fn<MaintenanceCollectRpcClient['rpc']>(async () => ({
      data: openDuesPayload,
      error: null,
    }));

    const prefill = await loadMaintenanceCollectPrefill({
      client: { rpc: rpcSpy },
      flatId: FLAT_ID,
      flatNumber: ' 101 ',
      selectedMonth: '2026-12',
      fallbackPendingPaise: 200000,
      isOnline: true,
    });

    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(rpcSpy).toHaveBeenCalledWith('get_flat_open_dues', { p_flat_id: FLAT_ID });

    expect(prefill).toEqual({
      type: 'credit',
      categorySlug: 'monthly_maintenance',
      flatId: FLAT_ID,
      flatNumber: '101',
      billingMonth: '2026-12',
      suggestedAmountPaise: 250050,
      suggestedAmountInr: '2500.50',
      preferredMonths: ['2026-12'],
      openDues: openDuesPayload,
      description: 'Maintenance - Flat 101 (2026-12)',
    });
    expect(parseInrStringToPaise(prefill.suggestedAmountInr)).toBe(250050);
  });

  it('formats whole-rupee amounts without trailing decimals or commas', async () => {
    const rpcSpy = vi.fn<MaintenanceCollectRpcClient['rpc']>(async () => ({
      data: [makeOpenDue({ billing_month: '2026-12', pending_paise: 1250000 })],
      error: null,
    }));

    const prefill = await loadMaintenanceCollectPrefill({
      client: { rpc: rpcSpy },
      flatId: FLAT_ID,
      flatNumber: '202',
      selectedMonth: '2026-12',
      fallbackPendingPaise: 1250000,
      isOnline: true,
    });

    expect(prefill.suggestedAmountInr).toBe('12500');
    expect(prefill.suggestedAmountInr).not.toContain(',');
    expect(parseInrStringToPaise(prefill.suggestedAmountInr)).toBe(1250000);
  });

  it('falls back to fallbackPendingPaise and then first positive open due when selected month has 0 pending', async () => {
    const openDuesPayload: FlatOpenDueDto[] = [
      makeOpenDue({ billing_month: '2026-10', pending_paise: 150000 }),
      makeOpenDue({ billing_month: '2026-12', net_paid_paise: 250000, pending_paise: 0 }),
    ];

    const rpcSpy = vi.fn<MaintenanceCollectRpcClient['rpc']>(async () => ({
      data: openDuesPayload,
      error: null,
    }));

    const withFallback = await loadMaintenanceCollectPrefill({
      client: { rpc: rpcSpy },
      flatId: FLAT_ID,
      flatNumber: '101',
      selectedMonth: '2026-12',
      fallbackPendingPaise: 250000,
      isOnline: true,
    });
    expect(withFallback.suggestedAmountPaise).toBe(250000);
    expect(withFallback.suggestedAmountInr).toBe('2500');

    const withFirstOpenDue = await loadMaintenanceCollectPrefill({
      client: { rpc: rpcSpy },
      flatId: FLAT_ID,
      flatNumber: '101',
      selectedMonth: '2026-12',
      fallbackPendingPaise: 0,
      isOnline: true,
    });
    expect(withFirstOpenDue.suggestedAmountPaise).toBe(150000);
    expect(withFirstOpenDue.suggestedAmountInr).toBe('1500');
  });

  it('rejects RPC errors and malformed Zod payloads', async () => {
    await expect(
      loadMaintenanceCollectPrefill({
        client: {
          rpc: async () => ({ data: null, error: { message: 'permission denied' } }),
        },
        flatId: FLAT_ID,
        flatNumber: '101',
        selectedMonth: '2026-12',
        fallbackPendingPaise: 250000,
        isOnline: true,
      }),
    ).rejects.toThrow(/permission denied/);

    const malformedPayloads: unknown[] = [
      null,
      {},
      [{ flat_id: 'not-a-uuid', billing_month: '2026-12' }],
      [{ ...makeOpenDue(), billing_month: '2026-13' }],
      [{ ...makeOpenDue(), pending_paise: -100 }],
      [{ ...makeOpenDue(), due_paise: 12.5 }],
      [makeOpenDue({ flat_id: OTHER_FLAT_ID })],
    ];

    for (const badPayload of malformedPayloads) {
      await expect(
        loadMaintenanceCollectPrefill({
          client: { rpc: async () => ({ data: badPayload, error: null }) },
          flatId: FLAT_ID,
          flatNumber: '101',
          selectedMonth: '2026-12',
          fallbackPendingPaise: 250000,
          isOnline: true,
        }),
      ).rejects.toThrow(/Invalid get_flat_open_dues\(\) payload/);
    }
  });

  it('rejects invalid input arguments and zero total collectable dues', async () => {
    const rpcSpy = vi.fn<MaintenanceCollectRpcClient['rpc']>(async () => ({
      data: [makeOpenDue({ pending_paise: 0, net_paid_paise: 250000 })],
      error: null,
    }));

    await expect(
      loadMaintenanceCollectPrefill({
        client: { rpc: rpcSpy },
        flatId: 'bad-id',
        flatNumber: '101',
        selectedMonth: '2026-12',
        fallbackPendingPaise: 250000,
        isOnline: true,
      }),
    ).rejects.toThrow(/Invalid flatId/);

    await expect(
      loadMaintenanceCollectPrefill({
        client: { rpc: rpcSpy },
        flatId: FLAT_ID,
        flatNumber: '101',
        selectedMonth: '2026-12',
        fallbackPendingPaise: 0,
        isOnline: true,
      }),
    ).rejects.toThrow(/No collectable maintenance due/);
  });
});

describe('CollectShortcutButton component', () => {
  it('renders nothing for non-treasurer/admin roles or Paid/Exempt flats', () => {
    const pendingRow = makeGridRow({ status: 'Pending', flat_pending_paise: 250000 });
    const paidRow = makeGridRow({ status: 'Paid', flat_pending_paise: 0 });
    const exemptRow = makeGridRow({
      status: 'Exempt',
      due_paise: 0,
      flat_pending_paise: 0,
      is_exempt: true,
    });

    expect(
      CollectShortcutButton({
        role: 'member',
        row: pendingRow,
        isOnline: true,
        onPress: () => {},
      }),
    ).toBeNull();

    expect(
      CollectShortcutButton({
        role: 'treasurer',
        row: paidRow,
        isOnline: true,
        onPress: () => {},
      }),
    ).toBeNull();

    expect(
      CollectShortcutButton({
        role: 'admin',
        row: exemptRow,
        isOnline: true,
        onPress: () => {},
      }),
    ).toBeNull();
  });

  it('renders >= 48dp SeniorButton online and invokes onPress', () => {
    const onPress = vi.fn();
    const element = CollectShortcutButton({
      role: 'treasurer',
      row: makeGridRow({ status: 'Pending', flat_pending_paise: 250000 }),
      isOnline: true,
      onPress,
      flatNumber: '101',
      testID: 'collect-flat-101',
    });

    expect(element).not.toBeNull();
    const buttons = collectElementsByType(element, SeniorButton);
    expect(buttons).toHaveLength(1);

    const btn = buttons[0]!;
    expect(btn.props.label).toBe(COLLECT_BUTTON_LABEL);
    expect(btn.props.disabled).toBe(false);
    expect(btn.props.loading).toBe(false);
    expect(resolveButtonMinHeight('primary')).toBeGreaterThanOrEqual(48);

    const texts = collectElementsByType(element, Text);
    expect(texts).toHaveLength(0);

    (btn.props.onPress as () => void)();
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('forwards loading state to SeniorButton', () => {
    const element = CollectShortcutButton({
      role: 'admin',
      row: makeGridRow({ status: 'Partial', flat_pending_paise: 100000 }),
      isOnline: true,
      loading: true,
      onPress: () => {},
    });

    const buttons = collectElementsByType(element, SeniorButton);
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.props.loading).toBe(true);
    expect(buttons[0]?.props.disabled).toBe(false);
  });

  it('disables button and renders 1-line OFFLINE_COLLECT_CUE below when offline', () => {
    const element = CollectShortcutButton({
      role: 'treasurer',
      row: makeGridRow({ status: 'Pending', flat_pending_paise: 250000 }),
      isOnline: false,
      onPress: () => {},
      testID: 'collect-flat-101',
    });

    const buttons = collectElementsByType(element, SeniorButton);
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.props.disabled).toBe(true);

    const texts = collectElementsByType(element, Text);
    expect(texts).toHaveLength(1);
    expect(texts[0]?.props.numberOfLines).toBe(1);
    expect(texts[0]?.props.children).toBe(OFFLINE_COLLECT_CUE);
  });
});

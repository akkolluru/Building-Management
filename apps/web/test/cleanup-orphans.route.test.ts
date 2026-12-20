import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockCleanupOrphanedStorageObjects } = vi.hoisted(() => ({
  mockCleanupOrphanedStorageObjects: vi.fn(),
}));

vi.mock('@/lib/supabase/service-role', () => ({
  cleanupOrphanedStorageObjects: mockCleanupOrphanedStorageObjects,
}));

import { dynamic, GET } from '@/app/api/cron/cleanup-orphans/route';
import {
  type CleanupOrphansSummary,
  MAX_OBJECTS_PER_RUN,
  REFERENCE_QUERY_CHUNK_SIZE,
  runOrphanStorageCleanup,
} from '@/lib/cron/cleanup-orphans';

interface MockStorageObject {
  path: string;
  id: string;
  created_at: string | null;
}

interface MockTransactionRow {
  receipt_storage_path: string | null;
  deleted_at: string | null;
}

interface MockAiParseLogRow {
  id: string;
  input_mode: 'voice' | 'text';
  status: 'parsed' | 'failed' | 'partially_confirmed' | 'confirmed' | 'discarded';
  audio_storage_path: string | null;
  audio_purged_at: string | null;
  created_at: string;
}

/**
 * In-memory faithful simulator of Supabase Storage (with virtual folders + pagination),
 * `public.transactions` (active + soft-deleted), `public.ai_parse_logs`, and the
 * `claim_expired_voice_logs_for_purge` RPC predicate.
 */
function createInMemorySupabase(seed: {
  now: Date;
  receiptObjects?: MockStorageObject[];
  voiceObjects?: MockStorageObject[];
  transactions?: MockTransactionRow[];
  aiParseLogs?: MockAiParseLogRow[];
  failTransactionsQuery?: boolean;
  failVoiceLogsQuery?: boolean;
  failBucketList?: 'receipts' | 'voice-notes';
}) {
  const buckets: Record<'receipts' | 'voice-notes', Map<string, MockStorageObject>> = {
    receipts: new Map((seed.receiptObjects ?? []).map((o) => [o.path, { ...o }])),
    'voice-notes': new Map((seed.voiceObjects ?? []).map((o) => [o.path, { ...o }])),
  };
  const transactions = (seed.transactions ?? []).map((t) => ({ ...t }));
  const aiParseLogs = (seed.aiParseLogs ?? []).map((l) => ({ ...l }));
  const removedCalls: Array<{ bucket: 'receipts' | 'voice-notes'; paths: string[] }> = [];
  const inQueryChunkSizes: number[] = [];

  const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

  const client = {
    rpc: vi.fn(async (fnName: string, params: { p_limit: number }) => {
      if (fnName !== 'claim_expired_voice_logs_for_purge') {
        return { data: null, error: { message: `Unexpected RPC: ${fnName}` } };
      }
      const cutoffMs = seed.now.getTime() - THIRTY_DAYS_MS;
      const eligible = aiParseLogs
        .filter((l) => {
          if (l.input_mode !== 'voice') return false;
          if (!l.audio_storage_path || l.audio_purged_at !== null) return false;
          if (l.status !== 'discarded' && l.status !== 'failed') return false;
          if (Date.parse(l.created_at) >= cutoffMs) return false;
          const hasNonExpiredSibling = aiParseLogs.some(
            (other) =>
              other.id !== l.id &&
              other.audio_storage_path === l.audio_storage_path &&
              other.status !== 'discarded' &&
              other.status !== 'failed',
          );
          return !hasNonExpiredSibling;
        })
        .sort(
          (a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id.localeCompare(b.id),
        )
        .slice(0, Math.min(params.p_limit, 100));

      const claimed = eligible.map((row) => {
        const origPath = row.audio_storage_path;
        row.audio_purged_at = seed.now.toISOString();
        row.audio_storage_path = null;
        return { id: row.id, audio_storage_path: origPath };
      });

      return { data: claimed, error: null };
    }),

    from: vi.fn((table: string) => ({
      select: vi.fn(() => ({
        in: vi.fn((col: string, values: string[]) => {
          inQueryChunkSizes.push(values.length);
          const buildResult = (excludeDiscardedAndFailed: boolean) => {
            if (table === 'transactions') {
              if (seed.failTransactionsQuery) {
                return Promise.resolve({
                  data: null,
                  error: { message: 'transactions query outage' },
                });
              }
              const matched = transactions
                .filter(
                  (t) =>
                    col === 'receipt_storage_path' &&
                    t.receipt_storage_path &&
                    values.includes(t.receipt_storage_path),
                )
                .map((t) => ({ receipt_storage_path: t.receipt_storage_path }));
              return Promise.resolve({ data: matched, error: null });
            }

            if (table === 'ai_parse_logs') {
              if (seed.failVoiceLogsQuery) {
                return Promise.resolve({
                  data: null,
                  error: { message: 'ai_parse_logs query outage' },
                });
              }
              const matched = aiParseLogs
                .filter((l) => {
                  if (col !== 'audio_storage_path' || !l.audio_storage_path) return false;
                  if (!values.includes(l.audio_storage_path)) return false;
                  if (
                    excludeDiscardedAndFailed &&
                    (l.status === 'discarded' || l.status === 'failed')
                  ) {
                    return false;
                  }
                  return true;
                })
                .map((l) => ({ audio_storage_path: l.audio_storage_path, status: l.status }));
              return Promise.resolve({ data: matched, error: null });
            }

            return Promise.resolve({ data: [], error: null });
          };

          const basePromise = buildResult(false);
          return Object.assign(basePromise, {
            not: vi.fn(() => buildResult(true)),
          });
        }),
      })),
    })),

    storage: {
      from: vi.fn((bucket: 'receipts' | 'voice-notes') => ({
        list: vi.fn(
          async (
            prefix = '',
            opts?: { limit?: number; offset?: number; sortBy?: { column: string; order: string } },
          ) => {
            if (seed.failBucketList === bucket) {
              return { data: null, error: { message: `${bucket} list unavailable` } };
            }
            const normalizedPrefix = prefix ? `${prefix}/` : '';
            const folderNames = new Set<string>();
            const fileEntries: Array<{
              name: string;
              id: string | null;
              created_at: string | null;
              metadata: Record<string, unknown> | null;
            }> = [];

            for (const obj of buckets[bucket].values()) {
              if (!obj.path.startsWith(normalizedPrefix)) {
                continue;
              }
              const remainder = obj.path.slice(normalizedPrefix.length);
              const slashIdx = remainder.indexOf('/');
              if (slashIdx === -1) {
                fileEntries.push({
                  name: remainder,
                  id: obj.id,
                  created_at: obj.created_at,
                  metadata: { size: 128 },
                });
              } else {
                folderNames.add(remainder.slice(0, slashIdx));
              }
            }

            const folderEntries = Array.from(folderNames).map((name) => ({
              name,
              id: null,
              created_at: null,
              metadata: null,
            }));

            const combined = [...folderEntries, ...fileEntries].sort((a, b) =>
              a.name.localeCompare(b.name),
            );
            const offset = opts?.offset ?? 0;
            const limit = opts?.limit ?? 100;
            return { data: combined.slice(offset, offset + limit), error: null };
          },
        ),

        remove: vi.fn(async (paths: string[]) => {
          removedCalls.push({ bucket, paths: [...paths] });
          const deleted: Array<{ name: string }> = [];
          for (const p of paths) {
            if (buckets[bucket].delete(p)) {
              deleted.push({ name: p });
            }
          }
          return { data: deleted, error: null };
        }),
      })),
    },
  };

  return {
    client: client as unknown as SupabaseClient,
    buckets,
    aiParseLogs,
    removedCalls,
    inQueryChunkSizes,
  };
}

describe('GET /api/cron/cleanup-orphans route unit tests', () => {
  const originalCronSecret = process.env.CRON_SECRET;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = 'test-cron-secret-value-2026';
  });

  afterEach(() => {
    if (originalCronSecret === undefined) {
      delete process.env.CRON_SECRET;
    } else {
      process.env.CRON_SECRET = originalCronSecret;
    }
  });

  it('declares dynamic = force-dynamic', () => {
    expect(dynamic).toBe('force-dynamic');
  });

  it('returns 401 with Cache-Control no-store on missing, malformed, or wrong Bearer secret without invoking cleanup', async () => {
    const unauthorizedRequests = [
      new Request('https://example.com/api/cron/cleanup-orphans'),
      new Request('https://example.com/api/cron/cleanup-orphans', {
        headers: { authorization: 'Basic test-cron-secret-value-2026' },
      }),
      new Request('https://example.com/api/cron/cleanup-orphans', {
        headers: { authorization: 'Bearer   ' },
      }),
      new Request('https://example.com/api/cron/cleanup-orphans', {
        headers: { authorization: 'Bearer wrong-secret' },
      }),
      new Request('https://example.com/api/cron/cleanup-orphans', {
        headers: { authorization: 'Bearer test-cron-secret-value-2027' },
      }),
    ];

    for (const req of unauthorizedRequests) {
      const res = await GET(req);
      expect(res.status).toBe(401);
      expect(res.headers.get('cache-control')).toContain('no-store');
      expect(await res.json()).toEqual({ ok: false, error: 'Unauthorized' });
    }

    expect(mockCleanupOrphanedStorageObjects).not.toHaveBeenCalled();
  });

  it('fails closed with 401 when CRON_SECRET env var is unset', async () => {
    delete process.env.CRON_SECRET;

    const res = await GET(
      new Request('https://example.com/api/cron/cleanup-orphans', {
        headers: { authorization: 'Bearer anything' },
      }),
    );

    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(mockCleanupOrphanedStorageObjects).not.toHaveBeenCalled();
  });

  it('returns 200 { ok: true, ...summary } with Cache-Control no-store on valid Bearer secret', async () => {
    const mockSummary: CleanupOrphansSummary = {
      expiredVoiceLogsClaimed: 2,
      expiredVoiceFilesDeleted: 2,
      orphanReceiptsDeleted: 3,
      orphanVoiceFilesDeleted: 1,
      totalDeleted: 6,
      capReached: false,
      errors: [],
    };
    mockCleanupOrphanedStorageObjects.mockResolvedValue(mockSummary);

    const res = await GET(
      new Request('https://example.com/api/cron/cleanup-orphans', {
        headers: { authorization: 'Bearer test-cron-secret-value-2026' },
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(await res.json()).toEqual({ ok: true, ...mockSummary });
    expect(mockCleanupOrphanedStorageObjects).toHaveBeenCalledTimes(1);
  });

  it('returns 500 { ok: false, error } with Cache-Control no-store on failure without leaking internals', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mockCleanupOrphanedStorageObjects.mockRejectedValue(
        new Error('storage failure with secret postgres://admin:pw@db'),
      );

      const res = await GET(
        new Request('https://example.com/api/cron/cleanup-orphans', {
          headers: { authorization: 'Bearer test-cron-secret-value-2026' },
        }),
      );
      const body = await res.json();

      expect(res.status).toBe(500);
      expect(res.headers.get('cache-control')).toContain('no-store');
      expect(body).toEqual({ ok: false, error: 'Storage orphan cleanup failed.' });
      expect(JSON.stringify(body)).not.toContain('postgres://');
      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});

describe('runOrphanStorageCleanup unit tests — all 8 boundary cases & cap', () => {
  const NOW = new Date('2026-12-21T00:00:00.000Z');
  const OLD_96H = new Date(NOW.getTime() - 96 * 60 * 60 * 1000).toISOString();
  const RECENT_24H = new Date(NOW.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const OLD_35D = new Date(NOW.getTime() - 35 * 24 * 60 * 60 * 1000).toISOString();
  const RECENT_10D = new Date(NOW.getTime() - 10 * 24 * 60 * 60 * 1000).toISOString();

  it('enforces all 8 boundary cases simultaneously in a single run', async () => {
    const userA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const userB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    const pathActiveReceipt = `${userA}/11111111-1111-4111-8111-111111111111.jpg`;
    const pathSoftDeletedReceipt = `${userA}/22222222-2222-4222-8222-222222222222.png`;
    const pathRecentUnlinkedReceipt = `${userB}/33333333-3333-4333-8333-333333333333.webp`;
    const pathOldUnlinkedReceipt = `${userB}/44444444-4444-4444-8444-444444444444.jpg`;

    const pathRecentUnlinkedVoice = `${userA}/55555555-5555-4555-8555-555555555555.m4a`;
    const pathOldUnlinkedVoice = `${userA}/66666666-6666-4666-8666-666666666666.m4a`;
    const pathRetriedVoice = `${userB}/77777777-7777-4777-8777-777777777777.m4a`;
    const pathExpiredDiscardedVoice = `${userB}/88888888-8888-4888-8888-888888888888.m4a`;

    const sim = createInMemorySupabase({
      now: NOW,
      receiptObjects: [
        // Case 1: Active transaction's receipt (>72h old) -> KEPT
        { path: pathActiveReceipt, id: 'r1', created_at: OLD_96H },
        // Case 2: Soft-deleted transaction's receipt (>72h old) -> KEPT
        { path: pathSoftDeletedReceipt, id: 'r2', created_at: OLD_96H },
        // Case 3: Unlinked receipt <72h old -> KEPT
        { path: pathRecentUnlinkedReceipt, id: 'r3', created_at: RECENT_24H },
        // Case 4: Unlinked receipt >72h old -> DELETED
        { path: pathOldUnlinkedReceipt, id: 'r4', created_at: OLD_96H },
      ],
      voiceObjects: [
        // Case 5: Unlinked voice-note <72h old -> KEPT
        { path: pathRecentUnlinkedVoice, id: 'v1', created_at: RECENT_24H },
        // Case 6: Unlinked voice-note >72h old -> DELETED
        { path: pathOldUnlinkedVoice, id: 'v2', created_at: OLD_96H },
        // Case 7: Retried voice-note (log 1 failed >30d, log 2 confirmed on same path) -> KEPT
        { path: pathRetriedVoice, id: 'v3', created_at: OLD_35D },
        // Case 8: Solely-discarded/failed voice-note >30d old -> claimed & DELETED
        { path: pathExpiredDiscardedVoice, id: 'v4', created_at: OLD_35D },
      ],
      transactions: [
        { receipt_storage_path: pathActiveReceipt, deleted_at: null },
        { receipt_storage_path: pathSoftDeletedReceipt, deleted_at: RECENT_24H },
      ],
      aiParseLogs: [
        // Case 7: Retried voice-note (failed >30d + confirmed on same path)
        {
          id: 'log-retried-failed',
          input_mode: 'voice',
          status: 'failed',
          audio_storage_path: pathRetriedVoice,
          audio_purged_at: null,
          created_at: OLD_35D,
        },
        {
          id: 'log-retried-confirmed',
          input_mode: 'voice',
          status: 'confirmed',
          audio_storage_path: pathRetriedVoice,
          audio_purged_at: null,
          created_at: RECENT_10D,
        },
        // Case 8: Solely-discarded voice-note >30d old
        {
          id: 'log-expired-discarded',
          input_mode: 'voice',
          status: 'discarded',
          audio_storage_path: pathExpiredDiscardedVoice,
          audio_purged_at: null,
          created_at: OLD_35D,
        },
      ],
    });

    const summary = await runOrphanStorageCleanup(sim.client, { now: NOW });

    expect(summary).toEqual({
      expiredVoiceLogsClaimed: 1,
      expiredVoiceFilesDeleted: 1,
      orphanReceiptsDeleted: 1,
      orphanVoiceFilesDeleted: 1,
      totalDeleted: 3,
      capReached: false,
      errors: [],
    });

    // Verify KEPT objects still exist in buckets
    expect(sim.buckets.receipts.has(pathActiveReceipt)).toBe(true); // Case 1
    expect(sim.buckets.receipts.has(pathSoftDeletedReceipt)).toBe(true); // Case 2
    expect(sim.buckets.receipts.has(pathRecentUnlinkedReceipt)).toBe(true); // Case 3
    expect(sim.buckets['voice-notes'].has(pathRecentUnlinkedVoice)).toBe(true); // Case 5
    expect(sim.buckets['voice-notes'].has(pathRetriedVoice)).toBe(true); // Case 7

    // Verify DELETED objects were removed from buckets
    expect(sim.buckets.receipts.has(pathOldUnlinkedReceipt)).toBe(false); // Case 4
    expect(sim.buckets['voice-notes'].has(pathOldUnlinkedVoice)).toBe(false); // Case 6
    expect(sim.buckets['voice-notes'].has(pathExpiredDiscardedVoice)).toBe(false); // Case 8

    // Verify Case 7 logs were NOT purged
    const retriedFailedLog = sim.aiParseLogs.find((l) => l.id === 'log-retried-failed');
    expect(retriedFailedLog?.audio_purged_at).toBeNull();
    expect(retriedFailedLog?.audio_storage_path).toBe(pathRetriedVoice);

    // Verify Case 8 log WAS claimed & purged
    const expiredLog = sim.aiParseLogs.find((l) => l.id === 'log-expired-discarded');
    expect(expiredLog?.audio_purged_at).not.toBeNull();
    expect(expiredLog?.audio_storage_path).toBeNull();
  });

  it('honors the strict 100-object per-run cap and sets capReached: true when >100 objects are eligible', async () => {
    const userId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const receiptObjects: MockStorageObject[] = Array.from({ length: 120 }, (_, i) => ({
      path: `${userId}/receipt-${String(i).padStart(3, '0')}.jpg`,
      id: `obj-${i}`,
      created_at: OLD_96H,
    }));

    const sim = createInMemorySupabase({
      now: NOW,
      receiptObjects,
    });

    const firstRun = await runOrphanStorageCleanup(sim.client, { now: NOW });
    expect(REFERENCE_QUERY_CHUNK_SIZE).toBeLessThanOrEqual(25);
    expect(sim.inQueryChunkSizes.length).toBeGreaterThanOrEqual(5);
    expect(Math.max(...sim.inQueryChunkSizes)).toBeLessThanOrEqual(REFERENCE_QUERY_CHUNK_SIZE);
    expect(firstRun.orphanReceiptsDeleted).toBe(MAX_OBJECTS_PER_RUN);
    expect(firstRun.totalDeleted).toBe(MAX_OBJECTS_PER_RUN);
    expect(firstRun.capReached).toBe(true);
    expect(firstRun.errors).toEqual([]);
    expect(sim.buckets.receipts.size).toBe(20);

    // Second run clears the remaining 20 objects
    const secondRun = await runOrphanStorageCleanup(sim.client, { now: NOW });
    expect(secondRun.orphanReceiptsDeleted).toBe(20);
    expect(secondRun.totalDeleted).toBe(20);
    expect(secondRun.capReached).toBe(false);
    expect(sim.buckets.receipts.size).toBe(0);
  });

  it('deduplicates expired voice-note paths shared across multiple discarded/failed logs', async () => {
    const sharedPath = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd/shared.m4a';
    const sim = createInMemorySupabase({
      now: NOW,
      voiceObjects: [{ path: sharedPath, id: 'v-shared', created_at: OLD_35D }],
      aiParseLogs: [
        {
          id: 'log-1',
          input_mode: 'voice',
          status: 'failed',
          audio_storage_path: sharedPath,
          audio_purged_at: null,
          created_at: OLD_35D,
        },
        {
          id: 'log-2',
          input_mode: 'voice',
          status: 'discarded',
          audio_storage_path: sharedPath,
          audio_purged_at: null,
          created_at: OLD_35D,
        },
      ],
    });

    const summary = await runOrphanStorageCleanup(sim.client, { now: NOW });
    expect(summary.expiredVoiceLogsClaimed).toBe(2);
    expect(summary.expiredVoiceFilesDeleted).toBe(1);
    expect(summary.totalDeleted).toBe(1);
    expect(sim.buckets['voice-notes'].size).toBe(0);
    expect(sim.removedCalls).toEqual([{ bucket: 'voice-notes', paths: [sharedPath] }]);
  });

  it('ignores objects with missing/invalid created_at, placeholders, or unsafe traversal segments', async () => {
    const userId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const sim = createInMemorySupabase({
      now: NOW,
      receiptObjects: [
        { path: `${userId}/missing-date.jpg`, id: 'r-null', created_at: null },
        { path: `${userId}/invalid-date.jpg`, id: 'r-bad', created_at: 'not-a-timestamp' },
        { path: `${userId}/.emptyFolderPlaceholder`, id: 'r-placeholder', created_at: OLD_96H },
        { path: `${userId}/..evil.jpg`, id: 'r-traversal', created_at: OLD_96H },
      ],
    });

    const summary = await runOrphanStorageCleanup(sim.client, { now: NOW });
    expect(summary.totalDeleted).toBe(0);
    expect(sim.removedCalls).toHaveLength(0);
    expect(sim.buckets.receipts.size).toBe(4);
  });

  it('fails closed without deleting anything when reference lookup queries fail', async () => {
    const userId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const sim = createInMemorySupabase({
      now: NOW,
      receiptObjects: [{ path: `${userId}/orphan.jpg`, id: 'r1', created_at: OLD_96H }],
      failTransactionsQuery: true,
    });

    await expect(runOrphanStorageCleanup(sim.client, { now: NOW })).rejects.toThrow(
      /Failed verifying receipt references in public\.transactions/,
    );
    expect(sim.removedCalls).toHaveLength(0);
    expect(sim.buckets.receipts.size).toBe(1);
  });
});

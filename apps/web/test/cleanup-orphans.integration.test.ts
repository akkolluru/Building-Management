import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CleanupOrphansSummary } from '@/lib/cron/cleanup-orphans';

interface LocalSupabaseEnv {
  apiUrl: string;
  anonKey: string;
  serviceRoleKey: string;
  dbUrl: string | undefined;
}

function resolveLocalSupabaseEnv(): LocalSupabaseEnv | null {
  const envUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const envAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  const envServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  const envDbUrl = process.env.DATABASE_URL?.trim();

  if (envUrl && envAnon && envServiceRole && envDbUrl) {
    return {
      apiUrl: envUrl,
      anonKey: envAnon,
      serviceRoleKey: envServiceRole,
      dbUrl: envDbUrl,
    };
  }

  try {
    const raw = execFileSync('supabase', ['status', '-o', 'json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const parsed = JSON.parse(raw) as {
      API_URL?: string;
      ANON_KEY?: string;
      SERVICE_ROLE_KEY?: string;
      DB_URL?: string;
    };
    const apiUrl = envUrl || parsed.API_URL;
    const anonKey = envAnon || parsed.ANON_KEY;
    const serviceRoleKey = envServiceRole || parsed.SERVICE_ROLE_KEY;
    const dbUrl = envDbUrl || parsed.DB_URL;

    if (apiUrl && anonKey && serviceRoleKey) {
      return {
        apiUrl,
        anonKey,
        serviceRoleKey,
        dbUrl,
      };
    }
  } catch {
    return null;
  }

  return null;
}

async function isLocalSupabaseHealthy(apiUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${apiUrl}/auth/v1/health`);
    return res.ok;
  } catch {
    return false;
  }
}

const SAFE_SQL_LITERAL_REGEX = /^[0-9a-zA-Z/_.-]+$/;

function assertSafeSqlLiteral(value: string): string {
  if (!SAFE_SQL_LITERAL_REGEX.test(value)) {
    throw new Error(`Unsafe SQL literal rejected in integration test: ${value}`);
  }
  return value;
}

function runPsql(dbUrl: string, sql: string): string {
  return execFileSync('psql', [dbUrl, '--no-psqlrc', '--tuples-only', '--no-align', '-c', sql], {
    encoding: 'utf8',
  }).trim();
}

const PNG_STUB = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const M4A_STUB = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20,
]);

const localEnv = resolveLocalSupabaseEnv();
const liveSupabaseAvailable =
  localEnv !== null && Boolean(localEnv.dbUrl) && (await isLocalSupabaseHealthy(localEnv.apiUrl));

if (!liveSupabaseAvailable && process.env.REQUIRE_LOCAL_SUPABASE === '1') {
  throw new Error(
    'REQUIRE_LOCAL_SUPABASE=1 is set, but local Supabase (API + DB_URL) is unreachable.',
  );
}

describe.skipIf(!liveSupabaseAvailable)(
  'GET /api/cron/cleanup-orphans live Supabase DB + Storage integration',
  () => {
    const TEST_CRON_SECRET = `integration-cron-secret-${randomUUID()}`;
    const createdUserIds: string[] = [];
    const createdReceiptPaths: string[] = [];
    const createdVoicePaths: string[] = [];
    let createdCategoryId: string | null = null;

    const savedEnv = {
      NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
      SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
      CRON_SECRET: process.env.CRON_SECRET,
    };

    let adminClient: SupabaseClient;
    let dbUrl = '';
    let testUserId = '';
    let capUserId = '';
    let debitCategoryId = '';

    async function createSyntheticUser(label: string): Promise<string> {
      const email = `cron.${label}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}@example.com`;
      const { data, error } = await adminClient.auth.admin.createUser({
        email,
        email_confirm: true,
        app_metadata: { provider: 'google', providers: ['google'] },
        user_metadata: { email_verified: true, full_name: `Cron ${label}` },
      });
      if (error || !data.user) {
        throw new Error(
          `Failed creating synthetic user (${label}): ${error?.message ?? 'no user'}`,
        );
      }
      createdUserIds.push(data.user.id);
      return data.user.id;
    }

    async function uploadReceipt(path: string): Promise<void> {
      const { error } = await adminClient.storage.from('receipts').upload(path, PNG_STUB, {
        contentType: 'image/png',
        upsert: false,
      });
      if (error) {
        throw new Error(`Failed uploading receipt (${path}): ${error.message}`);
      }
      createdReceiptPaths.push(path);
    }

    async function uploadVoiceNote(path: string): Promise<void> {
      const { error } = await adminClient.storage.from('voice-notes').upload(path, M4A_STUB, {
        contentType: 'audio/mp4',
        upsert: false,
      });
      if (error) {
        throw new Error(`Failed uploading voice-note (${path}): ${error.message}`);
      }
      createdVoicePaths.push(path);
    }

    function backdateStorageObjects(
      bucket: 'receipts' | 'voice-notes',
      paths: readonly string[],
      intervalSql: string,
    ): void {
      if (paths.length === 0) return;
      const safeList = paths.map((p) => `'${assertSafeSqlLiteral(p)}'`).join(', ');
      runPsql(
        dbUrl,
        `UPDATE storage.objects SET created_at = pg_catalog.now() - interval '${intervalSql}' WHERE bucket_id = '${bucket}' AND name IN (${safeList});`,
      );
    }

    function listRemainingObjectsInPrefix(
      bucket: 'receipts' | 'voice-notes',
      ownerUid: string,
    ): Set<string> {
      const safeUid = assertSafeSqlLiteral(ownerUid);
      const raw = runPsql(
        dbUrl,
        `SELECT name FROM storage.objects WHERE bucket_id = '${bucket}' AND name LIKE '${safeUid}/%';`,
      );
      if (!raw) {
        return new Set();
      }
      return new Set(
        raw
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean),
      );
    }

    beforeAll(async () => {
      if (!localEnv || !localEnv.dbUrl) {
        throw new Error('Local Supabase env or DB_URL unavailable.');
      }

      dbUrl = localEnv.dbUrl;
      process.env.NEXT_PUBLIC_SUPABASE_URL = localEnv.apiUrl;
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = localEnv.anonKey;
      process.env.SUPABASE_SERVICE_ROLE_KEY = localEnv.serviceRoleKey;
      process.env.CRON_SECRET = TEST_CRON_SECRET;

      adminClient = createClient(localEnv.apiUrl, localEnv.serviceRoleKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });

      testUserId = await createSyntheticUser('boundary');
      capUserId = await createSyntheticUser('cap');

      const { data: existingCat, error: catErr } = await adminClient
        .from('categories')
        .select('id')
        .eq('kind', 'debit')
        .neq('slug', 'maintenance_refund')
        .limit(1)
        .maybeSingle<{ id: string }>();

      if (catErr) {
        throw new Error(`Failed querying debit category: ${catErr.message}`);
      }

      if (existingCat?.id) {
        debitCategoryId = existingCat.id;
      } else {
        const slug = `cron_test_debit_${Date.now()}`;
        const { data: insertedCat, error: insertCatErr } = await adminClient
          .from('categories')
          .insert({
            name: 'Cron Test Debit',
            slug,
            kind: 'debit',
            sort_order: 999,
          })
          .select('id')
          .single<{ id: string }>();
        if (insertCatErr || !insertedCat) {
          throw new Error(
            `Failed creating fallback debit category: ${insertCatErr?.message ?? 'missing'}`,
          );
        }
        debitCategoryId = insertedCat.id;
        createdCategoryId = insertedCat.id;
      }
    }, 30_000);

    afterAll(async () => {
      if (adminClient) {
        // Remove any remaining test storage objects in chunks of 100
        for (let i = 0; i < createdReceiptPaths.length; i += 100) {
          await adminClient.storage.from('receipts').remove(createdReceiptPaths.slice(i, i + 100));
        }
        for (let i = 0; i < createdVoicePaths.length; i += 100) {
          await adminClient.storage.from('voice-notes').remove(createdVoicePaths.slice(i, i + 100));
        }

        if (createdUserIds.length > 0) {
          await adminClient.from('transactions').delete().in('created_by', createdUserIds);
          await adminClient.from('ai_parse_logs').delete().in('created_by', createdUserIds);
          const idFilter = createdUserIds.join(',');
          await adminClient
            .from('audit_logs')
            .delete()
            .or(`actor_id.in.(${idFilter}),entity_id.in.(${idFilter})`);
          await adminClient.from('users').delete().in('id', createdUserIds);

          for (const uid of createdUserIds) {
            await adminClient.auth.admin.deleteUser(uid);
          }
        }

        if (createdCategoryId) {
          await adminClient.from('categories').delete().eq('id', createdCategoryId);
        }
      }

      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }, 60_000);

    it('rejects unauthorized requests with 401 and Cache-Control no-store', async () => {
      const { GET } = await import('@/app/api/cron/cleanup-orphans/route');

      const res = await GET(
        new Request('http://127.0.0.1:3000/api/cron/cleanup-orphans', {
          headers: { authorization: 'Bearer wrong-cron-secret' },
        }),
      );

      expect(res.status).toBe(401);
      expect(res.headers.get('cache-control')).toContain('no-store');
      expect(await res.json()).toEqual({ ok: false, error: 'Unauthorized' });
    });

    it('enforces all 8 boundary cases against live Postgres and Supabase Storage', async () => {
      const { GET } = await import('@/app/api/cron/cleanup-orphans/route');

      // 1) Active transaction's receipt (>72h old) -> KEPT
      const pathActiveReceipt = `${testUserId}/${randomUUID()}.png`;
      // 2) Soft-deleted transaction's receipt (>72h old) -> KEPT
      const pathSoftDeletedReceipt = `${testUserId}/${randomUUID()}.png`;
      // 3) Unlinked receipt <72h old -> KEPT
      const pathRecentUnlinkedReceipt = `${testUserId}/${randomUUID()}.png`;
      // 4) Unlinked receipt >72h old -> DELETED
      const pathOldUnlinkedReceipt = `${testUserId}/${randomUUID()}.png`;

      // 5) Unlinked voice-note <72h old -> KEPT
      const pathRecentUnlinkedVoice = `${testUserId}/${randomUUID()}.m4a`;
      // 6) Unlinked voice-note >72h old -> DELETED
      const pathOldUnlinkedVoice = `${testUserId}/${randomUUID()}.m4a`;
      // 7) Retried voice-note (log 1 failed >30d ago, log 2 confirmed on same path) -> KEPT
      const pathRetriedVoice = `${testUserId}/${randomUUID()}.m4a`;
      // 8) Solely-discarded/failed voice-note >30d old -> claimed & DELETED
      const pathExpiredDiscardedVoice = `${testUserId}/${randomUUID()}.m4a`;

      await Promise.all([
        uploadReceipt(pathActiveReceipt),
        uploadReceipt(pathSoftDeletedReceipt),
        uploadReceipt(pathRecentUnlinkedReceipt),
        uploadReceipt(pathOldUnlinkedReceipt),
        uploadVoiceNote(pathRecentUnlinkedVoice),
        uploadVoiceNote(pathOldUnlinkedVoice),
        uploadVoiceNote(pathRetriedVoice),
        uploadVoiceNote(pathExpiredDiscardedVoice),
      ]);

      // Backdate >72h (96h) and >30d (35d) Storage objects via psql
      backdateStorageObjects(
        'receipts',
        [pathActiveReceipt, pathSoftDeletedReceipt, pathOldUnlinkedReceipt],
        '96 hours',
      );
      backdateStorageObjects('voice-notes', [pathOldUnlinkedVoice], '96 hours');
      backdateStorageObjects(
        'voice-notes',
        [pathRetriedVoice, pathExpiredDiscardedVoice],
        '35 days',
      );

      // Seed active transaction (Case 1) and soft-deleted transaction (Case 2)
      const { error: txInsertErr } = await adminClient.from('transactions').insert([
        {
          client_request_id: randomUUID(),
          type: 'debit',
          payment_mode: 'cash',
          amount_paise: 15000,
          category_id: debitCategoryId,
          description: 'Active receipt boundary case 1',
          transaction_date: '2026-12-01',
          receipt_storage_path: pathActiveReceipt,
          is_flagged: false,
          created_by: testUserId,
          updated_by: testUserId,
        },
        {
          client_request_id: randomUUID(),
          type: 'debit',
          payment_mode: 'cash',
          amount_paise: 25000,
          category_id: debitCategoryId,
          description: 'Soft-deleted receipt boundary case 2',
          transaction_date: '2026-12-01',
          receipt_storage_path: pathSoftDeletedReceipt,
          deleted_at: new Date().toISOString(),
          deleted_by: testUserId,
          delete_reason: 'Soft deleted for boundary case 2',
          is_flagged: false,
          created_by: testUserId,
          updated_by: testUserId,
        },
      ]);
      if (txInsertErr) {
        throw new Error(`Failed seeding transactions: ${txInsertErr.message}`);
      }

      // Seed ai_parse_logs for Case 7 (retried) and Case 8 (solely discarded >30d)
      const { data: seededLogs, error: logsInsertErr } = await adminClient
        .from('ai_parse_logs')
        .insert([
          {
            client_request_id: randomUUID(),
            input_mode: 'voice',
            status: 'failed',
            parsed_entry_count: 0,
            audio_storage_path: pathRetriedVoice,
            error_message: 'Transient Gemini timeout on attempt 1',
            created_by: testUserId,
          },
          {
            client_request_id: randomUUID(),
            input_mode: 'voice',
            status: 'confirmed',
            parsed_entry_count: 1,
            audio_storage_path: pathRetriedVoice,
            transcript: 'Retried voice note succeeded',
            created_by: testUserId,
          },
          {
            client_request_id: randomUUID(),
            input_mode: 'voice',
            status: 'discarded',
            parsed_entry_count: 0,
            audio_storage_path: pathExpiredDiscardedVoice,
            transcript: 'Discarded old voice note',
            created_by: testUserId,
          },
        ])
        .select('id, status, audio_storage_path');

      if (logsInsertErr || !seededLogs || seededLogs.length !== 3) {
        throw new Error(
          `Failed seeding ai_parse_logs: ${logsInsertErr?.message ?? 'count mismatch'}`,
        );
      }

      const retriedFailedLog = seededLogs.find(
        (l) => l.audio_storage_path === pathRetriedVoice && l.status === 'failed',
      );
      const expiredDiscardedLog = seededLogs.find(
        (l) => l.audio_storage_path === pathExpiredDiscardedVoice && l.status === 'discarded',
      );
      if (!retriedFailedLog || !expiredDiscardedLog) {
        throw new Error('Failed locating seeded ai_parse_logs rows.');
      }

      // Backdate the failed retry log & discarded log to >30 days ago
      runPsql(
        dbUrl,
        `UPDATE public.ai_parse_logs SET created_at = pg_catalog.now() - interval '35 days' WHERE id IN ('${assertSafeSqlLiteral(retriedFailedLog.id)}'::uuid, '${assertSafeSqlLiteral(expiredDiscardedLog.id)}'::uuid);`,
      );

      // Execute GET /api/cron/cleanup-orphans
      const res = await GET(
        new Request('http://127.0.0.1:3000/api/cron/cleanup-orphans', {
          headers: { authorization: `Bearer ${TEST_CRON_SECRET}` },
        }),
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toContain('no-store');
      const body = (await res.json()) as { ok: boolean } & CleanupOrphansSummary;

      expect(body.ok).toBe(true);
      expect(body.expiredVoiceLogsClaimed).toBeGreaterThanOrEqual(1);
      expect(body.expiredVoiceFilesDeleted).toBeGreaterThanOrEqual(1);
      expect(body.orphanReceiptsDeleted).toBeGreaterThanOrEqual(1);
      expect(body.orphanVoiceFilesDeleted).toBeGreaterThanOrEqual(1);
      expect(body.errors).toEqual([]);

      // Verify Storage bucket state for all 8 boundary cases
      const remainingReceipts = listRemainingObjectsInPrefix('receipts', testUserId);
      const remainingVoice = listRemainingObjectsInPrefix('voice-notes', testUserId);

      // Cases 1, 2, 3: KEPT
      expect(remainingReceipts.has(pathActiveReceipt)).toBe(true);
      expect(remainingReceipts.has(pathSoftDeletedReceipt)).toBe(true);
      expect(remainingReceipts.has(pathRecentUnlinkedReceipt)).toBe(true);
      // Case 4: DELETED
      expect(remainingReceipts.has(pathOldUnlinkedReceipt)).toBe(false);

      // Case 5: KEPT
      expect(remainingVoice.has(pathRecentUnlinkedVoice)).toBe(true);
      // Case 6: DELETED
      expect(remainingVoice.has(pathOldUnlinkedVoice)).toBe(false);
      // Case 7: KEPT
      expect(remainingVoice.has(pathRetriedVoice)).toBe(true);
      // Case 8: DELETED
      expect(remainingVoice.has(pathExpiredDiscardedVoice)).toBe(false);

      // Verify DB state for Case 7 (retried log NOT purged) and Case 8 (claimed & purged)
      const { data: verifiedLogs, error: verifyLogsErr } = await adminClient
        .from('ai_parse_logs')
        .select('id, audio_storage_path, audio_purged_at')
        .in('id', [retriedFailedLog.id, expiredDiscardedLog.id]);

      expect(verifyLogsErr).toBeNull();
      const verifiedRetried = verifiedLogs?.find((l) => l.id === retriedFailedLog.id);
      const verifiedExpired = verifiedLogs?.find((l) => l.id === expiredDiscardedLog.id);

      expect(verifiedRetried?.audio_purged_at).toBeNull();
      expect(verifiedRetried?.audio_storage_path).toBe(pathRetriedVoice);

      expect(verifiedExpired?.audio_purged_at).not.toBeNull();
      expect(verifiedExpired?.audio_storage_path).toBeNull();
    }, 30_000);

    it('strictly enforces the 100-object per-run cap and sets capReached: true', async () => {
      const { GET } = await import('@/app/api/cron/cleanup-orphans/route');

      const totalSeeded = 105;
      const capPaths = Array.from(
        { length: totalSeeded },
        () => `${capUserId}/${randomUUID()}.png`,
      );

      // Upload in batches of 15 to avoid overwhelming local Storage HTTP connections
      for (let i = 0; i < capPaths.length; i += 15) {
        const batch = capPaths.slice(i, i + 15);
        await Promise.all(batch.map((p) => uploadReceipt(p)));
      }

      // Backdate all 105 receipts to >72h ago
      runPsql(
        dbUrl,
        `UPDATE storage.objects SET created_at = pg_catalog.now() - interval '96 hours' WHERE bucket_id = 'receipts' AND name LIKE '${assertSafeSqlLiteral(capUserId)}/%';`,
      );

      // First run: must delete at most 100 and report capReached = true
      const firstRes = await GET(
        new Request('http://127.0.0.1:3000/api/cron/cleanup-orphans', {
          headers: { authorization: `Bearer ${TEST_CRON_SECRET}` },
        }),
      );
      expect(firstRes.status).toBe(200);
      expect(firstRes.headers.get('cache-control')).toContain('no-store');
      const firstBody = (await firstRes.json()) as { ok: boolean } & CleanupOrphansSummary;

      expect(firstBody.ok).toBe(true);
      expect(firstBody.totalDeleted).toBe(100);
      expect(firstBody.capReached).toBe(true);
      expect(firstBody.errors).toEqual([]);

      const afterFirstRemaining = listRemainingObjectsInPrefix('receipts', capUserId);
      expect(afterFirstRemaining.size).toBe(5);

      // Second run: clears the remaining 5 objects with capReached = false
      const secondRes = await GET(
        new Request('http://127.0.0.1:3000/api/cron/cleanup-orphans', {
          headers: { authorization: `Bearer ${TEST_CRON_SECRET}` },
        }),
      );
      expect(secondRes.status).toBe(200);
      const secondBody = (await secondRes.json()) as { ok: boolean } & CleanupOrphansSummary;

      expect(secondBody.ok).toBe(true);
      expect(secondBody.totalDeleted).toBe(5);
      expect(secondBody.orphanReceiptsDeleted).toBe(5);
      expect(secondBody.capReached).toBe(false);
      expect(secondBody.errors).toEqual([]);

      const afterSecondRemaining = listRemainingObjectsInPrefix('receipts', capUserId);
      expect(afterSecondRemaining.size).toBe(0);
    }, 60_000);
  },
);

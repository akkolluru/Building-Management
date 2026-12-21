import type { SupabaseClient } from '@supabase/supabase-js';

export const MAX_OBJECTS_PER_RUN = 100;
export const MAX_SCANNED_OBJECTS_PER_BUCKET = 500;
export const MAX_SCANNED_OBJECTS_PER_RUN = MAX_SCANNED_OBJECTS_PER_BUCKET * 2;
export const ORPHAN_AGE_HOURS = 72;
export const ORPHAN_AGE_MS = ORPHAN_AGE_HOURS * 60 * 60 * 1000;
export const LIST_PAGE_SIZE = 100;
/**
 * Chunk size for PostgREST `.in()` reference lookups.
 * Storage paths (`<uuid>/<uuid>.<ext>`) are ~77+ chars each (~90 bytes URL-encoded),
 * so keeping chunks <= 25 keeps GET query strings safely under HTTP 414 URI limits.
 */
export const REFERENCE_QUERY_CHUNK_SIZE = 25;
const MAX_FOLDER_DEPTH = 10;

export interface CleanupOrphansOptions {
  /** Maximum total Storage objects to delete in this run. Clamped to [1, 100]. */
  maxObjects?: number;
  /** Reference timestamp for 72h cutoff calculations (defaults to `new Date()`). */
  now?: Date;
}

export interface CleanupOrphansSummary {
  expiredVoiceLogsClaimed: number;
  expiredVoiceFilesDeleted: number;
  orphanReceiptsDeleted: number;
  orphanVoiceFilesDeleted: number;
  totalDeleted: number;
  capReached: boolean;
  errors: string[];
}

interface ClaimedVoiceLogRow {
  id: string;
  audio_storage_path: string | null;
}

interface StorageListEntry {
  name: string;
  id?: string | null;
  created_at?: string | null;
  metadata?: unknown;
}

interface ListedStorageObject {
  path: string;
  createdAtMs: number;
}

function clampMaxObjects(rawCap?: number): number {
  if (rawCap === undefined || !Number.isFinite(rawCap)) {
    return MAX_OBJECTS_PER_RUN;
  }
  return Math.min(MAX_OBJECTS_PER_RUN, Math.max(1, Math.floor(rawCap)));
}

function isSafeSegment(segment: string): boolean {
  if (
    !segment ||
    segment === '.' ||
    segment === '..' ||
    segment === '.emptyFolderPlaceholder' ||
    segment.includes('/') ||
    segment.includes('\\') ||
    segment.includes('..')
  ) {
    return false;
  }
  return true;
}

function normalizeSafeStoragePath(rawPath: string | null | undefined): string | null {
  if (typeof rawPath !== 'string') {
    return null;
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.startsWith('/') || trimmed.endsWith('/') || trimmed.includes('\\')) {
    return null;
  }
  const segments = trimmed.split('/');
  if (segments.some((seg) => !isSafeSegment(seg))) {
    return null;
  }
  return trimmed;
}

function isStorageFolder(entry: StorageListEntry): boolean {
  return entry.id === null || entry.id === undefined || entry.id === '';
}

function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

interface ScanBudget {
  scanned: number;
  maxScanned: number;
  capReached: boolean;
}

/**
 * Recursively lists file objects in a Supabase Storage bucket with pagination,
 * filtering strictly to objects with a valid `created_at` older than `cutoffMs`,
 * while stopping once `scanBudget` reaches `MAX_SCANNED_OBJECTS_PER_RUN`.
 */
async function listExpiredObjectsRecursive(
  adminClient: SupabaseClient,
  bucket: 'receipts' | 'voice-notes',
  cutoffMs: number,
  scanBudget: ScanBudget,
  prefix = '',
  depth = 0,
): Promise<ListedStorageObject[]> {
  if (depth > MAX_FOLDER_DEPTH || scanBudget.scanned >= scanBudget.maxScanned) {
    if (scanBudget.scanned >= scanBudget.maxScanned) {
      scanBudget.capReached = true;
    }
    return [];
  }

  const results: ListedStorageObject[] = [];
  const subFolders: string[] = [];
  let offset = 0;

  while (scanBudget.scanned < scanBudget.maxScanned) {
    const { data, error } = await adminClient.storage.from(bucket).list(prefix, {
      limit: LIST_PAGE_SIZE,
      offset,
      sortBy: { column: 'name', order: 'asc' },
    });

    if (error) {
      throw new Error(
        `Failed listing Storage bucket "${bucket}" at prefix "${prefix}": ${error.message}`,
      );
    }

    const entries = (data ?? []) as StorageListEntry[];
    if (entries.length === 0) {
      break;
    }

    for (const entry of entries) {
      if (scanBudget.scanned >= scanBudget.maxScanned) {
        scanBudget.capReached = true;
        break;
      }
      scanBudget.scanned += 1;

      if (!isSafeSegment(entry.name)) {
        continue;
      }

      const fullPath = prefix ? `${prefix}/${entry.name}` : entry.name;

      if (isStorageFolder(entry)) {
        subFolders.push(fullPath);
        continue;
      }

      if (typeof entry.created_at !== 'string' || !entry.created_at) {
        continue;
      }
      const createdAtMs = Date.parse(entry.created_at);
      if (!Number.isFinite(createdAtMs)) {
        continue;
      }

      if (createdAtMs < cutoffMs) {
        results.push({ path: fullPath, createdAtMs });
      }
    }

    if (scanBudget.scanned >= scanBudget.maxScanned) {
      scanBudget.capReached = true;
      break;
    }

    if (entries.length < LIST_PAGE_SIZE) {
      break;
    }
    offset += entries.length;
  }

  for (const folderPrefix of subFolders) {
    if (scanBudget.scanned >= scanBudget.maxScanned) {
      scanBudget.capReached = true;
      break;
    }
    const nested = await listExpiredObjectsRecursive(
      adminClient,
      bucket,
      cutoffMs,
      scanBudget,
      folderPrefix,
      depth + 1,
    );
    results.push(...nested);
  }

  return results;
}

async function fetchReferencedReceiptPaths(
  adminClient: SupabaseClient,
  candidatePaths: readonly string[],
): Promise<Set<string>> {
  const referenced = new Set<string>();
  if (candidatePaths.length === 0) {
    return referenced;
  }

  for (const chunk of chunkArray(candidatePaths, REFERENCE_QUERY_CHUNK_SIZE)) {
    // Intentionally NO `deleted_at IS NULL` filter: soft-deleted transactions MUST keep their receipts.
    const { data, error } = await adminClient
      .from('transactions')
      .select('receipt_storage_path')
      .in('receipt_storage_path', chunk);

    if (error) {
      throw new Error(
        `Failed verifying receipt references in public.transactions: ${error.message}`,
      );
    }

    for (const row of (data ?? []) as Array<{ receipt_storage_path: string | null }>) {
      if (row.receipt_storage_path) {
        referenced.add(row.receipt_storage_path);
      }
    }
  }

  return referenced;
}

async function fetchReferencedVoicePaths(
  adminClient: SupabaseClient,
  candidatePaths: readonly string[],
  options?: { excludeDiscardedAndFailed?: boolean },
): Promise<Set<string>> {
  const referenced = new Set<string>();
  if (candidatePaths.length === 0) {
    return referenced;
  }

  for (const chunk of chunkArray(candidatePaths, REFERENCE_QUERY_CHUNK_SIZE)) {
    let query = adminClient
      .from('ai_parse_logs')
      .select('audio_storage_path, status')
      .in('audio_storage_path', chunk);

    if (options?.excludeDiscardedAndFailed) {
      query = query.not('status', 'in', '(discarded,failed)');
    }

    const { data, error } = await query;
    if (error) {
      throw new Error(
        `Failed verifying voice-note references in public.ai_parse_logs: ${error.message}`,
      );
    }

    for (const row of (data ?? []) as Array<{ audio_storage_path: string | null }>) {
      if (row.audio_storage_path) {
        referenced.add(row.audio_storage_path);
      }
    }
  }

  return referenced;
}

async function removeBucketPaths(
  adminClient: SupabaseClient,
  bucket: 'receipts' | 'voice-notes',
  paths: readonly string[],
  errors: string[],
): Promise<number> {
  if (paths.length === 0) {
    return 0;
  }

  const { data, error } = await adminClient.storage.from(bucket).remove([...paths]);
  if (error) {
    errors.push(`Storage remove failed for bucket "${bucket}": ${error.message}`);
    return 0;
  }

  return Array.isArray(data) ? data.length : paths.length;
}

/**
 * Orchestrates safe, capped (`<= 100` objects/run) orphaned Storage cleanup across:
 *   Step A — Expired >30d solely-discarded/failed `voice-notes` (via atomic purge claim RPC)
 *   Step B — Unlinked >72h `receipts` (preserving BOTH active and soft-deleted transaction receipts)
 *   Step C — Unlinked >72h `voice-notes` (preserving any path referenced by `ai_parse_logs`)
 */
export async function runOrphanStorageCleanup(
  adminClient: SupabaseClient,
  options?: CleanupOrphansOptions,
): Promise<CleanupOrphansSummary> {
  const maxObjects = clampMaxObjects(options?.maxObjects);
  const nowMs = (options?.now ?? new Date()).getTime();
  const orphanCutoffMs = nowMs - ORPHAN_AGE_MS;

  const errors: string[] = [];
  let remainingBudget = maxObjects;
  let expiredVoiceLogsClaimed = 0;
  let expiredVoiceFilesDeleted = 0;
  let orphanReceiptsDeleted = 0;
  let orphanVoiceFilesDeleted = 0;
  let totalDeleted = 0;
  let capReached = false;

  // ============================================================================
  // Step A — Expired >30d solely-discarded/failed `voice-notes`
  // ============================================================================
  if (remainingBudget > 0) {
    const stepALimit = remainingBudget;
    const { data: claimedData, error: claimError } = await adminClient.rpc(
      'claim_expired_voice_logs_for_purge',
      { p_limit: stepALimit },
    );

    if (claimError) {
      throw new Error(`claim_expired_voice_logs_for_purge RPC failed: ${claimError.message}`);
    }

    const claimedRows = Array.isArray(claimedData) ? (claimedData as ClaimedVoiceLogRow[]) : [];
    expiredVoiceLogsClaimed = claimedRows.length;

    const uniqueClaimedPaths = Array.from(
      new Set(
        claimedRows
          .map((row) => normalizeSafeStoragePath(row.audio_storage_path))
          .filter((p): p is string => p !== null),
      ),
    );

    if (uniqueClaimedPaths.length > 0) {
      // Defense-in-depth safety check: never delete a path referenced by any non-discarded/failed parse log.
      const activeReferenced = await fetchReferencedVoicePaths(adminClient, uniqueClaimedPaths, {
        excludeDiscardedAndFailed: true,
      });
      const safeToDelete = uniqueClaimedPaths.filter((p) => !activeReferenced.has(p));

      if (safeToDelete.length > remainingBudget) {
        capReached = true;
      }

      const pathsToRemove = safeToDelete.slice(0, remainingBudget);
      const removedCount = await removeBucketPaths(
        adminClient,
        'voice-notes',
        pathsToRemove,
        errors,
      );

      expiredVoiceFilesDeleted = removedCount;
      totalDeleted += removedCount;
      remainingBudget = Math.max(0, remainingBudget - removedCount);
    }

    if (remainingBudget === 0 && claimedRows.length >= stepALimit) {
      capReached = true;
    }
  }

  // ============================================================================
  // Step B — Unlinked >72h `receipts` (preserving active & soft-deleted txns)
  // ============================================================================
  if (remainingBudget > 0) {
    const receiptScanBudget: ScanBudget = {
      scanned: 0,
      maxScanned: MAX_SCANNED_OBJECTS_PER_BUCKET,
      capReached: false,
    };
    const candidateReceipts = await listExpiredObjectsRecursive(
      adminClient,
      'receipts',
      orphanCutoffMs,
      receiptScanBudget,
    );
    if (receiptScanBudget.capReached) {
      capReached = true;
    }
    candidateReceipts.sort((a, b) => a.createdAtMs - b.createdAtMs || a.path.localeCompare(b.path));

    if (candidateReceipts.length > 0) {
      const candidatePaths = candidateReceipts.map((obj) => obj.path);
      const referencedReceipts = await fetchReferencedReceiptPaths(adminClient, candidatePaths);
      const unlinkedReceipts = candidatePaths.filter((p) => !referencedReceipts.has(p));

      if (unlinkedReceipts.length > remainingBudget) {
        capReached = true;
      }

      const pathsToRemove = unlinkedReceipts.slice(0, remainingBudget);
      const removedCount = await removeBucketPaths(adminClient, 'receipts', pathsToRemove, errors);

      orphanReceiptsDeleted = removedCount;
      totalDeleted += removedCount;
      remainingBudget = Math.max(0, remainingBudget - removedCount);
    }
  }

  // ============================================================================
  // Step C — Unlinked >72h `voice-notes`
  // ============================================================================
  if (remainingBudget > 0) {
    const voiceScanBudget: ScanBudget = {
      scanned: 0,
      maxScanned: MAX_SCANNED_OBJECTS_PER_BUCKET,
      capReached: false,
    };
    const candidateVoiceNotes = await listExpiredObjectsRecursive(
      adminClient,
      'voice-notes',
      orphanCutoffMs,
      voiceScanBudget,
    );
    if (voiceScanBudget.capReached) {
      capReached = true;
    }
    candidateVoiceNotes.sort(
      (a, b) => a.createdAtMs - b.createdAtMs || a.path.localeCompare(b.path),
    );

    if (candidateVoiceNotes.length > 0) {
      const candidatePaths = candidateVoiceNotes.map((obj) => obj.path);
      const referencedVoiceNotes = await fetchReferencedVoicePaths(adminClient, candidatePaths);
      const unlinkedVoiceNotes = candidatePaths.filter((p) => !referencedVoiceNotes.has(p));

      if (unlinkedVoiceNotes.length > remainingBudget) {
        capReached = true;
      }

      const pathsToRemove = unlinkedVoiceNotes.slice(0, remainingBudget);
      const removedCount = await removeBucketPaths(
        adminClient,
        'voice-notes',
        pathsToRemove,
        errors,
      );

      orphanVoiceFilesDeleted = removedCount;
      totalDeleted += removedCount;
    }
  }

  return {
    expiredVoiceLogsClaimed,
    expiredVoiceFilesDeleted,
    orphanReceiptsDeleted,
    orphanVoiceFilesDeleted,
    totalDeleted,
    capReached,
    errors,
  };
}

import {
  AI_CONFIDENCE_THRESHOLD,
  type CategoryRow,
  type CreateTransactionReplayResultDto,
  type FlatRow,
  paiseToDecimalString,
  type ParsedEntryDto,
  SYSTEM_CATEGORY_SLUGS,
} from '@repo/shared';
import type { PendingDraftRecord } from '../contracts/index.js';
import type { SupabaseQueryResult } from '../data/read-repository.js';
import { executeWithReceiptSelfHeal } from '../receipts/receipt-upload.js';
import type { FileSystemPort } from '../storage/file-store.js';
import type {
  PendingDraftsRepository,
  StoredPendingDraftEntry,
  UpdateDraftStatusOptions,
  UpdateEntryStatusOptions,
  UpsertPendingDraftEntryInput,
} from '../storage/repositories.js';
import type {
  CreateTransactionRpcInput,
  TransactionEditorInitialValues,
  TransactionEditorSubmitPayload,
} from '../transactions/index.js';

export type AiPreviewRpcName = 'discard_ai_parse_log' | 'skip_ai_parse_entry';

export interface SupabaseAiPreviewRpcClient {
  rpc(fn: AiPreviewRpcName, args: Record<string, unknown>): PromiseLike<SupabaseQueryResult>;
}

export interface DraftsRepositoryPort {
  getDraftById(userId: string, draftId: string): Promise<PendingDraftRecord | null>;
  updateDraftStatus(
    userId: string,
    draftId: string,
    status: PendingDraftRecord['status'],
    options?: UpdateDraftStatusOptions,
  ): Promise<boolean>;
  deleteDraft(userId: string, draftId: string): Promise<boolean>;
}

export interface DraftEntriesRepositoryPort {
  listEntriesByDraft(userId: string, draftId: string): Promise<StoredPendingDraftEntry[]>;
  upsertDraftEntries(
    userId: string,
    draftId: string,
    entries: readonly UpsertPendingDraftEntryInput[],
  ): Promise<StoredPendingDraftEntry[]>;
  updateEntryStatus(
    userId: string,
    entryId: string,
    status: StoredPendingDraftEntry['status'],
    options?: UpdateEntryStatusOptions,
  ): Promise<boolean>;
}

export interface TransactionCreatorPort {
  createTransaction(input: CreateTransactionRpcInput): Promise<CreateTransactionReplayResultDto>;
}

export class DiscardDraftBlockedError extends Error {
  readonly confirmedCount: number;

  constructor(confirmedCount: number) {
    super(
      `Cannot discard draft because ${String(confirmedCount)} ${
        confirmedCount === 1 ? 'entry has' : 'entries have'
      } already been confirmed. Use "Skip This Entry" for remaining entries instead.`,
    );
    this.name = 'DiscardDraftBlockedError';
    this.confirmedCount = confirmedCount;
  }
}

export interface DraftPreviewSession {
  draft: PendingDraftRecord;
  entries: StoredPendingDraftEntry[];
  totalCount: number;
  confirmedCount: number;
  skippedCount: number;
  pendingEntries: StoredPendingDraftEntry[];
  activeEntry: StoredPendingDraftEntry | null;
  activeEntryPosition: number | null;
  isComplete: boolean;
}

export interface LoadDraftPreviewSessionInput {
  userId: string;
  draftId: string;
  draftsRepo: DraftsRepositoryPort & Partial<DraftEntriesRepositoryPort>;
  entriesRepo?: DraftEntriesRepositoryPort | undefined;
}

function resolveEntriesRepo(
  draftsRepo: DraftsRepositoryPort & Partial<DraftEntriesRepositoryPort>,
  entriesRepo?: DraftEntriesRepositoryPort,
): DraftEntriesRepositoryPort {
  if (entriesRepo) {
    return entriesRepo;
  }
  if (
    typeof draftsRepo.listEntriesByDraft === 'function' &&
    typeof draftsRepo.upsertDraftEntries === 'function' &&
    typeof draftsRepo.updateEntryStatus === 'function'
  ) {
    return draftsRepo as PendingDraftsRepository;
  }
  throw new Error('An entriesRepo implementing DraftEntriesRepositoryPort is required.');
}

function buildSessionState(
  draft: PendingDraftRecord,
  entries: readonly StoredPendingDraftEntry[],
): DraftPreviewSession {
  const ordered = [...entries].sort((a, b) => a.entry_index - b.entry_index);
  let confirmedCount = 0;
  let skippedCount = 0;
  const pendingEntries: StoredPendingDraftEntry[] = [];

  for (const entry of ordered) {
    if (entry.status === 'confirmed') {
      confirmedCount += 1;
    } else if (entry.status === 'skipped') {
      skippedCount += 1;
    } else if (entry.status === 'pending' || entry.status === 'submitting') {
      pendingEntries.push(entry);
    }
  }

  const activeEntry = pendingEntries[0] ?? null;
  const activeIdx = activeEntry ? ordered.findIndex((e) => e.id === activeEntry.id) : -1;

  return {
    draft,
    entries: ordered,
    totalCount: ordered.length,
    confirmedCount,
    skippedCount,
    pendingEntries,
    activeEntry,
    activeEntryPosition: activeIdx >= 0 ? activeIdx + 1 : null,
    isComplete: ordered.length > 0 && pendingEntries.length === 0,
  };
}

/**
 * Crash-safe session loader: reads `pending_drafts` and ordered `pending_draft_entries`
 * from SQLite and resumes directly at the first `status === 'pending'` entry.
 */
export async function loadDraftPreviewSession(
  input: LoadDraftPreviewSessionInput,
): Promise<DraftPreviewSession> {
  const entriesRepo = resolveEntriesRepo(input.draftsRepo, input.entriesRepo);
  const draft = await input.draftsRepo.getDraftById(input.userId, input.draftId);
  if (!draft) {
    throw new Error(`Pending draft "${input.draftId}" was not found for user.`);
  }

  const entries = await entriesRepo.listEntriesByDraft(input.userId, input.draftId);
  return buildSessionState(draft, entries);
}

export type AiMissingFieldKey =
  | 'amount_inr'
  | 'type'
  | 'payment_mode'
  | 'transfer_direction'
  | 'category_slug'
  | 'flat_number'
  | 'transaction_date';

const MISSING_FIELD_LABELS: Record<AiMissingFieldKey, string> = {
  amount_inr: 'Amount (₹)',
  type: 'Entry Type',
  payment_mode: 'Payment Mode',
  transfer_direction: 'Transfer Direction',
  category_slug: 'Category',
  flat_number: 'Flat Number',
  transaction_date: 'Transaction Date',
};

export interface AiFieldValidationSummary {
  confidence: number;
  isLowConfidence: boolean;
  missingFields: AiMissingFieldKey[];
  missingFieldLabels: string[];
  ambiguityNotes: string | null;
  requiresAttention: boolean;
  requiresExplicitReviewAck: boolean;
}

export interface MapParsedEntryInput {
  entry: ParsedEntryDto;
  categories: readonly CategoryRow[];
  flats: readonly FlatRow[];
  fallbackDateIst: string;
  clientRequestId?: string | undefined;
  receiptStoragePath?: string | null | undefined;
}

export interface MappedParsedEntryResult {
  initialValues: TransactionEditorInitialValues;
  validation: AiFieldValidationSummary;
}

function normalizeLookup(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

/**
 * Maps an AI-parsed entry (`ParsedEntryDto`) into `TransactionEditorInitialValues`
 * plus a high-contrast `AiFieldValidationSummary` flagging `< 0.75` confidence,
 * missing (`null`) required fields, and `ambiguity_notes`.
 */
export function mapParsedEntryToEditorValues(input: MapParsedEntryInput): MappedParsedEntryResult {
  const { entry, categories, flats, fallbackDateIst } = input;
  const missingFields: AiMissingFieldKey[] = [];

  if (entry.type === null) {
    missingFields.push('type');
  }

  const trimmedAmount = entry.amount_inr?.trim() ?? '';
  if (trimmedAmount.length === 0) {
    missingFields.push('amount_inr');
  }

  const isTransfer = entry.type === 'transfer';

  if (isTransfer) {
    if (entry.transfer_direction === null) {
      missingFields.push('transfer_direction');
    }
  } else {
    if (entry.payment_mode === null) {
      missingFields.push('payment_mode');
    }
  }

  let matchedCategory: CategoryRow | null = null;
  if (!isTransfer) {
    const normalizedSlug = normalizeLookup(entry.category_slug);
    if (normalizedSlug.length > 0) {
      matchedCategory =
        categories.find(
          (c) =>
            normalizeLookup(c.slug) === normalizedSlug &&
            (entry.type === null || c.kind === entry.type),
        ) ?? null;
    }
    if (!matchedCategory || !matchedCategory.is_active) {
      missingFields.push('category_slug');
    }
  }

  const isMonthlyMaintenance =
    !isTransfer &&
    normalizeLookup(entry.category_slug) === SYSTEM_CATEGORY_SLUGS.MONTHLY_MAINTENANCE;

  let matchedFlat: FlatRow | null = null;
  const normalizedFlat = normalizeLookup(entry.flat_number);
  if (normalizedFlat.length > 0) {
    matchedFlat = flats.find((f) => normalizeLookup(f.flat_number) === normalizedFlat) ?? null;
  }
  if (isMonthlyMaintenance && !matchedFlat) {
    missingFields.push('flat_number');
  }

  const trimmedDate = entry.transaction_date?.trim() ?? '';
  if (trimmedDate.length === 0) {
    missingFields.push('transaction_date');
  }

  const isLowConfidence = entry.confidence < AI_CONFIDENCE_THRESHOLD;
  const ambiguityNotes =
    entry.ambiguity_notes !== null && entry.ambiguity_notes.trim().length > 0
      ? entry.ambiguity_notes.trim()
      : null;

  const validation: AiFieldValidationSummary = {
    confidence: entry.confidence,
    isLowConfidence,
    missingFields,
    missingFieldLabels: missingFields.map((key) => MISSING_FIELD_LABELS[key]),
    ambiguityNotes,
    requiresAttention: isLowConfidence || missingFields.length > 0 || ambiguityNotes !== null,
    requiresExplicitReviewAck: isLowConfidence || missingFields.length > 0,
  };

  const initialValues: TransactionEditorInitialValues = {
    type: entry.type ?? 'debit',
    transferDirection: entry.transfer_direction ?? 'cash_to_bank',
    paymentMode: entry.payment_mode ?? 'cash',
    amountInput: trimmedAmount,
    categoryId: matchedCategory ? matchedCategory.id : null,
    description: entry.description?.trim() ?? '',
    transactionDate: trimmedDate.length > 0 ? trimmedDate : fallbackDateIst,
    flatId: matchedFlat ? matchedFlat.id : null,
    selectedMonths: [...entry.maintenance_months],
    receiptStoragePath: input.receiptStoragePath ?? null,
    clientRequestId: input.clientRequestId,
  };

  return { initialValues, validation };
}

export interface ConfirmedDiffFieldChange {
  parsed: unknown;
  confirmed: unknown;
}

export type ConfirmedDiffRecord = Record<string, ConfirmedDiffFieldChange>;

function normalizeAmountString(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    return trimmed;
  }
  return num.toFixed(2);
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Computes a clean JSON diff object (`Record<string, { parsed, confirmed }>`) between
 * the AI-parsed entry and the Treasurer-confirmed submission payload for `p_confirmed_diff`.
 */
export function buildConfirmedDiff(
  parsedEntry: ParsedEntryDto,
  submittedPayload: TransactionEditorSubmitPayload,
): ConfirmedDiffRecord {
  const diff: ConfirmedDiffRecord = {};

  const recordIfChanged = (field: string, parsedVal: unknown, confirmedVal: unknown): void => {
    if (parsedVal !== confirmedVal) {
      diff[field] = { parsed: parsedVal, confirmed: confirmedVal };
    }
  };

  recordIfChanged('type', parsedEntry.type, submittedPayload.fields.type);
  recordIfChanged(
    'transfer_direction',
    parsedEntry.transfer_direction,
    submittedPayload.fields.transfer_direction,
  );
  recordIfChanged('payment_mode', parsedEntry.payment_mode, submittedPayload.fields.payment_mode);

  const parsedAmount = normalizeAmountString(parsedEntry.amount_inr);
  const confirmedAmount = normalizeAmountString(
    paiseToDecimalString(submittedPayload.fields.amount_paise),
  );
  recordIfChanged('amount_inr', parsedAmount, confirmedAmount);

  recordIfChanged('category_slug', parsedEntry.category_slug, submittedPayload.categorySlug);
  recordIfChanged(
    'description',
    parsedEntry.description?.trim() ?? null,
    submittedPayload.fields.description.trim(),
  );
  recordIfChanged(
    'transaction_date',
    parsedEntry.transaction_date,
    submittedPayload.fields.transaction_date,
  );
  recordIfChanged('flat_number', parsedEntry.flat_number, submittedPayload.flatNumber);

  const parsedMonths = [...parsedEntry.maintenance_months].sort();
  const confirmedMonths = [...submittedPayload.selectedMonths].sort();
  if (!areStringArraysEqual(parsedMonths, confirmedMonths)) {
    diff.maintenance_months = {
      parsed: parsedMonths,
      confirmed: confirmedMonths,
    };
  }

  return diff;
}

function areAllEntriesTerminal(entries: readonly StoredPendingDraftEntry[]): boolean {
  return (
    entries.length > 0 &&
    entries.every((entry) => entry.status === 'confirmed' || entry.status === 'skipped')
  );
}

export interface ConfirmDraftEntryInput {
  draft: PendingDraftRecord;
  entry: StoredPendingDraftEntry;
  submitPayload: TransactionEditorSubmitPayload;
  transactionRepo: TransactionCreatorPort;
  draftsRepo: DraftsRepositoryPort & Partial<DraftEntriesRepositoryPort>;
  entriesRepo?: DraftEntriesRepositoryPort | undefined;
  fileSystemPort: FileSystemPort;
  receiptStoragePath?: string | null | undefined;
  uploadLocalReceipt?:
    ((localReceiptUri: string, entryClientRequestId: string) => Promise<string>) | undefined;
  now?: (() => Date) | undefined;
}

export interface ConfirmDraftEntryResult {
  result: CreateTransactionReplayResultDto;
  confirmedDiff: ConfirmedDiffRecord;
  allEntriesComplete: boolean;
  audioDeleted: boolean;
  session: DraftPreviewSession;
}

/**
 * Confirms a single AI-parsed draft entry:
 * - Uses the constant persisted `entry.client_request_id` for idempotency.
 * - Marks entry `'submitting'` -> `'confirmed'` with `transaction_id` & `edited_payload`.
 * - Marks `pending_drafts.status = 'confirmed'` and deletes `draft.local_audio_uri`
 *   ONLY after ALL entries in the draft are `'confirmed'` or `'skipped'`.
 */
export async function confirmDraftEntry(
  input: ConfirmDraftEntryInput,
): Promise<ConfirmDraftEntryResult> {
  const { draft, entry, submitPayload, transactionRepo, draftsRepo, fileSystemPort } = input;
  const entriesRepo = resolveEntriesRepo(draftsRepo, input.entriesRepo);
  const nowIso = (input.now ?? (() => new Date()))().toISOString();

  if (entry.status === 'confirmed' || entry.status === 'skipped') {
    throw new Error(
      `Entry #${String(entry.entry_index + 1)} is already ${entry.status} and cannot be confirmed again.`,
    );
  }

  const explicitReceiptPath =
    input.receiptStoragePath !== undefined && input.receiptStoragePath !== null
      ? input.receiptStoragePath
      : (submitPayload.fields.receipt_storage_path ?? null);

  let resolvedReceiptPath: string | null =
    explicitReceiptPath ?? entry.uploaded_receipt_path ?? null;

  const confirmedDiff = buildConfirmedDiff(entry.parsed_entry, submitPayload);

  await entriesRepo.updateEntryStatus(draft.user_id, entry.id, 'submitting', {
    transactionId: null,
    errorMessage: null,
    updatedAtIso: nowIso,
  });

  let rpcResult: CreateTransactionReplayResultDto;
  try {
    const localReceiptUri =
      typeof entry.local_receipt_uri === 'string' && entry.local_receipt_uri.trim().length > 0
        ? entry.local_receipt_uri.trim()
        : null;

    if (
      explicitReceiptPath === null &&
      localReceiptUri !== null &&
      input.uploadLocalReceipt !== undefined
    ) {
      const uploadLocalReceipt = input.uploadLocalReceipt;
      const healOutcome = await executeWithReceiptSelfHeal({
        initialUploadedPath: resolvedReceiptPath,
        localFileUri: localReceiptUri,
        uploadFresh: (uri) => uploadLocalReceipt(uri, entry.client_request_id),
        persistUploadedPath: async (storagePath) => {
          resolvedReceiptPath = storagePath;
          await entriesRepo.upsertDraftEntries(draft.user_id, draft.id, [
            {
              ...entry,
              status: 'submitting',
              uploaded_receipt_path: storagePath,
              transaction_id: null,
              error_message: null,
              updated_at_iso: (input.now ?? (() => new Date()))().toISOString(),
            },
          ]);
        },
        clearUploadedPath: async () => {
          resolvedReceiptPath = null;
          await entriesRepo.upsertDraftEntries(draft.user_id, draft.id, [
            {
              ...entry,
              status: 'submitting',
              uploaded_receipt_path: null,
              transaction_id: null,
              error_message: null,
              updated_at_iso: (input.now ?? (() => new Date()))().toISOString(),
            },
          ]);
        },
        submitWithPath: async (storagePath) =>
          transactionRepo.createTransaction({
            clientRequestId: entry.client_request_id,
            fields: {
              ...submitPayload.fields,
              receipt_storage_path: storagePath,
            },
            allocations: submitPayload.allocations,
            aiParseLogId: draft.ai_parse_log_id,
            aiEntryIndex: entry.entry_index,
            confirmedDiff,
          }),
      });
      rpcResult = healOutcome.result;
      resolvedReceiptPath = healOutcome.storagePath;
    } else {
      rpcResult = await transactionRepo.createTransaction({
        clientRequestId: entry.client_request_id,
        fields: {
          ...submitPayload.fields,
          receipt_storage_path: resolvedReceiptPath,
        },
        allocations: submitPayload.allocations,
        aiParseLogId: draft.ai_parse_log_id,
        aiEntryIndex: entry.entry_index,
        confirmedDiff,
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await entriesRepo.updateEntryStatus(draft.user_id, entry.id, 'pending', {
      transactionId: null,
      errorMessage: message,
      updatedAtIso: (input.now ?? (() => new Date()))().toISOString(),
    });
    throw error;
  }

  const confirmedAtIso = (input.now ?? (() => new Date()))().toISOString();
  const editedPayload: Record<string, unknown> = {
    fields: {
      ...submitPayload.fields,
      receipt_storage_path: resolvedReceiptPath,
    },
    allocations: submitPayload.allocations,
    categorySlug: submitPayload.categorySlug,
    flatId: submitPayload.flatId,
    flatNumber: submitPayload.flatNumber,
    selectedMonths: submitPayload.selectedMonths,
  };

  await entriesRepo.upsertDraftEntries(draft.user_id, draft.id, [
    {
      ...entry,
      status: 'confirmed',
      edited_payload: editedPayload,
      uploaded_receipt_path: resolvedReceiptPath,
      transaction_id: rpcResult.id,
      error_message: null,
      updated_at_iso: confirmedAtIso,
    },
  ]);

  const updatedEntries = await entriesRepo.listEntriesByDraft(draft.user_id, draft.id);
  const allEntriesComplete = areAllEntriesTerminal(updatedEntries);
  let audioDeleted = false;
  let updatedDraft = draft;

  if (allEntriesComplete) {
    await draftsRepo.updateDraftStatus(draft.user_id, draft.id, 'confirmed', {
      errorMessage: null,
      updatedAtIso: confirmedAtIso,
    });
    updatedDraft = {
      ...draft,
      status: 'confirmed',
      error_message: null,
      updated_at_iso: confirmedAtIso,
    };
    if (draft.local_audio_uri) {
      await fileSystemPort.deleteIfExistsAsync(draft.local_audio_uri);
      audioDeleted = true;
    }
  }

  return {
    result: rpcResult,
    confirmedDiff,
    allEntriesComplete,
    audioDeleted,
    session: buildSessionState(updatedDraft, updatedEntries),
  };
}

export interface SkipDraftEntryInput {
  draft: PendingDraftRecord;
  entry: StoredPendingDraftEntry;
  rpcClient: SupabaseAiPreviewRpcClient;
  draftsRepo: DraftsRepositoryPort & Partial<DraftEntriesRepositoryPort>;
  entriesRepo?: DraftEntriesRepositoryPort | undefined;
  fileSystemPort: FileSystemPort;
  now?: (() => Date) | undefined;
}

export interface SkipDraftEntryResult {
  allEntriesComplete: boolean;
  audioDeleted: boolean;
  session: DraftPreviewSession;
}

/**
 * Skips a single entry in a multi-entry AI draft:
 * - Invokes `skip_ai_parse_entry(p_parse_log_id, p_entry_index)` when `ai_parse_log_id` is present.
 * - Marks the entry `'skipped'` in SQLite.
 * - If all entries are now terminal (`confirmed` | `skipped`), marks `pending_drafts.status = 'confirmed'`
 *   and deletes `draft.local_audio_uri`.
 */
export async function skipDraftEntry(input: SkipDraftEntryInput): Promise<SkipDraftEntryResult> {
  const { draft, entry, rpcClient, draftsRepo, fileSystemPort } = input;
  const entriesRepo = resolveEntriesRepo(draftsRepo, input.entriesRepo);
  const nowIso = (input.now ?? (() => new Date()))().toISOString();

  if (entry.status === 'confirmed') {
    throw new Error(
      `Entry #${String(entry.entry_index + 1)} is already confirmed and cannot be skipped.`,
    );
  }

  if (draft.ai_parse_log_id) {
    const { error } = await rpcClient.rpc('skip_ai_parse_entry', {
      p_parse_log_id: draft.ai_parse_log_id,
      p_entry_index: entry.entry_index,
    });
    if (error) {
      throw new Error(error.message);
    }
  }

  await entriesRepo.updateEntryStatus(draft.user_id, entry.id, 'skipped', {
    transactionId: null,
    errorMessage: null,
    updatedAtIso: nowIso,
  });

  const updatedEntries = await entriesRepo.listEntriesByDraft(draft.user_id, draft.id);
  const allEntriesComplete = areAllEntriesTerminal(updatedEntries);
  let audioDeleted = false;
  let updatedDraft = draft;

  if (allEntriesComplete) {
    await draftsRepo.updateDraftStatus(draft.user_id, draft.id, 'confirmed', {
      errorMessage: null,
      updatedAtIso: nowIso,
    });
    updatedDraft = {
      ...draft,
      status: 'confirmed',
      error_message: null,
      updated_at_iso: nowIso,
    };
    if (draft.local_audio_uri) {
      await fileSystemPort.deleteIfExistsAsync(draft.local_audio_uri);
      audioDeleted = true;
    }
  }

  return {
    allEntriesComplete,
    audioDeleted,
    session: buildSessionState(updatedDraft, updatedEntries),
  };
}

export interface DiscardDraftInput {
  draft: PendingDraftRecord;
  entries: readonly StoredPendingDraftEntry[];
  rpcClient: SupabaseAiPreviewRpcClient;
  draftsRepo: DraftsRepositoryPort;
  fileSystemPort: FileSystemPort;
}

export interface DiscardDraftResult {
  discarded: true;
  audioDeleted: boolean;
}

/**
 * Discards an entire AI draft before any entry has been confirmed:
 * - Enforces `confirmedCount === 0` (throws `DiscardDraftBlockedError` otherwise).
 * - Invokes `discard_ai_parse_log(p_parse_log_id)` when `ai_parse_log_id` is present.
 * - Deletes local `.m4a` via `fileSystemPort.deleteIfExistsAsync`.
 * - Removes the draft (and cascaded entries) from SQLite `pending_drafts`.
 */
export async function discardDraft(input: DiscardDraftInput): Promise<DiscardDraftResult> {
  const { draft, entries, rpcClient, draftsRepo, fileSystemPort } = input;
  const confirmedCount = entries.filter((e) => e.status === 'confirmed').length;

  if (confirmedCount > 0) {
    throw new DiscardDraftBlockedError(confirmedCount);
  }

  if (draft.ai_parse_log_id) {
    const { error } = await rpcClient.rpc('discard_ai_parse_log', {
      p_parse_log_id: draft.ai_parse_log_id,
    });
    if (error) {
      throw new Error(error.message);
    }
  }

  let audioDeleted = false;
  if (draft.local_audio_uri) {
    await fileSystemPort.deleteIfExistsAsync(draft.local_audio_uri);
    audioDeleted = true;
  }

  await draftsRepo.deleteDraft(draft.user_id, draft.id);

  return {
    discarded: true,
    audioDeleted,
  };
}

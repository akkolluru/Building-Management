import { APK_RELEASES_URL_PREFIX, type ParsedEntryDto, type UserRole } from '@repo/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  AuthController,
  checkForApkUpdate,
  createInMemorySecureStoreDriver,
  getVisibleTabsForRole,
  InMemoryFileSystemPort,
  InMemorySqliteExecutor,
  maintenanceGridCacheKey,
  MobileReadRepository,
  MobileStorageService,
  resolveActiveTabForRole,
  SecureStoreAdapter,
  type GoogleSignInPort,
  type LiveUserProfileRow,
  type MobileAuthError,
  type MobileAuthSession,
  type MobileSupabaseAuthPort,
  type PendingDraftRecord,
  type SupabaseReadClient,
  type UpdateFetchImpl,
} from '../src/index.js';

const TREASURER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TX_ID = '11111111-1111-4111-8111-111111111111';
const FLAT_ID = '22222222-2222-4222-8222-222222222222';
const CAT_ID = '33333333-3333-4333-8333-333333333333';
const DRAFT_ID = '44444444-4444-4444-8444-444444444444';
const DRAFT_REQ_ID = '55555555-5555-4555-8555-555555555555';
const ENTRY_ID = '66666666-6666-4666-8666-666666666666';
const ENTRY_REQ_ID = '77777777-7777-4777-8777-777777777777';
const BILLING_MONTH = '2026-12';

const SAMPLE_BALANCES = {
  cash_paise: 1200000,
  bank_paise: 4800000,
  total_paise: 6000000,
  has_negative_cash: false,
  has_negative_bank: false,
  as_of_date: '2026-12-21',
};

const SAMPLE_LEDGER_PAGE = {
  items: [
    {
      id: TX_ID,
      client_request_id: TX_ID,
      type: 'credit',
      transfer_direction: null,
      payment_mode: 'cash',
      amount_paise: 350000,
      category_id: CAT_ID,
      category_slug: 'monthly_maintenance',
      category_name: 'Monthly Maintenance',
      category_kind: 'credit',
      description: 'Flat 101 December maintenance',
      transaction_date: '2026-12-10',
      receipt_storage_path: null,
      ai_parse_log_id: null,
      ai_parse_entry_index: null,
      is_flagged: false,
      flag_note: null,
      flagged_by: null,
      flagged_at: null,
      version: 1,
      created_by: TREASURER_ID,
      created_at: '2026-12-10T04:15:00.000Z',
      updated_by: TREASURER_ID,
      updated_at: '2026-12-10T04:15:00.000Z',
      allocations: [],
    },
  ],
  next_cursor: null,
  has_more: false,
};

const SAMPLE_MAINTENANCE_GRID = {
  billing_month: BILLING_MONTH,
  rows: [
    {
      flat_id: FLAT_ID,
      flat_number: '101',
      sort_order: 1,
      resident_name_snapshot: 'Ramesh Sharma',
      is_vacant: false,
      due_paise: 350000,
      net_paid_paise: 350000,
      flat_collected_paise: 350000,
      flat_pending_dues_paise: 0,
      flat_pending_paise: 0,
      is_exempt: false,
      status: 'Paid',
      cumulative_arrears_paise: 0,
    },
  ],
  total_due_paise: 350000,
  total_collected_paise: 350000,
  total_pending_dues_paise: 0,
  collection_rate_percent: 100,
  total_cumulative_arrears_paise: 0,
};

const SAMPLE_PARSED_ENTRY: ParsedEntryDto = {
  entry_index: 0,
  type: 'debit',
  transfer_direction: null,
  amount_inr: '850',
  payment_mode: 'cash',
  category_slug: 'repairs',
  description: 'Plumber repair for main valve',
  transaction_date: '2026-12-20',
  flat_number: null,
  maintenance_months: [],
  confidence: 0.92,
  ambiguity_notes: null,
};

interface HarnessState {
  online: boolean;
  nowMs: number;
  session: MobileAuthSession | null;
  liveRole: UserRole;
  refreshError: MobileAuthError | null;
}

function createHarness() {
  const initialNowMs = Date.parse('2026-12-21T06:00:00.000Z');
  const state: HarnessState = {
    online: true,
    nowMs: initialNowMs,
    session: null,
    liveRole: 'treasurer',
    refreshError: null,
  };

  const sqlite = new InMemorySqliteExecutor();
  const fileSystem = new InMemoryFileSystemPort('file:///sandbox/documents/');
  const storage = new MobileStorageService({ executor: sqlite, fileSystem });
  const secureDriver = createInMemorySecureStoreDriver();
  const secretStore = new SecureStoreAdapter(secureDriver);

  const signOutMock = vi.fn<() => Promise<void>>(async () => {});
  const googleSignIn: GoogleSignInPort & { signOutMock: typeof signOutMock } = {
    configure: vi.fn(),
    signIn: vi.fn(async () => ({ idToken: 'google-id-token-treasurer' })),
    signOutMock,
    async signOut() {
      await signOutMock();
    },
  };

  const supabaseAuth: MobileSupabaseAuthPort = {
    async getSession() {
      return { session: state.session, error: null };
    },
    async refreshSession() {
      if (!state.online) {
        return { session: null, error: { message: 'Network request failed', status: 0 } };
      }
      if (state.refreshError !== null) {
        return { session: null, error: state.refreshError };
      }
      if (state.session === null) {
        return { session: null, error: null };
      }
      const refreshed: MobileAuthSession = {
        ...state.session,
        accessToken: `refreshed-jwt-${state.nowMs}`,
        expiresAtEpochSeconds: Math.floor(state.nowMs / 1000) + 3600,
      };
      state.session = refreshed;
      return { session: refreshed, error: null };
    },
    async signInWithGoogleIdToken() {
      const session: MobileAuthSession = {
        userId: TREASURER_ID,
        accessToken: 'initial-jwt-token',
        expiresAtEpochSeconds: Math.floor(state.nowMs / 1000) + 3600,
      };
      state.session = session;
      await secretStore.setItem(
        'sb-project-auth-token',
        JSON.stringify({ access_token: session.accessToken }),
      );
      return { session, error: null };
    },
    async signOut() {
      state.session = null;
      return { error: null };
    },
    async fetchUserProfile(userId: string) {
      if (!state.online) {
        return { data: null, error: { message: 'Network request failed', status: 0 } };
      }
      const row: LiveUserProfileRow = {
        id: userId,
        email: 'treasurer@building.org',
        full_name: 'Suresh Iyer',
        role: state.liveRole,
        flat_id: FLAT_ID,
      };
      return { data: row, error: null };
    },
    async submitAccessRequest() {
      return { error: null };
    },
  };

  const supabaseRead: SupabaseReadClient = {
    rpc: vi.fn(async (fn: string) => {
      if (!state.online) {
        return { data: null, error: { message: 'Network request failed' } };
      }
      if (fn === 'get_live_balances') {
        return { data: SAMPLE_BALANCES, error: null };
      }
      if (fn === 'get_ledger_page') {
        return { data: SAMPLE_LEDGER_PAGE, error: null };
      }
      if (fn === 'get_flat_maintenance_grid') {
        return { data: SAMPLE_MAINTENANCE_GRID, error: null };
      }
      return { data: null, error: { message: `Unexpected RPC: ${fn}` } };
    }),
    from: () => ({
      select: () => ({
        eq: () => ({
          single: async () => {
            if (!state.online) {
              return { data: null, error: { message: 'Network request failed' } };
            }
            return { data: { billing_start_month: '2026-01' }, error: null };
          },
        }),
      }),
    }),
  };

  const createAuthController = (activeStorage: MobileStorageService = storage) =>
    new AuthController({
      supabase: supabaseAuth,
      googleSignIn,
      secretStore,
      storage: activeStorage,
      nowMs: () => state.nowMs,
      isOnline: async () => state.online,
    });

  const createReadRepository = (activeStorage: MobileStorageService = storage) =>
    new MobileReadRepository({
      client: supabaseRead,
      storage: activeStorage,
      isOnline: () => state.online,
      now: () => new Date(state.nowMs),
    });

  return {
    state,
    sqlite,
    fileSystem,
    storage,
    secureDriver,
    secretStore,
    googleSignIn,
    supabaseRead,
    createAuthController,
    createReadRepository,
  };
}

describe('Sprint 9 cross-module integration', () => {
  it('supports treasurer online cache + draft capture, offline expired-JWT cold-start hydration, demotion draft wipe, and revocation full wipe', async () => {
    const harness = createHarness();
    await harness.storage.initialize();

    const auth = harness.createAuthController();
    const repo = harness.createReadRepository();

    // 1. Treasurer signs in online, caches balances/ledger/maintenance grid, and saves a pending draft + files.
    await auth.signInWithGoogle();
    expect(auth.getSnapshot().status).toBe('authenticated');
    expect(auth.getSnapshot().profile?.role).toBe('treasurer');
    expect(getVisibleTabsForRole('treasurer')).toEqual([
      'balances',
      'record',
      'ledger',
      'maintenance',
    ]);
    expect(resolveActiveTabForRole('record', 'treasurer')).toBe('record');

    const balancesOnline = await repo.fetchLiveBalances(TREASURER_ID);
    const ledgerOnline = await repo.fetchLedgerPage(TREASURER_ID);
    const gridOnline = await repo.fetchMaintenanceGrid(TREASURER_ID, BILLING_MONTH);
    expect(balancesOnline.fromCache).toBe(false);
    expect(ledgerOnline.fromCache).toBe(false);
    expect(gridOnline.fromCache).toBe(false);

    await harness.storage.files.ensureUserDirs(TREASURER_ID);
    const audioPath = await harness.storage.files.getPendingDraftAudioPath(
      TREASURER_ID,
      DRAFT_ID,
      'm4a',
    );
    const cachedReceiptPath = await harness.storage.files.getCachedReceiptPath(
      TREASURER_ID,
      'receipt_101.jpg',
    );
    harness.fileSystem.writeFileForTest(audioPath, 'mock-m4a-audio-bytes');
    harness.fileSystem.writeFileForTest(cachedReceiptPath, 'mock-receipt-jpeg-bytes');

    const draft: PendingDraftRecord = {
      id: DRAFT_ID,
      user_id: TREASURER_ID,
      client_request_id: DRAFT_REQ_ID,
      input_mode: 'voice',
      status: 'captured_offline',
      local_audio_uri: audioPath,
      audio_storage_path: null,
      raw_text_input: null,
      reference_date_ist: '2026-12-21',
      ai_parse_log_id: null,
      transcript: null,
      parse_warnings: [],
      error_message: null,
      created_at_iso: '2026-12-21T06:05:00.000Z',
      updated_at_iso: '2026-12-21T06:05:00.000Z',
    };
    await harness.storage.drafts.upsertDraft(draft);
    await harness.storage.drafts.upsertDraftEntries(TREASURER_ID, DRAFT_ID, [
      {
        id: ENTRY_ID,
        draft_id: DRAFT_ID,
        user_id: TREASURER_ID,
        entry_index: 0,
        client_request_id: ENTRY_REQ_ID,
        status: 'pending',
        parsed_entry: SAMPLE_PARSED_ENTRY,
        edited_payload: null,
        transaction_id: null,
        error_message: null,
        created_at_iso: '2026-12-21T06:05:00.000Z',
        updated_at_iso: '2026-12-21T06:05:00.000Z',
      },
    ]);

    // 2. Goes offline past 1h JWT expiry -> cold-start retains authenticated (isOfflineSession: true)
    //    and MobileReadRepository hydrates cached balances, ledger, and maintenance grid.
    harness.state.online = false;
    harness.state.nowMs += 2 * 60 * 60 * 1000; // +2 hours (past 1h JWT expiry)

    const reopenedSqlite = InMemorySqliteExecutor.fromSnapshot(harness.sqlite.exportSnapshot());
    const coldStartStorage = new MobileStorageService({
      executor: reopenedSqlite,
      fileSystem: harness.fileSystem,
    });
    await coldStartStorage.initialize();

    const coldStartAuth = harness.createAuthController(coldStartStorage);
    const coldStartRepo = harness.createReadRepository(coldStartStorage);

    const coldSnapshot = await coldStartAuth.initialize();
    expect(coldSnapshot.status).toBe('authenticated');
    expect(coldSnapshot.isOfflineSession).toBe(true);
    expect(coldSnapshot.profile?.user_id).toBe(TREASURER_ID);
    expect(coldSnapshot.profile?.role).toBe('treasurer');

    const balancesOffline = await coldStartRepo.fetchLiveBalances(TREASURER_ID);
    const ledgerOffline = await coldStartRepo.fetchLedgerPage(TREASURER_ID);
    const gridOffline = await coldStartRepo.fetchMaintenanceGrid(TREASURER_ID, BILLING_MONTH);

    expect(balancesOffline.fromCache).toBe(true);
    expect(balancesOffline.data.total_paise).toBe(6000000);
    expect(ledgerOffline.fromCache).toBe(true);
    expect(ledgerOffline.data.items).toHaveLength(1);
    expect(gridOffline.fromCache).toBe(true);
    expect(gridOffline.data.rows[0]?.flat_number).toBe('101');

    // 3. Reconnects and is demoted treasurer -> member:
    //    pending_drafts & draft files are wiped while read_cache & receipt cache survive,
    //    and resolveActiveTabForRole('record', 'member') drops immediately to 'balances'.
    harness.state.online = true;
    harness.state.liveRole = 'member';

    const demotedSnapshot = await coldStartAuth.refreshProfile();
    expect(demotedSnapshot.status).toBe('authenticated');
    expect(demotedSnapshot.isOfflineSession).toBe(false);
    expect(demotedSnapshot.profile?.role).toBe('member');

    expect(await coldStartStorage.drafts.listDraftsByUser(TREASURER_ID)).toEqual([]);
    expect(await coldStartStorage.drafts.listEntriesByDraft(TREASURER_ID, DRAFT_ID)).toEqual([]);
    expect(await harness.fileSystem.existsAsync(audioPath)).toBe(false);

    // Read cache and receipt cache survive demotion.
    expect(await coldStartStorage.getReadCache(TREASURER_ID, 'live_balances')).not.toBeNull();
    expect(await coldStartStorage.getReadCache(TREASURER_ID, 'ledger_recent')).not.toBeNull();
    expect(
      await coldStartStorage.getReadCache(TREASURER_ID, maintenanceGridCacheKey(BILLING_MONTH)),
    ).not.toBeNull();
    expect(await harness.fileSystem.existsAsync(cachedReceiptPath)).toBe(true);

    // Navigation immediately drops Record tab.
    expect(getVisibleTabsForRole('member')).toEqual(['balances', 'ledger', 'maintenance']);
    expect(resolveActiveTabForRole('record', 'member')).toBe('balances');

    // 4. Reconnects and is revoked -> wipeUserData clears ALL SQLite rows & ALL user files,
    //    SecureStore is cleared, and GoogleSignin.signOut() is called.
    harness.state.liveRole = 'revoked';

    const revokedSnapshot = await coldStartAuth.refreshProfile();
    expect(revokedSnapshot.status).toBe('revoked');
    expect(revokedSnapshot.profile).toBeNull();
    expect(revokedSnapshot.accessToken).toBeNull();

    expect(await coldStartStorage.getReadCache(TREASURER_ID, 'live_balances')).toBeNull();
    expect(await coldStartStorage.getReadCache(TREASURER_ID, 'ledger_recent')).toBeNull();
    expect(
      await coldStartStorage.getReadCache(TREASURER_ID, maintenanceGridCacheKey(BILLING_MONTH)),
    ).toBeNull();
    expect(await coldStartStorage.drafts.listDraftsByUser(TREASURER_ID)).toEqual([]);
    expect(harness.fileSystem.listFiles()).toEqual([]);
    expect(harness.secureDriver.dump()).toEqual({});
    expect(harness.googleSignIn.signOutMock).toHaveBeenCalledTimes(1);
  });

  it('wipes all user data, SecureStore, and calls GoogleSignin.signOut() on invalid_grant refresh error', async () => {
    const harness = createHarness();
    await harness.storage.initialize();

    const auth = harness.createAuthController();
    const repo = harness.createReadRepository();

    await auth.signInWithGoogle();
    await repo.fetchLiveBalances(TREASURER_ID);
    await harness.storage.files.ensureUserDirs(TREASURER_ID);
    const receiptPath = await harness.storage.files.getCachedReceiptPath(
      TREASURER_ID,
      'receipt_202.jpg',
    );
    harness.fileSystem.writeFileForTest(receiptPath, 'receipt-bytes');

    harness.state.refreshError = { code: 'invalid_grant', message: 'Token has been revoked' };
    const snapshot = await auth.refreshProfile();

    expect(snapshot.status).toBe('revoked');
    expect(await harness.storage.getReadCache(TREASURER_ID, 'live_balances')).toBeNull();
    expect(harness.fileSystem.listFiles()).toEqual([]);
    expect(harness.secureDriver.dump()).toEqual({});
    expect(harness.googleSignIn.signOutMock).toHaveBeenCalledTimes(1);
  });

  it('checkForApkUpdate detects a valid pinned GitHub Releases update and rejects a spoofed URL', async () => {
    const validApkUrl = `${APK_RELEASES_URL_PREFIX}v1.3.0/apartment-ledger-v1.3.0.apk`;
    const validSha256 = 'b'.repeat(64);

    const validFetch: UpdateFetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        latest_apk_version_code: 3,
        latest_apk_version_name: '1.3.0',
        latest_apk_url: validApkUrl,
        latest_apk_sha256: validSha256,
        release_notes: 'Added Sprint 9 offline caching and APK update checker.',
      }),
    }));

    const updateInfo = await checkForApkUpdate({
      apiBaseUrl: 'https://ledger.example.com',
      currentVersionCode: 1,
      fetchImpl: validFetch,
    });

    expect(updateInfo).toEqual({
      available: true,
      versionCode: 3,
      versionName: '1.3.0',
      downloadUrl: validApkUrl,
      sha256: validSha256,
      releaseNotes: 'Added Sprint 9 offline caching and APK update checker.',
    });

    const spoofedFetch: UpdateFetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        latest_apk_version_code: 4,
        latest_apk_version_name: '1.4.0',
        latest_apk_url: 'https://evil.example.com/releases/download/v1.4.0/malware.apk',
        latest_apk_sha256: validSha256,
        release_notes: 'Spoofed update',
      }),
    }));

    const rejected = await checkForApkUpdate({
      apiBaseUrl: 'https://ledger.example.com',
      currentVersionCode: 1,
      fetchImpl: spoofedFetch,
    });

    expect(rejected).toBeNull();
  });
});

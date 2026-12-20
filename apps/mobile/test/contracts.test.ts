import { describe, expect, it } from 'vitest';
import {
  AUTH_STATUSES,
  PENDING_DRAFT_ENTRY_STATUSES,
  PENDING_DRAFT_STATUSES,
  maintenanceGridCacheKey,
  type AppUpdateInfo,
  type AuthContextValue,
  type CachedUserProfile,
  type MobileStoragePort,
  type PendingDraftEntryRecord,
  type PendingDraftRecord,
  type ReadCacheKey,
  type ReadCacheRecord,
} from '../src/contracts/index.js';

describe('mobile shared contracts', () => {
  it('builds typed maintenance grid cache keys', () => {
    const key: ReadCacheKey = maintenanceGridCacheKey('2026-04-01');
    expect(key).toBe('maintenance_grid:2026-04-01');
  });

  it('exposes exhaustive status lists for drafts and auth', () => {
    expect(PENDING_DRAFT_STATUSES).toEqual([
      'captured_offline',
      'uploading',
      'parsing',
      'parsed_ready',
      'parse_failed',
      'submitting',
      'confirmed',
    ]);
    expect(PENDING_DRAFT_ENTRY_STATUSES).toEqual([
      'pending',
      'submitting',
      'confirmed',
      'skipped',
    ]);
    expect(AUTH_STATUSES).toEqual([
      'loading',
      'unauthenticated',
      'pending',
      'authenticated',
      'revoked',
    ]);
  });

  it('supports strict structural typing for Wave 2 ports and records', async () => {
    const profile: CachedUserProfile = {
      user_id: 'u-1',
      email: 'treasurer@example.com',
      full_name: 'Ramesh Rao',
      role: 'treasurer',
      flat_id: null,
      cached_at_iso: '2026-04-10T10:00:00.000Z',
    };

    const draft: PendingDraftRecord = {
      id: 'draft-1',
      user_id: profile.user_id,
      client_request_id: 'req-1',
      input_mode: 'voice',
      status: 'captured_offline',
      local_audio_uri: 'file:///sandbox/audio.m4a',
      audio_storage_path: null,
      raw_text_input: null,
      reference_date_ist: '2026-04-10',
      ai_parse_log_id: null,
      transcript: null,
      parse_warnings: [],
      error_message: null,
      created_at_iso: '2026-04-10T10:00:00.000Z',
      updated_at_iso: '2026-04-10T10:00:00.000Z',
    };

    const entry: PendingDraftEntryRecord = {
      id: 'entry-1',
      draft_id: draft.id,
      user_id: profile.user_id,
      entry_index: 0,
      client_request_id: 'tx-req-1',
      status: 'pending',
      parsed_entry: {
        entry_index: 0,
        type: 'credit',
        transfer_direction: null,
        amount_inr: '3500',
        payment_mode: 'cash',
        category_slug: 'maintenance',
        description: 'Flat 101 April maintenance',
        transaction_date: '2026-04-10',
        flat_number: '101',
        maintenance_months: ['2026-04-01'],
        confidence: 0.95,
        ambiguity_notes: null,
      },
      edited_payload: null,
      transaction_id: null,
      error_message: null,
      created_at_iso: '2026-04-10T10:00:00.000Z',
      updated_at_iso: '2026-04-10T10:00:00.000Z',
    };

    const store = new Map<string, ReadCacheRecord<unknown>>();
    const storage: MobileStoragePort = {
      async getReadCache<T>(userId: string, key: ReadCacheKey) {
        return (store.get(`${userId}:${key}`) as ReadCacheRecord<T> | undefined) ?? null;
      },
      async setReadCache<T>(userId: string, key: ReadCacheKey, payload: T, updatedAtIso?: string) {
        const record: ReadCacheRecord<T> = {
          key,
          user_id: userId,
          payload,
          updated_at_iso: updatedAtIso ?? '2026-04-10T10:00:00.000Z',
        };
        store.set(`${userId}:${key}`, record);
        return record;
      },
      async clearUserDrafts() {},
      async wipeUserData() {
        store.clear();
      },
    };

    const auth: AuthContextValue = {
      status: 'authenticated',
      profile,
      accessToken: 'jwt',
      isOfflineSession: false,
      signInWithGoogle: async () => {},
      signOut: async () => {},
      submitAccessRequest: async () => {},
      refreshProfile: async () => {},
    };

    const updateInfo: AppUpdateInfo = {
      available: true,
      versionCode: 2,
      versionName: '0.2.0',
      downloadUrl: 'https://example.com/app.apk',
      sha256: 'a'.repeat(64),
      releaseNotes: 'Bug fixes',
    };

    await storage.setReadCache(profile.user_id, 'live_balances', { total: 1000 });
    const cached = await storage.getReadCache<{ total: number }>(profile.user_id, 'live_balances');

    expect(cached?.payload.total).toBe(1000);
    expect(entry.draft_id).toBe(draft.id);
    expect(auth.profile?.role).toBe('treasurer');
    expect(updateInfo.available).toBe(true);
  });
});

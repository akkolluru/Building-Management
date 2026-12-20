import crypto from 'node:crypto';
import { type Browser, type BrowserContext, expect, test } from '@playwright/test';
import { addDaysIsoDate, getTodayIst, STORAGE_OBJECT_NOT_FOUND } from '@repo/shared';
import { createServerClient } from '@supabase/ssr';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

interface CookieSpec {
  name: string;
  value: string;
  options?: {
    path?: string;
    maxAge?: number;
    httpOnly?: boolean;
    sameSite?: boolean | 'lax' | 'strict' | 'none';
    secure?: boolean;
  };
}

function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable for E2E tests: ${name}`);
  }
  return value;
}

/**
 * Minimal valid ISO BMFF / M4A header (`ftypM4A `) accepted by Storage MIME validation
 * and server-side magic-byte checks.
 */
function buildMinimalM4aBytes(): Uint8Array {
  return Uint8Array.from([
    0x00,
    0x00,
    0x00,
    0x18, // box size = 24
    0x66,
    0x74,
    0x79,
    0x70, // 'ftyp'
    0x4d,
    0x34,
    0x41,
    0x20, // major_brand = 'M4A '
    0x00,
    0x00,
    0x00,
    0x00, // minor_version = 0
    0x4d,
    0x34,
    0x41,
    0x20, // compatible_brand = 'M4A '
    0x6d,
    0x70,
    0x34,
    0x32, // compatible_brand = 'mp42'
  ]);
}

test.describe('Sprint 7 AI Parser API & /admin/ai-inspector E2E', () => {
  const createdUserIds: string[] = [];
  const createdParseLogIds: string[] = [];
  const uploadedVoicePaths: string[] = [];

  let apiUrl = '';
  let anonKey = '';
  let adminClient: SupabaseClient;

  let runTag = '';
  let adminEmail = '';
  let adminUserId = '';
  let memberEmail = '';
  let memberUserId = '';
  let openingBalanceDate = '';
  let todayIst = '';

  let activeVoicePath = '';
  let activeClientRequestId = '';
  let activeLogId = '';
  let activeTranscript = '';
  let purgedLogId = '';

  async function createConfirmedGoogleUser(email: string, fullName: string): Promise<string> {
    const { data, error } = await adminClient.auth.admin.createUser({
      email,
      email_confirm: true,
      app_metadata: { provider: 'google', providers: ['google'] },
      user_metadata: { email_verified: true, full_name: fullName },
    });
    if (error || !data.user) {
      throw new Error(`Failed creating Google user ${email}: ${error?.message ?? 'unknown error'}`);
    }
    createdUserIds.push(data.user.id);
    return data.user.id;
  }

  async function mintGoTrueSession(
    email: string,
    userId: string,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const { data: userLookup } = await adminClient.auth.admin.getUserById(userId);
    const prevAppMetadata = { ...(userLookup.user?.app_metadata ?? {}) };

    const { data: linkData, error: linkError } = await adminClient.auth.admin.generateLink({
      type: 'magiclink',
      email,
    });
    const tokenHash = linkData.properties?.hashed_token;
    if (linkError || !tokenHash) {
      throw new Error(`generateLink failed for ${email}: ${linkError?.message ?? 'missing token'}`);
    }

    const anon = createClient(apiUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const { data: otpData, error: otpError } = await anon.auth.verifyOtp({
      token_hash: tokenHash,
      type: 'magiclink',
    });
    if (otpError || !otpData.session) {
      throw new Error(`verifyOtp failed for ${email}: ${otpError?.message ?? 'missing session'}`);
    }

    await adminClient.auth.admin.updateUserById(userId, { app_metadata: prevAppMetadata });

    return {
      accessToken: otpData.session.access_token,
      refreshToken: otpData.session.refresh_token,
    };
  }

  async function createAuthenticatedContext(
    browser: Browser,
    email: string,
    userId: string,
  ): Promise<{ context: BrowserContext; accessToken: string }> {
    const { accessToken, refreshToken } = await mintGoTrueSession(email, userId);

    const cookieStore = new Map<string, CookieSpec>();
    const ssrClient = createServerClient(apiUrl, anonKey, {
      cookies: {
        getAll() {
          return Array.from(cookieStore.values()).map(({ name, value }) => ({ name, value }));
        },
        setAll(cookiesToSet) {
          for (const cookie of cookiesToSet) {
            if (cookie.options?.maxAge === 0 || cookie.value === '') {
              cookieStore.delete(cookie.name);
            } else {
              cookieStore.set(cookie.name, cookie);
            }
          }
        },
      },
    });

    const { error } = await ssrClient.auth.setSession({
      access_token: accessToken,
      refresh_token: refreshToken,
    });
    if (error) {
      throw new Error(`Failed setting SSR session cookies for ${email}: ${error.message}`);
    }

    const context = await browser.newContext();
    const cookiesToAdd = Array.from(cookieStore.values()).map((cookie) => {
      const rawSameSite = cookie.options?.sameSite;
      const sameSite: 'Lax' | 'Strict' | 'None' =
        rawSameSite === 'strict' ? 'Strict' : rawSameSite === 'none' ? 'None' : 'Lax';

      return {
        name: cookie.name,
        value: cookie.value,
        domain: '127.0.0.1',
        path: cookie.options?.path ?? '/',
        httpOnly: Boolean(cookie.options?.httpOnly),
        secure: false,
        sameSite,
      };
    });

    await context.addCookies(cookiesToAdd);
    return { context, accessToken };
  }

  test.beforeAll(async () => {
    apiUrl = getRequiredEnv('NEXT_PUBLIC_SUPABASE_URL');
    anonKey = getRequiredEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY');
    const serviceRoleKey = getRequiredEnv('SUPABASE_SERVICE_ROLE_KEY');

    adminClient = createClient(apiUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    runTag = `S7-${Date.now().toString(36).slice(-5)}`;
    todayIst = getTodayIst();

    const { data: settingsRow, error: settingsErr } = await adminClient
      .from('app_settings')
      .select('opening_balance_date')
      .eq('id', 1)
      .single<{ opening_balance_date: string }>();
    if (settingsErr || !settingsRow?.opening_balance_date) {
      throw new Error(`Failed loading app_settings: ${settingsErr?.message ?? 'missing'}`);
    }
    openingBalanceDate = settingsRow.opening_balance_date;

    // Create Admin & Member users
    adminEmail = `e2e.sprint7.admin.${runTag.toLowerCase()}@example.com`;
    adminUserId = await createConfirmedGoogleUser(adminEmail, 'E2E Sprint7 Admin');
    const { error: promoteAdminErr } = await adminClient
      .from('users')
      .update({ role: 'admin', full_name: 'E2E Sprint7 Admin' })
      .eq('id', adminUserId);
    if (promoteAdminErr) {
      throw new Error(`Failed promoting Sprint 7 admin: ${promoteAdminErr.message}`);
    }

    memberEmail = `e2e.sprint7.member.${runTag.toLowerCase()}@example.com`;
    memberUserId = await createConfirmedGoogleUser(memberEmail, 'E2E Sprint7 Member');
    const { error: promoteMemberErr } = await adminClient
      .from('users')
      .update({ role: 'member', full_name: 'E2E Sprint7 Member' })
      .eq('id', memberUserId);
    if (promoteMemberErr) {
      throw new Error(`Failed promoting Sprint 7 member: ${promoteMemberErr.message}`);
    }

    // 1. Upload minimal valid M4A into private bucket `voice-notes` at `<adminUserId>/<uuid>.m4a`
    activeVoicePath = `${adminUserId}/${crypto.randomUUID()}.m4a`;
    const { error: uploadErr } = await adminClient.storage
      .from('voice-notes')
      .upload(activeVoicePath, buildMinimalM4aBytes(), {
        contentType: 'audio/mp4',
        upsert: false,
      });
    if (uploadErr) {
      throw new Error(`Failed uploading voice note fixture: ${uploadErr.message}`);
    }
    uploadedVoicePaths.push(activeVoicePath);

    // 2. Seed active voice log (`status = 'parsed'`) via `service_role` RPC `create_ai_parse_log`
    activeClientRequestId = crypto.randomUUID();
    activeTranscript = `${runTag} Paid 1500 cash for water tanker and 500 UPI for electrician`;
    const activeRawAiResponse = {
      entries: [
        {
          entry_index: 0,
          type: 'debit',
          transfer_direction: null,
          amount_inr: '1500.00',
          payment_mode: 'cash',
          category_slug: 'water_tanker',
          description: `${runTag} Water tanker delivery`,
          transaction_date: todayIst,
          flat_number: null,
          maintenance_months: [],
          confidence: 0.96,
          ambiguity_notes: null,
        },
        {
          entry_index: 1,
          type: 'debit',
          transfer_direction: null,
          amount_inr: '500.00',
          payment_mode: 'upi_bank',
          category_slug: 'electrical',
          description: `${runTag} Electrician visit`,
          transaction_date: todayIst,
          flat_number: null,
          maintenance_months: [],
          confidence: 0.89,
          ambiguity_notes: 'Confirm electrician bill amount',
        },
      ],
      parse_warnings: [],
    };

    const { data: createdActiveLog, error: activeLogErr } = await adminClient.rpc(
      'create_ai_parse_log',
      {
        p_created_by: adminUserId,
        p_client_request_id: activeClientRequestId,
        p_input_mode: 'voice',
        p_status: 'parsed',
        p_parsed_entry_count: 2,
        p_audio_storage_path: activeVoicePath,
        p_raw_text_input: null,
        p_transcript: activeTranscript,
        p_raw_ai_response: activeRawAiResponse,
        p_model_name: 'gemini-2.5-flash',
        p_latency_ms: 425,
        p_error_message: null,
      },
    );
    if (activeLogErr || !createdActiveLog || typeof createdActiveLog !== 'object') {
      throw new Error(`Failed seeding active voice log: ${activeLogErr?.message ?? 'empty'}`);
    }
    activeLogId = (createdActiveLog as { id: string }).id;
    createdParseLogIds.push(activeLogId);

    const { error: patchActiveErr } = await adminClient
      .from('ai_parse_logs')
      .update({
        skipped_entry_indices: [1],
        final_confirmed_diff: {
          '0': {
            amount_paise: { before: 150_000, after: 155_000 },
            description: {
              before: `${runTag} Water tanker delivery`,
              after: `${runTag} Water tanker 2 loads`,
            },
          },
        },
      })
      .eq('id', activeLogId);
    if (patchActiveErr) {
      throw new Error(`Failed patching active voice log diff/skipped: ${patchActiveErr.message}`);
    }

    // 3. Seed purged voice log (`status = 'discarded'`, `audio_purged_at = now()`, `audio_storage_path = null`)
    const purgedClientRequestId = crypto.randomUUID();
    const { data: createdPurgedLog, error: purgedLogErr } = await adminClient.rpc(
      'create_ai_parse_log',
      {
        p_created_by: adminUserId,
        p_client_request_id: purgedClientRequestId,
        p_input_mode: 'voice',
        p_status: 'parsed',
        p_parsed_entry_count: 1,
        p_audio_storage_path: `${adminUserId}/${crypto.randomUUID()}.m4a`,
        p_raw_text_input: null,
        p_transcript: `${runTag} Discarded purged voice memo`,
        p_raw_ai_response: {
          entries: [activeRawAiResponse.entries[0]],
          parse_warnings: [],
        },
        p_model_name: 'gemini-2.5-flash',
        p_latency_ms: 310,
        p_error_message: null,
      },
    );
    if (purgedLogErr || !createdPurgedLog || typeof createdPurgedLog !== 'object') {
      throw new Error(`Failed seeding purged voice log: ${purgedLogErr?.message ?? 'empty'}`);
    }
    purgedLogId = (createdPurgedLog as { id: string }).id;
    createdParseLogIds.push(purgedLogId);

    const { error: patchPurgedErr } = await adminClient
      .from('ai_parse_logs')
      .update({
        status: 'discarded',
        audio_purged_at: new Date().toISOString(),
        audio_storage_path: null,
      })
      .eq('id', purgedLogId);
    if (patchPurgedErr) {
      throw new Error(`Failed marking purged voice log: ${patchPurgedErr.message}`);
    }
  });

  test.afterAll(async () => {
    if (!adminClient) {
      return;
    }

    if (uploadedVoicePaths.length > 0) {
      await adminClient.storage.from('voice-notes').remove(uploadedVoicePaths);
    }

    if (adminUserId) {
      await adminClient.from('ai_parse_logs').delete().eq('created_by', adminUserId);
    }
    if (createdParseLogIds.length > 0) {
      await adminClient.from('ai_parse_logs').delete().in('id', createdParseLogIds);
    }

    const cleanupIds = [...createdParseLogIds, ...createdUserIds];
    if (cleanupIds.length > 0) {
      const idFilter = cleanupIds.join(',');
      await adminClient
        .from('audit_logs')
        .delete()
        .or(`actor_id.in.(${idFilter}),entity_id.in.(${idFilter})`);
    }

    if (createdUserIds.length > 0) {
      await adminClient.from('users').delete().in('id', createdUserIds);
      for (const userId of createdUserIds) {
        await adminClient.auth.admin.deleteUser(userId);
      }
    }
  });

  test('enforces zero eager signed URLs, lazy 5-min M4A playback, purged audio state, and live /api/parse-entry security & idempotency gates', async ({
    browser,
    request,
  }) => {
    test.setTimeout(90_000);

    const { context: adminContext, accessToken: adminAccessToken } =
      await createAuthenticatedContext(browser, adminEmail, adminUserId);
    const { accessToken: memberAccessToken } = await mintGoTrueSession(memberEmail, memberUserId);
    const page = await adminContext.newPage();

    try {
      await page.setViewportSize({ width: 1280, height: 900 });

      // Track all Storage signed-URL requests initiated by the browser.
      const allSignedUrlRequests: string[] = [];
      const signedUrlMintRequests: string[] = [];
      page.on('request', (req) => {
        if (req.url().includes('/storage/v1/object/sign/')) {
          allSignedUrlRequests.push(req.url());
          if (req.method() === 'POST') {
            signedUrlMintRequests.push(req.url());
          }
        }
      });

      // =========================================================================
      // 1. Zero Eager Signed URLs on `/admin/ai-inspector` List Load
      // =========================================================================
      await page.goto('/admin/ai-inspector');

      await expect(page.getByTestId('ai-inspector-list')).toBeVisible();
      const activeRow = page.getByTestId(`ai-inspector-row-${activeLogId}`);
      const purgedRow = page.getByTestId(`ai-inspector-row-${purgedLogId}`);
      await expect(activeRow).toBeVisible();
      await expect(purgedRow).toBeVisible();

      expect(allSignedUrlRequests).toHaveLength(0);

      // =========================================================================
      // 2. Lazy 5-Min Signed URL & HTML5 `<audio type="audio/mp4">` Player
      // =========================================================================
      await activeRow.click();

      const detailDrawer = page.getByTestId('ai-inspector-detail');
      await expect(detailDrawer).toBeVisible();
      await expect(page.getByTestId('load-audio-btn')).toBeVisible();

      // Still zero signed URLs until explicit user click!
      expect(allSignedUrlRequests).toHaveLength(0);

      const signResponsePromise = page.waitForResponse(
        (res) =>
          res.url().includes('/storage/v1/object/sign/voice-notes/') &&
          res.request().method() === 'POST',
      );
      await page.getByTestId('load-audio-btn').click();
      const signRes = await signResponsePromise;
      expect(signRes.status()).toBe(200);

      const audioPlayer = page.getByTestId('voice-audio-player');
      await expect(audioPlayer).toBeVisible();

      expect(signedUrlMintRequests).toHaveLength(1);
      expect(signedUrlMintRequests[0]).toContain('/storage/v1/object/sign/voice-notes/');

      const audioSource = audioPlayer.locator('source');
      await expect(audioSource).toHaveAttribute('type', 'audio/mp4');
      const sourceSrc = await audioSource.getAttribute('src');
      expect(sourceSrc).toBeTruthy();
      expect(sourceSrc).toContain('/storage/v1/object/sign/voice-notes/');

      // Verify verbatim transcript, skipped indices, confirmed diffs, and raw AI JSON
      await expect(page.getByTestId('ai-log-transcript')).toContainText(activeTranscript);
      await expect(page.getByTestId('skipped-indices')).toContainText('Entry #1');
      await expect(page.getByTestId('confirmed-diffs')).toContainText('Entry #0');
      await expect(page.getByTestId('confirmed-diffs')).toContainText(
        `${runTag} Water tanker 2 loads`,
      );
      await expect(page.getByTestId('raw-ai-json')).toContainText(
        `${runTag} Water tanker delivery`,
      );
      await expect(page.getByTestId('raw-ai-json')).toContainText(`${runTag} Electrician visit`);

      // =========================================================================
      // 3. Purged Voice Log State
      // =========================================================================
      await page.getByTestId('ai-inspector-drawer-close').click();
      await expect(detailDrawer).not.toBeVisible();

      await purgedRow.click();
      await expect(detailDrawer).toBeVisible();
      await expect(page.getByTestId('audio-purged-state')).toBeVisible();
      await expect(page.getByTestId('audio-purged-state')).toHaveText('Audio purged');
      await expect(page.getByTestId('load-audio-btn')).toHaveCount(0);

      // Selecting purged log must NOT trigger any signed URL request.
      expect(signedUrlMintRequests).toHaveLength(1);

      // =========================================================================
      // 4. Live `POST /api/parse-entry` Security, Validation, 422 & Idempotent Replay
      // =========================================================================
      // 4a. Unauthenticated -> 401
      const unauthRes = await request.post('/api/parse-entry', {
        data: {
          client_request_id: crypto.randomUUID(),
          input_mode: 'text',
          raw_text_input: 'Paid 500 cash for cleaning',
          reference_date_ist: todayIst,
        },
      });
      expect(unauthRes.status()).toBe(401);

      // 4b. Member Bearer token -> 403
      const memberRes = await request.post('/api/parse-entry', {
        headers: { Authorization: `Bearer ${memberAccessToken}` },
        data: {
          client_request_id: crypto.randomUUID(),
          input_mode: 'text',
          raw_text_input: 'Paid 500 cash for cleaning',
          reference_date_ist: todayIst,
        },
      });
      expect(memberRes.status()).toBe(403);

      // 4c. Admin with invalid reference_date_ist (> today + 1d AND < opening_balance_date) -> 400
      const futureDateRes = await request.post('/api/parse-entry', {
        headers: { Authorization: `Bearer ${adminAccessToken}` },
        data: {
          client_request_id: crypto.randomUUID(),
          input_mode: 'text',
          raw_text_input: 'Paid 500 cash for cleaning',
          reference_date_ist: addDaysIsoDate(todayIst, 2),
        },
      });
      expect(futureDateRes.status()).toBe(400);

      const preOpeningDateRes = await request.post('/api/parse-entry', {
        headers: { Authorization: `Bearer ${adminAccessToken}` },
        data: {
          client_request_id: crypto.randomUUID(),
          input_mode: 'text',
          raw_text_input: 'Paid 500 cash for cleaning',
          reference_date_ist: addDaysIsoDate(openingBalanceDate, -1),
        },
      });
      expect(preOpeningDateRes.status()).toBe(400);

      // 4d. Admin with non-existent `voice-notes` path -> 422 STORAGE_OBJECT_NOT_FOUND
      const missingVoiceRes = await request.post('/api/parse-entry', {
        headers: { Authorization: `Bearer ${adminAccessToken}` },
        data: {
          client_request_id: crypto.randomUUID(),
          input_mode: 'voice',
          audio_storage_path: `${adminUserId}/${crypto.randomUUID()}.m4a`,
          reference_date_ist: todayIst,
        },
      });
      expect(missingVoiceRes.status()).toBe(422);
      const missingVoiceBody = (await missingVoiceRes.json()) as { code?: string };
      expect(missingVoiceBody.code).toBe(STORAGE_OBJECT_NOT_FOUND);

      // 4e. Admin replaying seeded `parsed` log's `client_request_id` -> 200 without calling Gemini
      const replayRes = await request.post('/api/parse-entry', {
        headers: { Authorization: `Bearer ${adminAccessToken}` },
        data: {
          client_request_id: activeClientRequestId,
          input_mode: 'voice',
          audio_storage_path: activeVoicePath,
          reference_date_ist: todayIst,
        },
      });
      expect(replayRes.status()).toBe(200);
      expect(replayRes.headers()['cache-control'] ?? '').toContain('no-store');
      const replayBody = (await replayRes.json()) as {
        ai_parse_log_id: string;
        transcript: string;
        entries: Array<{ entry_index: number; amount_inr: string | null }>;
        skipped_entry_indices: number[];
      };
      expect(replayBody.ai_parse_log_id).toBe(activeLogId);
      expect(replayBody.transcript).toBe(activeTranscript);
      expect(replayBody.entries).toHaveLength(2);
      expect(replayBody.entries[0]?.amount_inr).toBe('1500.00');
      expect(replayBody.entries[1]?.amount_inr).toBe('500.00');
      expect(replayBody.skipped_entry_indices).toEqual([1]);
    } finally {
      await adminContext.close();
    }
  });
});

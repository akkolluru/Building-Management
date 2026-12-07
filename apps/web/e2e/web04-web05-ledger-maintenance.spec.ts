import crypto from 'node:crypto';
import { type Browser, type BrowserContext, expect, test } from '@playwright/test';
import { addMonthsYm, getCurrentIstMonth, getTodayIst, MAX_ADVANCE_MONTHS } from '@repo/shared';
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

interface FlatSnapshot {
  id: string;
  flat_number: string;
  resident_name: string;
  is_vacant: boolean;
  fee_override_paise: number | null;
  sort_order: number;
}

interface MonthlyDueSnapshot {
  id: string;
  flat_id: string;
  billing_month: string;
  due_paise: number;
  is_vacant: boolean;
  is_exempt: boolean;
  resident_name_snapshot: string;
  override_reason: string | null;
  updated_by: string | null;
}

// Valid 1x1 JPEG image bytes for real Storage upload + <img> rendering verification.
const TINY_VALID_JPEG_BYTES = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==',
  'base64',
);

function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable for E2E tests: ${name}`);
  }
  return value;
}

test.describe('WEB-04 Member Ledger + Lazy Receipt Lightbox & WEB-05 20-Flat Maintenance Grid', () => {
  const createdUserIds: string[] = [];
  const createdTransactionIds: string[] = [];
  const uploadedReceiptPaths: string[] = [];
  const originalFlatSnapshots: FlatSnapshot[] = [];
  const originalMonthlyDueSnapshots = new Map<string, MonthlyDueSnapshot | null>();
  const touchedDueKeys: Array<{ flat_id: string; billing_month: string }> = [];

  let apiUrl = '';
  let anonKey = '';
  let adminClient: SupabaseClient;
  let adminCallerClient: SupabaseClient;
  let treasurerCallerClient: SupabaseClient;

  let adminUserId = '';
  let memberEmail = '';
  let memberUserId = '';
  let treasurerEmail = '';
  let treasurerUserId = '';
  let runTag = '';
  let currentIstMonth = '';
  let maxFutureMonth = '';

  let receiptTxId = '';
  let flaggedTxId = '';
  let transferTxId = '';
  let deletedTxId = '';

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
  ): Promise<BrowserContext> {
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
    return context;
  }

  async function snapshotMonthlyDue(flatId: string, billingMonth: string): Promise<void> {
    const key = `${flatId}:${billingMonth}`;
    if (originalMonthlyDueSnapshots.has(key)) {
      return;
    }

    const { data, error } = await adminClient
      .from('maintenance_monthly_dues')
      .select(
        'id, flat_id, billing_month, due_paise, is_vacant, is_exempt, resident_name_snapshot, override_reason, updated_by',
      )
      .eq('flat_id', flatId)
      .eq('billing_month', billingMonth)
      .maybeSingle<MonthlyDueSnapshot>();

    if (error) {
      throw new Error(`Failed snapshotting maintenance_monthly_dues ${key}: ${error.message}`);
    }

    originalMonthlyDueSnapshots.set(key, data ?? null);
    touchedDueKeys.push({ flat_id: flatId, billing_month: billingMonth });
  }

  test.beforeAll(async () => {
    apiUrl = getRequiredEnv('NEXT_PUBLIC_SUPABASE_URL');
    anonKey = getRequiredEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY');
    const serviceRoleKey = getRequiredEnv('SUPABASE_SERVICE_ROLE_KEY');

    adminClient = createClient(apiUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    const { data: existingAdmins, error: adminCheckErr } = await adminClient
      .from('users')
      .select('id, email')
      .eq('role', 'admin')
      .limit(1);
    if (adminCheckErr) {
      throw new Error(`Failed checking existing admins: ${adminCheckErr.message}`);
    }

    let adminEmail: string;
    if (existingAdmins && existingAdmins.length > 0 && existingAdmins[0]) {
      adminUserId = existingAdmins[0].id as string;
      adminEmail = existingAdmins[0].email as string;
    } else {
      const { data: bootstrapRow, error: bootstrapErr } = await adminClient
        .from('internal_bootstrap_config')
        .select('initial_admin_email')
        .eq('id', 1)
        .single<{ initial_admin_email: string }>();
      if (bootstrapErr || !bootstrapRow) {
        throw new Error(
          `Failed reading internal_bootstrap_config: ${bootstrapErr?.message ?? 'missing'}`,
        );
      }
      adminEmail = bootstrapRow.initial_admin_email;
      adminUserId = await createConfirmedGoogleUser(adminEmail, 'E2E Ledger Admin');
    }

    runTag = `W45-${Date.now().toString(36).slice(-5)}`;
    const todayIst = getTodayIst();
    currentIstMonth = getCurrentIstMonth();
    maxFutureMonth = addMonthsYm(currentIstMonth, MAX_ADVANCE_MONTHS);

    memberEmail = `e2e.web04.member.${runTag.toLowerCase()}@example.com`;
    treasurerEmail = `e2e.web04.treasurer.${runTag.toLowerCase()}@example.com`;
    memberUserId = await createConfirmedGoogleUser(memberEmail, 'E2E Resident 101');
    treasurerUserId = await createConfirmedGoogleUser(treasurerEmail, 'Ramesh E2E Treasurer');

    const adminSession = await mintGoTrueSession(adminEmail, adminUserId);
    adminCallerClient = createClient(apiUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { Authorization: `Bearer ${adminSession.accessToken}` } },
    });

    // Fetch flats 101, 102, 103, 104 and categories.
    const { data: flats, error: flatsErr } = await adminClient
      .from('flats')
      .select('id, flat_number, resident_name, is_vacant, fee_override_paise, sort_order')
      .in('flat_number', ['101', '102', '103', '104'])
      .returns<FlatSnapshot[]>();
    if (flatsErr || !flats || flats.length < 4) {
      throw new Error(`Failed loading flats 101-104: ${flatsErr?.message ?? 'incomplete'}`);
    }

    const flat101 = flats.find((f) => f.flat_number === '101')!;
    const flat102 = flats.find((f) => f.flat_number === '102')!;
    const flat103 = flats.find((f) => f.flat_number === '103')!;
    const flat104 = flats.find((f) => f.flat_number === '104')!;
    originalFlatSnapshots.push(flat102);

    const { data: categories, error: catErr } = await adminClient
      .from('categories')
      .select('id, slug, kind')
      .in('slug', ['monthly_maintenance', 'water_tanker', 'repairs_plumbing'])
      .returns<Array<{ id: string; slug: string; kind: string }>>();
    if (catErr || !categories || categories.length < 2) {
      throw new Error(`Failed loading categories: ${catErr?.message ?? 'missing'}`);
    }
    const maintCategory = categories.find((c) => c.slug === 'monthly_maintenance')!;
    const expenseCategory =
      categories.find((c) => c.slug === 'water_tanker') ??
      categories.find((c) => c.kind === 'debit')!;

    // Promote member (assigned to Flat 101) and treasurer.
    const { error: memberRoleErr } = await adminCallerClient.rpc('admin_manage_user', {
      p_target_user_id: memberUserId,
      p_role: 'member',
      p_flat_id: flat101.id,
      p_reason: 'WEB-04/05 E2E member assigned to Flat 101',
    });
    if (memberRoleErr) {
      throw new Error(`Failed promoting member: ${memberRoleErr.message}`);
    }

    const { error: treasRoleErr } = await adminCallerClient.rpc('admin_manage_user', {
      p_target_user_id: treasurerUserId,
      p_role: 'treasurer',
      p_flat_id: null,
      p_reason: 'WEB-04/05 E2E treasurer setup',
    });
    if (treasRoleErr) {
      throw new Error(`Failed promoting treasurer: ${treasRoleErr.message}`);
    }

    const treasSession = await mintGoTrueSession(treasurerEmail, treasurerUserId);
    treasurerCallerClient = createClient(apiUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { Authorization: `Bearer ${treasSession.accessToken}` } },
    });

    // Snapshot dues for 102, 103, 104 for currentIstMonth before mutating.
    await snapshotMonthlyDue(flat102.id, currentIstMonth);
    await snapshotMonthlyDue(flat103.id, currentIstMonth);
    await snapshotMonthlyDue(flat104.id, currentIstMonth);

    const { data: settingsRow, error: settingsErr } = await adminClient
      .from('app_settings')
      .select('default_monthly_fee_paise')
      .eq('id', 1)
      .single<{ default_monthly_fee_paise: number }>();
    if (settingsErr || !settingsRow) {
      throw new Error(`Failed reading app_settings: ${settingsErr?.message ?? 'missing'}`);
    }

    const flat102Due = flat102.fee_override_paise ?? settingsRow.default_monthly_fee_paise;
    const flat104Due = flat104.fee_override_paise ?? settingsRow.default_monthly_fee_paise;

    // Ensure Flat 102 is Vacant in master & materialized due row for currentIstMonth.
    const { error: update102Err } = await adminClient
      .from('flats')
      .update({ is_vacant: true })
      .eq('id', flat102.id);
    if (update102Err) {
      throw new Error(`Failed setting Flat 102 vacant: ${update102Err.message}`);
    }

    const { error: due102Err } = await adminClient.from('maintenance_monthly_dues').upsert(
      {
        flat_id: flat102.id,
        billing_month: currentIstMonth,
        due_paise: flat102Due,
        is_vacant: true,
        is_exempt: flat102Due === 0,
        resident_name_snapshot: flat102.resident_name,
        override_reason: 'WEB-05 E2E vacant+paid flat fixture',
        updated_by: adminUserId,
      },
      { onConflict: 'flat_id,billing_month' },
    );
    if (due102Err) {
      throw new Error(`Failed upserting Flat 102 due row: ${due102Err.message}`);
    }

    // Ensure Flat 103 is Exempt (due_paise = 0, is_exempt = true) for currentIstMonth.
    const { error: exempt103Err } = await adminClient.from('maintenance_monthly_dues').upsert(
      {
        flat_id: flat103.id,
        billing_month: currentIstMonth,
        due_paise: 0,
        is_vacant: flat103.is_vacant,
        is_exempt: true,
        resident_name_snapshot: flat103.resident_name,
        override_reason: 'WEB-05 E2E exempt flat fixture',
        updated_by: adminUserId,
      },
      { onConflict: 'flat_id,billing_month' },
    );
    if (exempt103Err) {
      throw new Error(`Failed setting Flat 103 exempt: ${exempt103Err.message}`);
    }

    // Ensure Flat 104 due row exists for currentIstMonth.
    const { error: due104Err } = await adminClient.from('maintenance_monthly_dues').upsert(
      {
        flat_id: flat104.id,
        billing_month: currentIstMonth,
        due_paise: flat104Due,
        is_vacant: flat104.is_vacant,
        is_exempt: flat104Due === 0,
        resident_name_snapshot: flat104.resident_name,
        override_reason: null,
        updated_by: null,
      },
      { onConflict: 'flat_id,billing_month' },
    );
    if (due104Err) {
      throw new Error(`Failed upserting Flat 104 due row: ${due104Err.message}`);
    }

    // Query live pending for Flat 102 and Flat 104 in currentIstMonth.
    const { data: gridNow, error: gridErr } = await adminCallerClient.rpc(
      'get_flat_maintenance_grid',
      { p_month: currentIstMonth },
    );
    if (gridErr || !gridNow) {
      throw new Error(`Failed reading current maintenance grid: ${gridErr?.message ?? 'missing'}`);
    }
    const gridRows = (gridNow as { rows: Array<{ flat_id: string; flat_pending_paise: number }> })
      .rows;
    const flat102Pending = gridRows.find((r) => r.flat_id === flat102.id)?.flat_pending_paise ?? 0;
    const flat104Pending = gridRows.find((r) => r.flat_id === flat104.id)?.flat_pending_paise ?? 0;

    async function seedMaintenanceCredit(params: {
      flatId: string;
      amountPaise: number;
      paymentMode: 'cash' | 'upi_bank';
      description: string;
    }): Promise<string> {
      const txId = crypto.randomUUID();
      const { error: insTxErr } = await adminClient.from('transactions').insert({
        id: txId,
        client_request_id: crypto.randomUUID(),
        type: 'credit',
        transfer_direction: null,
        payment_mode: params.paymentMode,
        amount_paise: params.amountPaise,
        category_id: maintCategory.id,
        description: params.description,
        transaction_date: todayIst,
        receipt_storage_path: null,
        deleted_at: new Date().toISOString(),
        deleted_by: adminUserId,
        delete_reason: 'Temporary staging for E2E allocation seed',
        created_by: treasurerUserId,
        updated_by: treasurerUserId,
      });
      if (insTxErr) {
        throw new Error(`Failed staging maintenance tx: ${insTxErr.message}`);
      }
      createdTransactionIds.push(txId);

      const { error: allocErr } = await adminClient.from('maintenance_allocations').insert({
        transaction_id: txId,
        flat_id: params.flatId,
        billing_month: currentIstMonth,
        amount_paise: params.amountPaise,
      });
      if (allocErr) {
        throw new Error(`Failed inserting maintenance allocation: ${allocErr.message}`);
      }

      const { error: activateErr } = await adminClient
        .from('transactions')
        .update({ deleted_at: null, deleted_by: null, delete_reason: null })
        .eq('id', txId);
      if (activateErr) {
        throw new Error(`Failed activating maintenance tx: ${activateErr.message}`);
      }
      return txId;
    }

    // 1. Pay Flat 102 full pending so Flat 102 is simultaneously Vacant + Paid.
    if (flat102Pending > 0) {
      await seedMaintenanceCredit({
        flatId: flat102.id,
        amountPaise: flat102Pending,
        paymentMode: 'upi_bank',
        description: `${runTag} Flat 102 Vacant Full Maintenance`,
      });
    }

    // 2. Pay Flat 104 partial (half of pending) so Flat 104 is Partial.
    if (flat104Pending >= 200) {
      await seedMaintenanceCredit({
        flatId: flat104.id,
        amountPaise: Math.floor(flat104Pending / 2),
        paymentMode: 'cash',
        description: `${runTag} Flat 104 Partial Maintenance`,
      });
    }

    // 3. Upload a real JPEG receipt into private `receipts` bucket owned by treasurer, then create tx.
    const receiptPath = `${treasurerUserId}/${crypto.randomUUID()}.jpg`;
    const { error: uploadErr } = await treasurerCallerClient.storage
      .from('receipts')
      .upload(receiptPath, TINY_VALID_JPEG_BYTES, {
        contentType: 'image/jpeg',
        upsert: false,
      });
    if (uploadErr) {
      throw new Error(`Failed uploading E2E receipt JPEG: ${uploadErr.message}`);
    }
    uploadedReceiptPaths.push(receiptPath);

    receiptTxId = crypto.randomUUID();
    const { error: receiptTxErr } = await adminClient.from('transactions').insert({
      id: receiptTxId,
      client_request_id: crypto.randomUUID(),
      type: 'debit',
      transfer_direction: null,
      payment_mode: 'cash',
      amount_paise: 120_000,
      category_id: expenseCategory.id,
      description: `${runTag} Water tanker with receipt`,
      transaction_date: todayIst,
      receipt_storage_path: receiptPath,
      created_by: treasurerUserId,
      updated_by: treasurerUserId,
    });
    if (receiptTxErr) {
      throw new Error(`Failed creating receipt tx: ${receiptTxErr.message}`);
    }
    createdTransactionIds.push(receiptTxId);

    // 4. Create a flagged debit transaction.
    flaggedTxId = crypto.randomUUID();
    const { error: flaggedTxErr } = await adminClient.from('transactions').insert({
      id: flaggedTxId,
      client_request_id: crypto.randomUUID(),
      type: 'debit',
      transfer_direction: null,
      payment_mode: 'upi_bank',
      amount_paise: 45_000,
      category_id: expenseCategory.id,
      description: `${runTag} Flagged plumbing bill`,
      transaction_date: todayIst,
      receipt_storage_path: null,
      is_flagged: true,
      flag_note: 'Verify vendor invoice amount',
      flagged_by: treasurerUserId,
      flagged_at: new Date().toISOString(),
      created_by: treasurerUserId,
      updated_by: treasurerUserId,
    });
    if (flaggedTxErr) {
      throw new Error(`Failed creating flagged tx: ${flaggedTxErr.message}`);
    }
    createdTransactionIds.push(flaggedTxId);

    // 5. Create an internal transfer transaction (cash -> bank).
    transferTxId = crypto.randomUUID();
    const { error: transferTxErr } = await adminClient.from('transactions').insert({
      id: transferTxId,
      client_request_id: crypto.randomUUID(),
      type: 'transfer',
      transfer_direction: 'cash_to_bank',
      payment_mode: null,
      amount_paise: 300_000,
      category_id: null,
      description: `${runTag} Cash deposit to society bank`,
      transaction_date: todayIst,
      receipt_storage_path: null,
      created_by: treasurerUserId,
      updated_by: treasurerUserId,
    });
    if (transferTxErr) {
      throw new Error(`Failed creating transfer tx: ${transferTxErr.message}`);
    }
    createdTransactionIds.push(transferTxId);

    // 6. Create a soft-deleted transaction that MUST remain hidden on Member Ledger.
    deletedTxId = crypto.randomUUID();
    const { error: toDeleteErr } = await adminClient.from('transactions').insert({
      id: deletedTxId,
      client_request_id: crypto.randomUUID(),
      type: 'debit',
      transfer_direction: null,
      payment_mode: 'cash',
      amount_paise: 99_900,
      category_id: expenseCategory.id,
      description: `${runTag} Hidden soft-deleted entry`,
      transaction_date: todayIst,
      receipt_storage_path: null,
      deleted_at: new Date().toISOString(),
      deleted_by: adminUserId,
      delete_reason: 'WEB-04 E2E soft-delete visibility verification',
      created_by: treasurerUserId,
      updated_by: treasurerUserId,
    });
    if (toDeleteErr) {
      throw new Error(`Failed creating soft-delete tx: ${toDeleteErr.message}`);
    }
    createdTransactionIds.push(deletedTxId);
  });

  test.afterAll(async () => {
    if (!adminClient) {
      return;
    }

    if (createdTransactionIds.length > 0) {
      // Soft-delete first so deferred allocation triggers allow deleting maintenance_allocations cleanly.
      await adminClient
        .from('transactions')
        .update({
          is_flagged: false,
          flag_note: null,
          flagged_by: null,
          flagged_at: null,
          deleted_at: new Date().toISOString(),
          deleted_by: adminUserId,
          delete_reason: 'WEB-04/05 E2E cleanup',
        })
        .in('id', createdTransactionIds);
      await adminClient
        .from('maintenance_allocations')
        .delete()
        .in('transaction_id', createdTransactionIds);
      await adminClient.from('transactions').delete().in('id', createdTransactionIds);
    }

    if (uploadedReceiptPaths.length > 0) {
      await adminClient.storage.from('receipts').remove(uploadedReceiptPaths);
    }

    // Restore touched maintenance_monthly_dues rows.
    for (const keyObj of touchedDueKeys) {
      const key = `${keyObj.flat_id}:${keyObj.billing_month}`;
      const snapshot = originalMonthlyDueSnapshots.get(key);
      if (snapshot) {
        await adminClient
          .from('maintenance_monthly_dues')
          .update({
            due_paise: snapshot.due_paise,
            is_vacant: snapshot.is_vacant,
            is_exempt: snapshot.is_exempt,
            resident_name_snapshot: snapshot.resident_name_snapshot,
            override_reason: snapshot.override_reason,
            updated_by: snapshot.updated_by,
          })
          .eq('id', snapshot.id);
      } else {
        await adminClient
          .from('maintenance_monthly_dues')
          .delete()
          .eq('flat_id', keyObj.flat_id)
          .eq('billing_month', keyObj.billing_month);
      }
    }

    // Restore Flat 102 master row.
    for (const snap of originalFlatSnapshots) {
      await adminClient
        .from('flats')
        .update({
          resident_name: snap.resident_name,
          is_vacant: snap.is_vacant,
          fee_override_paise: snap.fee_override_paise,
          sort_order: snap.sort_order,
        })
        .eq('id', snap.id);
    }

    // Clean up E2E audit logs & users.
    const cleanupEntityIds = [
      ...createdTransactionIds,
      ...createdUserIds,
      ...originalFlatSnapshots.map((f) => f.id),
    ];
    if (cleanupEntityIds.length > 0) {
      const entityFilter = cleanupEntityIds.join(',');
      await adminClient
        .from('audit_logs')
        .delete()
        .or(`actor_id.in.(${entityFilter}),entity_id.in.(${entityFilter})`);
    }
    await adminClient
      .from('audit_logs')
      .delete()
      .like('reason', '%WEB-04%')
      .or('reason.like.%WEB-05%');

    if (createdUserIds.length > 0) {
      await adminClient.from('users').delete().in('id', createdUserIds);
      for (const userId of createdUserIds) {
        await adminClient.auth.admin.deleteUser(userId);
      }
    }
  });

  test('WEB-04: /m/ledger enforces zero eager signed URLs, filters cleanly, resolves display names without emails, mints exactly 1 signed URL on View Receipt, and keeps Cache Storage clean', async ({
    browser,
  }) => {
    const context = await createAuthenticatedContext(browser, memberEmail, memberUserId);
    const page = await context.newPage();

    const signedUrlRequests: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/storage/v1/object/sign/')) {
        signedUrlRequests.push(req.url());
      }
    });

    try {
      await page.setViewportSize({ width: 390, height: 844 });
      const res = await page.goto('/m/ledger');
      expect(res?.status()).toBe(200);
      expect(res?.headers()['cache-control'] ?? '').toContain('no-store');

      await expect(page.getByRole('heading', { name: 'Transaction Ledger' })).toBeVisible();

      // Active seeded items visible; soft-deleted entry MUST NOT be visible.
      await expect(page.getByTestId(`ledger-item-${receiptTxId}`)).toBeVisible();
      await expect(page.getByTestId(`receipt-indicator-${receiptTxId}`)).toBeVisible();
      await expect(page.getByTestId(`ledger-item-${flaggedTxId}`)).toBeVisible();
      await expect(page.getByTestId(`ledger-item-${transferTxId}`)).toBeVisible();
      await expect(page.getByText(`${runTag} Hidden soft-deleted entry`)).toHaveCount(0);

      // Zero signed-URL requests on initial load!
      expect(signedUrlRequests).toHaveLength(0);

      // Open Filter Drawer, verify inline validation for date_from > date_to, then apply valid filter.
      await page.getByTestId('open-filters-button').click();
      const filterDialog = page.getByTestId('ledger-filter-dialog');
      await expect(filterDialog).toBeVisible();

      await filterDialog.getByLabel('Date from').fill('2026-12-20');
      await filterDialog.getByLabel('Date to').fill('2026-12-10');
      await filterDialog.getByTestId('apply-filters-button').click();
      await expect(filterDialog.getByTestId('filter-validation-error')).toContainText(
        /date_to must be on or after date_from/i,
      );

      // Clear invalid dates and filter by search tag + flagged only.
      await filterDialog.getByLabel('Date from').fill('');
      await filterDialog.getByLabel('Date to').fill('');
      await filterDialog.getByLabel('Search description').fill(runTag);
      await filterDialog.getByLabel('Flagged entries only').check();

      const filterRpcPromise = page.waitForResponse(
        (response) =>
          response.url().includes('/rest/v1/rpc/get_ledger_page') &&
          response.request().method() === 'POST',
      );
      await filterDialog.getByTestId('apply-filters-button').click();
      expect((await filterRpcPromise).status()).toBe(200);

      await expect(page.getByTestId('active-filter-count')).toHaveText('2');
      await expect(page.getByTestId(`ledger-item-${flaggedTxId}`)).toBeVisible();
      await expect(page.getByTestId(`ledger-item-${receiptTxId}`)).toHaveCount(0);

      // Still zero signed-URL requests after filtering!
      expect(signedUrlRequests).toHaveLength(0);

      // Clear filters to restore receipt-attached entry.
      const clearRpcPromise = page.waitForResponse(
        (response) =>
          response.url().includes('/rest/v1/rpc/get_ledger_page') &&
          response.request().method() === 'POST',
      );
      await page.getByRole('button', { name: 'Clear Filters' }).click();
      expect((await clearRpcPromise).status()).toBe(200);

      // Open Detail dialog for receipt-attached transaction.
      await page.getByTestId(`ledger-item-${receiptTxId}`).click();
      const detailDialog = page.getByTestId('ledger-detail-dialog');
      await expect(detailDialog).toBeVisible();

      // Verify privacy-safe display name (never treasurer's email!).
      await expect(detailDialog.getByTestId('detail-recorded-by')).toHaveText(
        'Ramesh E2E Treasurer',
      );
      const detailText = await detailDialog.innerText();
      expect(detailText).not.toContain(treasurerEmail);

      // Still 0 signed-URL requests even after opening the Detail dialog!
      expect(signedUrlRequests).toHaveLength(0);

      // Click "View Receipt" -> MUST fire exactly 1 signed URL request and render image in Lightbox.
      const signResponsePromise = page.waitForResponse(
        (response) =>
          response.url().includes('/storage/v1/object/sign/receipts/') &&
          response.request().method() === 'POST',
      );
      await detailDialog.getByTestId('view-receipt-button').click();
      const signRes = await signResponsePromise;
      expect(signRes.status()).toBe(200);
      expect(signedUrlRequests).toHaveLength(1);
      expect(signedUrlRequests[0]).toContain('/storage/v1/object/sign/receipts/');

      const lightboxDialog = page.getByTestId('receipt-lightbox-dialog');
      await expect(lightboxDialog).toBeVisible();
      const receiptImg = lightboxDialog.getByTestId('receipt-lightbox-image');
      await expect(receiptImg).toBeVisible();
      await expect
        .poll(async () =>
          receiptImg.evaluate((el) => {
            const img = el as HTMLImageElement;
            return img.complete && img.naturalWidth > 0;
          }),
        )
        .toBe(true);

      await lightboxDialog.getByTestId('close-receipt-button').click();
      await expect(lightboxDialog).not.toBeVisible();

      // Inspect Cache Storage: strictly 0 Supabase/API/HTML entries.
      const cacheUrls = await page.evaluate(async () => {
        const names = await caches.keys();
        const urls: string[] = [];
        for (const name of names) {
          const cache = await caches.open(name);
          const keys = await cache.keys();
          for (const req of keys) {
            urls.push(req.url);
          }
        }
        return urls;
      });

      for (const cachedUrl of cacheUrls) {
        const parsed = new URL(cachedUrl);
        expect(cachedUrl).not.toContain('127.0.0.1:54321');
        expect(parsed.pathname).not.toMatch(/^\/rest\/v1\//);
        expect(parsed.pathname).not.toMatch(/^\/auth\/v1\//);
        expect(parsed.pathname).not.toMatch(/^\/storage\/v1\//);
        expect(parsed.pathname).not.toMatch(/^\/api\//);
        expect(parsed.pathname).not.toMatch(/^\/m(?:\/|$)/);
      }
    } finally {
      await context.close();
    }
  });

  test('WEB-05: /m/maintenance renders all 20 flats, highlights own flat, shows orthogonal Vacant + Paid badges, clamps +12m picker, and inserts 0 rows into maintenance_monthly_dues', async ({
    browser,
  }) => {
    const context = await createAuthenticatedContext(browser, memberEmail, memberUserId);
    const page = await context.newPage();

    try {
      await page.setViewportSize({ width: 390, height: 844 });
      const res = await page.goto('/m/maintenance');
      expect(res?.status()).toBe(200);
      expect(res?.headers()['cache-control'] ?? '').toContain('no-store');

      await expect(page.getByRole('heading', { name: '20-Flat Maintenance' })).toBeVisible();

      // Verify all 20 flats render.
      const rows = page.locator('[data-testid^="flat-row-"]');
      await expect(rows).toHaveCount(20);

      // Own flat highlight (Flat 101).
      await expect(page.getByTestId('your-flat-badge-101')).toBeVisible();
      await expect(page.getByTestId('your-flat-badge-101')).toHaveText('Your Flat');

      // Orthogonal occupancy tag ("Vacant") alongside payment status badge ("Paid") on Flat 102.
      await expect(page.getByTestId('flat-vacant-102')).toBeVisible();
      await expect(page.getByTestId('flat-vacant-102')).toHaveText('Vacant');
      await expect(page.getByTestId('flat-status-102')).toContainText('Paid');

      // Exempt status on Flat 103 & Partial status on Flat 104.
      await expect(page.getByTestId('flat-status-103')).toContainText('Exempt');
      await expect(page.getByTestId('flat-status-104')).toContainText('Partial');

      // Summary strip metrics present.
      await expect(page.getByTestId('summary-collection-rate')).toBeVisible();
      await expect(page.getByTestId('summary-collected-due')).toContainText('₹');
      await expect(page.getByTestId('summary-month-pending')).toContainText('₹');
      await expect(page.getByTestId('summary-cumulative-arrears')).toContainText('₹');

      // Verify +12m future month has 0 rows in maintenance_monthly_dues before switching.
      const { count: beforeFutureCount, error: beforeCountErr } = await adminClient
        .from('maintenance_monthly_dues')
        .select('id', { count: 'exact', head: true })
        .eq('billing_month', maxFutureMonth);
      if (beforeCountErr) {
        throw new Error(`Failed counting future dues before view: ${beforeCountErr.message}`);
      }
      expect(beforeFutureCount ?? 0).toBe(0);

      // Switch month picker to +12m future month.
      const futureRpcPromise = page.waitForResponse(
        (response) =>
          response.url().includes('/rest/v1/rpc/get_flat_maintenance_grid') &&
          response.request().method() === 'POST',
      );
      await page.getByTestId('month-select').selectOption(maxFutureMonth);
      expect((await futureRpcPromise).status()).toBe(200);

      // Next button MUST be disabled at +12m cap.
      await expect(page.getByTestId('month-next-button')).toBeDisabled();
      await expect(rows).toHaveCount(20);

      // Verify 0 rows were inserted into maintenance_monthly_dues for +12m!
      const { count: afterFutureCount, error: afterCountErr } = await adminClient
        .from('maintenance_monthly_dues')
        .select('id', { count: 'exact', head: true })
        .eq('billing_month', maxFutureMonth);
      if (afterCountErr) {
        throw new Error(`Failed counting future dues after view: ${afterCountErr.message}`);
      }
      expect(afterFutureCount ?? 0).toBe(0);
    } finally {
      await context.close();
    }
  });
});

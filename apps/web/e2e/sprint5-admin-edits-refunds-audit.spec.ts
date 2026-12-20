import crypto from 'node:crypto';
import { type Browser, type BrowserContext, expect, test } from '@playwright/test';
import { addMonthsYm, getCurrentIstMonth, getTodayIst } from '@repo/shared';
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

test.describe('Sprint 5 Admin Audited Edits, Optimistic Conflict, Soft-Delete/Restore, Partial Refund & Forensic Audit Trail', () => {
  const createdUserIds: string[] = [];
  const createdTransactionIds: string[] = [];

  let apiUrl = '';
  let anonKey = '';
  let adminClient: SupabaseClient;
  let adminEmail = '';
  let adminUserId = '';
  let runTag = '';

  // Seeded prior-month debit transaction for Edit, Conflict, Soft-Delete/Restore, and Audit diff.
  let priorMonthDebitTxId = '';
  let priorMonthIso = '';

  // Seeded paid maintenance flat/month for Partial Maintenance Refund & Audit allocations diff.
  let paidFlatId = '';
  let paidFlatNumber = '';
  let paidMonthYm = '';
  let paidAmountPaise = 0;
  let maintCreditTxId = '';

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

  test.beforeAll(async () => {
    apiUrl = getRequiredEnv('NEXT_PUBLIC_SUPABASE_URL');
    anonKey = getRequiredEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY');
    const serviceRoleKey = getRequiredEnv('SUPABASE_SERVICE_ROLE_KEY');

    adminClient = createClient(apiUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    runTag = `S5-${Date.now().toString(36).slice(-5)}`;
    adminEmail = `e2e.sprint5.admin.${runTag.toLowerCase()}@example.com`;
    adminUserId = await createConfirmedGoogleUser(adminEmail, 'E2E Sprint5 Admin');

    const { error: promoteErr } = await adminClient
      .from('users')
      .update({ role: 'admin', full_name: 'E2E Sprint5 Admin' })
      .eq('id', adminUserId);
    if (promoteErr) {
      throw new Error(`Failed promoting Sprint 5 E2E admin: ${promoteErr.message}`);
    }

    const { data: settingsRow, error: settingsErr } = await adminClient
      .from('app_settings')
      .select('opening_balance_date, billing_start_month')
      .eq('id', 1)
      .single<{ opening_balance_date: string; billing_start_month: string }>();
    if (settingsErr || !settingsRow) {
      throw new Error(`Failed loading app_settings: ${settingsErr?.message ?? 'missing'}`);
    }

    // Choose a prior-month date strictly before currentIstMonth and >= opening_balance_date.
    const currentIstMonth = getCurrentIstMonth();
    const prevMonthYm = addMonthsYm(currentIstMonth, -1);
    const prevMonthCandidate = `${prevMonthYm}-15`;
    priorMonthIso =
      prevMonthCandidate >= settingsRow.opening_balance_date
        ? prevMonthCandidate
        : settingsRow.opening_balance_date;

    const { data: categories, error: catErr } = await adminClient
      .from('categories')
      .select('id, slug')
      .in('slug', ['water_tanker', 'monthly_maintenance'])
      .returns<Array<{ id: string; slug: string }>>();
    if (catErr || !categories || categories.length < 2) {
      throw new Error(`Failed loading categories: ${catErr?.message ?? 'missing'}`);
    }
    const debitCategoryId = categories.find((c) => c.slug === 'water_tanker')?.id;
    const maintCategoryId = categories.find((c) => c.slug === 'monthly_maintenance')?.id;
    if (!debitCategoryId || !maintCategoryId) {
      throw new Error('Required categories water_tanker and monthly_maintenance not found.');
    }

    // 1. Seed a prior-month active debit transaction (v1) for Edit, Conflict & Soft-Delete/Restore.
    priorMonthDebitTxId = crypto.randomUUID();
    const { error: insertTxErr } = await adminClient.from('transactions').insert({
      id: priorMonthDebitTxId,
      client_request_id: crypto.randomUUID(),
      type: 'debit',
      transfer_direction: null,
      payment_mode: 'cash',
      amount_paise: 120_000,
      category_id: debitCategoryId,
      description: `${runTag} Prior-month tanker bill`,
      transaction_date: priorMonthIso,
      receipt_storage_path: null,
      created_by: adminUserId,
      updated_by: adminUserId,
    });
    if (insertTxErr) {
      throw new Error(`Failed seeding prior-month debit tx: ${insertTxErr.message}`);
    }
    createdTransactionIds.push(priorMonthDebitTxId);

    // 2. Find an unpaid flat/month with pending_paise > 100_000 (₹1,000) and pay it in full via RPC
    //    so it shows as Paid on /admin/maintenance and can receive a partial ₹1,000 refund.
    const adminSession = await mintGoTrueSession(adminEmail, adminUserId);
    const adminCallerClient = createClient(apiUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { Authorization: `Bearer ${adminSession.accessToken}` } },
    });

    const { data: flats, error: flatsErr } = await adminClient
      .from('flats')
      .select('id, flat_number')
      .order('sort_order', { ascending: true })
      .returns<Array<{ id: string; flat_number: string }>>();
    if (flatsErr || !flats || flats.length === 0) {
      throw new Error(`Failed loading flats: ${flatsErr?.message ?? 'missing'}`);
    }

    for (const flat of flats) {
      const { data: duesRaw, error: duesErr } = await adminCallerClient.rpc('get_flat_open_dues', {
        p_flat_id: flat.id,
      });
      if (duesErr || !Array.isArray(duesRaw)) {
        continue;
      }
      const eligible = (
        duesRaw as Array<{
          billing_month: string;
          due_paise: number;
          pending_paise: number;
          is_exempt: boolean;
        }>
      ).find((d) => !d.is_exempt && d.pending_paise >= 150_000);

      if (eligible) {
        paidFlatId = flat.id;
        paidFlatNumber = flat.flat_number;
        paidMonthYm = eligible.billing_month;
        paidAmountPaise = eligible.pending_paise;
        break;
      }
    }

    if (!paidFlatId || !paidMonthYm || paidAmountPaise < 150_000) {
      throw new Error('Could not find a flat with an open unpaid month >= ₹1,500.');
    }

    const { data: createdMaintRaw, error: createMaintErr } = await adminCallerClient.rpc(
      'create_transaction',
      {
        p_client_request_id: crypto.randomUUID(),
        p_fields: {
          type: 'credit',
          transfer_direction: null,
          payment_mode: 'upi_bank',
          amount_paise: paidAmountPaise,
          category_id: maintCategoryId,
          description: `${runTag} Full maintenance payment Flat ${paidFlatNumber} (${paidMonthYm})`,
          transaction_date: getTodayIst(),
          receipt_storage_path: null,
        },
        p_allocations: [
          {
            flat_id: paidFlatId,
            billing_month: paidMonthYm,
            amount_paise: paidAmountPaise,
          },
        ],
      },
    );
    if (createMaintErr || !createdMaintRaw) {
      throw new Error(
        `Failed seeding paid maintenance tx: ${createMaintErr?.message ?? 'no data'}`,
      );
    }

    const createdId = (createdMaintRaw as { id?: string }).id;
    if (!createdId) {
      throw new Error('create_transaction did not return an id for seeded maintenance payment.');
    }
    maintCreditTxId = createdId;
    createdTransactionIds.push(maintCreditTxId);
  });

  test.afterAll(async () => {
    if (!adminClient) {
      return;
    }

    if (adminUserId) {
      const { data: adminTxs } = await adminClient
        .from('transactions')
        .select('id')
        .eq('created_by', adminUserId)
        .returns<Array<{ id: string }>>();
      for (const tx of adminTxs ?? []) {
        if (!createdTransactionIds.includes(tx.id)) {
          createdTransactionIds.push(tx.id);
        }
      }
    }

    if (createdTransactionIds.length > 0) {
      // Soft-delete first so deferred allocation-sum trigger permits deleting allocations.
      await adminClient
        .from('transactions')
        .update({
          deleted_at: new Date().toISOString(),
          deleted_by: adminUserId,
          delete_reason: 'Sprint 5 E2E cleanup',
        })
        .in('id', createdTransactionIds);
      await adminClient
        .from('maintenance_allocations')
        .delete()
        .in('transaction_id', createdTransactionIds);
      await adminClient.from('transactions').delete().in('id', createdTransactionIds);
    }

    const cleanupIds = [...createdTransactionIds, ...createdUserIds];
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

  test('executes audited edit with closed-month warning, optimistic version conflict reload, soft-delete/restore, partial maintenance refund, and forensic audit diff inspection', async ({
    browser,
  }) => {
    test.setTimeout(90_000);

    const context = await createAuthenticatedContext(browser, adminEmail, adminUserId);
    const page = await context.newPage();

    try {
      await page.setViewportSize({ width: 1280, height: 900 });

      // =========================================================================
      // SCENARIO 1: Audited Edit with Closed-Month Warning & Version Increment
      // =========================================================================
      await page.goto('/admin/ledger');
      await expect(
        page.getByRole('heading', { name: /Admin Ledger & Flagged Queue/i }),
      ).toBeVisible();

      await page.getByTestId('admin-filter-search').fill(runTag);
      await page.getByTestId('admin-filter-apply-button').click();

      const targetRow = page.getByTestId(`admin-ledger-row-${priorMonthDebitTxId}`);
      await expect(targetRow).toBeVisible();

      await page.getByTestId(`admin-edit-${priorMonthDebitTxId}`).click();
      const editDialog = page.getByTestId('edit-transaction-dialog');
      await expect(editDialog).toBeVisible();

      // Prior-month transaction must display Closed-Month Warning banner.
      if (priorMonthIso.slice(0, 7) < getCurrentIstMonth()) {
        await expect(editDialog.getByTestId('edit-closed-month-warning')).toBeVisible();
      }

      const editedDescription = `${runTag} Prior-month tanker bill (corrected)`;
      await editDialog.getByTestId('edit-amount-input').fill('1450');
      await editDialog.getByTestId('edit-description-input').fill(editedDescription);

      // Verify mandatory reason validation blocks submit when empty.
      await editDialog.getByTestId('edit-transaction-submit-button').click();
      await expect(editDialog.getByTestId('edit-reason-error')).toBeVisible();
      await expect(editDialog).toBeVisible();

      const editReason = `${runTag} Corrected amount per final vendor receipt`;
      await editDialog.getByTestId('edit-reason-input').fill(editReason);
      await editDialog.getByTestId('edit-transaction-submit-button').click();

      await expect(editDialog).toBeHidden();
      await expect(page.getByTestId('admin-ledger-success')).toBeVisible();
      await expect(targetRow).toContainText(editedDescription);
      await expect(targetRow).toContainText('1,450');

      const { data: editedTxDb, error: editedTxDbErr } = await adminClient
        .from('transactions')
        .select('version, amount_paise, description')
        .eq('id', priorMonthDebitTxId)
        .single<{ version: number; amount_paise: number; description: string }>();
      expect(editedTxDbErr).toBeNull();
      expect(editedTxDb).toEqual({
        version: 2,
        amount_paise: 145_000,
        description: editedDescription,
      });

      // =========================================================================
      // SCENARIO 2: Simulated expected_version Conflict Banner & Reload Latest
      // =========================================================================
      await page.getByTestId(`admin-edit-${priorMonthDebitTxId}`).click();
      await expect(editDialog).toBeVisible();

      // Bump the transaction version out-of-band (v2 -> v3) while the Edit modal is open.
      const concurrentDescription = `${runTag} Tanker bill updated concurrently (v3)`;
      const { error: bumpErr } = await adminClient
        .from('transactions')
        .update({
          version: 3,
          description: concurrentDescription,
        })
        .eq('id', priorMonthDebitTxId);
      expect(bumpErr).toBeNull();

      await editDialog.getByTestId('edit-description-input').fill(`${runTag} Stale edit attempt`);
      await editDialog.getByTestId('edit-reason-input').fill('Stale edit should conflict');
      await editDialog.getByTestId('edit-transaction-submit-button').click();

      // Unified conflict banner + Reload latest button must appear.
      const conflictBanner = editDialog.getByTestId('edit-transaction-conflict-error');
      await expect(conflictBanner).toBeVisible();
      await expect(conflictBanner).toContainText('This transaction was updated by someone else');

      const reloadBtn = editDialog.getByTestId('edit-transaction-reload-button');
      await expect(reloadBtn).toBeVisible();
      await expect(reloadBtn).toHaveText(/Reload latest/i);
      await reloadBtn.click();

      await expect(editDialog).toBeHidden();
      await expect(targetRow).toContainText(concurrentDescription);

      // =========================================================================
      // SCENARIO 3: Soft-Delete & Restore with Mandatory Reasons
      // =========================================================================
      await page.getByTestId(`admin-soft-delete-${priorMonthDebitTxId}`).click();
      const deleteDialog = page.getByTestId('soft-delete-transaction-dialog');
      await expect(deleteDialog).toBeVisible();

      // Mandatory reason check.
      await deleteDialog.getByTestId('soft-delete-confirm-button').click();
      await expect(deleteDialog.getByTestId('soft-delete-validation-error')).toBeVisible();

      const deleteReason = `${runTag} Temporarily removing duplicate bill`;
      await deleteDialog.getByTestId('soft-delete-reason-input').fill(deleteReason);
      await deleteDialog.getByTestId('soft-delete-confirm-button').click();

      await expect(deleteDialog).toBeHidden();
      await expect(page.getByTestId('admin-ledger-success')).toBeVisible();
      // Hidden by default when include_deleted is unchecked.
      await expect(page.getByTestId(`admin-ledger-row-${priorMonthDebitTxId}`)).toHaveCount(0);

      // Enable "Include soft-deleted" filter to reveal the soft-deleted row.
      await page.getByTestId('admin-filter-include-deleted').check();
      await page.getByTestId('admin-filter-apply-button').click();

      await expect(targetRow).toBeVisible();
      await expect(targetRow).toHaveAttribute('data-row-state', 'deleted');
      await expect(page.getByTestId(`admin-delete-reason-${priorMonthDebitTxId}`)).toContainText(
        deleteReason,
      );

      // Open Restore modal, submit mandatory reason, and verify row flips back to Active.
      await page.getByTestId(`admin-restore-${priorMonthDebitTxId}`).click();
      const restoreDialog = page.getByTestId('restore-transaction-dialog');
      await expect(restoreDialog).toBeVisible();

      await restoreDialog.getByTestId('restore-confirm-button').click();
      await expect(restoreDialog.getByTestId('restore-validation-error')).toBeVisible();

      const restoreReason = `${runTag} Verified bill is valid; restoring to active ledger`;
      await restoreDialog.getByTestId('restore-reason-input').fill(restoreReason);
      await restoreDialog.getByTestId('restore-confirm-button').click();

      await expect(restoreDialog).toBeHidden();
      await expect(page.getByTestId('admin-ledger-success')).toBeVisible();
      await expect(targetRow).toHaveAttribute('data-row-state', 'active');
      await expect(page.getByTestId(`admin-status-badge-${priorMonthDebitTxId}`)).toContainText(
        'Active',
      );

      // =========================================================================
      // SCENARIO 4: Partial Maintenance Refund (WEB-13)
      // =========================================================================
      await page.goto('/admin/maintenance');
      await expect(page.getByTestId('admin-maintenance-grid')).toBeVisible();

      // Switch grid to the billing month we paid in full.
      await page.getByTestId('admin-month-select').selectOption(paidMonthYm);

      const flatRow = page.getByTestId(`admin-flat-row-${paidFlatNumber}`);
      await expect(flatRow).toBeVisible();
      await expect(page.getByTestId(`admin-flat-status-${paidFlatNumber}`)).toContainText('Paid');

      // Launch Maintenance Refund modal directly from the flat row.
      await page.getByTestId(`refund-flat-${paidFlatNumber}`).click();
      const refundDialog = page.getByTestId('maintenance-refund-dialog');
      await expect(refundDialog).toBeVisible();

      // Wait for refundable months table to load for the pre-selected flat.
      const monthInput = refundDialog.getByTestId(`refund-month-input-${paidMonthYm}`);
      await expect(monthInput).toBeVisible();

      // Enter partial ₹1,000 refund and verify live auto-summed total debit.
      await monthInput.fill('1000');
      await expect(refundDialog.getByTestId('refund-live-total')).toContainText('₹1,000');

      const refundDescription = `${runTag} Partial maintenance refund Flat ${paidFlatNumber}`;
      const refundReason = `${runTag} Excess payment adjustment refunded to resident`;
      await refundDialog.getByTestId('refund-mode-upi_bank').check();
      await refundDialog.getByTestId('refund-description-input').fill(refundDescription);
      await refundDialog.getByTestId('refund-reason-input').fill(refundReason);
      await refundDialog.getByTestId('refund-submit-button').click();

      await expect(refundDialog).toBeHidden();
      await expect(page.getByTestId('admin-maintenance-success')).toBeVisible();

      // Flat status must flip Paid -> Partial on /admin/maintenance.
      await expect(page.getByTestId(`admin-flat-status-${paidFlatNumber}`)).toContainText(
        'Partial',
      );

      // Locate the created refund transaction in DB so we can assert Ledger row + Edit lock.
      const { data: refundRows, error: refundQueryErr } = await adminClient
        .from('transactions')
        .select('id, type, amount_paise, category_id')
        .eq('created_by', adminUserId)
        .eq('description', refundDescription)
        .returns<Array<{ id: string; type: string; amount_paise: number; category_id: string }>>();
      expect(refundQueryErr).toBeNull();
      expect(refundRows).toHaveLength(1);
      const refundTxId = refundRows![0]!.id;
      createdTransactionIds.push(refundTxId);
      expect(refundRows![0]!.type).toBe('debit');
      expect(refundRows![0]!.amount_paise).toBe(100_000);

      // Navigate to /admin/ledger, find the refund transaction, verify Edit is locked.
      await page.goto('/admin/ledger');
      await page.getByTestId('admin-filter-search').fill(refundDescription);
      await page.getByTestId('admin-filter-apply-button').click();

      const refundLedgerRow = page.getByTestId(`admin-ledger-row-${refundTxId}`);
      await expect(refundLedgerRow).toBeVisible();
      await expect(page.getByTestId(`admin-edit-${refundTxId}`)).toBeDisabled();

      // Open Detail Drawer on the refund transaction and verify edit-lock note + disabled Edit button.
      await page.getByTestId(`admin-view-details-${refundTxId}`).click();
      const drawer = page.getByTestId('admin-transaction-detail-drawer');
      await expect(drawer).toBeVisible();
      await expect(drawer.getByTestId('drawer-refund-edit-lock-note')).toBeVisible();
      await expect(drawer.getByTestId('drawer-edit-button')).toBeDisabled();

      // =========================================================================
      // SCENARIO 5: Forensic Audit Log Deep-Link & Diff Inspection (/admin/audit)
      // =========================================================================
      // 5a. Click "View Audit Trail" from the refund transaction's Detail Drawer.
      await drawer.getByTestId('drawer-audit-trail-link').click();
      await page.waitForURL(`**/admin/audit?entity_type=transaction&entity_id=${refundTxId}`);

      await expect(page.getByRole('heading', { name: /Immutable Audit Log/i })).toBeVisible();
      await expect(page.getByTestId('audit-filter-entity-type')).toHaveValue('transaction');
      await expect(page.getByTestId('audit-filter-entity-id')).toHaveValue(refundTxId);

      // Expand the maintenance_refund audit row and assert ₹ annotations & nested allocations diff.
      const refundInspectBtn = page.locator('[data-testid^="audit-inspect-"]').first();
      await expect(refundInspectBtn).toBeVisible();
      await refundInspectBtn.click();

      const refundDiffViewer = page.getByTestId('audit-diff-viewer');
      await expect(refundDiffViewer).toBeVisible();

      const refundAmountRow = refundDiffViewer.getByTestId('audit-diff-field-amount_paise');
      await expect(refundAmountRow).toBeVisible();
      await expect(refundAmountRow).toContainText('₹1,000');
      await expect(refundAmountRow).toContainText('100000 paise');

      // Nested reversing allocations table with ₹ annotation.
      const allocDiffTable = refundDiffViewer.getByTestId('audit-allocations-diff-table');
      await expect(allocDiffTable).toBeVisible();
      await expect(allocDiffTable).toContainText(`Flat ${paidFlatNumber}`);
      await expect(allocDiffTable).toContainText(paidMonthYm);
      await expect(allocDiffTable).toContainText('₹1,000');
      await expect(allocDiffTable).toContainText('-100000 paise');

      // 5b. Deep-link to the edited transaction's Audit Trail and verify Before/After changed fields.
      await page.goto(`/admin/audit?entity_type=transaction&entity_id=${priorMonthDebitTxId}`);
      await expect(page.getByTestId('audit-filter-entity-type')).toHaveValue('transaction');
      await expect(page.getByTestId('audit-filter-entity-id')).toHaveValue(priorMonthDebitTxId);

      // Filter by action = edit so we deterministically inspect the Before/After edit diff.
      await page.getByTestId('audit-filter-action').selectOption('edit');
      await page.getByTestId('audit-filter-apply').click();

      const editAuditInspectBtn = page.locator('[data-testid^="audit-inspect-"]').first();
      await expect(editAuditInspectBtn).toBeVisible();
      await editAuditInspectBtn.click();

      const editDiffViewer = page.getByTestId('audit-diff-viewer');
      await expect(editDiffViewer).toBeVisible();

      // Changed amount_paise shows Before ₹1,200 -> After ₹1,450 with raw paise.
      const editAmountField = editDiffViewer.getByTestId('audit-diff-field-amount_paise');
      await expect(editAmountField).toBeVisible();
      await expect(editAmountField).toContainText('₹1,200');
      await expect(editAmountField).toContainText('₹1,450');

      // Changed description shows Before and After strings.
      const editDescriptionField = editDiffViewer.getByTestId('audit-diff-field-description');
      await expect(editDescriptionField).toBeVisible();
      await expect(editDescriptionField).toContainText(`${runTag} Prior-month tanker bill`);
      await expect(editDescriptionField).toContainText(editedDescription);
    } finally {
      await context.close();
    }
  });
});

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  addMonthsYm,
  computeClampedCollectionMetrics,
  computeFlatMaintenanceStatus,
  computeLiveBalances,
  computeMonthlySummary,
  getCurrentIstMonth,
  getTodayIst,
  monthRange,
  splitMaintenanceAllocations,
} from '../../packages/shared/dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const requireFromWeb = createRequire(path.join(repoRoot, 'apps', 'web', 'package.json'));
const { createClient } = requireFromWeb('@supabase/supabase-js');

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
const SUPABASE_URL = process.env.SUPABASE_URL ?? 'http://127.0.0.1:54321';
const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ??
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';
const SUPABASE_JWT_SECRET =
  process.env.SUPABASE_JWT_SECRET ?? 'super-secret-jwt-token-with-at-least-32-characters-long';

const USERS = {
  pending: {
    id: '99990001-0000-4000-8000-000000000001',
    email: 'data14-pending@example.test',
    role: 'pending',
  },
  revoked: {
    id: '99990002-0000-4000-8000-000000000002',
    email: 'data14-revoked@example.test',
    role: 'revoked',
  },
  member: {
    id: '99990003-0000-4000-8000-000000000003',
    email: 'data14-member@example.test',
    role: 'member',
  },
  treasurer: {
    id: '99990004-0000-4000-8000-000000000004',
    email: 'data14-treasurer@example.test',
    role: 'treasurer',
  },
  treasurer2: {
    id: '99990005-0000-4000-8000-000000000005',
    email: 'data14-treasurer2@example.test',
    role: 'treasurer',
  },
  admin: {
    id: '99990006-0000-4000-8000-000000000006',
    email: 'data14-admin@example.test',
    role: 'admin',
  },
};

const ALL_USER_IDS_SQL = Object.values(USERS)
  .map((u) => `'${u.id}'`)
  .join(', ');

function runPsql(sql) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'psql',
      [
        DATABASE_URL,
        '--no-psqlrc',
        '--quiet',
        '--tuples-only',
        '--no-align',
        '-v',
        'ON_ERROR_STOP=1',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) =>
      resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() }),
    );
    child.stdin.write(sql);
    child.stdin.end();
  });
}

async function psqlOrThrow(sql) {
  const res = await runPsql(sql);
  if (res.code !== 0) {
    throw new Error(`psql failed (code ${res.code}): ${res.stderr}`);
  }
  return res.stdout;
}

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function mintUserJwt(userId, email) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64Url(
    JSON.stringify({
      iss: 'supabase-demo',
      aud: 'authenticated',
      role: 'authenticated',
      sub: userId,
      email,
      iat: now,
      exp: now + 3600,
    }),
  );
  const sig = crypto
    .createHmac('sha256', SUPABASE_JWT_SECRET)
    .update(`${header}.${payload}`)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  return `${header}.${payload}.${sig}`;
}

function createAnonClient() {
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function createAuthedClient(user) {
  const jwt = mintUserJwt(user.id, user.email);
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${jwt}` } },
  });
}

function assertForbiddenError(error, label) {
  assert.ok(error, `${label}: expected error, got null`);
  const code = error.code ?? '';
  const msg = error.message ?? '';
  assert.ok(
    code === '42501' || /forbidden|permission denied/i.test(msg),
    `${label}: expected 42501 / Forbidden, got code="${code}" msg="${msg}"`,
  );
}

async function runPartALivePostgrestMatrix(clients, meta) {
  console.log('\n--- Part A: Live PostgREST HTTP 6-Role Matrix ---');

  // 1. Verify app_internal is NOT exposed by PostgREST
  for (const [label, token] of [
    ['anon', SUPABASE_ANON_KEY],
    ['admin', mintUserJwt(USERS.admin.id, USERS.admin.email)],
  ]) {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/ensure_monthly_dues_through`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Profile': 'app_internal',
        'Accept-Profile': 'app_internal',
      },
      body: JSON.stringify({ p_cutoff_month: meta.currM }),
    });
    assert.ok(
      res.status === 404 || res.status === 406 || res.status === 401 || res.status === 403,
      `app_internal must not be exposed via PostgREST for ${label} (got HTTP ${res.status})`,
    );
  }
  console.log('✓ app_internal schema is NOT exposed by PostgREST');

  // 2. anon checks
  const { data: anonRel, error: anonRelErr } = await clients.anon
    .from('app_release_config')
    .select('id');
  assert.equal(anonRelErr, null, `anon app_release_config error: ${anonRelErr?.message}`);
  assert.ok(anonRel.length >= 1, 'anon can read app_release_config');

  for (const tbl of ['app_settings', 'flats', 'categories', 'users', 'audit_logs']) {
    const { data, error } = await clients.anon.from(tbl).select('*');
    assert.equal(error, null, `anon ${tbl} unexpected error: ${error?.message}`);
    assert.equal(data.length, 0, `anon must see 0 rows on ${tbl}`);
  }
  for (const tbl of [
    'transactions',
    'maintenance_monthly_dues',
    'maintenance_allocations',
    'ai_parse_logs',
    'internal_bootstrap_config',
  ]) {
    const { error } = await clients.anon.from(tbl).select('*');
    assertForbiddenError(error, `anon SELECT ${tbl}`);
  }
  for (const [rpc, args] of [
    ['get_live_balances', {}],
    ['submit_access_request', { p_requested_name: 'Anon', p_requested_flat_number: '101' }],
    [
      'admin_update_settings',
      { p_settings_patch: {}, p_apply_to_current_month: false, p_reason: 'x' },
    ],
  ]) {
    const { error } = await clients.anon.rpc(rpc, args);
    assertForbiddenError(error, `anon RPC ${rpc}`);
  }
  console.log('✓ anon PostgREST table & RPC matrix PASS');

  // 3. pending & revoked checks
  for (const roleKey of ['pending', 'revoked']) {
    const client = clients[roleKey];
    const user = USERS[roleKey];

    const { data: rel, error: relErr } = await client.from('app_release_config').select('id');
    assert.equal(relErr, null);
    assert.ok(rel.length >= 1, `${roleKey} can read app_release_config`);

    const { data: selfUsers, error: uErr } = await client.from('users').select('id, role');
    assert.equal(uErr, null);
    assert.equal(selfUsers.length, 1, `${roleKey} sees only self row in users`);
    assert.equal(selfUsers[0].id, user.id);

    for (const tbl of [
      'app_settings',
      'flats',
      'categories',
      'transactions',
      'maintenance_monthly_dues',
      'maintenance_allocations',
      'ai_parse_logs',
      'audit_logs',
    ]) {
      const { data, error } = await client.from(tbl).select('*');
      assert.equal(error, null, `${roleKey} ${tbl} unexpected error: ${error?.message}`);
      assert.equal(data.length, 0, `${roleKey} must see 0 rows on ${tbl}`);
    }

    const { error: ibcErr } = await client.from('internal_bootstrap_config').select('*');
    assertForbiddenError(ibcErr, `${roleKey} SELECT internal_bootstrap_config`);

    const { error: balErr } = await client.rpc('get_live_balances');
    assertForbiddenError(balErr, `${roleKey} RPC get_live_balances`);

    const { error: setErr } = await client.rpc('admin_update_settings', {
      p_settings_patch: { default_monthly_fee_paise: 260000 },
      p_apply_to_current_month: false,
      p_reason: 'test',
    });
    assertForbiddenError(setErr, `${roleKey} RPC admin_update_settings`);
  }

  // pending can submit_access_request; revoked cannot
  const { error: pendReqErr } = await clients.pending.rpc('submit_access_request', {
    p_requested_name: 'Pending Tester',
    p_requested_flat_number: '101',
  });
  assert.equal(pendReqErr, null, `pending submit_access_request failed: ${pendReqErr?.message}`);

  const { error: revReqErr } = await clients.revoked.rpc('submit_access_request', {
    p_requested_name: 'Revoked Tester',
    p_requested_flat_number: '101',
  });
  assertForbiddenError(revReqErr, 'revoked RPC submit_access_request');
  console.log('✓ pending & revoked PostgREST table & RPC matrix PASS');

  // 4. member checks
  const { data: mUsers } = await clients.member.from('users').select('id');
  assert.equal(mUsers.length, 1, 'member sees only self in users');
  assert.equal(mUsers[0].id, USERS.member.id);

  const { data: mAudit } = await clients.member.from('audit_logs').select('id');
  assert.equal(mAudit.length, 0, 'member sees 0 audit_logs');

  const { data: mLogs } = await clients.member.from('ai_parse_logs').select('id');
  assert.equal(mLogs.length, 0, 'member sees 0 ai_parse_logs');

  const { error: mBalErr } = await clients.member.rpc('get_live_balances');
  assert.equal(mBalErr, null, `member get_live_balances failed: ${mBalErr?.message}`);

  const { error: mCreateErr } = await clients.member.rpc('create_transaction', {
    p_client_request_id: crypto.randomUUID(),
    p_fields: {
      type: 'debit',
      payment_mode: 'cash',
      amount_paise: 1000,
      category_id: meta.catWater.id,
      description: 'Blocked member tx',
      transaction_date: meta.todayIst,
    },
    p_allocations: null,
    p_ai_parse_log_id: null,
    p_ai_entry_index: null,
    p_confirmed_diff: null,
  });
  assertForbiddenError(mCreateErr, 'member RPC create_transaction');

  const { error: mAdminErr } = await clients.member.rpc('admin_manage_user', {
    p_target_user_id: USERS.pending.id,
    p_role: 'member',
    p_flat_id: null,
    p_full_name: 'Nope',
    p_reason: 'Nope',
  });
  assertForbiddenError(mAdminErr, 'member RPC admin_manage_user');
  console.log('✓ member PostgREST table & RPC matrix PASS');

  // 5. treasurer checks
  const { data: tAudit } = await clients.treasurer.from('audit_logs').select('id');
  assert.equal(tAudit.length, 0, 'treasurer sees 0 audit_logs');

  const { data: tLogs } = await clients.treasurer.from('ai_parse_logs').select('id, created_by');
  assert.equal(tLogs.length, 1, 'treasurer sees only own ai_parse_logs (1 of 2)');
  assert.equal(tLogs[0].created_by, USERS.treasurer.id);

  const { error: tAdminErr } = await clients.treasurer.rpc('admin_update_settings', {
    p_settings_patch: { default_monthly_fee_paise: 260000 },
    p_apply_to_current_month: false,
    p_reason: 'Blocked treasurer',
  });
  assertForbiddenError(tAdminErr, 'treasurer RPC admin_update_settings');
  console.log('✓ treasurer PostgREST table & RPC matrix PASS');

  // 6. admin checks
  const { data: aAudit } = await clients.admin.from('audit_logs').select('id');
  assert.ok(aAudit.length >= 1, 'admin can read audit_logs');

  const { data: aLogs } = await clients.admin.from('ai_parse_logs').select('id');
  assert.equal(aLogs.length, 2, 'admin sees all ai_parse_logs (2)');

  const { data: aUsers } = await clients.admin.from('users').select('id');
  assert.ok(aUsers.length >= 6, 'admin sees all users (>= 6)');
  console.log('✓ admin PostgREST table & RPC matrix PASS');
}

async function runPartBGoldenFixtureParity(clients, meta) {
  console.log('\n--- Part B: Multi-Month Golden-Fixture DB<->TS Exact-Paise Parity ---');

  const { todayIst, currM, prev1M, prev2M, prev3M, prev4M, plus1M, plus12M, flats, categories } =
    meta;
  const flat1 = flats[0]; // Normal flat (uses default fee, gets M-2 per-month due override)
  const flat2 = flats[1]; // Vacant flat WITH dues (is_vacant = true, fee_override = null)
  const flat3 = flats[2]; // Vacant flat with ₹0 exemption (is_vacant = true, fee_override = 0)
  const flat4 = flats[3]; // Per-flat fee override (325050 paise)
  const flat5 = flats[4]; // Normal flat with M-1 per-month ₹0 exemption

  const catBySlug = new Map(categories.map((c) => [c.slug, c]));
  const catMaint = catBySlug.get('monthly_maintenance');
  const catWater = catBySlug.get('water_tanker');
  const catElec = catBySlug.get('electricity');
  const catParking = catBySlug.get('parking_misc_income');

  const openingBalanceDate = `${prev3M}-10`; // Partial inception month M-3
  const openingCashPaise = 525075; // ₹5,250.75
  const openingBankPaise = 1875025; // ₹18,750.25
  const initialDefaultFeePaise = 200000; // ₹2,000.00 for M-3 & M-2
  const updatedDefaultFeePaise = 250000; // ₹2,500.00 mid-cycle update for M-1 & M+

  // Clean financial tables and set opening inception state
  await psqlOrThrow(`
    BEGIN;
    DELETE FROM public.maintenance_allocations;
    DELETE FROM public.maintenance_monthly_dues;
    DELETE FROM public.transactions;
    DELETE FROM public.audit_logs;
    UPDATE public.app_settings
    SET opening_cash_paise = ${openingCashPaise},
        opening_bank_paise = ${openingBankPaise},
        opening_balance_date = '${openingBalanceDate}'::date,
        default_monthly_fee_paise = ${initialDefaultFeePaise},
        billing_start_month = '${prev3M}'
    WHERE id = 1;
    COMMIT;
  `);

  // Configure per-flat overrides via real admin_update_flat RPC
  const flatUpdates = [
    { flat: flat1, patch: { is_vacant: false, fee_override_paise: null }, reason: 'Flat 1 normal' },
    {
      flat: flat2,
      patch: { is_vacant: true, fee_override_paise: null },
      reason: 'Flat 2 vacant with dues',
    },
    {
      flat: flat3,
      patch: { is_vacant: true, fee_override_paise: 0 },
      reason: 'Flat 3 vacant exempt',
    },
    {
      flat: flat4,
      patch: { is_vacant: false, fee_override_paise: 325050 },
      reason: 'Flat 4 custom fee override',
    },
    { flat: flat5, patch: { is_vacant: false, fee_override_paise: null }, reason: 'Flat 5 normal' },
  ];
  for (const u of flatUpdates) {
    const { error } = await clients.admin.rpc('admin_update_flat', {
      p_flat_id: u.flat.id,
      p_patch: u.patch,
      p_apply_to_current_month: false,
      p_reason: u.reason,
    });
    assert.equal(error, null, `admin_update_flat(${u.flat.flat_number}) error: ${error?.message}`);
  }

  // Clear dues materialized during inception flat setup, then materialize M-3 & M-2 at initial default fee (200000).
  // Calling admin_update_settings(..., p_apply_to_current_month: true) freezes M-3..M-1 at 200000 and applies 250000 to M and future months.
  await psqlOrThrow(`
    DELETE FROM public.maintenance_monthly_dues;
    SELECT app_internal.ensure_monthly_dues_through('${prev2M}');
  `);

  const { error: feeUpdErr } = await clients.admin.rpc('admin_update_settings', {
    p_settings_patch: { default_monthly_fee_paise: updatedDefaultFeePaise },
    p_apply_to_current_month: true,
    p_reason: 'Mid-cycle default fee increase from 2000 to 2500',
  });
  assert.equal(feeUpdErr, null, `admin_update_settings error: ${feeUpdErr?.message}`);

  // Materialize M-1 and M dues at updated default fee (250000)
  await psqlOrThrow(`SELECT app_internal.ensure_monthly_dues_through('${currM}');`);

  // Per-month due overrides via admin_update_monthly_due:
  // 1) Flat 1 in M-2: override due_paise = 175000 (₹1,750.00)
  const { error: due1Err } = await clients.admin.rpc('admin_update_monthly_due', {
    p_flat_id: flat1.id,
    p_billing_month: prev2M,
    p_due_paise: 175000,
    p_is_vacant: false,
    p_is_exempt: false,
    p_reason: 'Flat 1 M-2 special discount override',
  });
  assert.equal(due1Err, null, `admin_update_monthly_due flat1 M-2 error: ${due1Err?.message}`);

  // 2) Flat 5 in M-1: ₹0 per-month exemption
  const { error: due5Err } = await clients.admin.rpc('admin_update_monthly_due', {
    p_flat_id: flat5.id,
    p_billing_month: prev1M,
    p_due_paise: 0,
    p_is_vacant: false,
    p_is_exempt: true,
    p_reason: 'Flat 5 M-1 exempt override',
  });
  assert.equal(due5Err, null, `admin_update_monthly_due flat5 M-1 error: ${due5Err?.message}`);

  // Clear setup audit logs so post_month_adjustments_detected cleanly reflects transaction edits
  await psqlOrThrow(`DELETE FROM public.audit_logs;`);

  // Helper to create a transaction via create_transaction RPC and backdate created_at for historical months
  async function createTxViaRpc(client, fields, allocations, historicalCreatedAtIso = null) {
    const { data, error } = await client.rpc('create_transaction', {
      p_client_request_id: crypto.randomUUID(),
      p_fields: fields,
      p_allocations: allocations,
      p_ai_parse_log_id: null,
      p_ai_entry_index: null,
      p_confirmed_diff: null,
    });
    assert.equal(error, null, `create_transaction(${fields.description}) error: ${error?.message}`);
    const txId = data.transaction.id;
    if (historicalCreatedAtIso) {
      await psqlOrThrow(`
        UPDATE public.transactions
        SET created_at = '${historicalCreatedAtIso}'::timestamptz,
            updated_at = '${historicalCreatedAtIso}'::timestamptz
        WHERE id = '${txId}'::uuid;
      `);
    }
    return data.transaction;
  }

  // ---- Seed rich multi-month transactions via real RPCs ----

  // M-3 (partial inception starting on 10th — admin backdates historical entries):
  // 1) Partial payment: Flat 1 pays ₹1,000 cash toward M-3 (due 200,000 -> Partial)
  await createTxViaRpc(
    clients.admin,
    {
      type: 'credit',
      payment_mode: 'cash',
      amount_paise: 100000,
      category_id: catMaint.id,
      description: 'Flat 1 partial M-3 cash',
      transaction_date: `${prev3M}-12`,
    },
    [{ flat_id: flat1.id, billing_month: prev3M, amount_paise: 100000 }],
    `${prev3M}-12T06:00:00Z`,
  );

  // 2) Full payment by vacant flat with dues: Flat 2 pays ₹2,000 UPI toward M-3
  await createTxViaRpc(
    clients.admin,
    {
      type: 'credit',
      payment_mode: 'upi_bank',
      amount_paise: 200000,
      category_id: catMaint.id,
      description: 'Flat 2 vacant full M-3 UPI',
      transaction_date: `${prev3M}-15`,
    },
    [{ flat_id: flat2.id, billing_month: prev3M, amount_paise: 200000 }],
    `${prev3M}-15T06:00:00Z`,
  );

  // 3) Multi-month advance payment via @repo/shared splitMaintenanceAllocations:
  //    Flat 4 (fee 325,050/mo) pays 3 months = 975,150 paise in M-3 covering M-3, M-2, M-1
  const { data: flat4OpenBefore, error: f4OpenErr } = await clients.treasurer.rpc(
    'get_flat_open_dues',
    { p_flat_id: flat4.id },
  );
  assert.equal(f4OpenErr, null);
  const splitRes = splitMaintenanceAllocations({
    amountPaise: 975150,
    openDues: flat4OpenBefore,
    currentIstMonth: currM,
  });
  assert.equal(
    splitRes.allocations.length,
    3,
    'splitMaintenanceAllocations should split across 3 months',
  );
  assert.deepStrictEqual(
    splitRes.allocations.map((a) => [a.billing_month, a.amount_paise]),
    [
      [prev3M, 325050],
      [prev2M, 325050],
      [prev1M, 325050],
    ],
  );
  await createTxViaRpc(
    clients.admin,
    {
      type: 'credit',
      payment_mode: 'upi_bank',
      amount_paise: 975150,
      category_id: catMaint.id,
      description: 'Flat 4 3-month advance M-3..M-1 UPI',
      transaction_date: `${prev3M}-18`,
    },
    splitRes.allocations,
    `${prev3M}-18T06:00:00Z`,
  );

  // 4) Single-month overpayment guard verification: attempting to allocate > due_paise into one month must fail with 23514
  const { error: overpayErr } = await clients.admin.rpc('create_transaction', {
    p_client_request_id: crypto.randomUUID(),
    p_fields: {
      type: 'credit',
      payment_mode: 'cash',
      amount_paise: 150000,
      category_id: catMaint.id,
      description: 'Overpay Flat 1 M-3 should fail',
      transaction_date: `${prev3M}-20`,
    },
    p_allocations: [{ flat_id: flat1.id, billing_month: prev3M, amount_paise: 150000 }],
    p_ai_parse_log_id: null,
    p_ai_entry_index: null,
    p_confirmed_diff: null,
  });
  assert.ok(overpayErr, 'Single-month overpayment beyond due_paise must be rejected');
  assert.equal(
    overpayErr.code,
    '23514',
    `Expected 23514 bilateral overflow, got ${overpayErr.code}`,
  );

  // M-2:
  // 5) Cash-to-bank transfer
  await createTxViaRpc(
    clients.admin,
    {
      type: 'transfer',
      transfer_direction: 'cash_to_bank',
      amount_paise: 150000,
      description: 'Deposit cash to bank M-2',
      transaction_date: `${prev2M}-05`,
    },
    null,
    `${prev2M}-05T06:00:00Z`,
  );

  // 6) Flat 1 finishes M-3 (100,000) + pays M-2 overridden due (175,000) + partial M-1 (100,000) = 375,000 cash
  await createTxViaRpc(
    clients.admin,
    {
      type: 'credit',
      payment_mode: 'cash',
      amount_paise: 375000,
      category_id: catMaint.id,
      description: 'Flat 1 M-3 arrear + M-2 override + M-1 advance',
      transaction_date: `${prev2M}-10`,
    },
    [
      { flat_id: flat1.id, billing_month: prev3M, amount_paise: 100000 },
      { flat_id: flat1.id, billing_month: prev2M, amount_paise: 175000 },
      { flat_id: flat1.id, billing_month: prev1M, amount_paise: 100000 },
    ],
    `${prev2M}-10T06:00:00Z`,
  );

  // 7) Debit in M-2 that will be ADMIN-EDITED today (amount + category correction -> post-month adjustment!)
  const txToEdit = await createTxViaRpc(
    clients.admin,
    {
      type: 'debit',
      payment_mode: 'cash',
      amount_paise: 120000,
      category_id: catWater.id,
      description: 'Water tanker M-2 (pre-edit)',
      transaction_date: `${prev2M}-14`,
    },
    null,
    `${prev2M}-14T06:00:00Z`,
  );

  // Perform admin amount + category correction TODAY (triggers post_month_adjustments_detected for M-2 & M-1, NOT M-3!)
  const { error: editErr } = await clients.admin.rpc('admin_edit_transaction', {
    p_transaction_id: txToEdit.id,
    p_fields: {
      amount_paise: 145050,
      category_id: catElec.id,
      description: 'Electricity bill M-2 (admin corrected)',
    },
    p_allocations: null,
    p_reason: 'Corrected category and exact bill paise',
    p_expected_version: txToEdit.version,
  });
  assert.equal(editErr, null, `admin_edit_transaction error: ${editErr?.message}`);

  // M-1:
  // 8) Bank-to-cash transfer
  await createTxViaRpc(
    clients.admin,
    {
      type: 'transfer',
      transfer_direction: 'bank_to_cash',
      amount_paise: 100000,
      description: 'ATM withdrawal M-1',
      transaction_date: `${prev1M}-06`,
    },
    null,
    `${prev1M}-06T06:00:00Z`,
  );

  // 9) Non-maintenance parking credit in M-1 that will be SOFT-DELETED by admin
  const txToDelete = await createTxViaRpc(
    clients.admin,
    {
      type: 'credit',
      payment_mode: 'cash',
      amount_paise: 888888,
      category_id: catParking.id,
      description: 'Duplicate parking credit to delete',
      transaction_date: `${prev1M}-12`,
    },
    null,
    `${prev1M}-12T06:00:00Z`,
  );

  const { error: delErr } = await clients.admin.rpc('admin_soft_delete_transaction', {
    p_transaction_id: txToDelete.id,
    p_reason: 'Duplicate entry removed',
    p_expected_version: txToDelete.version,
  });
  assert.equal(delErr, null, `admin_soft_delete_transaction error: ${delErr?.message}`);

  // 10) Regular debit in M-1
  await createTxViaRpc(
    clients.admin,
    {
      type: 'debit',
      payment_mode: 'upi_bank',
      amount_paise: 93575,
      category_id: catWater.id,
      description: 'Water tanker M-1 UPI',
      transaction_date: `${prev1M}-18`,
    },
    null,
    `${prev1M}-18T06:00:00Z`,
  );

  // M (current month):
  // 11) Maintenance refund via admin_create_maintenance_refund: refund ₹500 (-50,000) to Flat 4 for M-1 in M
  const { error: refundErr } = await clients.admin.rpc('admin_create_maintenance_refund', {
    p_client_request_id: crypto.randomUUID(),
    p_flat_id: flat4.id,
    p_payment_mode: 'upi_bank',
    p_transaction_date: `${currM}-01`,
    p_description: 'Partial refund Flat 4 M-1',
    p_reversing_allocations: [{ billing_month: prev1M, amount_paise: -50000 }],
    p_reason: 'Overcharge adjustment refund',
  });
  assert.equal(refundErr, null, `admin_create_maintenance_refund error: ${refundErr?.message}`);

  // 12) Flat 5 pays M-3 (200,000) + M-2 (200,000) + skips exempt M-1 + pays M (250,000) + advance M+1 (250,000) = 900,000 UPI
  const { data: flat5Open, error: f5OpenErr } = await clients.treasurer.rpc('get_flat_open_dues', {
    p_flat_id: flat5.id,
  });
  assert.equal(f5OpenErr, null);
  const f5Split = splitMaintenanceAllocations({
    amountPaise: 900000,
    openDues: flat5Open,
    currentIstMonth: currM,
  });
  assert.deepStrictEqual(
    f5Split.allocations.map((a) => [a.billing_month, a.amount_paise]),
    [
      [prev3M, 200000],
      [prev2M, 200000],
      [currM, 250000],
      [plus1M, 250000],
    ],
    'splitMaintenanceAllocations must skip exempt M-1 and overflow cleanly into M+1',
  );
  await createTxViaRpc(
    clients.treasurer,
    {
      type: 'credit',
      payment_mode: 'upi_bank',
      amount_paise: 900000,
      category_id: catMaint.id,
      description: 'Flat 5 multi-month payment skipping exempt M-1 into M+1',
      transaction_date: `${currM}-01`,
    },
    f5Split.allocations,
  );

  // ---- Snapshot authoritative DB state for @repo/shared deterministic computation ----
  const snapshotJson = await psqlOrThrow(`
    SELECT json_build_object(
      'transactions', (SELECT COALESCE(json_agg(row_to_json(t) ORDER BY t.transaction_date, t.created_at, t.id), '[]'::json) FROM public.transactions t),
      'allocations', (SELECT COALESCE(json_agg(row_to_json(a)), '[]'::json) FROM public.maintenance_allocations a),
      'dues', (SELECT COALESCE(json_agg(row_to_json(d)), '[]'::json) FROM public.maintenance_monthly_dues d),
      'flats', (SELECT json_agg(row_to_json(f) ORDER BY f.sort_order) FROM public.flats f),
      'categories', (SELECT json_agg(row_to_json(c) ORDER BY c.sort_order, c.slug) FROM public.categories c)
    )::text;
  `);
  const snap = JSON.parse(snapshotJson);

  // Build authoritative lookup maps from DB dues & active allocations
  const dueRowMap = new Map(); // `${flat_id}|${bm}` -> due row
  for (const d of snap.dues) {
    dueRowMap.set(`${d.flat_id}|${d.billing_month}`, d);
  }
  const activeTxIds = new Set(
    snap.transactions.filter((t) => t.deleted_at === null).map((t) => t.id),
  );
  const activeAllocMap = new Map(); // `${flat_id}|${bm}` -> net_paid_paise
  for (const a of snap.allocations) {
    if (!activeTxIds.has(a.transaction_id)) continue;
    const key = `${a.flat_id}|${a.billing_month}`;
    activeAllocMap.set(key, (activeAllocMap.get(key) ?? 0) + a.amount_paise);
  }

  function expectedDueFor(flat, bm) {
    const existing = dueRowMap.get(`${flat.id}|${bm}`);
    if (existing) {
      return {
        due_paise: Number(existing.due_paise),
        is_vacant: Boolean(existing.is_vacant),
        is_exempt: Boolean(existing.is_exempt),
      };
    }
    const duePaise =
      flat.fee_override_paise !== null ? Number(flat.fee_override_paise) : updatedDefaultFeePaise;
    return {
      due_paise: duePaise,
      is_vacant: Boolean(flat.is_vacant),
      is_exempt: duePaise === 0,
    };
  }

  // ---- 1. Parity: get_live_balances() ----
  const expectedLive = computeLiveBalances({
    openingCashPaise,
    openingBankPaise,
    openingBalanceDate,
    asOfDateIst: todayIst,
    transactions: snap.transactions,
  });
  for (const roleKey of ['member', 'treasurer', 'admin']) {
    const { data, error } = await clients[roleKey].rpc('get_live_balances');
    assert.equal(error, null, `get_live_balances(${roleKey}) error: ${error?.message}`);
    assert.deepStrictEqual(data, expectedLive, `get_live_balances(${roleKey}) parity mismatch`);
  }
  console.log('✓ get_live_balances() exact-paise parity PASS:', JSON.stringify(expectedLive));

  // ---- 2. Parity: get_monthly_summary() across all 4 months + pre-inception guard + post_month_adjustments_detected ----
  const { error: preIncErr } = await clients.member.rpc('get_monthly_summary', { p_month: prev4M });
  assert.ok(preIncErr, 'get_monthly_summary must reject pre-inception month M-4');
  assert.match(preIncErr.message, /Month is before opening_balance_date/);

  const expectedPostMonthByYm = {
    [prev3M]: false, // M-3 untouched after close
    [prev2M]: true, // M-2 transaction edited today (post-month adjustment!)
    [prev1M]: true, // M-1 impacted by M-2 edit & M-1 soft-delete today!
    [currM]: false, // Current month still open
  };

  for (const ym of [prev3M, prev2M, prev1M, currM]) {
    const expectedNonAdmin = computeMonthlySummary({
      month: ym,
      openingCashPaise,
      openingBankPaise,
      openingBalanceDate,
      transactions: snap.transactions,
      allocations: snap.allocations,
      categories: snap.categories,
      postMonthAdjustmentsDetected: null,
    });
    const expectedAdmin = {
      ...expectedNonAdmin,
      post_month_adjustments_detected: expectedPostMonthByYm[ym],
    };

    const { data: sumMember, error: smErr } = await clients.member.rpc('get_monthly_summary', {
      p_month: ym,
    });
    assert.equal(smErr, null);
    assert.deepStrictEqual(
      sumMember,
      expectedNonAdmin,
      `get_monthly_summary(${ym}) member mismatch`,
    );

    const { data: sumTreas, error: stErr } = await clients.treasurer.rpc('get_monthly_summary', {
      p_month: ym,
    });
    assert.equal(stErr, null);
    assert.deepStrictEqual(
      sumTreas,
      expectedNonAdmin,
      `get_monthly_summary(${ym}) treasurer mismatch`,
    );

    const { data: sumAdmin, error: saErr } = await clients.admin.rpc('get_monthly_summary', {
      p_month: ym,
    });
    assert.equal(saErr, null);
    assert.deepStrictEqual(sumAdmin, expectedAdmin, `get_monthly_summary(${ym}) admin mismatch`);
  }
  console.log(
    `✓ get_monthly_summary() exact-paise parity + post_month_adjustments_detected PASS across [${prev3M}, ${prev2M}, ${prev1M}, ${currM}]`,
  );

  // ---- 3. Parity: get_flat_maintenance_grid() across M-3, M-2, M-1, M, M+1 ----
  const arrearsMonths = monthRange(prev3M, currM);
  const expectedArrearsByFlat = new Map();
  for (const f of snap.flats) {
    let arrears = 0;
    for (const am of arrearsMonths) {
      const { due_paise } = expectedDueFor(f, am);
      const netPaid = activeAllocMap.get(`${f.id}|${am}`) ?? 0;
      arrears += Math.max(0, due_paise - Math.max(0, netPaid));
    }
    expectedArrearsByFlat.set(f.id, arrears);
  }

  for (const ym of [prev3M, prev2M, prev1M, currM, plus1M]) {
    const { data: grid, error: gridErr } = await clients.member.rpc('get_flat_maintenance_grid', {
      p_month: ym,
    });
    assert.equal(gridErr, null, `get_flat_maintenance_grid(${ym}) error: ${gridErr?.message}`);
    assert.equal(grid.billing_month, ym);
    assert.equal(grid.rows.length, snap.flats.length);

    const metricInputs = [];
    let totalArrears = 0;
    for (let i = 0; i < snap.flats.length; i++) {
      const f = snap.flats[i];
      const row = grid.rows[i];
      const { due_paise, is_vacant } = expectedDueFor(f, ym);
      const netPaidPaise = activeAllocMap.get(`${f.id}|${ym}`) ?? 0;
      const st = computeFlatMaintenanceStatus({
        duePaise: due_paise,
        netPaidPaise,
        isVacant: is_vacant,
      });
      const expArrears = expectedArrearsByFlat.get(f.id);
      totalArrears += expArrears;
      metricInputs.push({ duePaise: due_paise, netPaidPaise });

      assert.deepStrictEqual(
        row,
        {
          flat_id: f.id,
          flat_number: f.flat_number,
          sort_order: f.sort_order,
          resident_name_snapshot: f.resident_name,
          is_vacant: st.is_vacant,
          due_paise,
          net_paid_paise: netPaidPaise,
          flat_collected_paise: st.flat_collected_paise,
          flat_pending_paise: st.flat_pending_paise,
          is_exempt: st.is_exempt,
          status: st.status,
          cumulative_arrears_paise: expArrears,
        },
        `get_flat_maintenance_grid(${ym}) row mismatch for flat ${f.flat_number}`,
      );
    }

    const clamped = computeClampedCollectionMetrics(metricInputs);
    assert.equal(grid.total_due_paise, clamped.total_due_paise);
    assert.equal(grid.total_collected_paise, clamped.total_collected_paise);
    assert.equal(grid.total_pending_dues_paise, clamped.total_pending_dues_paise);
    assert.equal(grid.collection_rate_percent, clamped.collection_rate_percent);
    assert.equal(grid.total_cumulative_arrears_paise, totalArrears);
  }
  console.log(
    `✓ get_flat_maintenance_grid() exact-paise parity PASS across [${prev3M}, ${prev2M}, ${prev1M}, ${currM}, ${plus1M}]`,
  );

  // ---- 4. Parity: get_flat_open_dues() for Flats 1..5 across M-3..M+12 ----
  const openMonths = monthRange(prev3M, plus12M);
  for (const f of snap.flats.slice(0, 5)) {
    const { data: dues, error: dErr } = await clients.member.rpc('get_flat_open_dues', {
      p_flat_id: f.id,
    });
    assert.equal(dErr, null, `get_flat_open_dues(${f.flat_number}) error: ${dErr?.message}`);
    assert.equal(dues.length, openMonths.length);
    for (let i = 0; i < openMonths.length; i++) {
      const bm = openMonths[i];
      const { due_paise, is_vacant, is_exempt } = expectedDueFor(f, bm);
      const netPaid = activeAllocMap.get(`${f.id}|${bm}`) ?? 0;
      assert.deepStrictEqual(
        dues[i],
        {
          flat_id: f.id,
          billing_month: bm,
          due_paise,
          net_paid_paise: netPaid,
          pending_paise: Math.max(0, due_paise - Math.max(0, netPaid)),
          is_vacant,
          is_exempt,
        },
        `get_flat_open_dues(${f.flat_number}, ${bm}) mismatch`,
      );
    }
  }
  console.log('✓ get_flat_open_dues() exact-paise parity PASS across Flats 1–5 (16-month horizon)');

  // ---- 5. Parity: get_ledger_page() member vs admin ----
  const activeCount = snap.transactions.filter((t) => t.deleted_at === null).length;
  const totalCount = snap.transactions.length;
  assert.equal(totalCount - activeCount, 1, 'Expected exactly 1 soft-deleted transaction');

  const { data: memberLedger, error: mlErr } = await clients.member.rpc('get_ledger_page', {
    p_filters: { include_deleted: true },
    p_cursor: null,
    p_limit: 50,
  });
  assert.equal(mlErr, null);
  assert.equal(memberLedger.items.length, activeCount, 'member sees only active transactions');
  for (const item of memberLedger.items) {
    assert.equal('deleted_at' in item, false, 'member ledger must strip deleted_at');
    assert.equal('deleted_by' in item, false, 'member ledger must strip deleted_by');
    assert.equal('delete_reason' in item, false, 'member ledger must strip delete_reason');
  }

  const { data: adminLedger, error: alErr } = await clients.admin.rpc('get_ledger_page', {
    p_filters: { include_deleted: true },
    p_cursor: null,
    p_limit: 50,
  });
  assert.equal(alErr, null);
  assert.equal(
    adminLedger.items.length,
    totalCount,
    'admin sees all transactions including soft-deleted',
  );
  const editedItem = adminLedger.items.find((it) => it.id === txToEdit.id);
  assert.ok(editedItem, 'admin ledger includes edited transaction');
  assert.equal(editedItem.amount_paise, 145050, 'edited transaction reflects corrected paise');
  assert.equal(
    editedItem.category_id,
    catElec.id,
    'edited transaction reflects corrected category',
  );
  console.log(
    '✓ get_ledger_page() member stripping & admin correction/soft-delete visibility PASS',
  );
}

async function main() {
  const todayIst = getTodayIst();
  const currM = getCurrentIstMonth();
  const prev1M = addMonthsYm(currM, -1);
  const prev2M = addMonthsYm(currM, -2);
  const prev3M = addMonthsYm(currM, -3);
  const prev4M = addMonthsYm(currM, -4);
  const plus1M = addMonthsYm(currM, 1);
  const plus12M = addMonthsYm(currM, 12);

  // Snapshot original settings & flats so we restore cleanly in finally
  const backupJson = await psqlOrThrow(`
    SELECT json_build_object(
      'settings', (SELECT row_to_json(s) FROM public.app_settings s WHERE id = 1),
      'flats', (SELECT json_agg(row_to_json(f) ORDER BY sort_order) FROM public.flats f)
    )::text;
  `);
  const backup = JSON.parse(backupJson);

  try {
    // Seed 6 personas + 2 AI parse logs + 1 audit log for Part A
    const metaJson = await psqlOrThrow(`
      BEGIN;
      DELETE FROM public.ai_parse_logs;
      DELETE FROM public.maintenance_allocations;
      DELETE FROM public.maintenance_monthly_dues;
      DELETE FROM public.transactions;
      DELETE FROM public.audit_logs;
      DELETE FROM public.users WHERE id IN (${ALL_USER_IDS_SQL});
      DELETE FROM auth.users WHERE id IN (${ALL_USER_IDS_SQL});
      COMMIT;

      INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
      VALUES
        ('${USERS.pending.id}',    '${USERS.pending.email}',    now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Data14 Pending"}'::jsonb),
        ('${USERS.revoked.id}',    '${USERS.revoked.email}',    now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Data14 Revoked"}'::jsonb),
        ('${USERS.member.id}',     '${USERS.member.email}',     now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Data14 Member"}'::jsonb),
        ('${USERS.treasurer.id}',  '${USERS.treasurer.email}',  now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Data14 Treasurer"}'::jsonb),
        ('${USERS.treasurer2.id}', '${USERS.treasurer2.email}', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Data14 Treasurer 2"}'::jsonb),
        ('${USERS.admin.id}',      '${USERS.admin.email}',      now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Data14 Admin"}'::jsonb);

      UPDATE public.users SET role = 'pending',   revoked_at = NULL  WHERE id = '${USERS.pending.id}';
      UPDATE public.users SET role = 'revoked',   revoked_at = now() WHERE id = '${USERS.revoked.id}';
      UPDATE public.users SET role = 'member',    revoked_at = NULL  WHERE id = '${USERS.member.id}';
      UPDATE public.users SET role = 'treasurer', revoked_at = NULL  WHERE id = '${USERS.treasurer.id}';
      UPDATE public.users SET role = 'treasurer', revoked_at = NULL  WHERE id = '${USERS.treasurer2.id}';
      UPDATE public.users SET role = 'admin',     revoked_at = NULL  WHERE id = '${USERS.admin.id}';

      INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, reason)
      VALUES ('${USERS.admin.id}'::uuid, 'settings_update', 'app_settings', gen_random_uuid(), 'Data14 Part A seed');

      INSERT INTO public.ai_parse_logs (
        created_by, client_request_id, input_mode, status, parsed_entry_count,
        raw_text_input, raw_ai_response, model_name, latency_ms
      ) VALUES
        ('${USERS.treasurer.id}'::uuid,  gen_random_uuid(), 'text', 'parsed', 1, 't1', '{"entries":[{}]}'::jsonb, 'gemini-2.5-flash', 100),
        ('${USERS.treasurer2.id}'::uuid, gen_random_uuid(), 'text', 'parsed', 1, 't2', '{"entries":[{}]}'::jsonb, 'gemini-2.5-flash', 110);

      SELECT json_build_object(
        'flats', (SELECT json_agg(row_to_json(f) ORDER BY sort_order) FROM public.flats f),
        'categories', (SELECT json_agg(row_to_json(c) ORDER BY sort_order, slug) FROM public.categories c)
      )::text;
    `);

    const { flats, categories } = JSON.parse(metaJson);
    const catWater = categories.find((c) => c.slug === 'water_tanker');

    const clients = {
      anon: createAnonClient(),
      pending: createAuthedClient(USERS.pending),
      revoked: createAuthedClient(USERS.revoked),
      member: createAuthedClient(USERS.member),
      treasurer: createAuthedClient(USERS.treasurer),
      admin: createAuthedClient(USERS.admin),
    };

    const meta = {
      todayIst,
      currM,
      prev1M,
      prev2M,
      prev3M,
      prev4M,
      plus1M,
      plus12M,
      flats,
      categories,
      catWater,
    };

    await runPartALivePostgrestMatrix(clients, meta);
    await runPartBGoldenFixtureParity(clients, meta);

    console.log('\nALL DATA-14 LIVE MATRIX & GOLDEN-FIXTURE PARITY CHECKS PASSED!');
  } finally {
    const s = backup.settings;
    const restoreFlatsSql = backup.flats
      .map(
        (f) =>
          `UPDATE public.flats SET is_vacant = ${f.is_vacant ? 'true' : 'false'}, fee_override_paise = ${f.fee_override_paise === null ? 'NULL' : f.fee_override_paise} WHERE id = '${f.id}'::uuid;`,
      )
      .join('\n');

    await psqlOrThrow(`
      BEGIN;
      DELETE FROM public.ai_parse_logs;
      DELETE FROM public.maintenance_allocations;
      DELETE FROM public.maintenance_monthly_dues;
      DELETE FROM public.transactions;
      DELETE FROM public.audit_logs;
      DELETE FROM public.users WHERE id IN (${ALL_USER_IDS_SQL});
      DELETE FROM auth.users WHERE id IN (${ALL_USER_IDS_SQL});
      UPDATE public.app_settings
      SET opening_cash_paise = ${s.opening_cash_paise},
          opening_bank_paise = ${s.opening_bank_paise},
          opening_balance_date = '${s.opening_balance_date}'::date,
          default_monthly_fee_paise = ${s.default_monthly_fee_paise},
          billing_start_month = '${s.billing_start_month}'
      WHERE id = 1;
      ${restoreFlatsSql}
      COMMIT;
    `);
  }
}

main().catch((err) => {
  console.error('DATA-14 SUITE FAILED:', err);
  process.exit(1);
});

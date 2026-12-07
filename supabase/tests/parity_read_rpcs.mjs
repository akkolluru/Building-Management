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
  admin: {
    id: '88880001-0000-4000-8000-000000000001',
    email: 'parity-admin@example.test',
    role: 'admin',
  },
  treasurer: {
    id: '88880002-0000-4000-8000-000000000002',
    email: 'parity-treasurer@example.test',
    role: 'treasurer',
  },
  member: {
    id: '88880003-0000-4000-8000-000000000003',
    email: 'parity-member@example.test',
    role: 'member',
  },
};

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

function createAuthedClient(user) {
  const jwt = mintUserJwt(user.id, user.email);
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${jwt}` } },
  });
}

function walkPlanNodes(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) {
      walkPlanNodes(child, visit);
    }
  }
}

async function main() {
  const todayIst = getTodayIst();
  const currM = getCurrentIstMonth();
  const prev1M = addMonthsYm(currM, -1);
  const prev2M = addMonthsYm(currM, -2);
  const prev3M = addMonthsYm(currM, -3);
  const plus12M = addMonthsYm(currM, 12);

  const openingBalanceDate = `${prev2M}-15`; // Partial inception month M-2
  const openingCashPaise = 750050; // ₹7,500.50
  const openingBankPaise = 1234575; // ₹12,345.75
  const defaultMonthlyFeePaise = 250000;

  // Snapshot original settings & flats so we restore cleanly
  const backupJson = await psqlOrThrow(`
    SELECT json_build_object(
      'settings', (SELECT row_to_json(s) FROM public.app_settings s WHERE id = 1),
      'flats', (SELECT json_agg(row_to_json(f) ORDER BY sort_order) FROM public.flats f)
    )::text;
  `);
  const backup = JSON.parse(backupJson);

  try {
    // 1. Seed test users, settings, flats, and rich multi-month fixture
    const metaJson = await psqlOrThrow(`
      BEGIN;
      DELETE FROM public.maintenance_allocations;
      DELETE FROM public.maintenance_monthly_dues;
      DELETE FROM public.transactions;
      DELETE FROM public.audit_logs;
      DELETE FROM public.users WHERE id IN ('${USERS.admin.id}', '${USERS.treasurer.id}', '${USERS.member.id}');
      DELETE FROM auth.users WHERE id IN ('${USERS.admin.id}', '${USERS.treasurer.id}', '${USERS.member.id}');
      COMMIT;

      INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
      VALUES
        ('${USERS.admin.id}', '${USERS.admin.email}', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Parity Admin"}'::jsonb),
        ('${USERS.treasurer.id}', '${USERS.treasurer.email}', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Parity Treasurer"}'::jsonb),
        ('${USERS.member.id}', '${USERS.member.email}', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Parity Member"}'::jsonb);

      UPDATE public.users SET role = 'admin', revoked_at = NULL WHERE id = '${USERS.admin.id}';
      UPDATE public.users SET role = 'treasurer', revoked_at = NULL WHERE id = '${USERS.treasurer.id}';
      UPDATE public.users SET role = 'member', revoked_at = NULL WHERE id = '${USERS.member.id}';

      UPDATE public.app_settings
      SET opening_cash_paise = ${openingCashPaise},
          opening_bank_paise = ${openingBankPaise},
          opening_balance_date = '${openingBalanceDate}',
          default_monthly_fee_paise = ${defaultMonthlyFeePaise},
          billing_start_month = '${prev2M}'
      WHERE id = 1;

      UPDATE public.flats SET is_vacant = false, fee_override_paise = NULL WHERE sort_order = 1;
      UPDATE public.flats SET is_vacant = true,  fee_override_paise = NULL WHERE sort_order = 2;
      UPDATE public.flats SET is_vacant = false, fee_override_paise = 0    WHERE sort_order = 3;
      UPDATE public.flats SET is_vacant = false, fee_override_paise = 325050 WHERE sort_order = 4;

      SELECT json_build_object(
        'flats', (SELECT json_agg(row_to_json(f) ORDER BY sort_order) FROM public.flats f),
        'categories', (SELECT json_agg(row_to_json(c) ORDER BY sort_order, slug) FROM public.categories c)
      )::text;
    `);

    const { flats, categories } = JSON.parse(metaJson);
    const flat1 = flats[0];
    const flat2 = flats[1];
    const flat3 = flats[2];
    const flat4 = flats[3];

    const catBySlug = new Map(categories.map((c) => [c.slug, c]));
    const catMaint = catBySlug.get('monthly_maintenance');
    const catRefund = catBySlug.get('maintenance_refund');
    const catWater = catBySlug.get('water_tanker');
    const catElec = catBySlug.get('electricity');
    const catParking = catBySlug.get('parking_misc_income');

    // Compute M-2 end date and safe in-grace timestamps (so post_month_adjustments_detected = false for M-2, M-1, M)
    const txDefs = [
      // M-2 (partial inception starting on 15th)
      {
        id: '77770001-0000-4000-8000-000000000001',
        type: 'credit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: 500000,
        category_id: catMaint.id,
        description: 'Flat 101 M-2 + M-1 advance cash',
        transaction_date: `${prev2M}-16`,
        deleted_at: null,
        created_at: `${prev2M}-16T05:00:00Z`,
        allocs: [
          { flat_id: flat1.id, billing_month: prev2M, amount_paise: 250000 },
          { flat_id: flat1.id, billing_month: prev1M, amount_paise: 250000 },
        ],
      },
      {
        id: '77770001-0000-4000-8000-000000000002',
        type: 'debit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: 123450,
        category_id: catWater.id,
        description: 'Water tanker M-2',
        transaction_date: `${prev2M}-18`,
        deleted_at: null,
        created_at: `${prev2M}-18T06:00:00Z`,
        allocs: [],
      },
      {
        id: '77770001-0000-4000-8000-000000000003',
        type: 'transfer',
        transfer_direction: 'cash_to_bank',
        payment_mode: null,
        amount_paise: 200000,
        category_id: null,
        description: 'Deposit cash to bank M-2',
        transaction_date: `${prev2M}-20`,
        deleted_at: null,
        created_at: `${prev2M}-20T07:00:00Z`,
        allocs: [],
      },
      // M-1
      {
        id: '77770001-0000-4000-8000-000000000004',
        type: 'credit',
        transfer_direction: null,
        payment_mode: 'upi_bank',
        amount_paise: 400000,
        category_id: catMaint.id,
        description: 'Flat 102 M-2 arrear + M-1 partial UPI',
        transaction_date: `${prev1M}-05`,
        deleted_at: null,
        created_at: `${prev1M}-05T05:00:00Z`,
        allocs: [
          { flat_id: flat2.id, billing_month: prev2M, amount_paise: 250000 },
          { flat_id: flat2.id, billing_month: prev1M, amount_paise: 150000 },
        ],
      },
      {
        id: '77770001-0000-4000-8000-000000000005',
        type: 'debit',
        transfer_direction: null,
        payment_mode: 'upi_bank',
        amount_paise: 50000,
        category_id: catRefund.id,
        description: 'Refund Flat 101 M-1 UPI',
        transaction_date: `${prev1M}-10`,
        deleted_at: null,
        created_at: `${prev1M}-10T05:00:00Z`,
        allocs: [{ flat_id: flat1.id, billing_month: prev1M, amount_paise: -50000 }],
      },
      {
        id: '77770001-0000-4000-8000-000000000006',
        type: 'transfer',
        transfer_direction: 'bank_to_cash',
        payment_mode: null,
        amount_paise: 150000,
        category_id: null,
        description: 'ATM withdrawal M-1',
        transaction_date: `${prev1M}-12`,
        deleted_at: null,
        created_at: `${prev1M}-12T05:00:00Z`,
        allocs: [],
      },
      {
        id: '77770001-0000-4000-8000-000000000007',
        type: 'debit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: 87525,
        category_id: catElec.id,
        description: 'Electricity bill M-1',
        transaction_date: `${prev1M}-14`,
        deleted_at: null,
        created_at: `${prev1M}-14T05:00:00Z`,
        allocs: [],
      },
      {
        id: '77770001-0000-4000-8000-000000000008',
        type: 'credit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: 999999,
        category_id: catParking.id,
        description: 'Soft-deleted parking credit',
        transaction_date: `${prev1M}-15`,
        deleted_at: `${prev1M}-15T06:00:00Z`,
        created_at: `${prev1M}-15T05:00:00Z`,
        allocs: [],
      },
      // M (current month, on 1st <= todayIst)
      {
        id: '77770001-0000-4000-8000-000000000009',
        type: 'credit',
        transfer_direction: null,
        payment_mode: 'upi_bank',
        amount_paise: 575050,
        category_id: catMaint.id,
        description: 'Flat 104 M-2 + M partial UPI',
        transaction_date: `${currM}-01`,
        deleted_at: null,
        created_at: `${currM}-01T05:00:00Z`,
        allocs: [
          { flat_id: flat4.id, billing_month: prev2M, amount_paise: 325050 },
          { flat_id: flat4.id, billing_month: currM, amount_paise: 250000 },
        ],
      },
      {
        id: '77770001-0000-4000-8000-000000000010',
        type: 'debit',
        transfer_direction: null,
        payment_mode: 'cash',
        amount_paise: 50000,
        category_id: catRefund.id,
        description: 'Refund Flat 102 M-1 in M',
        transaction_date: `${currM}-01`,
        deleted_at: null,
        created_at: `${currM}-01T06:00:00Z`,
        allocs: [{ flat_id: flat2.id, billing_month: prev1M, amount_paise: -50000 }],
      },
    ];

    // Materialize only the (flat, month) pairs touched by allocations, then insert tx + allocations
    const duePairs = new Set();
    for (const tx of txDefs) {
      for (const a of tx.allocs) {
        duePairs.add(`${a.flat_id}|${a.billing_month}`);
      }
    }

    const sqlLines = ['BEGIN;'];
    for (const pair of duePairs) {
      const [fid, bm] = pair.split('|');
      sqlLines.push(`SELECT app_internal.ensure_single_flat_due('${fid}'::uuid, '${bm}');`);
    }
    for (const tx of txDefs) {
      const td = tx.transfer_direction ? `'${tx.transfer_direction}'` : 'NULL';
      const pm = tx.payment_mode ? `'${tx.payment_mode}'` : 'NULL';
      const cid = tx.category_id ? `'${tx.category_id}'::uuid` : 'NULL';
      const delAt = tx.deleted_at ? `'${tx.deleted_at}'::timestamptz` : 'NULL';
      const delBy = tx.deleted_at ? `'${USERS.admin.id}'::uuid` : 'NULL';
      const delReason = tx.deleted_at ? `'Parity fixture deleted row'` : 'NULL';
      sqlLines.push(`
        INSERT INTO public.transactions (
          id, client_request_id, type, transfer_direction, payment_mode, amount_paise,
          category_id, description, transaction_date,
          deleted_at, deleted_by, delete_reason,
          created_by, created_at, updated_by, updated_at
        ) VALUES (
          '${tx.id}'::uuid, gen_random_uuid(), '${tx.type}', ${td}, ${pm}, ${tx.amount_paise},
          ${cid}, '${tx.description.replace(/'/g, "''")}', '${tx.transaction_date}'::date,
          ${delAt}, ${delBy}, ${delReason},
          '${USERS.treasurer.id}'::uuid, '${tx.created_at}'::timestamptz,
          '${USERS.treasurer.id}'::uuid, '${tx.created_at}'::timestamptz
        );
      `);
      for (const a of tx.allocs) {
        sqlLines.push(`
          INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
          VALUES ('${tx.id}'::uuid, '${a.flat_id}'::uuid, '${a.billing_month}', ${a.amount_paise});
        `);
      }
    }
    sqlLines.push('COMMIT;');
    await psqlOrThrow(sqlLines.join('\n'));

    const memberClient = createAuthedClient(USERS.member);
    const adminClient = createAuthedClient(USERS.admin);

    // Flatten allocations for @repo/shared
    const allAllocations = txDefs.flatMap((tx) =>
      tx.allocs.map((a) => ({
        transaction_id: tx.id,
        flat_id: a.flat_id,
        billing_month: a.billing_month,
        amount_paise: a.amount_paise,
      })),
    );

    // 2. Parity: get_live_balances()
    const expectedLive = computeLiveBalances({
      openingCashPaise,
      openingBankPaise,
      openingBalanceDate,
      asOfDateIst: todayIst,
      transactions: txDefs,
    });
    const { data: liveMember, error: liveMemberErr } = await memberClient.rpc('get_live_balances');
    assert.equal(liveMemberErr, null, `get_live_balances member error: ${liveMemberErr?.message}`);
    assert.deepStrictEqual(
      liveMember,
      expectedLive,
      'get_live_balances (member) must equal computeLiveBalances',
    );

    const { data: liveAdmin, error: liveAdminErr } = await adminClient.rpc('get_live_balances');
    assert.equal(liveAdminErr, null, `get_live_balances admin error: ${liveAdminErr?.message}`);
    assert.deepStrictEqual(
      liveAdmin,
      expectedLive,
      'get_live_balances (admin) must equal computeLiveBalances',
    );
    console.log('✓ get_live_balances() exact-paise parity PASS:', JSON.stringify(liveMember));

    // 3. Parity: get_monthly_summary(p_month) across M-2 (partial), M-1, M, plus pre-inception guard M-3
    const { error: preIncErr } = await memberClient.rpc('get_monthly_summary', { p_month: prev3M });
    assert.ok(preIncErr, 'get_monthly_summary must reject pre-inception month');
    assert.match(preIncErr.message, /Month is before opening_balance_date/);

    for (const ym of [prev2M, prev1M, currM]) {
      const expectedMember = computeMonthlySummary({
        month: ym,
        openingCashPaise,
        openingBankPaise,
        openingBalanceDate,
        transactions: txDefs,
        allocations: allAllocations,
        categories,
        postMonthAdjustmentsDetected: null,
      });
      const expectedAdmin = { ...expectedMember, post_month_adjustments_detected: false };

      const { data: sumMember, error: sumMemberErr } = await memberClient.rpc(
        'get_monthly_summary',
        { p_month: ym },
      );
      assert.equal(
        sumMemberErr,
        null,
        `get_monthly_summary(${ym}) member error: ${sumMemberErr?.message}`,
      );
      assert.deepStrictEqual(
        sumMember,
        expectedMember,
        `get_monthly_summary(${ym}) member parity mismatch`,
      );

      const { data: sumAdmin, error: sumAdminErr } = await adminClient.rpc('get_monthly_summary', {
        p_month: ym,
      });
      assert.equal(
        sumAdminErr,
        null,
        `get_monthly_summary(${ym}) admin error: ${sumAdminErr?.message}`,
      );
      assert.deepStrictEqual(
        sumAdmin,
        expectedAdmin,
        `get_monthly_summary(${ym}) admin parity mismatch`,
      );
    }
    console.log(
      `✓ get_monthly_summary() exact-paise parity PASS for [${prev2M}, ${prev1M}, ${currM}] + pre-inception guard`,
    );

    // 4. Parity: get_flat_maintenance_grid(p_month) across M-2, M-1, M, M+12
    const activeAllocMap = new Map(); // `${flat_id}|${bm}` -> net_paid_paise
    for (const tx of txDefs) {
      if (tx.deleted_at !== null) continue;
      for (const a of tx.allocs) {
        const key = `${a.flat_id}|${a.billing_month}`;
        activeAllocMap.set(key, (activeAllocMap.get(key) ?? 0) + a.amount_paise);
      }
    }

    const arrearsMonths = monthRange(prev2M, currM);
    const expectedArrearsByFlat = new Map();
    for (const f of flats) {
      const due = f.fee_override_paise ?? defaultMonthlyFeePaise;
      let arrears = 0;
      for (const am of arrearsMonths) {
        const netPaid = activeAllocMap.get(`${f.id}|${am}`) ?? 0;
        arrears += Math.max(0, due - Math.max(0, netPaid));
      }
      expectedArrearsByFlat.set(f.id, arrears);
    }

    for (const ym of [prev2M, prev1M, currM, plus12M]) {
      const { data: grid, error: gridErr } = await memberClient.rpc('get_flat_maintenance_grid', {
        p_month: ym,
      });
      assert.equal(gridErr, null, `get_flat_maintenance_grid(${ym}) error: ${gridErr?.message}`);
      assert.equal(grid.billing_month, ym);
      assert.equal(grid.rows.length, flats.length);

      const metricInputs = [];
      let totalArrears = 0;

      for (let i = 0; i < flats.length; i++) {
        const f = flats[i];
        const row = grid.rows[i];
        const duePaise = f.fee_override_paise ?? defaultMonthlyFeePaise;
        const netPaidPaise = activeAllocMap.get(`${f.id}|${ym}`) ?? 0;
        const st = computeFlatMaintenanceStatus({
          duePaise,
          netPaidPaise,
          isVacant: f.is_vacant,
        });
        const expArrears = expectedArrearsByFlat.get(f.id);
        totalArrears += expArrears;
        metricInputs.push({ duePaise, netPaidPaise });

        assert.deepStrictEqual(row, {
          flat_id: f.id,
          flat_number: f.flat_number,
          sort_order: f.sort_order,
          resident_name_snapshot: f.resident_name,
          is_vacant: st.is_vacant,
          due_paise: duePaise,
          net_paid_paise: netPaidPaise,
          flat_collected_paise: st.flat_collected_paise,
          flat_pending_paise: st.flat_pending_paise,
          is_exempt: st.is_exempt,
          status: st.status,
          cumulative_arrears_paise: expArrears,
        });
      }

      const clamped = computeClampedCollectionMetrics(metricInputs);
      assert.equal(grid.total_due_paise, clamped.total_due_paise);
      assert.equal(grid.total_collected_paise, clamped.total_collected_paise);
      assert.equal(grid.total_pending_dues_paise, clamped.total_pending_dues_paise);
      assert.equal(grid.collection_rate_percent, clamped.collection_rate_percent);
      assert.equal(grid.total_cumulative_arrears_paise, totalArrears);
    }
    console.log(
      `✓ get_flat_maintenance_grid() exact-paise parity PASS for [${prev2M}, ${prev1M}, ${currM}, ${plus12M}]`,
    );

    // 5. Parity: get_flat_open_dues(flat_id)
    const openMonths = monthRange(prev2M, plus12M);
    for (const f of [flat1, flat2, flat3, flat4]) {
      const { data: dues, error: duesErr } = await memberClient.rpc('get_flat_open_dues', {
        p_flat_id: f.id,
      });
      assert.equal(
        duesErr,
        null,
        `get_flat_open_dues(${f.flat_number}) error: ${duesErr?.message}`,
      );
      assert.equal(dues.length, openMonths.length);
      const duePaise = f.fee_override_paise ?? defaultMonthlyFeePaise;
      for (let i = 0; i < openMonths.length; i++) {
        const bm = openMonths[i];
        const netPaid = activeAllocMap.get(`${f.id}|${bm}`) ?? 0;
        assert.deepStrictEqual(dues[i], {
          flat_id: f.id,
          billing_month: bm,
          due_paise: duePaise,
          net_paid_paise: netPaid,
          pending_paise: Math.max(0, duePaise - Math.max(0, netPaid)),
          is_vacant: f.is_vacant,
          is_exempt: duePaise === 0,
        });
      }
    }
    console.log(
      '✓ get_flat_open_dues() exact-paise parity PASS across normal/vacant/exempt/override flats',
    );

    // 6. Parity & Stripping: get_ledger_page()
    const { data: memberLedger, error: mlErr } = await memberClient.rpc('get_ledger_page', {
      p_filters: { include_deleted: true },
      p_cursor: null,
      p_limit: 50,
    });
    assert.equal(mlErr, null, `get_ledger_page member error: ${mlErr?.message}`);
    assert.equal(memberLedger.items.length, 9, 'member sees only 9 active transactions');
    for (const item of memberLedger.items) {
      assert.equal('deleted_at' in item, false, 'member item must omit deleted_at');
      assert.equal('deleted_by' in item, false, 'member item must omit deleted_by');
      assert.equal('delete_reason' in item, false, 'member item must omit delete_reason');
    }

    const { data: adminLedger, error: alErr } = await adminClient.rpc('get_ledger_page', {
      p_filters: { include_deleted: true },
      p_cursor: null,
      p_limit: 50,
    });
    assert.equal(alErr, null, `get_ledger_page admin error: ${alErr?.message}`);
    assert.equal(
      adminLedger.items.length,
      10,
      'admin sees all 10 transactions including soft-deleted',
    );
    for (const item of adminLedger.items) {
      assert.equal('deleted_at' in item, true, 'admin item must include deleted_at');
      assert.equal('deleted_by' in item, true, 'admin item must include deleted_by');
      assert.equal('delete_reason' in item, true, 'admin item must include delete_reason');
    }
    console.log('✓ get_ledger_page() member stripping & admin include_deleted PASS');

    // 7. Performance Benchmark: 1,200 synthetic rows + EXPLAIN (ANALYZE, FORMAT JSON)
    await psqlOrThrow(`
      INSERT INTO public.transactions (
        client_request_id, type, transfer_direction, payment_mode, amount_paise,
        category_id, description, transaction_date,
        created_by, created_at, updated_by, updated_at
      )
      SELECT
        gen_random_uuid(),
        'debit',
        NULL,
        CASE WHEN gs % 2 = 0 THEN 'cash' ELSE 'upi_bank' END,
        10000 + (gs * 100),
        '${catWater.id}'::uuid,
        'Synthetic benchmark row #' || gs,
        ('${openingBalanceDate}'::date + (gs % 40)),
        '${USERS.treasurer.id}'::uuid,
        ('${openingBalanceDate}'::date + (gs % 40))::timestamptz + (gs || ' seconds')::interval,
        '${USERS.treasurer.id}'::uuid,
        ('${openingBalanceDate}'::date + (gs % 40))::timestamptz + (gs || ' seconds')::interval
      FROM generate_series(1, 1200) AS gs;

      ANALYZE public.transactions;
    `);

    const explainJsonStr = await psqlOrThrow(`
      EXPLAIN (ANALYZE, FORMAT JSON)
      SELECT
        t.id, t.transaction_date, t.created_at, t.amount_paise, c.slug
      FROM public.transactions t
      LEFT JOIN public.categories c ON c.id = t.category_id
      WHERE t.deleted_at IS NULL
        AND (t.transaction_date, t.created_at, t.id) < (
          '${prev1M}-15'::date,
          '${prev1M}-15T00:00:00Z'::timestamptz,
          'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid
        )
      ORDER BY t.transaction_date DESC, t.created_at DESC, t.id DESC
      LIMIT 26;
    `);

    // psql outputs the set_config lines before the JSON; extract JSON array starting with '['
    const jsonStart = explainJsonStr.indexOf('[');
    assert.ok(jsonStart >= 0, `Expected EXPLAIN JSON output, got: ${explainJsonStr}`);
    const planArray = JSON.parse(explainJsonStr.slice(jsonStart));
    const rootPlan = planArray[0];
    const execTimeMs = rootPlan['Execution Time'];

    let usedActiveLedgerIndex = false;
    let usedSeqScanOnTransactions = false;
    walkPlanNodes(rootPlan.Plan, (node) => {
      if (node['Relation Name'] === 'transactions') {
        if (node['Node Type'] === 'Seq Scan') {
          usedSeqScanOnTransactions = true;
        }
        if (
          (node['Node Type'] === 'Index Scan' || node['Node Type'] === 'Index Only Scan') &&
          node['Index Name'] === 'transactions_active_ledger_idx'
        ) {
          usedActiveLedgerIndex = true;
        }
      }
    });

    assert.equal(
      usedSeqScanOnTransactions,
      false,
      'Active ledger query must NOT Seq Scan transactions',
    );
    assert.equal(
      usedActiveLedgerIndex,
      true,
      'Active ledger query must use Index Scan on transactions_active_ledger_idx',
    );
    assert.ok(execTimeMs < 300, `Expected EXPLAIN execution time < 300ms, got ${execTimeMs}ms`);

    // Also benchmark live RPC round-trip over 1,209 active rows
    const t0 = performance.now();
    const { data: benchPage1, error: benchErr1 } = await memberClient.rpc('get_ledger_page', {
      p_filters: {},
      p_cursor: null,
      p_limit: 25,
    });
    const rpcMs1 = performance.now() - t0;
    assert.equal(benchErr1, null);
    assert.equal(benchPage1.items.length, 25);
    assert.equal(benchPage1.has_more, true);
    assert.ok(benchPage1.next_cursor !== null);

    const t1 = performance.now();
    const { data: benchPage2, error: benchErr2 } = await memberClient.rpc('get_ledger_page', {
      p_filters: {},
      p_cursor: benchPage1.next_cursor,
      p_limit: 25,
    });
    const rpcMs2 = performance.now() - t1;
    assert.equal(benchErr2, null);
    assert.equal(benchPage2.items.length, 25);
    assert.ok(
      rpcMs1 < 300 && rpcMs2 < 300,
      `Expected live RPC < 300ms (got p1=${rpcMs1.toFixed(1)}ms, p2=${rpcMs2.toFixed(1)}ms)`,
    );

    console.log(
      `✓ EXPLAIN ANALYZE (1,209 active rows): Index Scan on transactions_active_ledger_idx in ${execTimeMs.toFixed(3)}ms (< 300ms)`,
    );
    console.log(
      `✓ Live get_ledger_page() RPC round-trip: page1=${rpcMs1.toFixed(1)}ms, page2=${rpcMs2.toFixed(1)}ms (< 300ms)`,
    );
    console.log('ALL DATA-09 PARITY & BENCHMARK CHECKS PASSED!');
  } finally {
    // Restore DB cleanly
    const s = backup.settings;
    const restoreFlatsSql = backup.flats
      .map(
        (f) =>
          `UPDATE public.flats SET is_vacant = ${f.is_vacant ? 'true' : 'false'}, fee_override_paise = ${f.fee_override_paise === null ? 'NULL' : f.fee_override_paise} WHERE id = '${f.id}'::uuid;`,
      )
      .join('\n');

    await psqlOrThrow(`
      BEGIN;
      DELETE FROM public.maintenance_allocations;
      DELETE FROM public.maintenance_monthly_dues;
      DELETE FROM public.transactions;
      DELETE FROM public.audit_logs;
      DELETE FROM public.users WHERE id IN ('${USERS.admin.id}', '${USERS.treasurer.id}', '${USERS.member.id}');
      DELETE FROM auth.users WHERE id IN ('${USERS.admin.id}', '${USERS.treasurer.id}', '${USERS.member.id}');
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
  console.error('PARITY TEST FAILED:', err);
  process.exit(1);
});

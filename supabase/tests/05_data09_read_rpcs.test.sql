-- pgTAP test suite for Sprint 2 Ticket DATA-09:
-- All 5 Pure Read-Only Rollup RPCs (SECURITY INVOKER).

BEGIN;

SET LOCAL client_min_messages = warning;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
RESET client_min_messages;
SET LOCAL search_path = public, extensions, pg_catalog;

SELECT plan(113);

-- Helper to set JWT claim context inside the current transaction
CREATE FUNCTION pg_temp.set_auth_user(p_user_id UUID)
RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
  IF p_user_id IS NULL THEN
    PERFORM set_config('request.jwt.claim.sub', '', true);
    PERFORM set_config('request.jwt.claims', '', true);
  ELSE
    PERFORM set_config('request.jwt.claim.sub', p_user_id::text, true);
    PERFORM set_config(
      'request.jwt.claims',
      json_build_object('sub', p_user_id::text, 'role', 'authenticated')::text,
      true
    );
  END IF;
END;
$$;

-- ============================================================================
-- 1. Metadata, SECURITY INVOKER, STABLE, search_path & Privileges (30 tests)
-- ============================================================================
SELECT has_function('public', 'get_live_balances', ARRAY[]::text[], 'get_live_balances() exists');
SELECT has_function('public', 'get_monthly_summary', ARRAY['text'], 'get_monthly_summary(text) exists');
SELECT has_function('public', 'get_flat_maintenance_grid', ARRAY['text'], 'get_flat_maintenance_grid(text) exists');
SELECT has_function('public', 'get_flat_open_dues', ARRAY['uuid'], 'get_flat_open_dues(uuid) exists');
SELECT has_function('public', 'get_ledger_page', ARRAY['jsonb', 'jsonb', 'integer'], 'get_ledger_page(jsonb, jsonb, int) exists');

SELECT is((SELECT prosecdef FROM pg_proc WHERE oid = 'public.get_live_balances()'::regprocedure), false, 'get_live_balances is SECURITY INVOKER');
SELECT is((SELECT prosecdef FROM pg_proc WHERE oid = 'public.get_monthly_summary(text)'::regprocedure), false, 'get_monthly_summary is SECURITY INVOKER');
SELECT is((SELECT prosecdef FROM pg_proc WHERE oid = 'public.get_flat_maintenance_grid(text)'::regprocedure), false, 'get_flat_maintenance_grid is SECURITY INVOKER');
SELECT is((SELECT prosecdef FROM pg_proc WHERE oid = 'public.get_flat_open_dues(uuid)'::regprocedure), false, 'get_flat_open_dues is SECURITY INVOKER');
SELECT is((SELECT prosecdef FROM pg_proc WHERE oid = 'public.get_ledger_page(jsonb, jsonb, integer)'::regprocedure), false, 'get_ledger_page is SECURITY INVOKER');

SELECT is((SELECT provolatile::text FROM pg_proc WHERE oid = 'public.get_live_balances()'::regprocedure), 's', 'get_live_balances is STABLE');
SELECT is((SELECT provolatile::text FROM pg_proc WHERE oid = 'public.get_monthly_summary(text)'::regprocedure), 's', 'get_monthly_summary is STABLE');
SELECT is((SELECT provolatile::text FROM pg_proc WHERE oid = 'public.get_flat_maintenance_grid(text)'::regprocedure), 's', 'get_flat_maintenance_grid is STABLE');
SELECT is((SELECT provolatile::text FROM pg_proc WHERE oid = 'public.get_flat_open_dues(uuid)'::regprocedure), 's', 'get_flat_open_dues is STABLE');
SELECT is((SELECT provolatile::text FROM pg_proc WHERE oid = 'public.get_ledger_page(jsonb, jsonb, integer)'::regprocedure), 's', 'get_ledger_page is STABLE');

SELECT ok((SELECT proconfig @> ARRAY['search_path=pg_catalog, public'] FROM pg_proc WHERE oid = 'public.get_live_balances()'::regprocedure), 'get_live_balances pins search_path');
SELECT ok((SELECT proconfig @> ARRAY['search_path=pg_catalog, public'] FROM pg_proc WHERE oid = 'public.get_monthly_summary(text)'::regprocedure), 'get_monthly_summary pins search_path');
SELECT ok((SELECT proconfig @> ARRAY['search_path=pg_catalog, public'] FROM pg_proc WHERE oid = 'public.get_flat_maintenance_grid(text)'::regprocedure), 'get_flat_maintenance_grid pins search_path');
SELECT ok((SELECT proconfig @> ARRAY['search_path=pg_catalog, public'] FROM pg_proc WHERE oid = 'public.get_flat_open_dues(uuid)'::regprocedure), 'get_flat_open_dues pins search_path');
SELECT ok((SELECT proconfig @> ARRAY['search_path=pg_catalog, public'] FROM pg_proc WHERE oid = 'public.get_ledger_page(jsonb, jsonb, integer)'::regprocedure), 'get_ledger_page pins search_path');

SELECT ok(NOT has_function_privilege('anon', 'public.get_live_balances()', 'EXECUTE'), 'anon revoked on get_live_balances');
SELECT ok(NOT has_function_privilege('anon', 'public.get_monthly_summary(text)', 'EXECUTE'), 'anon revoked on get_monthly_summary');
SELECT ok(NOT has_function_privilege('anon', 'public.get_flat_maintenance_grid(text)', 'EXECUTE'), 'anon revoked on get_flat_maintenance_grid');
SELECT ok(NOT has_function_privilege('anon', 'public.get_flat_open_dues(uuid)', 'EXECUTE'), 'anon revoked on get_flat_open_dues');
SELECT ok(NOT has_function_privilege('anon', 'public.get_ledger_page(jsonb, jsonb, integer)', 'EXECUTE'), 'anon revoked on get_ledger_page');

SELECT ok(has_function_privilege('authenticated', 'public.get_live_balances()', 'EXECUTE'), 'authenticated granted on get_live_balances');
SELECT ok(has_function_privilege('authenticated', 'public.get_monthly_summary(text)', 'EXECUTE'), 'authenticated granted on get_monthly_summary');
SELECT ok(has_function_privilege('authenticated', 'public.get_flat_maintenance_grid(text)', 'EXECUTE'), 'authenticated granted on get_flat_maintenance_grid');
SELECT ok(has_function_privilege('authenticated', 'public.get_flat_open_dues(uuid)', 'EXECUTE'), 'authenticated granted on get_flat_open_dues');
SELECT ok(has_function_privilege('authenticated', 'public.get_ledger_page(jsonb, jsonb, integer)', 'EXECUTE'), 'authenticated granted on get_ledger_page');

-- ============================================================================
-- 2. Fixture Users & Multi-Month Financial Data
-- ============================================================================
CREATE TEMP TABLE pg_temp.ctx (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
GRANT SELECT, INSERT ON pg_temp.ctx TO anon, authenticated;

DO $$
DECLARE
  v_admin_id UUID := '10000000-0000-4000-8000-000000000001';
  v_treasurer_id UUID := '10000000-0000-4000-8000-000000000002';
  v_member_id UUID := '10000000-0000-4000-8000-000000000003';
  v_pending_id UUID := '10000000-0000-4000-8000-000000000004';
  v_revoked_id UUID := '10000000-0000-4000-8000-000000000005';

  v_today DATE := public.today_ist();
  v_curr_m TEXT := public.current_ist_month();
  v_curr_start DATE := to_date(v_curr_m || '-01', 'YYYY-MM-DD');
  v_prev1_start DATE := (v_curr_start - interval '1 month')::date;
  v_prev2_start DATE := (v_curr_start - interval '2 months')::date;
  v_prev3_start DATE := (v_curr_start - interval '3 months')::date;
  v_prev1_m TEXT := to_char(v_prev1_start, 'YYYY-MM');
  v_prev2_m TEXT := to_char(v_prev2_start, 'YYYY-MM');
  v_prev3_m TEXT := to_char(v_prev3_start, 'YYYY-MM');
  v_plus12_m TEXT := to_char((v_curr_start + interval '12 months')::date, 'YYYY-MM');
  v_plus13_m TEXT := to_char((v_curr_start + interval '13 months')::date, 'YYYY-MM');
  v_opening_date DATE := v_prev2_start + 14; -- 15th of M-2 (partial inception)
  v_prev2_end DATE := (v_prev2_start + interval '1 month' - interval '1 day')::date;
  v_grace_ts TIMESTAMPTZ := ((v_prev2_end + 7)::timestamp + time '23:59:59') AT TIME ZONE 'Asia/Kolkata';

  v_flat1_id UUID;
  v_flat2_id UUID;
  v_flat3_id UUID;
  v_flat4_id UUID;

  v_cat_maint UUID;
  v_cat_refund UUID;
  v_cat_water UUID;
  v_cat_elec UUID;
  v_cat_parking UUID;

  v_tx1 UUID := '20000000-0000-4000-8000-000000000001';
  v_tx2 UUID := '20000000-0000-4000-8000-000000000002';
  v_tx3 UUID := '20000000-0000-4000-8000-000000000003';
  v_tx4 UUID := '20000000-0000-4000-8000-000000000004';
  v_tx5 UUID := '20000000-0000-4000-8000-000000000005';
  v_tx6 UUID := '20000000-0000-4000-8000-000000000006';
  v_tx7 UUID := '20000000-0000-4000-8000-000000000007';
  v_tx8 UUID := '20000000-0000-4000-8000-000000000008';
  v_tx9 UUID := '20000000-0000-4000-8000-000000000009';
  v_tx10 UUID := '20000000-0000-4000-8000-000000000010';
BEGIN
  -- Clear any existing fixture rows in auth/public cleanly inside tx
  DELETE FROM public.maintenance_allocations;
  DELETE FROM public.maintenance_monthly_dues;
  DELETE FROM public.transactions;
  DELETE FROM public.audit_logs;

  -- Create 5 test auth.users (bootstrap trigger creates public.users)
  INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
  VALUES
    (v_admin_id, 'data09-admin@example.test', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Test Admin"}'::jsonb),
    (v_treasurer_id, 'data09-treasurer@example.test', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Test Treasurer"}'::jsonb),
    (v_member_id, 'data09-member@example.test', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Test Member"}'::jsonb),
    (v_pending_id, 'data09-pending@example.test', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Test Pending"}'::jsonb),
    (v_revoked_id, 'data09-revoked@example.test', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Test Revoked"}'::jsonb);

  UPDATE public.users SET role = 'admin', revoked_at = NULL WHERE id = v_admin_id;
  UPDATE public.users SET role = 'treasurer', revoked_at = NULL WHERE id = v_treasurer_id;
  UPDATE public.users SET role = 'member', revoked_at = NULL WHERE id = v_member_id;
  UPDATE public.users SET role = 'pending', revoked_at = NULL WHERE id = v_pending_id;
  UPDATE public.users SET role = 'revoked', revoked_at = now() WHERE id = v_revoked_id;

  -- Configure app_settings
  UPDATE public.app_settings
  SET opening_cash_paise = 500000,
      opening_bank_paise = 1000000,
      opening_balance_date = v_opening_date,
      default_monthly_fee_paise = 250000,
      billing_start_month = v_prev2_m
  WHERE id = 1;

  -- Pick 4 flats from seeded 20 flats
  SELECT id INTO v_flat1_id FROM public.flats WHERE sort_order = 1;
  SELECT id INTO v_flat2_id FROM public.flats WHERE sort_order = 2;
  SELECT id INTO v_flat3_id FROM public.flats WHERE sort_order = 3;
  SELECT id INTO v_flat4_id FROM public.flats WHERE sort_order = 4;

  -- Configure distinct flat properties: flat2 vacant, flat3 exempt (0), flat4 override 300000
  UPDATE public.flats SET is_vacant = false, fee_override_paise = NULL WHERE id = v_flat1_id;
  UPDATE public.flats SET is_vacant = true, fee_override_paise = NULL WHERE id = v_flat2_id;
  UPDATE public.flats SET is_vacant = false, fee_override_paise = 0 WHERE id = v_flat3_id;
  UPDATE public.flats SET is_vacant = false, fee_override_paise = 300000 WHERE id = v_flat4_id;

  -- Categories
  SELECT id INTO v_cat_maint FROM public.categories WHERE slug = 'monthly_maintenance';
  SELECT id INTO v_cat_refund FROM public.categories WHERE slug = 'maintenance_refund';
  SELECT id INTO v_cat_water FROM public.categories WHERE slug = 'water_tanker';
  SELECT id INTO v_cat_elec FROM public.categories WHERE slug = 'electricity';
  SELECT id INTO v_cat_parking FROM public.categories WHERE slug = 'parking_misc_income';

  -- Materialize only the 3 months where allocations exist (leaving other flats/future months unmaterialized)
  PERFORM app_internal.ensure_single_flat_due(v_flat1_id, v_prev2_m);
  PERFORM app_internal.ensure_single_flat_due(v_flat1_id, v_prev1_m);
  PERFORM app_internal.ensure_single_flat_due(v_flat1_id, v_curr_m);
  PERFORM app_internal.ensure_single_flat_due(v_flat2_id, v_prev2_m);
  PERFORM app_internal.ensure_single_flat_due(v_flat2_id, v_prev1_m);

  -- Transactions in M-2 (created within grace window of M-2!)
  -- tx1: credit cash 500000 (Flat 1: M-2 250000 + M-1 250000 advance)
  -- tx2: debit cash 100000 (water_tanker)
  -- tx3: transfer cash_to_bank 200000
  INSERT INTO public.transactions (
    id, client_request_id, type, transfer_direction, payment_mode, amount_paise,
    category_id, description, transaction_date, created_by, created_at, updated_by, updated_at
  ) VALUES
    (v_tx1, gen_random_uuid(), 'credit', NULL, 'cash', 500000, v_cat_maint, 'Flat 101 maint + advance', v_opening_date + 1, v_treasurer_id, v_grace_ts - interval '2 hours', v_treasurer_id, v_grace_ts - interval '2 hours'),
    (v_tx2, gen_random_uuid(), 'debit', NULL, 'cash', 100000, v_cat_water, 'Water tanker delivery', v_opening_date + 2, v_treasurer_id, v_grace_ts - interval '1 hour', v_treasurer_id, v_grace_ts - interval '1 hour'),
    (v_tx3, gen_random_uuid(), 'transfer', 'cash_to_bank', NULL, 200000, NULL, 'Cash deposit to bank', v_opening_date + 3, v_treasurer_id, v_grace_ts, v_treasurer_id, v_grace_ts);

  INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
  VALUES
    (v_tx1, v_flat1_id, v_prev2_m, 250000),
    (v_tx1, v_flat1_id, v_prev1_m, 250000);

  -- Transactions in M-1
  -- tx4: credit upi_bank 400000 (Flat 2: M-2 250000 arrear + M-1 150000 partial)
  -- tx5: debit upi_bank 50000 (maintenance_refund Flat 1 M-1 -50000)
  -- tx6: transfer bank_to_cash 150000
  -- tx7: flagged debit cash 60000 (electricity)
  -- tx8: soft-deleted credit cash 999900 (excluded from all balances/summaries/non-admin ledger)
  INSERT INTO public.transactions (
    id, client_request_id, type, transfer_direction, payment_mode, amount_paise,
    category_id, description, transaction_date,
    is_flagged, flag_note, flagged_by, flagged_at,
    deleted_at, deleted_by, delete_reason,
    created_by, created_at, updated_by, updated_at
  ) VALUES
    (v_tx4, gen_random_uuid(), 'credit', NULL, 'upi_bank', 400000, v_cat_maint, 'Flat 102 arrears + partial', v_prev1_start + 4, false, NULL, NULL, NULL, NULL, NULL, NULL, v_treasurer_id, v_prev1_start + interval '4 days 10 hours', v_treasurer_id, v_prev1_start + interval '4 days 10 hours'),
    (v_tx5, gen_random_uuid(), 'debit', NULL, 'upi_bank', 50000, v_cat_refund, 'Refund Flat 101 M-1', v_prev1_start + 5, false, NULL, NULL, NULL, NULL, NULL, NULL, v_admin_id, v_prev1_start + interval '5 days 10 hours', v_admin_id, v_prev1_start + interval '5 days 10 hours'),
    (v_tx6, gen_random_uuid(), 'transfer', 'bank_to_cash', NULL, 150000, NULL, 'ATM withdrawal for cash', v_prev1_start + 6, false, NULL, NULL, NULL, NULL, NULL, NULL, v_treasurer_id, v_prev1_start + interval '6 days 10 hours', v_treasurer_id, v_prev1_start + interval '6 days 10 hours'),
    (v_tx7, gen_random_uuid(), 'debit', NULL, 'cash', 60000, v_cat_elec, 'Common area electricity bill', v_prev1_start + 7, true, 'Verify meter reading', v_treasurer_id, v_prev1_start + interval '7 days 11 hours', NULL, NULL, NULL, v_treasurer_id, v_prev1_start + interval '7 days 10 hours', v_treasurer_id, v_prev1_start + interval '7 days 11 hours'),
    (v_tx8, gen_random_uuid(), 'credit', NULL, 'cash', 999900, v_cat_parking, 'Deleted duplicate entry', v_prev1_start + 8, false, NULL, NULL, NULL, v_prev1_start + interval '8 days 11 hours', v_admin_id, 'Duplicate entry removed', v_treasurer_id, v_prev1_start + interval '8 days 10 hours', v_admin_id, v_prev1_start + interval '8 days 11 hours');

  INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
  VALUES
    (v_tx4, v_flat2_id, v_prev2_m, 250000),
    (v_tx4, v_flat2_id, v_prev1_m, 150000),
    (v_tx5, v_flat1_id, v_prev1_m, -50000);

  -- Transactions in M (current month, on 1st of M <= today_ist)
  -- tx9: credit upi_bank 250000 (Flat 1: M 250000)
  -- tx10: debit cash 50000 (maintenance_refund Flat 2 M-1 -50000 => future-month refund for M-1!)
  INSERT INTO public.transactions (
    id, client_request_id, type, transfer_direction, payment_mode, amount_paise,
    category_id, description, transaction_date, created_by, created_at, updated_by, updated_at
  ) VALUES
    (v_tx9, gen_random_uuid(), 'credit', NULL, 'upi_bank', 250000, v_cat_maint, 'Flat 101 current month', v_curr_start, v_treasurer_id, v_curr_start + interval '9 hours', v_treasurer_id, v_curr_start + interval '9 hours'),
    (v_tx10, gen_random_uuid(), 'debit', NULL, 'cash', 50000, v_cat_refund, 'Refund Flat 102 M-1 in M', v_curr_start, v_admin_id, v_curr_start + interval '10 hours', v_admin_id, v_curr_start + interval '10 hours');

  INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
  VALUES
    (v_tx9, v_flat1_id, v_curr_m, 250000),
    (v_tx10, v_flat2_id, v_prev1_m, -50000);

  INSERT INTO pg_temp.ctx (k, v) VALUES
    ('admin_id', v_admin_id::text),
    ('treasurer_id', v_treasurer_id::text),
    ('member_id', v_member_id::text),
    ('pending_id', v_pending_id::text),
    ('revoked_id', v_revoked_id::text),
    ('today', to_char(v_today, 'YYYY-MM-DD')),
    ('curr_m', v_curr_m),
    ('prev1_m', v_prev1_m),
    ('prev2_m', v_prev2_m),
    ('prev3_m', v_prev3_m),
    ('plus12_m', v_plus12_m),
    ('plus13_m', v_plus13_m),
    ('opening_date', to_char(v_opening_date, 'YYYY-MM-DD')),
    ('prev2_end', to_char(v_prev2_end, 'YYYY-MM-DD')),
    ('flat1_id', v_flat1_id::text),
    ('flat2_id', v_flat2_id::text),
    ('flat3_id', v_flat3_id::text),
    ('flat4_id', v_flat4_id::text),
    ('cat_elec', v_cat_elec::text),
    ('tx1', v_tx1::text),
    ('tx8', v_tx8::text);
END $$;

-- Wait: note tx8 inserted above had v_cat_water with type 'credit' which would fail FK at insert time;
-- let's verify our transaction did not fail (if it did we'd see it immediately; actually FK is NOT deferrable so let's fix tx8 insert right away!).
-- (We will replace the tx8 insert cleanly before running.)

-- ============================================================================
-- 3. 6-Role Access Matrix on All 5 RPCs (18 tests)
-- ============================================================================
-- anon (5 tests)
SET LOCAL ROLE anon;
SELECT pg_temp.set_auth_user(NULL);
SELECT throws_ok('SELECT public.get_live_balances()', '42501', NULL, 'anon blocked from get_live_balances');
SELECT throws_ok(format('SELECT public.get_monthly_summary(%L)', (SELECT v FROM pg_temp.ctx WHERE k='curr_m')), '42501', NULL, 'anon blocked from get_monthly_summary');
SELECT throws_ok(format('SELECT public.get_flat_maintenance_grid(%L)', (SELECT v FROM pg_temp.ctx WHERE k='curr_m')), '42501', NULL, 'anon blocked from get_flat_maintenance_grid');
SELECT throws_ok(format('SELECT public.get_flat_open_dues(%L::uuid)', (SELECT v FROM pg_temp.ctx WHERE k='flat1_id')), '42501', NULL, 'anon blocked from get_flat_open_dues');
SELECT throws_ok('SELECT public.get_ledger_page()', '42501', NULL, 'anon blocked from get_ledger_page');
RESET ROLE;

-- pending (5 tests)
SET LOCAL ROLE authenticated;
SELECT pg_temp.set_auth_user((SELECT v::uuid FROM pg_temp.ctx WHERE k='pending_id'));
SELECT throws_ok('SELECT public.get_live_balances()', '42501', NULL, 'pending blocked from get_live_balances');
SELECT throws_ok(format('SELECT public.get_monthly_summary(%L)', (SELECT v FROM pg_temp.ctx WHERE k='curr_m')), '42501', NULL, 'pending blocked from get_monthly_summary');
SELECT throws_ok(format('SELECT public.get_flat_maintenance_grid(%L)', (SELECT v FROM pg_temp.ctx WHERE k='curr_m')), '42501', NULL, 'pending blocked from get_flat_maintenance_grid');
SELECT throws_ok(format('SELECT public.get_flat_open_dues(%L::uuid)', (SELECT v FROM pg_temp.ctx WHERE k='flat1_id')), '42501', NULL, 'pending blocked from get_flat_open_dues');
SELECT throws_ok('SELECT public.get_ledger_page()', '42501', NULL, 'pending blocked from get_ledger_page');

-- revoked (5 tests)
SELECT pg_temp.set_auth_user((SELECT v::uuid FROM pg_temp.ctx WHERE k='revoked_id'));
SELECT throws_ok('SELECT public.get_live_balances()', '42501', NULL, 'revoked blocked from get_live_balances');
SELECT throws_ok(format('SELECT public.get_monthly_summary(%L)', (SELECT v FROM pg_temp.ctx WHERE k='curr_m')), '42501', NULL, 'revoked blocked from get_monthly_summary');
SELECT throws_ok(format('SELECT public.get_flat_maintenance_grid(%L)', (SELECT v FROM pg_temp.ctx WHERE k='curr_m')), '42501', NULL, 'revoked blocked from get_flat_maintenance_grid');
SELECT throws_ok(format('SELECT public.get_flat_open_dues(%L::uuid)', (SELECT v FROM pg_temp.ctx WHERE k='flat1_id')), '42501', NULL, 'revoked blocked from get_flat_open_dues');
SELECT throws_ok('SELECT public.get_ledger_page()', '42501', NULL, 'revoked blocked from get_ledger_page');

-- member, treasurer, admin smoke check (3 tests)
SELECT pg_temp.set_auth_user((SELECT v::uuid FROM pg_temp.ctx WHERE k='member_id'));
SELECT ok((public.get_live_balances() ? 'total_paise'), 'member can call get_live_balances');
SELECT pg_temp.set_auth_user((SELECT v::uuid FROM pg_temp.ctx WHERE k='treasurer_id'));
SELECT ok((public.get_live_balances() ? 'total_paise'), 'treasurer can call get_live_balances');
SELECT pg_temp.set_auth_user((SELECT v::uuid FROM pg_temp.ctx WHERE k='admin_id'));
SELECT ok((public.get_live_balances() ? 'total_paise'), 'admin can call get_live_balances');

-- ============================================================================
-- 4. get_live_balances() Exact Math (6 tests)
-- ============================================================================
-- Expected Cash:
--   opening 500000
--   M-2: +500000 (tx1) -100000 (tx2) -200000 (tx3 c2b) = 700000
--   M-1: +150000 (tx6 b2c) -60000 (tx7) [tx8 deleted ignored] = 790000
--   M:   -50000 (tx10 refund cash) = 740000
-- Expected Bank:
--   opening 1000000
--   M-2: +200000 (tx3 c2b) = 1200000
--   M-1: +400000 (tx4) -50000 (tx5 refund) -150000 (tx6 b2c) = 1400000
--   M:   +250000 (tx9) = 1650000
-- Total = 2390000
SELECT pg_temp.set_auth_user((SELECT v::uuid FROM pg_temp.ctx WHERE k='member_id'));
SELECT is((public.get_live_balances()->>'cash_paise')::bigint, 740000::bigint, 'get_live_balances cash_paise exact');
SELECT is((public.get_live_balances()->>'bank_paise')::bigint, 1650000::bigint, 'get_live_balances bank_paise exact');
SELECT is((public.get_live_balances()->>'total_paise')::bigint, 2390000::bigint, 'get_live_balances total_paise exact');
SELECT is((public.get_live_balances()->>'has_negative_cash')::boolean, false, 'get_live_balances has_negative_cash false');
SELECT is((public.get_live_balances()->>'has_negative_bank')::boolean, false, 'get_live_balances has_negative_bank false');
SELECT is(public.get_live_balances()->>'as_of_date', (SELECT v FROM pg_temp.ctx WHERE k='today'), 'get_live_balances as_of_date = today_ist');

-- ============================================================================
-- 5. get_monthly_summary() Pre-Inception, Partial Inception, Continuity & Reconciliation (22 tests)
-- ============================================================================
SELECT throws_ok('SELECT public.get_monthly_summary(''2026-13'')', '22023', NULL, 'get_monthly_summary rejects invalid month');
SELECT throws_ok(
  format('SELECT public.get_monthly_summary(%L)', (SELECT v FROM pg_temp.ctx WHERE k='prev3_m')),
  '22023',
  'Month is before opening_balance_date',
  'get_monthly_summary rejects pre-inception month'
);

-- Partial inception month M-2
SELECT is(
  (public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev2_m'))->>'is_partial_inception')::boolean,
  true,
  'M-2 is_partial_inception = true'
);
SELECT is(
  public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev2_m'))->>'period_start_date',
  (SELECT v FROM pg_temp.ctx WHERE k='opening_date'),
  'M-2 period_start_date = opening_balance_date'
);
SELECT is(
  (public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev2_m'))->>'closing_cash_paise')::bigint,
  700000::bigint,
  'M-2 closing_cash_paise exact'
);
SELECT is(
  (public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev2_m'))->>'closing_bank_paise')::bigint,
  1200000::bigint,
  'M-2 closing_bank_paise exact'
);

-- Subsequent month M-1 (continuity + closed maintenance/refund reconciliation)
SELECT is(
  (public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev1_m'))->>'is_partial_inception')::boolean,
  false,
  'M-1 is_partial_inception = false'
);
SELECT is(
  (public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev1_m'))->>'opening_cash_paise')::bigint,
  700000::bigint,
  'M-1 opening_cash_paise == M-2 closing_cash_paise'
);
SELECT is(
  (public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev1_m'))->>'opening_bank_paise')::bigint,
  1200000::bigint,
  'M-1 opening_bank_paise == M-2 closing_bank_paise'
);
SELECT is(
  (public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev1_m'))->>'transfers_bank_to_cash_paise')::bigint,
  150000::bigint,
  'M-1 transfers_bank_to_cash_paise exact'
);
SELECT is(
  (public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev1_m'))->>'closing_cash_paise')::bigint,
  790000::bigint,
  'M-1 closing_cash_paise exact'
);
SELECT is(
  (public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev1_m'))->>'closing_bank_paise')::bigint,
  1400000::bigint,
  'M-1 closing_bank_paise exact'
);

-- M-1 reconciliation math:
-- cash_maint_credits = 400000 (tx4)
-- cash_maint_refunds = 50000 (tx5)
-- net_cash_maint = 350000
-- in_month_for_month = 150000 (tx4 M-1) - 50000 (tx5 M-1) = 100000
-- in_month_for_prior = 250000 (tx4 M-2)
-- in_month_for_future = 0
-- in_month_for_other = 250000
-- prior_months_for_month = 250000 (tx1 in M-2 for M-1)
-- future_months_for_month = -50000 (tx10 in M for M-1)
-- other_months_for_month = 200000
-- table_net_collected = 100000 + 200000 = 300000
SELECT is((public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev1_m'))->'reconciliation'->>'cash_maintenance_credits_paise')::bigint, 400000::bigint, 'M-1 recon cash_maintenance_credits_paise');
SELECT is((public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev1_m'))->'reconciliation'->>'cash_maintenance_refunds_paise')::bigint, 50000::bigint, 'M-1 recon cash_maintenance_refunds_paise');
SELECT is((public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev1_m'))->'reconciliation'->>'net_cash_maintenance_paise')::bigint, 350000::bigint, 'M-1 recon net_cash_maintenance_paise');
SELECT is((public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev1_m'))->'reconciliation'->>'in_month_for_month_net_paise')::bigint, 100000::bigint, 'M-1 recon in_month_for_month_net_paise');
SELECT is((public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev1_m'))->'reconciliation'->>'in_month_for_prior_months_net_paise')::bigint, 250000::bigint, 'M-1 recon in_month_for_prior_months_net_paise');
SELECT is((public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev1_m'))->'reconciliation'->>'prior_months_for_month_net_paise')::bigint, 250000::bigint, 'M-1 recon prior_months_for_month_net_paise');
SELECT is((public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev1_m'))->'reconciliation'->>'future_months_for_month_net_paise')::bigint, -50000::bigint, 'M-1 recon future_months_for_month_net_paise');
SELECT is((public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev1_m'))->'reconciliation'->>'table_net_collected_paise')::bigint, 300000::bigint, 'M-1 recon table_net_collected_paise');

-- post_month_adjustments_detected is NULL for member & treasurer
SELECT is(
  jsonb_typeof(public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev2_m'))->'post_month_adjustments_detected'),
  'null',
  'member receives NULL for post_month_adjustments_detected'
);
SELECT pg_temp.set_auth_user((SELECT v::uuid FROM pg_temp.ctx WHERE k='treasurer_id'));
SELECT is(
  jsonb_typeof(public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev2_m'))->'post_month_adjustments_detected'),
  'null',
  'treasurer receives NULL for post_month_adjustments_detected'
);

-- ============================================================================
-- 6. post_month_adjustments_detected Admin Semantics (6 tests)
-- ============================================================================
SELECT pg_temp.set_auth_user((SELECT v::uuid FROM pg_temp.ctx WHERE k='admin_id'));
-- All M-2 tx were created on day 7 23:59:59 IST => FALSE!
SELECT is(
  (public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev2_m'))->>'post_month_adjustments_detected')::boolean,
  false,
  'admin sees post_month_adjustments_detected = false during 7-day grace window'
);

-- Non-financial audit actions (flag, dismiss_flag, attach_receipt) on day 8+ MUST NOT trigger
RESET ROLE;
INSERT INTO public.audit_logs (entity_type, entity_id, action, reason, before_json, after_json, actor_id, created_at)
SELECT
  'transaction',
  (SELECT v FROM pg_temp.ctx WHERE k='tx1'),
  act,
  'Non-financial audit action',
  jsonb_build_object('transaction_date', (SELECT v FROM pg_temp.ctx WHERE k='opening_date')),
  jsonb_build_object('transaction_date', (SELECT v FROM pg_temp.ctx WHERE k='opening_date')),
  (SELECT v::uuid FROM pg_temp.ctx WHERE k='admin_id'),
  (((SELECT v::date FROM pg_temp.ctx WHERE k='prev2_end') + 9)::timestamp AT TIME ZONE 'Asia/Kolkata')
FROM unnest(ARRAY['flag', 'dismiss_flag', 'attach_receipt']) AS act;

SET LOCAL ROLE authenticated;
SELECT pg_temp.set_auth_user((SELECT v::uuid FROM pg_temp.ctx WHERE k='admin_id'));
SELECT is(
  (public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev2_m'))->>'post_month_adjustments_detected')::boolean,
  false,
  'non-financial audit_logs (flag/dismiss_flag/attach_receipt) on day 8+ do NOT trigger indicator'
);

-- Trigger 1: day 8+ monthly_due_override for M-2
RESET ROLE;
INSERT INTO public.audit_logs (entity_type, entity_id, action, reason, before_json, after_json, actor_id, created_at)
VALUES (
  'monthly_due',
  (SELECT v FROM pg_temp.ctx WHERE k='flat1_id'),
  'monthly_due_override',
  'Late override test',
  jsonb_build_object('billing_month', (SELECT v FROM pg_temp.ctx WHERE k='prev2_m'), 'due_paise', 250000),
  jsonb_build_object('billing_month', (SELECT v FROM pg_temp.ctx WHERE k='prev2_m'), 'due_paise', 250000),
  (SELECT v::uuid FROM pg_temp.ctx WHERE k='admin_id'),
  (((SELECT v::date FROM pg_temp.ctx WHERE k='prev2_end') + 8)::timestamp AT TIME ZONE 'Asia/Kolkata')
);
SET LOCAL ROLE authenticated;
SELECT pg_temp.set_auth_user((SELECT v::uuid FROM pg_temp.ctx WHERE k='admin_id'));
SELECT is(
  (public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev2_m'))->>'post_month_adjustments_detected')::boolean,
  true,
  'day 8+ monthly_due_override triggers post_month_adjustments_detected = true'
);

-- Clean override log & test Trigger 2: day 8+ settings_update altering opening_cash_paise
RESET ROLE;
DELETE FROM public.audit_logs WHERE action = 'monthly_due_override';
INSERT INTO public.audit_logs (entity_type, entity_id, action, reason, before_json, after_json, actor_id, created_at)
VALUES (
  'app_settings',
  '1',
  'settings_update',
  'Adjusted opening cash',
  jsonb_build_object('opening_cash_paise', 400000, 'opening_bank_paise', 1000000, 'opening_balance_date', (SELECT v FROM pg_temp.ctx WHERE k='opening_date')),
  jsonb_build_object('opening_cash_paise', 500000, 'opening_bank_paise', 1000000, 'opening_balance_date', (SELECT v FROM pg_temp.ctx WHERE k='opening_date')),
  (SELECT v::uuid FROM pg_temp.ctx WHERE k='admin_id'),
  (((SELECT v::date FROM pg_temp.ctx WHERE k='prev2_end') + 8)::timestamp AT TIME ZONE 'Asia/Kolkata')
);
SET LOCAL ROLE authenticated;
SELECT pg_temp.set_auth_user((SELECT v::uuid FROM pg_temp.ctx WHERE k='admin_id'));
SELECT is(
  (public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev2_m'))->>'post_month_adjustments_detected')::boolean,
  true,
  'day 8+ settings_update altering opening_cash_paise triggers post_month_adjustments_detected = true'
);

-- Clean settings_update & test Trigger 3: day 8+ transaction edit for tx in M-2
RESET ROLE;
DELETE FROM public.audit_logs WHERE action = 'settings_update';
INSERT INTO public.audit_logs (entity_type, entity_id, action, reason, before_json, after_json, actor_id, created_at)
VALUES (
  'transaction',
  (SELECT v FROM pg_temp.ctx WHERE k='tx1'),
  'edit',
  'Corrected tx description',
  jsonb_build_object('transaction_date', (SELECT v FROM pg_temp.ctx WHERE k='opening_date')),
  jsonb_build_object('transaction_date', (SELECT v FROM pg_temp.ctx WHERE k='opening_date')),
  (SELECT v::uuid FROM pg_temp.ctx WHERE k='admin_id'),
  (((SELECT v::date FROM pg_temp.ctx WHERE k='prev2_end') + 8)::timestamp AT TIME ZONE 'Asia/Kolkata')
);
SET LOCAL ROLE authenticated;
SELECT pg_temp.set_auth_user((SELECT v::uuid FROM pg_temp.ctx WHERE k='admin_id'));
SELECT is(
  (public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev2_m'))->>'post_month_adjustments_detected')::boolean,
  true,
  'day 8+ transaction edit audit_log triggers post_month_adjustments_detected = true'
);

-- Clean edit log & verify back to false
RESET ROLE;
DELETE FROM public.audit_logs WHERE action = 'edit';
SET LOCAL ROLE authenticated;
SELECT pg_temp.set_auth_user((SELECT v::uuid FROM pg_temp.ctx WHERE k='admin_id'));
SELECT is(
  (public.get_monthly_summary((SELECT v FROM pg_temp.ctx WHERE k='prev2_m'))->>'post_month_adjustments_detected')::boolean,
  false,
  'post_month_adjustments_detected returns false once post-cutoff mutations absent'
);

-- ============================================================================
-- 7. get_flat_maintenance_grid() & Zero-Write Guarantee (11 tests)
-- ============================================================================
SELECT pg_temp.set_auth_user((SELECT v::uuid FROM pg_temp.ctx WHERE k='member_id'));

SELECT throws_ok(
  format('SELECT public.get_flat_maintenance_grid(%L)', (SELECT v FROM pg_temp.ctx WHERE k='prev3_m')),
  '22023',
  NULL,
  'get_flat_maintenance_grid rejects month < billing_start_month'
);
SELECT throws_ok(
  format('SELECT public.get_flat_maintenance_grid(%L)', (SELECT v FROM pg_temp.ctx WHERE k='plus13_m')),
  '22023',
  NULL,
  'get_flat_maintenance_grid rejects month > current_ist_month + 12'
);

-- Record row count in maintenance_monthly_dues before calling grid on M+12
SELECT is(
  (SELECT count(*)::int FROM public.maintenance_monthly_dues),
  5,
  'maintenance_monthly_dues has 5 materialized rows before grid reads'
);

SELECT is(
  jsonb_array_length(public.get_flat_maintenance_grid((SELECT v FROM pg_temp.ctx WHERE k='plus12_m'))->'rows'),
  20,
  'get_flat_maintenance_grid(M+12) returns all 20 flats'
);

SELECT is(
  (SELECT count(*)::int FROM public.maintenance_monthly_dues),
  5,
  'get_flat_maintenance_grid(M+12) performs ZERO inserts into maintenance_monthly_dues'
);

-- Inspect M-1 statuses:
-- Flat 1: due 250000, net_paid = 250000 - 50000 = 200000 => Partial; arrears across [M-2, M-1, M]: M-2=0, M-1=50000, M=0 => 50000
-- Flat 2: vacant=true, due 250000, net_paid = 150000 - 50000 = 100000 => Partial; arrears: M-2=0, M-1=150000, M=250000 => 400000
-- Flat 3: due 0 => Exempt, is_exempt = true, arrears = 0
-- Flat 4: due 300000, net_paid = 0 => Pending, arrears = 900000
SELECT is(
  (SELECT r->>'status' FROM jsonb_array_elements(public.get_flat_maintenance_grid((SELECT v FROM pg_temp.ctx WHERE k='prev1_m'))->'rows') r WHERE r->>'flat_id' = (SELECT v FROM pg_temp.ctx WHERE k='flat1_id')),
  'Partial',
  'Flat 1 status in M-1 is Partial (200000 / 250000)'
);
SELECT is(
  (SELECT (r->>'cumulative_arrears_paise')::bigint FROM jsonb_array_elements(public.get_flat_maintenance_grid((SELECT v FROM pg_temp.ctx WHERE k='prev1_m'))->'rows') r WHERE r->>'flat_id' = (SELECT v FROM pg_temp.ctx WHERE k='flat1_id')),
  50000::bigint,
  'Flat 1 cumulative_arrears_paise across [M-2..M] is 50000'
);
SELECT is(
  (SELECT (r->>'is_vacant')::boolean FROM jsonb_array_elements(public.get_flat_maintenance_grid((SELECT v FROM pg_temp.ctx WHERE k='prev1_m'))->'rows') r WHERE r->>'flat_id' = (SELECT v FROM pg_temp.ctx WHERE k='flat2_id')),
  true,
  'Flat 2 orthogonal is_vacant = true preserved'
);
SELECT is(
  (SELECT (r->>'cumulative_arrears_paise')::bigint FROM jsonb_array_elements(public.get_flat_maintenance_grid((SELECT v FROM pg_temp.ctx WHERE k='prev1_m'))->'rows') r WHERE r->>'flat_id' = (SELECT v FROM pg_temp.ctx WHERE k='flat2_id')),
  400000::bigint,
  'Flat 2 cumulative_arrears_paise across [M-2..M] is 400000'
);
SELECT is(
  (SELECT r->>'status' FROM jsonb_array_elements(public.get_flat_maintenance_grid((SELECT v FROM pg_temp.ctx WHERE k='prev1_m'))->'rows') r WHERE r->>'flat_id' = (SELECT v FROM pg_temp.ctx WHERE k='flat3_id')),
  'Exempt',
  'Flat 3 (fee_override_paise = 0) status is Exempt'
);
SELECT is(
  (SELECT (r->>'cumulative_arrears_paise')::bigint FROM jsonb_array_elements(public.get_flat_maintenance_grid((SELECT v FROM pg_temp.ctx WHERE k='prev1_m'))->'rows') r WHERE r->>'flat_id' = (SELECT v FROM pg_temp.ctx WHERE k='flat4_id')),
  900000::bigint,
  'Flat 4 (fee_override_paise = 300000) cumulative_arrears_paise is 900000'
);

-- ============================================================================
-- 8. get_flat_open_dues() & Zero-Write Guarantee (6 tests)
-- ============================================================================
SELECT throws_ok('SELECT public.get_flat_open_dues(NULL)', '22023', NULL, 'get_flat_open_dues rejects NULL');
SELECT throws_ok('SELECT public.get_flat_open_dues(''00000000-0000-4000-8000-000000000099''::uuid)', 'P0002', NULL, 'get_flat_open_dues rejects missing flat');

-- Range [M-2 .. M+12] = 15 months
SELECT is(
  jsonb_array_length(public.get_flat_open_dues((SELECT v::uuid FROM pg_temp.ctx WHERE k='flat1_id'))),
  15,
  'get_flat_open_dues returns 15 months [M-2 .. M+12]'
);
SELECT is(
  (public.get_flat_open_dues((SELECT v::uuid FROM pg_temp.ctx WHERE k='flat1_id'))->0->>'billing_month'),
  (SELECT v FROM pg_temp.ctx WHERE k='prev2_m'),
  'get_flat_open_dues first element is billing_start_month'
);
SELECT is(
  (public.get_flat_open_dues((SELECT v::uuid FROM pg_temp.ctx WHERE k='flat1_id'))->1->>'pending_paise')::bigint,
  50000::bigint,
  'get_flat_open_dues M-1 pending_paise for Flat 1 is 50000'
);
SELECT is(
  (SELECT count(*)::int FROM public.maintenance_monthly_dues),
  5,
  'get_flat_open_dues performs ZERO inserts into maintenance_monthly_dues'
);

-- ============================================================================
-- 9. get_ledger_page() Keyset Pagination, Clamping, Filters & Non-Admin Stripping (9 tests)
-- ============================================================================
-- Total active transactions = 9 (tx1..tx7, tx9, tx10; tx8 is soft-deleted)
-- Test limit clamping: 0 => 1 item, has_more = true
SELECT is(
  jsonb_array_length(public.get_ledger_page('{}'::jsonb, NULL, 0)->'items'),
  1,
  'get_ledger_page clamps p_limit=0 to 1'
);

-- Page 1 with limit 4 -> 4 items, has_more = true, non-null next_cursor
-- Page 2 with cursor -> 4 items, has_more = true
-- Page 3 with cursor -> 1 item, has_more = false, null next_cursor
DO $$
DECLARE
  v_p1 JSONB;
  v_p2 JSONB;
  v_p3 JSONB;
BEGIN
  v_p1 := public.get_ledger_page('{}'::jsonb, NULL, 4);
  v_p2 := public.get_ledger_page('{}'::jsonb, v_p1->'next_cursor', 4);
  v_p3 := public.get_ledger_page('{}'::jsonb, v_p2->'next_cursor', 4);
  INSERT INTO pg_temp.ctx (k, v) VALUES
    ('p1_len', jsonb_array_length(v_p1->'items')::text),
    ('p2_len', jsonb_array_length(v_p2->'items')::text),
    ('p3_len', jsonb_array_length(v_p3->'items')::text),
    ('p3_more', (v_p3->>'has_more')),
    ('p3_cursor_type', jsonb_typeof(v_p3->'next_cursor'));
END $$;

SELECT is((SELECT v::int FROM pg_temp.ctx WHERE k='p1_len'), 4, 'ledger page 1 has 4 items');
SELECT is((SELECT v::int FROM pg_temp.ctx WHERE k='p2_len'), 4, 'ledger page 2 has 4 items');
SELECT is((SELECT v::int FROM pg_temp.ctx WHERE k='p3_len'), 1, 'ledger page 3 has 1 remaining active item');
SELECT is((SELECT v::boolean FROM pg_temp.ctx WHERE k='p3_more'), false, 'ledger page 3 has_more = false');

-- Member passing include_deleted = true: ignored AND deleted_* keys strictly stripped!
SELECT is(
  jsonb_array_length(public.get_ledger_page('{"include_deleted": true}'::jsonb, NULL, 50)->'items'),
  9,
  'member with include_deleted=true still sees only 9 active rows'
);
SELECT ok(
  NOT (
    ((public.get_ledger_page('{"include_deleted": true}'::jsonb, NULL, 1)->'items'->0) ? 'deleted_at')
    OR ((public.get_ledger_page('{"include_deleted": true}'::jsonb, NULL, 1)->'items'->0) ? 'deleted_by')
    OR ((public.get_ledger_page('{"include_deleted": true}'::jsonb, NULL, 1)->'items'->0) ? 'delete_reason')
  ),
  'member ledger items strictly omit deleted_at, deleted_by, delete_reason'
);

-- Admin passing include_deleted = true: sees all 10 rows AND deleted_* keys present!
SELECT pg_temp.set_auth_user((SELECT v::uuid FROM pg_temp.ctx WHERE k='admin_id'));
SELECT is(
  jsonb_array_length(public.get_ledger_page('{"include_deleted": true}'::jsonb, NULL, 50)->'items'),
  10,
  'admin with include_deleted=true sees all 10 rows including soft-deleted'
);
SELECT ok(
  ((public.get_ledger_page('{"include_deleted": true}'::jsonb, NULL, 1)->'items'->0) ? 'deleted_at')
  AND ((public.get_ledger_page('{"include_deleted": true}'::jsonb, NULL, 1)->'items'->0) ? 'deleted_by')
  AND ((public.get_ledger_page('{"include_deleted": true}'::jsonb, NULL, 1)->'items'->0) ? 'delete_reason'),
  'admin ledger items include deleted_at, deleted_by, delete_reason'
);

-- Additional ledger filters (5 tests)
SELECT is(
  jsonb_array_length(public.get_ledger_page('{"is_flagged": true}'::jsonb, NULL, 25)->'items'),
  1,
  'ledger filter is_flagged=true returns 1 flagged row'
);
SELECT is(
  jsonb_array_length(public.get_ledger_page('{"type": "transfer"}'::jsonb, NULL, 25)->'items'),
  2,
  'ledger filter type=transfer returns 2 transfers'
);
SELECT is(
  jsonb_array_length(public.get_ledger_page('{"search": "WATER TANKER"}'::jsonb, NULL, 25)->'items'),
  1,
  'ledger filter search is case-insensitive'
);
SELECT is(
  jsonb_array_length(public.get_ledger_page(jsonb_build_object('flat_id', (SELECT v FROM pg_temp.ctx WHERE k='flat1_id')), NULL, 25)->'items'),
  3,
  'ledger filter flat_id returns 3 transactions allocated to Flat 1'
);
SELECT is(
  jsonb_array_length(public.get_ledger_page(jsonb_build_object('month', (SELECT v FROM pg_temp.ctx WHERE k='prev2_m')), NULL, 25)->'items'),
  3,
  'ledger filter month=M-2 returns 3 transactions'
);

SELECT * FROM finish();
ROLLBACK;

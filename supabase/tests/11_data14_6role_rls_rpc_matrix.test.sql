-- pgTAP test suite for Sprint 8 Ticket DATA-14:
-- Exhaustive 6-Role RLS/RPC Security Matrix:
--   Roles tested: anon, pending, revoked, member, treasurer, admin (+ service_role)
--   1. Schema & 11-table inventory, RLS enabled, zero direct write grants
--   2. app_internal schema & 11 functions completely denied to PUBLIC/anon/authenticated/service_role
--   3. Complete 6-role SELECT RLS matrix across all 11 public tables
--   4. Complete 6-role EXECUTE ACL & runtime 42501 authorization matrix across all 26 public RPCs
--      (+ handle_new_auth_user trigger and service_role-only RPCs)

BEGIN;

SET LOCAL client_min_messages = warning;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
RESET client_min_messages;
SET LOCAL search_path = public, extensions, pg_catalog;

SELECT no_plan();

-- Helper: set JWT claim context inside the current transaction (called as postgres before SET LOCAL ROLE)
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
-- SECTION 1: Schema & 11-Table Inventory, RLS Enabled, Direct Writes Revoked
-- ============================================================================
SELECT is(
  (SELECT count(*)::integer
   FROM pg_class c
   JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind = 'r'),
  11,
  'Exactly 11 tables exist in public schema'
);

SELECT bag_eq(
  $$SELECT c.relname::text
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'$$,
  $$VALUES
    ('ai_parse_logs'),
    ('app_release_config'),
    ('app_settings'),
    ('audit_logs'),
    ('categories'),
    ('flats'),
    ('internal_bootstrap_config'),
    ('maintenance_allocations'),
    ('maintenance_monthly_dues'),
    ('transactions'),
    ('users')$$,
  'Public table inventory matches the exact 11-table specification'
);

SELECT is(
  (SELECT count(*)::integer
   FROM pg_class c
   JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity = true),
  11,
  'All 11 public tables have RLS enabled (relrowsecurity = true)'
);

SELECT is(
  (SELECT count(*)::integer
   FROM information_schema.role_table_grants
   WHERE table_schema = 'public'
     AND grantee IN ('PUBLIC', 'anon', 'authenticated')
     AND privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER')),
  0,
  'Zero direct write/DDL privileges (INSERT/UPDATE/DELETE/TRUNCATE) granted to PUBLIC, anon, or authenticated on any public table'
);

-- ============================================================================
-- SECTION 2: app_internal Schema & Function Denial
-- ============================================================================
SELECT ok(NOT has_schema_privilege('public', 'app_internal', 'USAGE'), 'PUBLIC has no USAGE on app_internal');
SELECT ok(NOT has_schema_privilege('anon', 'app_internal', 'USAGE'), 'anon has no USAGE on app_internal');
SELECT ok(NOT has_schema_privilege('authenticated', 'app_internal', 'USAGE'), 'authenticated has no USAGE on app_internal');
SELECT ok(NOT has_schema_privilege('service_role', 'app_internal', 'USAGE'), 'service_role has no USAGE on app_internal');

SELECT is(
  (SELECT count(*)::integer
   FROM pg_proc p
   JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'app_internal'),
  11,
  'Exactly 11 functions exist in app_internal'
);

SELECT is(
  (SELECT count(*)::integer
   FROM pg_proc p
   JOIN pg_namespace n ON n.oid = p.pronamespace
   CROSS JOIN (VALUES ('public'), ('anon'), ('authenticated'), ('service_role')) AS r(role_name)
   WHERE n.nspname = 'app_internal'
     AND has_function_privilege(r.role_name, p.oid, 'EXECUTE')),
  0,
  'Zero EXECUTE privileges on any app_internal function for PUBLIC, anon, authenticated, or service_role'
);

-- ============================================================================
-- SECTION 3: Seed 6 Personas + Fixture Rows for Exhaustive Matrix
-- ============================================================================
DO $$
DECLARE
  v_pending_id    UUID := 'd1400001-0000-4000-8000-000000000001';
  v_revoked_id    UUID := 'd1400002-0000-4000-8000-000000000002';
  v_member_id     UUID := 'd1400003-0000-4000-8000-000000000003';
  v_treasurer_id  UUID := 'd1400004-0000-4000-8000-000000000004';
  v_treasurer2_id UUID := 'd1400005-0000-4000-8000-000000000005';
  v_admin_id      UUID := 'd1400006-0000-4000-8000-000000000006';
  v_flat1_id      UUID;
  v_cat_maint_id  UUID;
  v_curr_m        TEXT := public.current_ist_month();
  v_today         DATE := public.today_ist();
  v_tx_active_id  UUID := 'd1410001-0000-4000-8000-000000000001';
  v_tx_deleted_id UUID := 'd1410002-0000-4000-8000-000000000002';
  v_log_t1_id     UUID := 'd1420001-0000-4000-8000-000000000001';
  v_log_t2_id     UUID := 'd1420002-0000-4000-8000-000000000002';
BEGIN
  -- Clear any preexisting test rows inside this rolled-back transaction
  DELETE FROM public.ai_parse_logs;
  DELETE FROM public.maintenance_allocations;
  DELETE FROM public.maintenance_monthly_dues;
  DELETE FROM public.transactions;
  DELETE FROM public.audit_logs;

  -- Seed auth.users (trigger creates public.users rows as pending)
  INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
  VALUES
    (v_pending_id,    'd14-pending@example.test',    now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"D14 Pending"}'::jsonb),
    (v_revoked_id,    'd14-revoked@example.test',    now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"D14 Revoked"}'::jsonb),
    (v_member_id,     'd14-member@example.test',     now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"D14 Member"}'::jsonb),
    (v_treasurer_id,  'd14-treasurer@example.test',  now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"D14 Treasurer"}'::jsonb),
    (v_treasurer2_id, 'd14-treasurer2@example.test', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"D14 Treasurer 2"}'::jsonb),
    (v_admin_id,      'd14-admin@example.test',      now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"D14 Admin"}'::jsonb);

  UPDATE public.users SET role = 'pending',   revoked_at = NULL  WHERE id = v_pending_id;
  UPDATE public.users SET role = 'revoked',   revoked_at = now() WHERE id = v_revoked_id;
  UPDATE public.users SET role = 'member',    revoked_at = NULL  WHERE id = v_member_id;
  UPDATE public.users SET role = 'treasurer', revoked_at = NULL  WHERE id = v_treasurer_id;
  UPDATE public.users SET role = 'treasurer', revoked_at = NULL  WHERE id = v_treasurer2_id;
  UPDATE public.users SET role = 'admin',     revoked_at = NULL  WHERE id = v_admin_id;

  SELECT id INTO v_flat1_id FROM public.flats ORDER BY sort_order LIMIT 1;
  SELECT id INTO v_cat_maint_id FROM public.categories WHERE slug = 'monthly_maintenance';

  UPDATE public.app_settings
  SET opening_balance_date = date_trunc('month', v_today)::date,
      billing_start_month = v_curr_m,
      default_monthly_fee_paise = 250000
  WHERE id = 1;

  PERFORM app_internal.ensure_single_flat_due(v_flat1_id, v_curr_m);

  -- Active maintenance transaction + allocation
  INSERT INTO public.transactions (
    id, client_request_id, type, payment_mode, amount_paise, category_id,
    description, transaction_date, created_by, updated_by
  ) VALUES (
    v_tx_active_id, gen_random_uuid(), 'credit', 'cash', 100000, v_cat_maint_id,
    'D14 active tx', v_today, v_treasurer_id, v_treasurer_id
  );
  INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
  VALUES (v_tx_active_id, v_flat1_id, v_curr_m, 100000);

  -- Soft-deleted maintenance transaction + allocation
  INSERT INTO public.transactions (
    id, client_request_id, type, payment_mode, amount_paise, category_id,
    description, transaction_date, deleted_at, deleted_by, delete_reason,
    created_by, updated_by
  ) VALUES (
    v_tx_deleted_id, gen_random_uuid(), 'credit', 'upi_bank', 50000, v_cat_maint_id,
    'D14 deleted tx', v_today, now(), v_admin_id, 'D14 fixture soft delete',
    v_treasurer_id, v_admin_id
  );
  INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
  VALUES (v_tx_deleted_id, v_flat1_id, v_curr_m, 50000);

  -- Audit log row
  INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, reason)
  VALUES (v_admin_id, 'edit', 'transaction', v_tx_active_id, 'D14 matrix fixture');

  -- AI parse log rows (one per treasurer)
  INSERT INTO public.ai_parse_logs (
    id, created_by, client_request_id, input_mode, status, parsed_entry_count,
    raw_text_input, raw_ai_response, model_name, latency_ms
  ) VALUES
    (v_log_t1_id, v_treasurer_id,  gen_random_uuid(), 'text', 'parsed', 2, 'text 1', '{"entries":[{},{}]}'::jsonb, 'gemini-2.5-flash', 120),
    (v_log_t2_id, v_treasurer2_id, gen_random_uuid(), 'text', 'parsed', 2, 'text 2', '{"entries":[{},{}]}'::jsonb, 'gemini-2.5-flash', 130);
END;
$$;

-- ============================================================================
-- SECTION 4: Complete 6-Role SELECT RLS Matrix Across All 11 Public Tables
-- ============================================================================

-- ---- 4.1 Role: anon ----
SELECT pg_temp.set_auth_user(NULL);
SET LOCAL ROLE anon;

SELECT ok((SELECT count(*) FROM public.app_release_config) >= 1, 'RLS[anon]: app_release_config readable');
SELECT is((SELECT count(*) FROM public.app_settings), 0::bigint, 'RLS[anon]: app_settings returns 0 rows');
SELECT is((SELECT count(*) FROM public.flats), 0::bigint, 'RLS[anon]: flats returns 0 rows');
SELECT is((SELECT count(*) FROM public.categories), 0::bigint, 'RLS[anon]: categories returns 0 rows');
SELECT is((SELECT count(*) FROM public.users), 0::bigint, 'RLS[anon]: users returns 0 rows');
SELECT is((SELECT count(*) FROM public.audit_logs), 0::bigint, 'RLS[anon]: audit_logs returns 0 rows');
SELECT throws_ok('SELECT count(*) FROM public.internal_bootstrap_config', '42501', NULL, 'RLS[anon]: internal_bootstrap_config denied (42501)');
SELECT throws_ok('SELECT count(*) FROM public.transactions', '42501', NULL, 'RLS[anon]: transactions denied (42501)');
SELECT throws_ok('SELECT count(*) FROM public.maintenance_monthly_dues', '42501', NULL, 'RLS[anon]: maintenance_monthly_dues denied (42501)');
SELECT throws_ok('SELECT count(*) FROM public.maintenance_allocations', '42501', NULL, 'RLS[anon]: maintenance_allocations denied (42501)');
SELECT throws_ok('SELECT count(*) FROM public.ai_parse_logs', '42501', NULL, 'RLS[anon]: ai_parse_logs denied (42501)');

RESET ROLE;

-- ---- 4.2 Role: pending ----
SELECT pg_temp.set_auth_user('d1400001-0000-4000-8000-000000000001'::uuid);
SET LOCAL ROLE authenticated;

SELECT ok((SELECT count(*) FROM public.app_release_config) >= 1, 'RLS[pending]: app_release_config readable');
SELECT is((SELECT count(*) FROM public.app_settings), 0::bigint, 'RLS[pending]: app_settings denied (0 rows)');
SELECT is((SELECT count(*) FROM public.flats), 0::bigint, 'RLS[pending]: flats denied (0 rows)');
SELECT is((SELECT count(*) FROM public.categories), 0::bigint, 'RLS[pending]: categories denied (0 rows)');
SELECT is((SELECT count(*) FROM public.transactions), 0::bigint, 'RLS[pending]: transactions denied (0 rows)');
SELECT is((SELECT count(*) FROM public.maintenance_monthly_dues), 0::bigint, 'RLS[pending]: maintenance_monthly_dues denied (0 rows)');
SELECT is((SELECT count(*) FROM public.maintenance_allocations), 0::bigint, 'RLS[pending]: maintenance_allocations denied (0 rows)');
SELECT is((SELECT count(*) FROM public.users), 1::bigint, 'RLS[pending]: users sees self-row only (1 row)');
SELECT is((SELECT id FROM public.users), 'd1400001-0000-4000-8000-000000000001'::uuid, 'RLS[pending]: users row is strictly auth.uid()');
SELECT is((SELECT count(*) FROM public.ai_parse_logs), 0::bigint, 'RLS[pending]: ai_parse_logs denied (0 rows)');
SELECT is((SELECT count(*) FROM public.audit_logs), 0::bigint, 'RLS[pending]: audit_logs denied (0 rows)');
SELECT throws_ok('SELECT count(*) FROM public.internal_bootstrap_config', '42501', NULL, 'RLS[pending]: internal_bootstrap_config denied (42501)');

RESET ROLE;

-- ---- 4.3 Role: revoked ----
SELECT pg_temp.set_auth_user('d1400002-0000-4000-8000-000000000002'::uuid);
SET LOCAL ROLE authenticated;

SELECT ok((SELECT count(*) FROM public.app_release_config) >= 1, 'RLS[revoked]: app_release_config readable');
SELECT is((SELECT count(*) FROM public.app_settings), 0::bigint, 'RLS[revoked]: app_settings denied (0 rows)');
SELECT is((SELECT count(*) FROM public.flats), 0::bigint, 'RLS[revoked]: flats denied (0 rows)');
SELECT is((SELECT count(*) FROM public.categories), 0::bigint, 'RLS[revoked]: categories denied (0 rows)');
SELECT is((SELECT count(*) FROM public.transactions), 0::bigint, 'RLS[revoked]: transactions denied (0 rows)');
SELECT is((SELECT count(*) FROM public.maintenance_monthly_dues), 0::bigint, 'RLS[revoked]: maintenance_monthly_dues denied (0 rows)');
SELECT is((SELECT count(*) FROM public.maintenance_allocations), 0::bigint, 'RLS[revoked]: maintenance_allocations denied (0 rows)');
SELECT is((SELECT count(*) FROM public.users), 1::bigint, 'RLS[revoked]: users sees self-row only (1 row)');
SELECT is((SELECT id FROM public.users), 'd1400002-0000-4000-8000-000000000002'::uuid, 'RLS[revoked]: users row is strictly auth.uid()');
SELECT is((SELECT count(*) FROM public.ai_parse_logs), 0::bigint, 'RLS[revoked]: ai_parse_logs denied (0 rows)');
SELECT is((SELECT count(*) FROM public.audit_logs), 0::bigint, 'RLS[revoked]: audit_logs denied (0 rows)');
SELECT throws_ok('SELECT count(*) FROM public.internal_bootstrap_config', '42501', NULL, 'RLS[revoked]: internal_bootstrap_config denied (42501)');

RESET ROLE;

-- ---- 4.4 Role: member ----
SELECT pg_temp.set_auth_user('d1400003-0000-4000-8000-000000000003'::uuid);
SET LOCAL ROLE authenticated;

SELECT ok((SELECT count(*) FROM public.app_release_config) >= 1, 'RLS[member]: app_release_config readable');
SELECT is((SELECT count(*) FROM public.app_settings), 1::bigint, 'RLS[member]: app_settings readable (1 row)');
SELECT ok((SELECT count(*) FROM public.flats) >= 1, 'RLS[member]: flats readable');
SELECT ok((SELECT count(*) FROM public.categories) >= 1, 'RLS[member]: categories readable');
SELECT is((SELECT count(*) FROM public.transactions), 1::bigint, 'RLS[member]: transactions sees active rows only (hides soft-deleted)');
SELECT ok((SELECT count(*) FROM public.maintenance_monthly_dues) >= 1, 'RLS[member]: maintenance_monthly_dues readable');
SELECT is((SELECT count(*) FROM public.maintenance_allocations), 1::bigint, 'RLS[member]: maintenance_allocations sees active-tx rows only');
SELECT is((SELECT count(*) FROM public.users), 1::bigint, 'RLS[member]: users sees self-row only (1 row)');
SELECT is((SELECT id FROM public.users), 'd1400003-0000-4000-8000-000000000003'::uuid, 'RLS[member]: users row is strictly auth.uid()');
SELECT is((SELECT count(*) FROM public.ai_parse_logs), 0::bigint, 'RLS[member]: ai_parse_logs denied (0 rows)');
SELECT is((SELECT count(*) FROM public.audit_logs), 0::bigint, 'RLS[member]: audit_logs denied (0 rows)');
SELECT throws_ok('SELECT count(*) FROM public.internal_bootstrap_config', '42501', NULL, 'RLS[member]: internal_bootstrap_config denied (42501)');

RESET ROLE;

-- ---- 4.5 Role: treasurer ----
SELECT pg_temp.set_auth_user('d1400004-0000-4000-8000-000000000004'::uuid);
SET LOCAL ROLE authenticated;

SELECT ok((SELECT count(*) FROM public.app_release_config) >= 1, 'RLS[treasurer]: app_release_config readable');
SELECT is((SELECT count(*) FROM public.app_settings), 1::bigint, 'RLS[treasurer]: app_settings readable (1 row)');
SELECT ok((SELECT count(*) FROM public.flats) >= 1, 'RLS[treasurer]: flats readable');
SELECT ok((SELECT count(*) FROM public.categories) >= 1, 'RLS[treasurer]: categories readable');
SELECT is((SELECT count(*) FROM public.transactions), 1::bigint, 'RLS[treasurer]: transactions sees active rows only (hides soft-deleted)');
SELECT ok((SELECT count(*) FROM public.maintenance_monthly_dues) >= 1, 'RLS[treasurer]: maintenance_monthly_dues readable');
SELECT is((SELECT count(*) FROM public.maintenance_allocations), 1::bigint, 'RLS[treasurer]: maintenance_allocations sees active-tx rows only');
SELECT is((SELECT count(*) FROM public.users), 1::bigint, 'RLS[treasurer]: users sees self-row only (1 row)');
SELECT is((SELECT id FROM public.users), 'd1400004-0000-4000-8000-000000000004'::uuid, 'RLS[treasurer]: users row is strictly auth.uid()');
SELECT is((SELECT count(*) FROM public.ai_parse_logs), 1::bigint, 'RLS[treasurer]: ai_parse_logs sees own rows only (1 of 2)');
SELECT is((SELECT id FROM public.ai_parse_logs), 'd1420001-0000-4000-8000-000000000001'::uuid, 'RLS[treasurer]: ai_parse_logs row belongs to self');
SELECT is((SELECT count(*) FROM public.audit_logs), 0::bigint, 'RLS[treasurer]: audit_logs denied (0 rows)');
SELECT throws_ok('SELECT count(*) FROM public.internal_bootstrap_config', '42501', NULL, 'RLS[treasurer]: internal_bootstrap_config denied (42501)');

RESET ROLE;

-- ---- 4.6 Role: admin ----
SELECT pg_temp.set_auth_user('d1400006-0000-4000-8000-000000000006'::uuid);
SET LOCAL ROLE authenticated;

SELECT ok((SELECT count(*) FROM public.app_release_config) >= 1, 'RLS[admin]: app_release_config readable');
SELECT is((SELECT count(*) FROM public.app_settings), 1::bigint, 'RLS[admin]: app_settings readable (1 row)');
SELECT ok((SELECT count(*) FROM public.flats) >= 1, 'RLS[admin]: flats readable');
SELECT ok((SELECT count(*) FROM public.categories) >= 1, 'RLS[admin]: categories readable');
SELECT is((SELECT count(*) FROM public.transactions), 2::bigint, 'RLS[admin]: transactions sees active + soft-deleted rows (2)');
SELECT ok((SELECT count(*) FROM public.maintenance_monthly_dues) >= 1, 'RLS[admin]: maintenance_monthly_dues readable');
SELECT is((SELECT count(*) FROM public.maintenance_allocations), 2::bigint, 'RLS[admin]: maintenance_allocations sees active + soft-deleted rows (2)');
SELECT ok((SELECT count(*) FROM public.users) >= 6, 'RLS[admin]: users sees all rows (>= 6)');
SELECT is((SELECT count(*) FROM public.ai_parse_logs), 2::bigint, 'RLS[admin]: ai_parse_logs sees all rows (2)');
SELECT ok((SELECT count(*) FROM public.audit_logs) >= 1, 'RLS[admin]: audit_logs readable');
SELECT throws_ok('SELECT count(*) FROM public.internal_bootstrap_config', '42501', NULL, 'RLS[admin]: internal_bootstrap_config denied (42501)');

RESET ROLE;

-- ============================================================================
-- SECTION 5: Complete Public Function Inventory & EXECUTE ACL Matrix
-- ============================================================================
SELECT is(
  (SELECT count(*)::integer
   FROM pg_proc p
   JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'),
  30,
  'Exactly 30 functions exist in public schema (26 RPCs + 3 utility helpers + 1 auth trigger)'
);

-- PUBLIC & anon must have ZERO EXECUTE on ALL 30 public functions
SELECT is(
  (SELECT count(*)::integer
   FROM pg_proc p
   JOIN pg_namespace n ON n.oid = p.pronamespace
   CROSS JOIN (VALUES ('public'), ('anon')) AS r(role_name)
   WHERE n.nspname = 'public'
     AND has_function_privilege(r.role_name, p.oid, 'EXECUTE')),
  0,
  'PUBLIC and anon have ZERO EXECUTE privileges on all 30 public functions'
);

-- service_role-only functions must reject authenticated at ACL level
SELECT ok(
  NOT has_function_privilege('authenticated', 'public.create_ai_parse_log(uuid, uuid, text, text, integer, text, text, text, jsonb, text, integer, text)', 'EXECUTE'),
  'ACL: authenticated cannot execute create_ai_parse_log'
);
SELECT ok(
  has_function_privilege('service_role', 'public.create_ai_parse_log(uuid, uuid, text, text, integer, text, text, text, jsonb, text, integer, text)', 'EXECUTE'),
  'ACL: service_role can execute create_ai_parse_log'
);
SELECT ok(
  NOT has_function_privilege('authenticated', 'public.claim_expired_voice_logs_for_purge(integer)', 'EXECUTE'),
  'ACL: authenticated cannot execute claim_expired_voice_logs_for_purge'
);
SELECT ok(
  has_function_privilege('service_role', 'public.claim_expired_voice_logs_for_purge(integer)', 'EXECUTE'),
  'ACL: service_role can execute claim_expired_voice_logs_for_purge'
);
SELECT ok(
  NOT has_function_privilege('authenticated', 'public.handle_new_auth_user()', 'EXECUTE'),
  'ACL: authenticated cannot execute handle_new_auth_user'
);

-- ============================================================================
-- SECTION 6: Exhaustive Runtime 6-Role Authorization Matrix Across ALL 26 RPCs
-- ============================================================================

-- Helper function to assert a single SQL call raises 42501 for a given auth role
CREATE FUNCTION pg_temp.assert_rpc_forbidden(
  p_role_label TEXT,
  p_user_id UUID,
  p_sql TEXT,
  p_rpc_name TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
AS $$
DECLARE
  v_sqlstate TEXT;
BEGIN
  PERFORM pg_temp.set_auth_user(p_user_id);
  IF p_user_id IS NULL THEN
    SET LOCAL ROLE anon;
  ELSE
    SET LOCAL ROLE authenticated;
  END IF;

  BEGIN
    EXECUTE p_sql;
    RESET ROLE;
    RETURN ok(false, format('RPC[%s] %s expected 42501 Forbidden, but succeeded', p_role_label, p_rpc_name));
  EXCEPTION WHEN OTHERS THEN
    v_sqlstate := SQLSTATE;
    RESET ROLE;
    RETURN is(v_sqlstate, '42501', format('RPC[%s] %s rejected with 42501 (got %s)', p_role_label, p_rpc_name, v_sqlstate));
  END;
END;
$$;

-- Helper function to assert a single SQL call succeeds (does NOT raise any error)
CREATE FUNCTION pg_temp.assert_rpc_allowed(
  p_role_label TEXT,
  p_user_id UUID,
  p_sql TEXT,
  p_rpc_name TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
AS $$
DECLARE
  v_err TEXT;
BEGIN
  PERFORM pg_temp.set_auth_user(p_user_id);
  IF p_user_id IS NULL THEN
    SET LOCAL ROLE service_role;
  ELSE
    SET LOCAL ROLE authenticated;
  END IF;

  BEGIN
    EXECUTE p_sql;
    RESET ROLE;
    RETURN ok(true, format('RPC[%s] %s allowed', p_role_label, p_rpc_name));
  EXCEPTION WHEN OTHERS THEN
    v_err := SQLSTATE || ': ' || SQLERRM;
    RESET ROLE;
    RETURN ok(false, format('RPC[%s] %s expected success, got %s', p_role_label, p_rpc_name, v_err));
  END;
END;
$$;

-- ---- 6.1 service_role-only RPCs (2): anon & all 5 auth roles rejected with 42501; service_role allowed ----
SELECT pg_temp.assert_rpc_forbidden(
  r.lbl, r.uid,
  format(
    'SELECT public.create_ai_parse_log(%L::uuid, gen_random_uuid(), ''text'', ''parsed'', 1, NULL, ''hi'', NULL, ''{"entries":[{}]}''::jsonb, ''gemini-2.5-flash'', 50, NULL)',
    'd1400004-0000-4000-8000-000000000004'
  ),
  'create_ai_parse_log'
)
FROM (VALUES
  ('anon',      NULL::uuid),
  ('pending',   'd1400001-0000-4000-8000-000000000001'::uuid),
  ('revoked',   'd1400002-0000-4000-8000-000000000002'::uuid),
  ('member',    'd1400003-0000-4000-8000-000000000003'::uuid),
  ('treasurer', 'd1400004-0000-4000-8000-000000000004'::uuid),
  ('admin',     'd1400006-0000-4000-8000-000000000006'::uuid)
) AS r(lbl, uid);

SELECT pg_temp.assert_rpc_allowed(
  'service_role', NULL,
  'SELECT public.create_ai_parse_log(''d1400004-0000-4000-8000-000000000004''::uuid, gen_random_uuid(), ''text'', ''parsed'', 1, NULL, ''sr ok'', NULL, ''{"entries":[{}]}''::jsonb, ''gemini-2.5-flash'', 50, NULL)',
  'create_ai_parse_log'
);

SELECT pg_temp.assert_rpc_forbidden(
  r.lbl, r.uid,
  'SELECT * FROM public.claim_expired_voice_logs_for_purge(10)',
  'claim_expired_voice_logs_for_purge'
)
FROM (VALUES
  ('anon',      NULL::uuid),
  ('pending',   'd1400001-0000-4000-8000-000000000001'::uuid),
  ('revoked',   'd1400002-0000-4000-8000-000000000002'::uuid),
  ('member',    'd1400003-0000-4000-8000-000000000003'::uuid),
  ('treasurer', 'd1400004-0000-4000-8000-000000000004'::uuid),
  ('admin',     'd1400006-0000-4000-8000-000000000006'::uuid)
) AS r(lbl, uid);

SELECT pg_temp.assert_rpc_allowed(
  'service_role', NULL,
  'SELECT * FROM public.claim_expired_voice_logs_for_purge(10)',
  'claim_expired_voice_logs_for_purge'
);

-- ---- 6.2 pending-only RPC (1): submit_access_request ----
SELECT pg_temp.assert_rpc_forbidden(
  r.lbl, r.uid,
  'SELECT public.submit_access_request(''Test Name'', ''101'')',
  'submit_access_request'
)
FROM (VALUES
  ('anon',      NULL::uuid),
  ('revoked',   'd1400002-0000-4000-8000-000000000002'::uuid),
  ('member',    'd1400003-0000-4000-8000-000000000003'::uuid),
  ('treasurer', 'd1400004-0000-4000-8000-000000000004'::uuid),
  ('admin',     'd1400006-0000-4000-8000-000000000006'::uuid)
) AS r(lbl, uid);

SELECT pg_temp.assert_rpc_allowed(
  'pending', 'd1400001-0000-4000-8000-000000000001'::uuid,
  'SELECT public.submit_access_request(''D14 Pending User'', ''101'')',
  'submit_access_request'
);

-- ---- 6.3 Active-member+ Read RPCs (6): anon/pending/revoked -> 42501; member/treasurer/admin -> allowed ----
SELECT pg_temp.assert_rpc_forbidden(r.lbl, r.uid, q.stmt, q.rpc_name)
FROM (VALUES
  ('anon',    NULL::uuid),
  ('pending', 'd1400001-0000-4000-8000-000000000001'::uuid),
  ('revoked', 'd1400002-0000-4000-8000-000000000002'::uuid)
) AS r(lbl, uid)
CROSS JOIN (VALUES
  ('get_active_user_display_names', 'SELECT * FROM public.get_active_user_display_names()'),
  ('get_live_balances',             'SELECT public.get_live_balances()'),
  ('get_monthly_summary',           format('SELECT public.get_monthly_summary(%L)', public.current_ist_month())),
  ('get_flat_maintenance_grid',     format('SELECT public.get_flat_maintenance_grid(%L)', public.current_ist_month())),
  ('get_flat_open_dues',            format('SELECT public.get_flat_open_dues(%L::uuid)', (SELECT id FROM public.flats ORDER BY sort_order LIMIT 1))),
  ('get_ledger_page',               'SELECT public.get_ledger_page(''{}''::jsonb, NULL, 10)')
) AS q(rpc_name, stmt);

SELECT pg_temp.assert_rpc_allowed(r.lbl, r.uid, q.stmt, q.rpc_name)
FROM (VALUES
  ('member',    'd1400003-0000-4000-8000-000000000003'::uuid),
  ('treasurer', 'd1400004-0000-4000-8000-000000000004'::uuid),
  ('admin',     'd1400006-0000-4000-8000-000000000006'::uuid)
) AS r(lbl, uid)
CROSS JOIN (VALUES
  ('get_active_user_display_names', 'SELECT * FROM public.get_active_user_display_names()'),
  ('get_live_balances',             'SELECT public.get_live_balances()'),
  ('get_monthly_summary',           format('SELECT public.get_monthly_summary(%L)', public.current_ist_month())),
  ('get_flat_maintenance_grid',     format('SELECT public.get_flat_maintenance_grid(%L)', public.current_ist_month())),
  ('get_flat_open_dues',            format('SELECT public.get_flat_open_dues(%L::uuid)', (SELECT id FROM public.flats ORDER BY sort_order LIMIT 1))),
  ('get_ledger_page',               'SELECT public.get_ledger_page(''{}''::jsonb, NULL, 10)')
) AS q(rpc_name, stmt);

-- ---- 6.4 Treasurer+ Write RPCs (6): anon/pending/revoked/member -> 42501; treasurer/admin -> allowed ----
SELECT pg_temp.assert_rpc_forbidden(r.lbl, r.uid, q.stmt, q.rpc_name)
FROM (VALUES
  ('anon',    NULL::uuid),
  ('pending', 'd1400001-0000-4000-8000-000000000001'::uuid),
  ('revoked', 'd1400002-0000-4000-8000-000000000002'::uuid),
  ('member',  'd1400003-0000-4000-8000-000000000003'::uuid)
) AS r(lbl, uid)
CROSS JOIN (VALUES
  (
    'create_transaction',
    format(
      'SELECT public.create_transaction(gen_random_uuid(), jsonb_build_object(''type'', ''debit'', ''payment_mode'', ''cash'', ''amount_paise'', 1000, ''category_id'', %L, ''description'', ''test'', ''transaction_date'', %L), NULL, NULL, NULL, NULL)',
      (SELECT id FROM public.categories WHERE slug = 'water_tanker'),
      public.today_ist()
    )
  ),
  (
    'attach_transaction_receipt',
    'SELECT public.attach_transaction_receipt(''d1410001-0000-4000-8000-000000000001''::uuid, ''d1400004-0000-4000-8000-000000000004/fake.jpg'', 1)'
  ),
  (
    'flag_transaction',
    'SELECT public.flag_transaction(''d1410001-0000-4000-8000-000000000001''::uuid, ''Check amount'', 1)'
  ),
  (
    'treasurer_undo_recent_transaction',
    'SELECT public.treasurer_undo_recent_transaction(''d1410001-0000-4000-8000-000000000001''::uuid, ''Typo'', 1)'
  ),
  (
    'skip_ai_parse_entry',
    'SELECT public.skip_ai_parse_entry(''d1420001-0000-4000-8000-000000000001''::uuid, 0)'
  ),
  (
    'discard_ai_parse_log',
    'SELECT public.discard_ai_parse_log(''d1420001-0000-4000-8000-000000000001''::uuid)'
  )
) AS q(rpc_name, stmt);

-- Treasurer cross-owner denial on AI parse log RPCs (treasurer cannot skip/discard treasurer2's log)
SELECT pg_temp.assert_rpc_forbidden(
  'treasurer(cross-owner)', 'd1400004-0000-4000-8000-000000000004'::uuid,
  'SELECT public.skip_ai_parse_entry(''d1420002-0000-4000-8000-000000000002''::uuid, 0)',
  'skip_ai_parse_entry'
);
SELECT pg_temp.assert_rpc_forbidden(
  'treasurer(cross-owner)', 'd1400004-0000-4000-8000-000000000004'::uuid,
  'SELECT public.discard_ai_parse_log(''d1420002-0000-4000-8000-000000000002''::uuid)',
  'discard_ai_parse_log'
);

-- Positive checks for treasurer on treasurer+ RPCs
SELECT pg_temp.assert_rpc_allowed(
  'treasurer', 'd1400004-0000-4000-8000-000000000004'::uuid,
  format(
    'SELECT public.create_transaction(gen_random_uuid(), jsonb_build_object(''type'', ''debit'', ''payment_mode'', ''cash'', ''amount_paise'', 5000, ''category_id'', %L, ''description'', ''Treasurer expense'', ''transaction_date'', %L), NULL, NULL, NULL, NULL)',
    (SELECT id FROM public.categories WHERE slug = 'water_tanker'),
    public.today_ist()
  ),
  'create_transaction'
);
SELECT pg_temp.assert_rpc_allowed(
  'treasurer', 'd1400004-0000-4000-8000-000000000004'::uuid,
  'SELECT public.flag_transaction(''d1410001-0000-4000-8000-000000000001''::uuid, ''Needs review'', 1)',
  'flag_transaction'
);
SELECT pg_temp.assert_rpc_allowed(
  'treasurer', 'd1400004-0000-4000-8000-000000000004'::uuid,
  'SELECT public.skip_ai_parse_entry(''d1420001-0000-4000-8000-000000000001''::uuid, 0)',
  'skip_ai_parse_entry'
);
SELECT pg_temp.assert_rpc_allowed(
  'treasurer', 'd1400004-0000-4000-8000-000000000004'::uuid,
  'SELECT public.discard_ai_parse_log(''d1420001-0000-4000-8000-000000000001''::uuid)',
  'discard_ai_parse_log'
);

-- Positive checks for admin on treasurer+ RPCs (including cross-owner AI parse log)
SELECT pg_temp.assert_rpc_allowed(
  'admin', 'd1400006-0000-4000-8000-000000000006'::uuid,
  'SELECT public.skip_ai_parse_entry(''d1420002-0000-4000-8000-000000000002''::uuid, 0)',
  'skip_ai_parse_entry(cross-owner)'
);
SELECT pg_temp.assert_rpc_allowed(
  'admin', 'd1400006-0000-4000-8000-000000000006'::uuid,
  'SELECT public.discard_ai_parse_log(''d1420002-0000-4000-8000-000000000002''::uuid)',
  'discard_ai_parse_log(cross-owner)'
);

-- ---- 6.5 Admin-only RPCs (11): anon/pending/revoked/member/treasurer -> 42501 ----
SELECT pg_temp.assert_rpc_forbidden(r.lbl, r.uid, q.stmt, q.rpc_name)
FROM (VALUES
  ('anon',      NULL::uuid),
  ('pending',   'd1400001-0000-4000-8000-000000000001'::uuid),
  ('revoked',   'd1400002-0000-4000-8000-000000000002'::uuid),
  ('member',    'd1400003-0000-4000-8000-000000000003'::uuid),
  ('treasurer', 'd1400004-0000-4000-8000-000000000004'::uuid)
) AS r(lbl, uid)
CROSS JOIN (VALUES
  (
    'admin_manage_user',
    'SELECT public.admin_manage_user(''d1400003-0000-4000-8000-000000000003''::uuid, ''member'', NULL, ''Renamed'', ''test reason'')'
  ),
  (
    'admin_update_flat',
    format('SELECT public.admin_update_flat(%L::uuid, ''{"is_vacant":true}''::jsonb, false, ''test reason'')', (SELECT id FROM public.flats ORDER BY sort_order LIMIT 1))
  ),
  (
    'admin_manage_category',
    'SELECT public.admin_manage_category(''{"action":"create","slug":"d14_cat","name":"D14 Cat","kind":"debit"}''::jsonb, ''test reason'')'
  ),
  (
    'admin_update_settings',
    'SELECT public.admin_update_settings(''{"default_monthly_fee_paise":260000}''::jsonb, false, ''test reason'')'
  ),
  (
    'admin_update_release_config',
    'SELECT public.admin_update_release_config(2, ''1.0.1'', ''https://example.test/app.apk'', ''aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'', ''Notes'', ''test reason'')'
  ),
  (
    'admin_update_monthly_due',
    format('SELECT public.admin_update_monthly_due(%L::uuid, %L, 260000, false, false, ''test reason'')', (SELECT id FROM public.flats ORDER BY sort_order LIMIT 1), public.current_ist_month())
  ),
  (
    'admin_dismiss_flag',
    'SELECT public.admin_dismiss_flag(''d1410001-0000-4000-8000-000000000001''::uuid, ''Reviewed OK'', 2)'
  ),
  (
    'admin_edit_transaction',
    'SELECT public.admin_edit_transaction(''d1410001-0000-4000-8000-000000000001''::uuid, ''{"description":"Edited"}''::jsonb, NULL, ''test reason'', 2)'
  ),
  (
    'admin_soft_delete_transaction',
    'SELECT public.admin_soft_delete_transaction(''d1410001-0000-4000-8000-000000000001''::uuid, ''test delete'', 2)'
  ),
  (
    'admin_restore_transaction',
    'SELECT public.admin_restore_transaction(''d1410002-0000-4000-8000-000000000002''::uuid, ''test restore'', 1)'
  ),
  (
    'admin_create_maintenance_refund',
    format(
      'SELECT public.admin_create_maintenance_refund(gen_random_uuid(), %L::uuid, ''cash'', %L::date, ''Refund'', jsonb_build_array(jsonb_build_object(''billing_month'', %L, ''amount_paise'', 10000)), ''test refund'')',
      (SELECT id FROM public.flats ORDER BY sort_order LIMIT 1),
      public.today_ist(),
      public.current_ist_month()
    )
  )
) AS q(rpc_name, stmt);

-- Positive checks for admin on all 11 admin-only RPCs
SELECT pg_temp.assert_rpc_allowed(
  'admin', 'd1400006-0000-4000-8000-000000000006'::uuid,
  'SELECT public.admin_manage_user(''d1400003-0000-4000-8000-000000000003''::uuid, ''member'', NULL, ''D14 Member Renamed'', ''Admin user edit'')',
  'admin_manage_user'
);
SELECT pg_temp.assert_rpc_allowed(
  'admin', 'd1400006-0000-4000-8000-000000000006'::uuid,
  format('SELECT public.admin_update_flat(%L::uuid, ''{"is_vacant":false}''::jsonb, false, ''Admin flat edit'')', (SELECT id FROM public.flats ORDER BY sort_order LIMIT 1)),
  'admin_update_flat'
);
SELECT pg_temp.assert_rpc_allowed(
  'admin', 'd1400006-0000-4000-8000-000000000006'::uuid,
  'SELECT public.admin_manage_category(''{"action":"create","slug":"d14_custom","name":"D14 Custom","kind":"debit"}''::jsonb, ''Admin category create'')',
  'admin_manage_category'
);
SELECT pg_temp.assert_rpc_allowed(
  'admin', 'd1400006-0000-4000-8000-000000000006'::uuid,
  'SELECT public.admin_update_settings(''{"default_monthly_fee_paise":260000}''::jsonb, false, ''Admin settings edit'')',
  'admin_update_settings'
);
SELECT pg_temp.assert_rpc_allowed(
  'admin', 'd1400006-0000-4000-8000-000000000006'::uuid,
  'SELECT public.admin_update_release_config(2, ''1.0.1'', ''https://github.com/akkolluru/Building-Management/releases/download/v1.0.1/app.apk'', ''aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'', ''Release 1.0.1'', ''Admin release update'')',
  'admin_update_release_config'
);
SELECT pg_temp.assert_rpc_allowed(
  'admin', 'd1400006-0000-4000-8000-000000000006'::uuid,
  format('SELECT public.admin_update_monthly_due(%L::uuid, %L, 260000, false, false, ''Admin due edit'')', (SELECT id FROM public.flats ORDER BY sort_order LIMIT 1), public.current_ist_month()),
  'admin_update_monthly_due'
);
SELECT pg_temp.assert_rpc_allowed(
  'admin', 'd1400006-0000-4000-8000-000000000006'::uuid,
  'SELECT public.admin_dismiss_flag(''d1410001-0000-4000-8000-000000000001''::uuid, ''Reviewed OK'', 2)',
  'admin_dismiss_flag'
);
SELECT pg_temp.assert_rpc_allowed(
  'admin', 'd1400006-0000-4000-8000-000000000006'::uuid,
  format(
    'SELECT public.admin_edit_transaction(''d1410001-0000-4000-8000-000000000001''::uuid, ''{"description":"D14 edited by admin"}''::jsonb, jsonb_build_array(jsonb_build_object(''flat_id'', %L, ''billing_month'', %L, ''amount_paise'', 100000)), ''Admin edit tx'', 3)',
    (SELECT id FROM public.flats ORDER BY sort_order LIMIT 1),
    public.current_ist_month()
  ),
  'admin_edit_transaction'
);
SELECT pg_temp.assert_rpc_allowed(
  'admin', 'd1400006-0000-4000-8000-000000000006'::uuid,
  format(
    'SELECT public.admin_create_maintenance_refund(gen_random_uuid(), %L::uuid, ''cash'', %L::date, ''D14 refund'', jsonb_build_array(jsonb_build_object(''billing_month'', %L, ''amount_paise'', -10000)), ''Admin refund'')',
    (SELECT id FROM public.flats ORDER BY sort_order LIMIT 1),
    public.today_ist(),
    public.current_ist_month()
  ),
  'admin_create_maintenance_refund'
);
SELECT pg_temp.assert_rpc_allowed(
  'admin', 'd1400006-0000-4000-8000-000000000006'::uuid,
  'SELECT public.admin_restore_transaction(''d1410002-0000-4000-8000-000000000002''::uuid, ''Admin restore tx'', 1)',
  'admin_restore_transaction'
);
SELECT pg_temp.assert_rpc_allowed(
  'admin', 'd1400006-0000-4000-8000-000000000006'::uuid,
  'SELECT public.admin_soft_delete_transaction(''d1410002-0000-4000-8000-000000000002''::uuid, ''Admin re-delete tx'', 2)',
  'admin_soft_delete_transaction'
);

SELECT * FROM finish();
ROLLBACK;

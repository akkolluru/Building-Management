-- pgTAP test suite for Sprint 3 Ticket DATA-12:
-- Admin Settings, Flat & Monthly Due Governance RPCs:
--   1. public.admin_update_settings(JSONB, BOOLEAN, TEXT)
--   2. public.admin_update_flat(UUID, JSONB, BOOLEAN, TEXT)
--   3. public.admin_update_monthly_due(UUID, TEXT, BIGINT, BOOLEAN, BOOLEAN, TEXT)

BEGIN;

SET LOCAL client_min_messages = warning;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
RESET client_min_messages;
SET LOCAL search_path = public, extensions, pg_catalog;

SELECT no_plan();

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

-- Helper for relative IST months (offset in months from current_ist_month())
CREATE FUNCTION pg_temp.rel_month(p_offset INT)
RETURNS TEXT
LANGUAGE sql
STABLE
AS $$
  SELECT pg_catalog.to_char(
    (pg_catalog.to_date(public.current_ist_month() || '-01', 'YYYY-MM-DD') + (p_offset || ' months')::interval)::date,
    'YYYY-MM'
  );
$$;

-- ============================================================================
-- 1. Function Existence, SECURITY DEFINER, search_path & Grant Matrix
-- ============================================================================
SELECT has_function(
  'public', 'admin_update_settings', ARRAY['jsonb', 'boolean', 'text'],
  'admin_update_settings(jsonb, boolean, text) exists'
);
SELECT has_function(
  'public', 'admin_update_flat', ARRAY['uuid', 'jsonb', 'boolean', 'text'],
  'admin_update_flat(uuid, jsonb, boolean, text) exists'
);
SELECT has_function(
  'public', 'admin_update_monthly_due', ARRAY['uuid', 'text', 'bigint', 'boolean', 'boolean', 'text'],
  'admin_update_monthly_due(uuid, text, bigint, boolean, boolean, text) exists'
);

SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.admin_update_settings(jsonb, boolean, text)'::regprocedure),
  true, 'admin_update_settings is SECURITY DEFINER'
);
SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.admin_update_flat(uuid, jsonb, boolean, text)'::regprocedure),
  true, 'admin_update_flat is SECURITY DEFINER'
);
SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.admin_update_monthly_due(uuid, text, bigint, boolean, boolean, text)'::regprocedure),
  true, 'admin_update_monthly_due is SECURITY DEFINER'
);

SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=pg_catalog, public']
   FROM pg_proc WHERE oid = 'public.admin_update_settings(jsonb, boolean, text)'::regprocedure),
  'admin_update_settings pins search_path=pg_catalog, public'
);
SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=pg_catalog, public']
   FROM pg_proc WHERE oid = 'public.admin_update_flat(uuid, jsonb, boolean, text)'::regprocedure),
  'admin_update_flat pins search_path=pg_catalog, public'
);
SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=pg_catalog, public']
   FROM pg_proc WHERE oid = 'public.admin_update_monthly_due(uuid, text, bigint, boolean, boolean, text)'::regprocedure),
  'admin_update_monthly_due pins search_path=pg_catalog, public'
);

SELECT ok(NOT has_function_privilege('public', 'public.admin_update_settings(jsonb, boolean, text)', 'EXECUTE'), 'PUBLIC cannot execute admin_update_settings');
SELECT ok(NOT has_function_privilege('anon', 'public.admin_update_settings(jsonb, boolean, text)', 'EXECUTE'), 'anon cannot execute admin_update_settings');
SELECT ok(NOT has_function_privilege('service_role', 'public.admin_update_settings(jsonb, boolean, text)', 'EXECUTE'), 'service_role cannot execute admin_update_settings');
SELECT ok(has_function_privilege('authenticated', 'public.admin_update_settings(jsonb, boolean, text)', 'EXECUTE'), 'authenticated can execute admin_update_settings');

SELECT ok(NOT has_function_privilege('public', 'public.admin_update_flat(uuid, jsonb, boolean, text)', 'EXECUTE'), 'PUBLIC cannot execute admin_update_flat');
SELECT ok(NOT has_function_privilege('anon', 'public.admin_update_flat(uuid, jsonb, boolean, text)', 'EXECUTE'), 'anon cannot execute admin_update_flat');
SELECT ok(NOT has_function_privilege('service_role', 'public.admin_update_flat(uuid, jsonb, boolean, text)', 'EXECUTE'), 'service_role cannot execute admin_update_flat');
SELECT ok(has_function_privilege('authenticated', 'public.admin_update_flat(uuid, jsonb, boolean, text)', 'EXECUTE'), 'authenticated can execute admin_update_flat');

SELECT ok(NOT has_function_privilege('public', 'public.admin_update_monthly_due(uuid, text, bigint, boolean, boolean, text)', 'EXECUTE'), 'PUBLIC cannot execute admin_update_monthly_due');
SELECT ok(NOT has_function_privilege('anon', 'public.admin_update_monthly_due(uuid, text, bigint, boolean, boolean, text)', 'EXECUTE'), 'anon cannot execute admin_update_monthly_due');
SELECT ok(NOT has_function_privilege('service_role', 'public.admin_update_monthly_due(uuid, text, bigint, boolean, boolean, text)', 'EXECUTE'), 'service_role cannot execute admin_update_monthly_due');
SELECT ok(has_function_privilege('authenticated', 'public.admin_update_monthly_due(uuid, text, bigint, boolean, boolean, text)', 'EXECUTE'), 'authenticated can execute admin_update_monthly_due');

-- ============================================================================
-- 2. Fixture Setup (Admin, Pending, Member, Treasurer, Revoked)
-- ============================================================================
INSERT INTO auth.users (id, instance_id, aud, role, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'admin.local@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Admin User"}'::jsonb, now(), now()),
  ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'pending.d12@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Pending User"}'::jsonb, now(), now()),
  ('33333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'member.d12@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Member User"}'::jsonb, now(), now()),
  ('44444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'treasurer.d12@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Treasurer User"}'::jsonb, now(), now()),
  ('55555555-5555-5555-5555-555555555555', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'revoked.d12@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Revoked User"}'::jsonb, now(), now());

UPDATE public.users SET role = 'member' WHERE id = '33333333-3333-3333-3333-333333333333';
UPDATE public.users SET role = 'treasurer' WHERE id = '44444444-4444-4444-4444-444444444444';
UPDATE public.users SET role = 'revoked', revoked_at = now() - interval '1 day' WHERE id = '55555555-5555-5555-5555-555555555555';

-- Normalize clean starting state: billing_start_month = current_ist_month(), default_monthly_fee_paise = 250000
DELETE FROM public.maintenance_allocations;
DELETE FROM public.maintenance_monthly_dues;
DELETE FROM public.transactions;
DELETE FROM public.audit_logs;

UPDATE public.app_settings
SET
  opening_cash_paise = 100000,
  opening_bank_paise = 200000,
  opening_balance_date = (public.today_ist() - 60),
  default_monthly_fee_paise = 250000,
  billing_start_month = public.current_ist_month(),
  high_amount_warning_paise = 2500000
WHERE id = 1;

UPDATE public.flats SET fee_override_paise = NULL, is_vacant = false;

-- ============================================================================
-- 3. Auth / RBAC Enforcement (anon, pending, member, treasurer, revoked denied)
-- ============================================================================
SET LOCAL ROLE authenticated;

-- 3a. No JWT (NULL auth.uid())
SELECT pg_temp.set_auth_user(NULL);
SELECT throws_ok(
  $$ SELECT public.admin_update_settings('{"opening_cash_paise": 150000}'::jsonb, false, 'test') $$,
  '42501', NULL, 'NULL auth.uid() denied on admin_update_settings'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_flat((SELECT id FROM public.flats WHERE flat_number = '101'), '{"is_vacant": true}'::jsonb, false, 'test') $$,
  '42501', NULL, 'NULL auth.uid() denied on admin_update_flat'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_monthly_due((SELECT id FROM public.flats WHERE flat_number = '101'), public.current_ist_month(), 200000, false, false, 'test') $$,
  '42501', NULL, 'NULL auth.uid() denied on admin_update_monthly_due'
);

-- 3b. pending
SELECT pg_temp.set_auth_user('22222222-2222-2222-2222-222222222222');
SELECT throws_ok(
  $$ SELECT public.admin_update_settings('{"opening_cash_paise": 150000}'::jsonb, false, 'test') $$,
  '42501', NULL, 'pending denied on admin_update_settings'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_flat((SELECT id FROM public.flats WHERE flat_number = '101'), '{"is_vacant": true}'::jsonb, false, 'test') $$,
  '42501', NULL, 'pending denied on admin_update_flat'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_monthly_due((SELECT id FROM public.flats WHERE flat_number = '101'), public.current_ist_month(), 200000, false, false, 'test') $$,
  '42501', NULL, 'pending denied on admin_update_monthly_due'
);

-- 3c. member
SELECT pg_temp.set_auth_user('33333333-3333-3333-3333-333333333333');
SELECT throws_ok(
  $$ SELECT public.admin_update_settings('{"opening_cash_paise": 150000}'::jsonb, false, 'test') $$,
  '42501', NULL, 'member denied on admin_update_settings'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_flat((SELECT id FROM public.flats WHERE flat_number = '101'), '{"is_vacant": true}'::jsonb, false, 'test') $$,
  '42501', NULL, 'member denied on admin_update_flat'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_monthly_due((SELECT id FROM public.flats WHERE flat_number = '101'), public.current_ist_month(), 200000, false, false, 'test') $$,
  '42501', NULL, 'member denied on admin_update_monthly_due'
);

-- 3d. treasurer
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');
SELECT throws_ok(
  $$ SELECT public.admin_update_settings('{"opening_cash_paise": 150000}'::jsonb, false, 'test') $$,
  '42501', NULL, 'treasurer denied on admin_update_settings'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_flat((SELECT id FROM public.flats WHERE flat_number = '101'), '{"is_vacant": true}'::jsonb, false, 'test') $$,
  '42501', NULL, 'treasurer denied on admin_update_flat'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_monthly_due((SELECT id FROM public.flats WHERE flat_number = '101'), public.current_ist_month(), 200000, false, false, 'test') $$,
  '42501', NULL, 'treasurer denied on admin_update_monthly_due'
);

-- 3e. revoked
SELECT pg_temp.set_auth_user('55555555-5555-5555-5555-555555555555');
SELECT throws_ok(
  $$ SELECT public.admin_update_settings('{"opening_cash_paise": 150000}'::jsonb, false, 'test') $$,
  '42501', NULL, 'revoked denied on admin_update_settings'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_flat((SELECT id FROM public.flats WHERE flat_number = '101'), '{"is_vacant": true}'::jsonb, false, 'test') $$,
  '42501', NULL, 'revoked denied on admin_update_flat'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_monthly_due((SELECT id FROM public.flats WHERE flat_number = '101'), public.current_ist_month(), 200000, false, false, 'test') $$,
  '42501', NULL, 'revoked denied on admin_update_monthly_due'
);

-- ============================================================================
-- 4. Validation & Mandatory Reason Checks (as Admin)
-- ============================================================================
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');

SELECT throws_ok(
  $$ SELECT public.admin_update_settings('{"opening_cash_paise": 150000}'::jsonb, false, '   ') $$,
  '22023', NULL, 'admin_update_settings rejects blank reason'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_settings('{"unknown_key": 123}'::jsonb, false, 'valid reason') $$,
  '22023', NULL, 'admin_update_settings rejects unknown patch key'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_settings('{"default_monthly_fee_paise": -100}'::jsonb, false, 'valid reason') $$,
  '22023', NULL, 'admin_update_settings rejects negative default_monthly_fee_paise'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_settings('{"default_monthly_fee_paise": 1000000001}'::jsonb, false, 'valid reason') $$,
  '22023', NULL, 'admin_update_settings rejects default_monthly_fee_paise > MAX_AMOUNT_PAISE'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_settings('{"opening_balance_date": "2026-02-30"}'::jsonb, false, 'valid reason') $$,
  '22023', NULL, 'admin_update_settings rejects invalid calendar date'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_settings(jsonb_build_object('opening_balance_date', to_char(public.today_ist() + 1, 'YYYY-MM-DD')), false, 'future date') $$,
  '23514', NULL, 'admin_update_settings rejects opening_balance_date > today_ist()'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_settings('{"billing_start_month": "2026-13"}'::jsonb, false, 'bad month') $$,
  '22023', NULL, 'admin_update_settings rejects invalid billing_start_month'
);

SELECT throws_ok(
  $$ SELECT public.admin_update_flat((SELECT id FROM public.flats WHERE flat_number = '101'), '{"is_vacant": true}'::jsonb, false, '') $$,
  '22023', NULL, 'admin_update_flat rejects empty reason'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_flat((SELECT id FROM public.flats WHERE flat_number = '101'), '{"flat_number": "999"}'::jsonb, false, 'bad key') $$,
  '22023', NULL, 'admin_update_flat rejects unknown/disallowed flat_number key'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_flat((SELECT id FROM public.flats WHERE flat_number = '101'), '{"fee_override_paise": -1}'::jsonb, false, 'neg fee') $$,
  '22023', NULL, 'admin_update_flat rejects negative fee_override_paise'
);

SELECT throws_ok(
  $$ SELECT public.admin_update_monthly_due((SELECT id FROM public.flats WHERE flat_number = '101'), public.current_ist_month(), 200000, false, false, '  ') $$,
  '22023', NULL, 'admin_update_monthly_due rejects blank reason'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_monthly_due((SELECT id FROM public.flats WHERE flat_number = '101'), pg_temp.rel_month(-1), 200000, false, false, 'before start') $$,
  '22023', NULL, 'admin_update_monthly_due rejects billing_month < billing_start_month'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_monthly_due((SELECT id FROM public.flats WHERE flat_number = '101'), pg_temp.rel_month(13), 200000, false, false, 'beyond horizon') $$,
  '22023', NULL, 'admin_update_monthly_due rejects billing_month > current_ist_month + 12'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_monthly_due((SELECT id FROM public.flats WHERE flat_number = '101'), public.current_ist_month(), 200000, false, true, 'contradiction') $$,
  '22023', NULL, 'admin_update_monthly_due rejects p_is_exempt = true when p_due_paise > 0'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_monthly_due((SELECT id FROM public.flats WHERE flat_number = '101'), public.current_ist_month(), 0, false, false, 'contradiction') $$,
  '22023', NULL, 'admin_update_monthly_due rejects p_is_exempt = false when p_due_paise = 0'
);

-- ============================================================================
-- 5. Edge Case: billing_start_month = current_ist_month() on Default Fee Hike
-- ============================================================================
-- Right now billing_start_month = current_ist_month(), 0 rows in maintenance_monthly_dues.
-- Applying fee hike to current month passes cutoff = previous_ist_month (< billing_start_month).
-- Must NOT throw; must materialize current month at new fee (260000).
SELECT lives_ok(
  $$ SELECT public.admin_update_settings('{"default_monthly_fee_paise": 260000}'::jsonb, true, 'Launch month fee adjustment') $$,
  'admin_update_settings succeeds cleanly when billing_start_month = current_ist_month and p_apply_to_current_month = true'
);

SELECT is(
  (SELECT default_monthly_fee_paise FROM public.app_settings WHERE id = 1),
  260000::bigint,
  'app_settings.default_monthly_fee_paise updated to 260000'
);

SELECT is(
  (SELECT count(*)::int FROM public.maintenance_monthly_dues WHERE billing_month = public.current_ist_month() AND due_paise = 260000),
  20,
  'All 20 flats materialized for current_ist_month at new fee 260000'
);

SELECT is(
  (SELECT count(*)::int FROM public.audit_logs WHERE entity_type = 'app_settings' AND entity_id = '1' AND action = 'settings_update'),
  1,
  'audit_logs recorded settings_update'
);
SELECT is(
  (SELECT (before_json->>'default_monthly_fee_paise')::bigint FROM public.audit_logs WHERE action = 'settings_update' ORDER BY created_at DESC LIMIT 1),
  250000::bigint,
  'settings_update audit_logs before_json has old fee 250000'
);
SELECT is(
  (SELECT (after_json->>'default_monthly_fee_paise')::bigint FROM public.audit_logs WHERE action = 'settings_update' ORDER BY created_at DESC LIMIT 1),
  260000::bigint,
  'settings_update audit_logs after_json has new fee 260000'
);

-- ============================================================================
-- 6. Historical Backfill + Propagation Preserving Per-Flat & Manual Overrides
-- ============================================================================
RESET ROLE;
DELETE FROM public.maintenance_monthly_dues;
UPDATE public.app_settings
SET
  default_monthly_fee_paise = 250000,
  billing_start_month = pg_temp.rel_month(-2)
WHERE id = 1;
-- Give Flat 102 a per-flat override of 180000
UPDATE public.flats SET fee_override_paise = 180000 WHERE flat_number = '102';
SET LOCAL ROLE authenticated;
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');

-- Manually override Flat 103 for current month (M) and future month (M+1) to 100000
SELECT lives_ok(
  $$ SELECT public.admin_update_monthly_due(
    (SELECT id FROM public.flats WHERE flat_number = '103'),
    public.current_ist_month(),
    100000,
    false,
    false,
    'Committee discount for current month'
  ) $$,
  'Manual override on Flat 103 current month succeeds'
);
SELECT lives_ok(
  $$ SELECT public.admin_update_monthly_due(
    (SELECT id FROM public.flats WHERE flat_number = '103'),
    pg_temp.rel_month(1),
    100000,
    false,
    false,
    'Committee discount for next month'
  ) $$,
  'Manual override on Flat 103 next month (M+1) succeeds'
);

-- Verify single-flat future materialization: ONLY Flat 103 exists for M+1!
SELECT is(
  (SELECT count(*)::int FROM public.maintenance_monthly_dues WHERE billing_month = pg_temp.rel_month(1)),
  1,
  'Future month M+1 override materialized ONLY Flat 103 (other 19 flats remain unmaterialized)'
);

-- Also materialize Flat 101 and Flat 102 for M+1 (simulating prepaid future rows with override_reason IS NULL)
RESET ROLE;
SELECT app_internal.ensure_single_flat_due((SELECT id FROM public.flats WHERE flat_number = '101'), pg_temp.rel_month(1));
SELECT app_internal.ensure_single_flat_due((SELECT id FROM public.flats WHERE flat_number = '102'), pg_temp.rel_month(1));
-- Delete M-2 and M-1 rows to verify pre-edit contiguous backfill freezes them at historical 250000/180000!
DELETE FROM public.maintenance_monthly_dues WHERE billing_month IN (pg_temp.rel_month(-2), pg_temp.rel_month(-1));
SET LOCAL ROLE authenticated;
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');

-- 6a. Default fee hike to 280000 with p_apply_to_current_month = false
SELECT lives_ok(
  $$ SELECT public.admin_update_settings('{"default_monthly_fee_paise": 280000}'::jsonb, false, 'Next month fee hike') $$,
  'Default fee hike to 280000 (apply_to_current_month = false) succeeds'
);

-- M-2, M-1, and M (current) must all remain frozen at historical 250000 for Flat 101
SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '101') AND billing_month = pg_temp.rel_month(-2)),
  250000::bigint, 'Flat 101 M-2 backfilled and frozen at historical 250000'
);
SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '101') AND billing_month = pg_temp.rel_month(-1)),
  250000::bigint, 'Flat 101 M-1 backfilled and frozen at historical 250000'
);
SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '101') AND billing_month = public.current_ist_month()),
  250000::bigint, 'Flat 101 current month M stays frozen at 250000 when p_apply_to_current_month = false'
);
-- Materialized future row M+1 for Flat 101 must propagate to 280000
SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '101') AND billing_month = pg_temp.rel_month(1)),
  280000::bigint, 'Flat 101 materialized M+1 propagated to 280000'
);
-- Flat 102 (per-flat override 180000) must stay 180000 on M-2, M, and M+1
SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '102') AND billing_month = pg_temp.rel_month(1)),
  180000::bigint, 'Flat 102 materialized M+1 preserves per-flat fee_override_paise = 180000'
);
-- Flat 103 (manual override_reason IS NOT NULL) must stay 100000 on M and M+1
SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '103') AND billing_month = pg_temp.rel_month(1)),
  100000::bigint, 'Flat 103 materialized M+1 preserves manual override_reason due = 100000'
);

-- 6b. Default fee hike to 300000 with p_apply_to_current_month = true
SELECT lives_ok(
  $$ SELECT public.admin_update_settings('{"default_monthly_fee_paise": 300000}'::jsonb, true, 'Immediate fee hike to 3000') $$,
  'Default fee hike to 300000 (apply_to_current_month = true) succeeds'
);

SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '101') AND billing_month = pg_temp.rel_month(-1)),
  250000::bigint, 'Flat 101 prior month M-1 remains untouched at 250000'
);
SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '101') AND billing_month = public.current_ist_month()),
  300000::bigint, 'Flat 101 current month M updated to 300000 when p_apply_to_current_month = true'
);
SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '101') AND billing_month = pg_temp.rel_month(1)),
  300000::bigint, 'Flat 101 materialized M+1 updated to 300000'
);
SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '102') AND billing_month = public.current_ist_month()),
  180000::bigint, 'Flat 102 current month M still preserves per-flat override 180000'
);
SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '103') AND billing_month = public.current_ist_month()),
  100000::bigint, 'Flat 103 current month M still preserves manual override 100000'
);

-- ============================================================================
-- 7. admin_update_flat: Key-Presence Null Clearing, Backfill & Propagation
-- ============================================================================
-- 7a. Omitting fee_override_paise leaves Flat 102's 180000 untouched while updating resident_name & is_vacant
SELECT lives_ok(
  $$ SELECT public.admin_update_flat(
    (SELECT id FROM public.flats WHERE flat_number = '102'),
    '{"resident_name": "Updated Flat 102 Resident", "is_vacant": true}'::jsonb,
    true,
    'Tenant moved out'
  ) $$,
  'admin_update_flat omitting fee_override_paise succeeds'
);

SELECT is(
  (SELECT fee_override_paise FROM public.flats WHERE flat_number = '102'),
  180000::bigint, 'Omitting fee_override_paise keeps 180000 intact'
);
SELECT is(
  (SELECT resident_name_snapshot FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '102') AND billing_month = public.current_ist_month()),
  'Updated Flat 102 Resident', 'Current month M resident_name_snapshot refreshed'
);
SELECT is(
  (SELECT is_vacant FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '102') AND billing_month = pg_temp.rel_month(1)),
  true, 'Future month M+1 is_vacant refreshed'
);
SELECT is(
  (SELECT is_vacant FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '102') AND billing_month = pg_temp.rel_month(-1)),
  false, 'Prior month M-1 is_vacant remains frozen at historical false'
);

-- 7b. Explicit {"fee_override_paise": null} clears Flat 102 override back to NULL and reverts M & M+1 to building default (300000)
SELECT lives_ok(
  $$ SELECT public.admin_update_flat(
    (SELECT id FROM public.flats WHERE flat_number = '102'),
    '{"fee_override_paise": null}'::jsonb,
    true,
    'Revert Flat 102 to standard building fee'
  ) $$,
  'admin_update_flat with explicit {"fee_override_paise": null} succeeds'
);

SELECT is(
  (SELECT fee_override_paise FROM public.flats WHERE flat_number = '102'),
  NULL::bigint, 'flats.fee_override_paise cleared to NULL'
);
SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '102') AND billing_month = pg_temp.rel_month(-1)),
  180000::bigint, 'Flat 102 prior month M-1 stays frozen at historical 180000'
);
SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '102') AND billing_month = public.current_ist_month()),
  300000::bigint, 'Flat 102 current month M reverted to building default 300000'
);
SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '102') AND billing_month = pg_temp.rel_month(1)),
  300000::bigint, 'Flat 102 materialized M+1 reverted to building default 300000'
);

-- 7c. Updating Flat 103 resident_name refreshes snapshot on manual override row without touching due_paise
SELECT lives_ok(
  $$ SELECT public.admin_update_flat(
    (SELECT id FROM public.flats WHERE flat_number = '103'),
    '{"resident_name": "Flat 103 New Owner", "fee_override_paise": 220000}'::jsonb,
    true,
    'Ownership transfer on Flat 103'
  ) $$,
  'admin_update_flat on flat with manual monthly override succeeds'
);
SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '103') AND billing_month = public.current_ist_month()),
  100000::bigint, 'Flat 103 manual override due_paise (100000) preserved despite flat fee_override_paise change'
);
SELECT is(
  (SELECT resident_name_snapshot FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '103') AND billing_month = public.current_ist_month()),
  'Flat 103 New Owner', 'Flat 103 manual override row still refreshed resident_name_snapshot'
);

-- Verify flat_update audit log
SELECT is(
  (SELECT count(*)::int FROM public.audit_logs WHERE entity_type = 'flat' AND action = 'flat_update'),
  3, 'audit_logs recorded all 3 flat_update events'
);

-- ============================================================================
-- 8. Forward-Move Guards on opening_balance_date and billing_start_month
-- ============================================================================
RESET ROLE;
-- Insert an active transaction on (today_ist() - 30) and a soft-deleted one on (today_ist() - 50)
INSERT INTO public.transactions (
  id, client_request_id, type, payment_mode, amount_paise, category_id,
  description, transaction_date, created_by, updated_by
)
VALUES (
  'aaaaaaaa-0000-0000-0000-000000000001',
  'bbbbbbbb-0000-0000-0000-000000000001',
  'credit', 'cash', 250000,
  (SELECT id FROM public.categories WHERE slug = 'monthly_maintenance'),
  'Flat 101 payment for M-1',
  public.today_ist() - 30,
  '11111111-1111-1111-1111-111111111111',
  '11111111-1111-1111-1111-111111111111'
);

INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
VALUES (
  'aaaaaaaa-0000-0000-0000-000000000001',
  (SELECT id FROM public.flats WHERE flat_number = '101'),
  pg_temp.rel_month(-1),
  250000
);

INSERT INTO public.transactions (
  id, client_request_id, type, payment_mode, amount_paise, category_id,
  description, transaction_date, deleted_at, deleted_by, delete_reason, created_by, updated_by
)
VALUES (
  'aaaaaaaa-0000-0000-0000-000000000002',
  'bbbbbbbb-0000-0000-0000-000000000002',
  'debit', 'cash', 50000,
  (SELECT id FROM public.categories WHERE slug = 'water_tanker'),
  'Soft-deleted earlier tx',
  public.today_ist() - 50,
  now(), '11111111-1111-1111-1111-111111111111', 'Test soft delete',
  '11111111-1111-1111-1111-111111111111',
  '11111111-1111-1111-1111-111111111111'
);

-- Also add a manual due override on M-2 (Flat 104) with zero allocations
SET LOCAL ROLE authenticated;
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');

SELECT lives_ok(
  $$ SELECT public.admin_update_monthly_due(
    (SELECT id FROM public.flats WHERE flat_number = '104'),
    pg_temp.rel_month(-2),
    0,
    true,
    true,
    'Flat 104 exempt for M-2'
  ) $$,
  'admin_update_monthly_due ₹0 exemption succeeds when net_active_allocated = 0'
);

SELECT is(
  (SELECT is_exempt FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '104') AND billing_month = pg_temp.rel_month(-2)),
  true, '₹0 exemption sets is_exempt = true'
);

-- Guard 1: Moving opening_balance_date past earliest ACTIVE tx (today - 30) is rejected
SELECT throws_ok(
  $$ SELECT public.admin_update_settings(
    jsonb_build_object('opening_balance_date', to_char(public.today_ist() - 29, 'YYYY-MM-DD')),
    false, 'Move past active tx'
  ) $$,
  'P0001', NULL, 'Cannot move opening_balance_date past earliest active transaction_date'
);

-- Guard 1b: Moving opening_balance_date past soft-deleted tx (today - 50) up to active tx (today - 30) SUCCEEDS
SELECT lives_ok(
  $$ SELECT public.admin_update_settings(
    jsonb_build_object('opening_balance_date', to_char(public.today_ist() - 30, 'YYYY-MM-DD')),
    false, 'Align opening_balance_date to earliest active tx'
  ) $$,
  'Soft-deleted transactions do not block moving opening_balance_date up to earliest active tx'
);

-- Guard 2: Moving billing_start_month past earliest manual due override (M-2) is rejected
SELECT throws_ok(
  $$ SELECT public.admin_update_settings(
    jsonb_build_object('billing_start_month', pg_temp.rel_month(-1)),
    false, 'Move past manual due override'
  ) $$,
  'P0001', NULL, 'Cannot move billing_start_month past earliest manual due override (M-2)'
);

-- Clear M-2 manual override so M-1 active allocation becomes the earliest blocker
RESET ROLE;
UPDATE public.maintenance_monthly_dues
SET override_reason = NULL
WHERE billing_month = pg_temp.rel_month(-2);
SET LOCAL ROLE authenticated;
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');

-- Moving billing_start_month to M-1 now succeeds (only auto-snapshots existed in M-2)
SELECT lives_ok(
  $$ SELECT public.admin_update_settings(
    jsonb_build_object('billing_start_month', pg_temp.rel_month(-1)),
    false, 'Move start to M-1'
  ) $$,
  'Moving billing_start_month past auto-only M-2 to M-1 succeeds'
);

-- Moving billing_start_month past earliest active allocation (M-1 -> M) is rejected
SELECT throws_ok(
  $$ SELECT public.admin_update_settings(
    jsonb_build_object('billing_start_month', public.current_ist_month()),
    false, 'Move past active allocation'
  ) $$,
  'P0001', NULL, 'Cannot move billing_start_month past earliest active maintenance allocation (M-1)'
);

-- ============================================================================
-- 9. Atomic Rollback When Fee Drop Goes Below net_active_allocated
-- ============================================================================
RESET ROLE;
-- Record a 200000 active allocation on Flat 101 for current month M (current due is 300000)
INSERT INTO public.transactions (
  id, client_request_id, type, payment_mode, amount_paise, category_id,
  description, transaction_date, created_by, updated_by
)
VALUES (
  'aaaaaaaa-0000-0000-0000-000000000003',
  'bbbbbbbb-0000-0000-0000-000000000003',
  'credit', 'upi_bank', 200000,
  (SELECT id FROM public.categories WHERE slug = 'monthly_maintenance'),
  'Flat 101 partial payment for current month',
  public.today_ist(),
  '11111111-1111-1111-1111-111111111111',
  '11111111-1111-1111-1111-111111111111'
);
INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
VALUES (
  'aaaaaaaa-0000-0000-0000-000000000003',
  (SELECT id FROM public.flats WHERE flat_number = '101'),
  public.current_ist_month(),
  200000
);
SET LOCAL ROLE authenticated;
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');

-- 9a. admin_update_monthly_due rejecting drop below 200000 (including ₹0 exemption)
SELECT throws_ok(
  $$ SELECT public.admin_update_monthly_due(
    (SELECT id FROM public.flats WHERE flat_number = '101'),
    public.current_ist_month(),
    0,
    false,
    true,
    'Try illegal exemption on paid flat'
  ) $$,
  '23514', NULL, 'admin_update_monthly_due rejects ₹0 exemption when net_active_allocated > 0'
);

SELECT throws_ok(
  $$ SELECT public.admin_update_monthly_due(
    (SELECT id FROM public.flats WHERE flat_number = '101'),
    public.current_ist_month(),
    199999,
    false,
    false,
    'Try drop below allocated'
  ) $$,
  '23514', NULL, 'admin_update_monthly_due rejects due_paise < net_active_allocated'
);

-- 9b. admin_update_settings atomic rollback when default fee drop goes below 200000
SELECT throws_ok(
  $$ SELECT public.admin_update_settings('{"default_monthly_fee_paise": 150000}'::jsonb, true, 'Illegal default fee drop') $$,
  '23514', NULL, 'admin_update_settings rejects default fee drop below net_active_allocated'
);
SELECT is(
  (SELECT default_monthly_fee_paise FROM public.app_settings WHERE id = 1),
  300000::bigint, 'app_settings rolled back cleanly to 300000'
);
SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '102') AND billing_month = public.current_ist_month()),
  300000::bigint, 'Other flats monthly dues also rolled back cleanly to 300000'
);

-- 9c. admin_update_flat atomic rollback when fee_override_paise drop goes below 200000
SELECT throws_ok(
  $$ SELECT public.admin_update_flat(
    (SELECT id FROM public.flats WHERE flat_number = '101'),
    '{"fee_override_paise": 150000}'::jsonb,
    true,
    'Illegal flat fee drop'
  ) $$,
  '23514', NULL, 'admin_update_flat rejects fee_override_paise drop below net_active_allocated'
);
SELECT is(
  (SELECT fee_override_paise FROM public.flats WHERE flat_number = '101'),
  NULL::bigint, 'flats.fee_override_paise rolled back cleanly to NULL'
);
SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '101') AND billing_month = public.current_ist_month()),
  300000::bigint, 'Flat 101 current month due rolled back cleanly to 300000'
);

-- 9d. Exact equality (new_due = net_active_allocated = 200000) SUCCEEDS!
SELECT lives_ok(
  $$ SELECT public.admin_update_monthly_due(
    (SELECT id FROM public.flats WHERE flat_number = '101'),
    public.current_ist_month(),
    200000,
    NULL,
    NULL,
    'Set exact due matching allocated amount'
  ) $$,
  'admin_update_monthly_due succeeds when p_due_paise = net_active_allocated (and NULL p_is_vacant/p_is_exempt defaults safely)'
);
SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '101') AND billing_month = public.current_ist_month()),
  200000::bigint, 'Flat 101 current month due updated to exact 200000'
);
SELECT is(
  (SELECT override_reason FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '101') AND billing_month = public.current_ist_month()),
  'Set exact due matching allocated amount', 'override_reason persisted on maintenance_monthly_dues'
);
SELECT is(
  (SELECT count(*)::int FROM public.audit_logs WHERE entity_type = 'monthly_due' AND action = 'monthly_due_override'),
  4, 'audit_logs recorded all 4 successful monthly_due_override events'
);

SELECT * FROM finish();
ROLLBACK;

-- pgTAP test suite for Sprint 5 Ticket DATA-13b:
-- Admin Correction, Soft-Delete, Restore & Maintenance Refund RPCs:
--   1. public.admin_edit_transaction(UUID, JSONB, JSONB, TEXT, INT)
--   2. public.admin_soft_delete_transaction(UUID, TEXT, INT)
--   3. public.admin_restore_transaction(UUID, TEXT, INT)
--   4. public.admin_create_maintenance_refund(UUID, UUID, TEXT, DATE, TEXT, JSONB, TEXT)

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

-- Helper for relative IST months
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
  'public', 'admin_edit_transaction', ARRAY['uuid', 'jsonb', 'jsonb', 'text', 'integer'],
  'admin_edit_transaction(uuid, jsonb, jsonb, text, int) exists'
);
SELECT has_function(
  'public', 'admin_soft_delete_transaction', ARRAY['uuid', 'text', 'integer'],
  'admin_soft_delete_transaction(uuid, text, int) exists'
);
SELECT has_function(
  'public', 'admin_restore_transaction', ARRAY['uuid', 'text', 'integer'],
  'admin_restore_transaction(uuid, text, int) exists'
);
SELECT has_function(
  'public', 'admin_create_maintenance_refund', ARRAY['uuid', 'uuid', 'text', 'date', 'text', 'jsonb', 'text'],
  'admin_create_maintenance_refund(uuid, uuid, text, date, text, jsonb, text) exists'
);

SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.admin_edit_transaction(uuid, jsonb, jsonb, text, integer)'::regprocedure),
  true, 'admin_edit_transaction is SECURITY DEFINER'
);
SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.admin_soft_delete_transaction(uuid, text, integer)'::regprocedure),
  true, 'admin_soft_delete_transaction is SECURITY DEFINER'
);
SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.admin_restore_transaction(uuid, text, integer)'::regprocedure),
  true, 'admin_restore_transaction is SECURITY DEFINER'
);
SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.admin_create_maintenance_refund(uuid, uuid, text, date, text, jsonb, text)'::regprocedure),
  true, 'admin_create_maintenance_refund is SECURITY DEFINER'
);

SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=pg_catalog, public']
   FROM pg_proc WHERE oid = 'public.admin_edit_transaction(uuid, jsonb, jsonb, text, integer)'::regprocedure),
  'admin_edit_transaction pins search_path=pg_catalog, public'
);
SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=pg_catalog, public']
   FROM pg_proc WHERE oid = 'public.admin_soft_delete_transaction(uuid, text, integer)'::regprocedure),
  'admin_soft_delete_transaction pins search_path=pg_catalog, public'
);
SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=pg_catalog, public']
   FROM pg_proc WHERE oid = 'public.admin_restore_transaction(uuid, text, integer)'::regprocedure),
  'admin_restore_transaction pins search_path=pg_catalog, public'
);
SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=pg_catalog, public']
   FROM pg_proc WHERE oid = 'public.admin_create_maintenance_refund(uuid, uuid, text, date, text, jsonb, text)'::regprocedure),
  'admin_create_maintenance_refund pins search_path=pg_catalog, public'
);

-- Grant matrix for all 4 RPCs
SELECT ok(NOT has_function_privilege('public', 'public.admin_edit_transaction(uuid, jsonb, jsonb, text, integer)', 'EXECUTE'), 'PUBLIC cannot execute admin_edit_transaction');
SELECT ok(NOT has_function_privilege('anon', 'public.admin_edit_transaction(uuid, jsonb, jsonb, text, integer)', 'EXECUTE'), 'anon cannot execute admin_edit_transaction');
SELECT ok(NOT has_function_privilege('service_role', 'public.admin_edit_transaction(uuid, jsonb, jsonb, text, integer)', 'EXECUTE'), 'service_role cannot execute admin_edit_transaction');
SELECT ok(has_function_privilege('authenticated', 'public.admin_edit_transaction(uuid, jsonb, jsonb, text, integer)', 'EXECUTE'), 'authenticated can execute admin_edit_transaction');

SELECT ok(NOT has_function_privilege('public', 'public.admin_soft_delete_transaction(uuid, text, integer)', 'EXECUTE'), 'PUBLIC cannot execute admin_soft_delete_transaction');
SELECT ok(NOT has_function_privilege('anon', 'public.admin_soft_delete_transaction(uuid, text, integer)', 'EXECUTE'), 'anon cannot execute admin_soft_delete_transaction');
SELECT ok(NOT has_function_privilege('service_role', 'public.admin_soft_delete_transaction(uuid, text, integer)', 'EXECUTE'), 'service_role cannot execute admin_soft_delete_transaction');
SELECT ok(has_function_privilege('authenticated', 'public.admin_soft_delete_transaction(uuid, text, integer)', 'EXECUTE'), 'authenticated can execute admin_soft_delete_transaction');

SELECT ok(NOT has_function_privilege('public', 'public.admin_restore_transaction(uuid, text, integer)', 'EXECUTE'), 'PUBLIC cannot execute admin_restore_transaction');
SELECT ok(NOT has_function_privilege('anon', 'public.admin_restore_transaction(uuid, text, integer)', 'EXECUTE'), 'anon cannot execute admin_restore_transaction');
SELECT ok(NOT has_function_privilege('service_role', 'public.admin_restore_transaction(uuid, text, integer)', 'EXECUTE'), 'service_role cannot execute admin_restore_transaction');
SELECT ok(has_function_privilege('authenticated', 'public.admin_restore_transaction(uuid, text, integer)', 'EXECUTE'), 'authenticated can execute admin_restore_transaction');

SELECT ok(NOT has_function_privilege('public', 'public.admin_create_maintenance_refund(uuid, uuid, text, date, text, jsonb, text)', 'EXECUTE'), 'PUBLIC cannot execute admin_create_maintenance_refund');
SELECT ok(NOT has_function_privilege('anon', 'public.admin_create_maintenance_refund(uuid, uuid, text, date, text, jsonb, text)', 'EXECUTE'), 'anon cannot execute admin_create_maintenance_refund');
SELECT ok(NOT has_function_privilege('service_role', 'public.admin_create_maintenance_refund(uuid, uuid, text, date, text, jsonb, text)', 'EXECUTE'), 'service_role cannot execute admin_create_maintenance_refund');
SELECT ok(has_function_privilege('authenticated', 'public.admin_create_maintenance_refund(uuid, uuid, text, date, text, jsonb, text)', 'EXECUTE'), 'authenticated can execute admin_create_maintenance_refund');

-- ============================================================================
-- 2. Fixture Setup
-- ============================================================================
INSERT INTO auth.users (id, instance_id, aud, role, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'admin.local@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Admin User"}'::jsonb, now(), now()),
  ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'pending.d13b@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Pending User"}'::jsonb, now(), now()),
  ('33333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'member.d13b@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Member User"}'::jsonb, now(), now()),
  ('44444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'treasurer.d13b@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Treasurer User"}'::jsonb, now(), now()),
  ('55555555-5555-5555-5555-555555555555', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'revoked.d13b@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Revoked User"}'::jsonb, now(), now());

UPDATE public.users SET role = 'member' WHERE id = '33333333-3333-3333-3333-333333333333';
UPDATE public.users SET role = 'treasurer' WHERE id = '44444444-4444-4444-4444-444444444444';
UPDATE public.users SET role = 'revoked', revoked_at = now() - interval '1 day' WHERE id = '55555555-5555-5555-5555-555555555555';

-- Clean tables for deterministic assertions
DELETE FROM public.maintenance_allocations;
DELETE FROM public.maintenance_monthly_dues;
DELETE FROM public.transactions;
DELETE FROM public.ai_parse_logs;
DELETE FROM public.audit_logs;

-- Configure app_settings: opening_balance_date = 90 days ago, billing_start_month = rel_month(-2)
UPDATE public.app_settings
SET
  opening_cash_paise = 500000,
  opening_bank_paise = 1000000,
  opening_balance_date = (public.today_ist() - 90),
  default_monthly_fee_paise = 250000,
  billing_start_month = pg_temp.rel_month(-2),
  high_amount_warning_paise = 2500000
WHERE id = 1;

UPDATE public.flats SET fee_override_paise = NULL, is_vacant = false;

-- Seed two custom debit categories: one active (to be retired after tx creation), one already inactive
INSERT INTO public.categories (id, slug, name, kind, is_system, is_active, sort_order)
VALUES
  ('99999999-9999-9999-9999-999999999901', 'to_be_retired_expense', 'To Be Retired Expense', 'debit', false, true, 98),
  ('99999999-9999-9999-9999-999999999902', 'already_inactive_expense', 'Already Inactive Expense', 'debit', false, false, 99);

-- ============================================================================
-- 3. Role Enforcement: anon, NULL UID, pending, member, treasurer, revoked -> 42501
-- ============================================================================
RESET ROLE;
SET LOCAL ROLE anon;
SELECT throws_ok(
  $$ SELECT public.admin_edit_transaction(gen_random_uuid(), '{}'::jsonb, '[]'::jsonb, 'test', 1) $$,
  '42501', NULL, 'anon denied on admin_edit_transaction'
);
SELECT throws_ok(
  $$ SELECT public.admin_soft_delete_transaction(gen_random_uuid(), 'test', 1) $$,
  '42501', NULL, 'anon denied on admin_soft_delete_transaction'
);
SELECT throws_ok(
  $$ SELECT public.admin_restore_transaction(gen_random_uuid(), 'test', 1) $$,
  '42501', NULL, 'anon denied on admin_restore_transaction'
);
SELECT throws_ok(
  $$ SELECT public.admin_create_maintenance_refund(gen_random_uuid(), gen_random_uuid(), 'cash', public.today_ist(), 'desc', '[]'::jsonb, 'reason') $$,
  '42501', NULL, 'anon denied on admin_create_maintenance_refund'
);

RESET ROLE;
SET LOCAL ROLE authenticated;

-- NULL auth.uid()
SELECT pg_temp.set_auth_user(NULL);
SELECT throws_ok($$ SELECT public.admin_edit_transaction(gen_random_uuid(), '{}'::jsonb, '[]'::jsonb, 'test', 1) $$, '42501', NULL, 'NULL uid denied on admin_edit_transaction');
SELECT throws_ok($$ SELECT public.admin_soft_delete_transaction(gen_random_uuid(), 'test', 1) $$, '42501', NULL, 'NULL uid denied on admin_soft_delete_transaction');
SELECT throws_ok($$ SELECT public.admin_restore_transaction(gen_random_uuid(), 'test', 1) $$, '42501', NULL, 'NULL uid denied on admin_restore_transaction');
SELECT throws_ok($$ SELECT public.admin_create_maintenance_refund(gen_random_uuid(), gen_random_uuid(), 'cash', public.today_ist(), 'desc', '[]'::jsonb, 'reason') $$, '42501', NULL, 'NULL uid denied on admin_create_maintenance_refund');

-- pending
SELECT pg_temp.set_auth_user('22222222-2222-2222-2222-222222222222');
SELECT throws_ok($$ SELECT public.admin_edit_transaction(gen_random_uuid(), '{}'::jsonb, '[]'::jsonb, 'test', 1) $$, '42501', NULL, 'pending denied on admin_edit_transaction');
SELECT throws_ok($$ SELECT public.admin_soft_delete_transaction(gen_random_uuid(), 'test', 1) $$, '42501', NULL, 'pending denied on admin_soft_delete_transaction');
SELECT throws_ok($$ SELECT public.admin_restore_transaction(gen_random_uuid(), 'test', 1) $$, '42501', NULL, 'pending denied on admin_restore_transaction');
SELECT throws_ok($$ SELECT public.admin_create_maintenance_refund(gen_random_uuid(), gen_random_uuid(), 'cash', public.today_ist(), 'desc', '[]'::jsonb, 'reason') $$, '42501', NULL, 'pending denied on admin_create_maintenance_refund');

-- member
SELECT pg_temp.set_auth_user('33333333-3333-3333-3333-333333333333');
SELECT throws_ok($$ SELECT public.admin_edit_transaction(gen_random_uuid(), '{}'::jsonb, '[]'::jsonb, 'test', 1) $$, '42501', NULL, 'member denied on admin_edit_transaction');
SELECT throws_ok($$ SELECT public.admin_soft_delete_transaction(gen_random_uuid(), 'test', 1) $$, '42501', NULL, 'member denied on admin_soft_delete_transaction');
SELECT throws_ok($$ SELECT public.admin_restore_transaction(gen_random_uuid(), 'test', 1) $$, '42501', NULL, 'member denied on admin_restore_transaction');
SELECT throws_ok($$ SELECT public.admin_create_maintenance_refund(gen_random_uuid(), gen_random_uuid(), 'cash', public.today_ist(), 'desc', '[]'::jsonb, 'reason') $$, '42501', NULL, 'member denied on admin_create_maintenance_refund');

-- treasurer
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');
SELECT throws_ok($$ SELECT public.admin_edit_transaction(gen_random_uuid(), '{}'::jsonb, '[]'::jsonb, 'test', 1) $$, '42501', NULL, 'treasurer denied on admin_edit_transaction');
SELECT throws_ok($$ SELECT public.admin_soft_delete_transaction(gen_random_uuid(), 'test', 1) $$, '42501', NULL, 'treasurer denied on admin_soft_delete_transaction');
SELECT throws_ok($$ SELECT public.admin_restore_transaction(gen_random_uuid(), 'test', 1) $$, '42501', NULL, 'treasurer denied on admin_restore_transaction');
SELECT throws_ok($$ SELECT public.admin_create_maintenance_refund(gen_random_uuid(), gen_random_uuid(), 'cash', public.today_ist(), 'desc', '[]'::jsonb, 'reason') $$, '42501', NULL, 'treasurer denied on admin_create_maintenance_refund');

-- revoked
SELECT pg_temp.set_auth_user('55555555-5555-5555-5555-555555555555');
SELECT throws_ok($$ SELECT public.admin_edit_transaction(gen_random_uuid(), '{}'::jsonb, '[]'::jsonb, 'test', 1) $$, '42501', NULL, 'revoked denied on admin_edit_transaction');
SELECT throws_ok($$ SELECT public.admin_soft_delete_transaction(gen_random_uuid(), 'test', 1) $$, '42501', NULL, 'revoked denied on admin_soft_delete_transaction');
SELECT throws_ok($$ SELECT public.admin_restore_transaction(gen_random_uuid(), 'test', 1) $$, '42501', NULL, 'revoked denied on admin_restore_transaction');
SELECT throws_ok($$ SELECT public.admin_create_maintenance_refund(gen_random_uuid(), gen_random_uuid(), 'cash', public.today_ist(), 'desc', '[]'::jsonb, 'reason') $$, '42501', NULL, 'revoked denied on admin_create_maintenance_refund');

-- ============================================================================
-- 4. admin_edit_transaction: State Guards, Retired Category, Flags & Allocations
-- ============================================================================
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');

-- Create a debit tx using 'to_be_retired_expense' then flag it and retire the category
SELECT lives_ok(
  $$ SELECT public.create_transaction(
       '13b00000-0000-0000-0000-000000000001',
       jsonb_build_object(
         'type', 'debit',
         'payment_mode', 'cash',
         'amount_paise', 80000,
         'category_id', '99999999-9999-9999-9999-999999999901',
         'description', 'Original debit with soon-to-be-retired category',
         'transaction_date', public.today_ist()::text
       )
     ) $$,
  'Fixture: create debit tx with to_be_retired_expense'
);

SELECT lives_ok(
  $$ SELECT public.flag_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000001'),
       'Amount should be 900 INR',
       1
     ) $$,
  'Fixture: flag debit tx (version becomes 2)'
);

-- Retire category 'to_be_retired_expense'
RESET ROLE;
UPDATE public.categories SET is_active = false WHERE id = '99999999-9999-9999-9999-999999999901';
SET LOCAL ROLE authenticated;
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');

-- 4a. Reject empty reason, non-existent tx, version mismatch, unknown key
SELECT throws_ok(
  $$ SELECT public.admin_edit_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000001'),
       jsonb_build_object('amount_paise', 90000),
       NULL,
       '   ',
       2
     ) $$,
  '22023', NULL, 'admin_edit_transaction rejects whitespace-only reason'
);

SELECT throws_ok(
  $$ SELECT public.admin_edit_transaction('deadbeef-dead-beef-dead-beef00000001', '{}'::jsonb, NULL, 'Missing tx', 1) $$,
  'P0002', NULL, 'admin_edit_transaction raises P0002 for non-existent tx'
);

SELECT throws_ok(
  $$ SELECT public.admin_edit_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000001'),
       jsonb_build_object('amount_paise', 90000),
       NULL,
       'Stale version',
       1
     ) $$,
  '40001', NULL, 'admin_edit_transaction rejects version mismatch with 40001'
);

-- 4b. Reject converting into maintenance_refund (22023)
SELECT throws_ok(
  $$ SELECT public.admin_edit_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000001'),
       jsonb_build_object('category_id', (SELECT id FROM public.categories WHERE slug = 'maintenance_refund')),
       NULL,
       'Try converting to refund',
       2
     ) $$,
  '22023', NULL, 'admin_edit_transaction rejects assigning maintenance_refund category'
);

-- 4c. Reject newly assigning a different inactive category (22023)
SELECT throws_ok(
  $$ SELECT public.admin_edit_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000001'),
       jsonb_build_object('category_id', '99999999-9999-9999-9999-999999999902'),
       NULL,
       'Try assigning another inactive category',
       2
     ) $$,
  '22023', NULL, 'admin_edit_transaction rejects newly assigning an inactive category'
);

-- 4d. Permit retaining unchanged retired category while updating amount & clearing flag!
DO $$
DECLARE
  v_tx_id UUID := (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000001');
  v_res JSONB;
  v_audit public.audit_logs;
BEGIN
  v_res := public.admin_edit_transaction(
    v_tx_id,
    jsonb_build_object('amount_paise', 90000, 'description', 'Corrected amount retaining retired category'),
    NULL,
    'Corrected to match bill',
    2
  );

  IF (v_res->'transaction'->>'amount_paise')::bigint <> 90000 THEN
    RAISE EXCEPTION 'Expected updated amount_paise=90000, got %', v_res->'transaction'->>'amount_paise';
  END IF;
  IF (v_res->'transaction'->>'category_id')::uuid <> '99999999-9999-9999-9999-999999999901'::uuid THEN
    RAISE EXCEPTION 'Expected retired category retained';
  END IF;
  IF (v_res->'transaction'->>'is_flagged')::boolean IS NOT FALSE
     OR jsonb_typeof(v_res->'transaction'->'flag_note') <> 'null'
     OR jsonb_typeof(v_res->'transaction'->'flagged_by') <> 'null'
     OR jsonb_typeof(v_res->'transaction'->'flagged_at') <> 'null' THEN
    RAISE EXCEPTION 'Expected all 4 flag columns cleared on edit';
  END IF;
  IF (v_res->'transaction'->>'version')::int <> 3 THEN
    RAISE EXCEPTION 'Expected version=3, got %', v_res->'transaction'->>'version';
  END IF;

  SELECT * INTO v_audit
  FROM public.audit_logs
  WHERE entity_type = 'transaction' AND entity_id = v_tx_id::text AND action = 'edit'
  ORDER BY created_at DESC LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expected edit audit_logs row';
  END IF;
  IF NOT (v_audit.before_json ? 'allocations') OR NOT (v_audit.after_json ? 'allocations') THEN
    RAISE EXCEPTION 'Expected nested allocations key in before_json and after_json';
  END IF;
  IF (v_audit.before_json->>'is_flagged')::boolean IS NOT TRUE OR (v_audit.after_json->>'is_flagged')::boolean IS NOT FALSE THEN
    RAISE EXCEPTION 'Expected before_json.is_flagged=true and after_json.is_flagged=false';
  END IF;
END;
$$;
SELECT pass('admin_edit_transaction retains unchanged retired category, clears all 4 flag columns, bumps version, and writes nested audit_logs');

-- 4e. Maintenance allocation edit: shift across flats & months including single-flat advance materialization
SELECT lives_ok(
  $$ SELECT public.create_transaction(
       '13b00000-0000-0000-0000-000000000002',
       jsonb_build_object(
         'type', 'credit',
         'payment_mode', 'upi_bank',
         'amount_paise', 250000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'monthly_maintenance'),
         'description', 'Flat 101 current month payment',
         'transaction_date', public.today_ist()::text
       ),
       jsonb_build_array(
         jsonb_build_object(
           'flat_id', (SELECT id FROM public.flats WHERE flat_number = '101'),
           'billing_month', public.current_ist_month(),
           'amount_paise', 250000
         )
       )
     ) $$,
  'Fixture: create maintenance credit for Flat 101 current month'
);

-- Verify future month rel_month(3) has 0 materialized rows right now
SELECT is(
  (SELECT count(*)::int FROM public.maintenance_monthly_dues WHERE billing_month = pg_temp.rel_month(3)),
  0, 'Future month rel_month(3) starts unmaterialized'
);

-- Shift the maintenance credit from Flat 101 (current month) to Flat 102 (current month 100000 + future month rel_month(3) 150000)
DO $$
DECLARE
  v_tx_id UUID := (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000002');
  v_flat102 UUID := (SELECT id FROM public.flats WHERE flat_number = '102');
  v_res JSONB;
  v_audit public.audit_logs;
BEGIN
  v_res := public.admin_edit_transaction(
    v_tx_id,
    jsonb_build_object('description', 'Reallocated to Flat 102 split'),
    jsonb_build_array(
      jsonb_build_object('flat_id', v_flat102, 'billing_month', public.current_ist_month(), 'amount_paise', 100000),
      jsonb_build_object('flat_id', v_flat102, 'billing_month', pg_temp.rel_month(3), 'amount_paise', 150000)
    ),
    'Payment was actually from Flat 102',
    1
  );

  IF jsonb_array_length(v_res->'allocations') <> 2 THEN
    RAISE EXCEPTION 'Expected 2 new allocations, got %', v_res->'allocations';
  END IF;

  SELECT * INTO v_audit
  FROM public.audit_logs
  WHERE entity_type = 'transaction' AND entity_id = v_tx_id::text AND action = 'edit'
  ORDER BY created_at DESC LIMIT 1;

  IF jsonb_array_length(v_audit.before_json->'allocations') <> 1
     OR jsonb_array_length(v_audit.after_json->'allocations') <> 2 THEN
    RAISE EXCEPTION 'Expected audit_logs before_json(1 alloc) and after_json(2 allocs)';
  END IF;
END;
$$;
SELECT pass('admin_edit_transaction shifts allocations across flats/months and records before/after allocations in audit_logs');

SELECT is(
  (SELECT count(*)::int FROM public.maintenance_monthly_dues WHERE billing_month = pg_temp.rel_month(3)),
  1, 'Single-flat advance materialization on edit created exactly 1 row for Flat 102 in rel_month(3)'
);

-- Overflow check on edit: Flat 102 current month has 100000 allocated (due 250000).
-- Creating another credit for Flat 102 current month of 150000 fills it to 250000.
-- Then trying to edit tx ...0002 to allocate 150000 to current month (total 300000 > 250000) must fail with 23514!
SELECT lives_ok(
  $$ SELECT public.create_transaction(
       '13b00000-0000-0000-0000-000000000003',
       jsonb_build_object(
         'type', 'credit',
         'payment_mode', 'cash',
         'amount_paise', 150000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'monthly_maintenance'),
         'description', 'Flat 102 remaining balance',
         'transaction_date', public.today_ist()::text
       ),
       jsonb_build_array(
         jsonb_build_object(
           'flat_id', (SELECT id FROM public.flats WHERE flat_number = '102'),
           'billing_month', public.current_ist_month(),
           'amount_paise', 150000
         )
       )
     ) $$,
  'Fixture: fill Flat 102 current month to full 250000'
);

SELECT throws_ok(
  $$ SELECT public.admin_edit_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000002'),
       jsonb_build_object('amount_paise', 250000),
       jsonb_build_array(
         jsonb_build_object('flat_id', (SELECT id FROM public.flats WHERE flat_number = '102'), 'billing_month', public.current_ist_month(), 'amount_paise', 150000),
         jsonb_build_object('flat_id', (SELECT id FROM public.flats WHERE flat_number = '102'), 'billing_month', pg_temp.rel_month(3), 'amount_paise', 100000)
       ),
       'Attempt overflow edit',
       2
     ) $$,
  '23514', NULL, 'admin_edit_transaction rejects edit causing bilateral overflow (> due_paise)'
);

-- ============================================================================
-- 5. admin_create_maintenance_refund: Idempotency, Validation, Rollups & Audit
-- ============================================================================
-- Create a prior-month maintenance payment for Flat 103 dated in rel_month(-1)
SELECT lives_ok(
  $$ SELECT public.create_transaction(
       '13b00000-0000-0000-0000-000000000004',
       jsonb_build_object(
         'type', 'credit',
         'payment_mode', 'upi_bank',
         'amount_paise', 250000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'monthly_maintenance'),
         'description', 'Flat 103 prior month full payment',
         'transaction_date', pg_temp.rel_month(-1) || '-10'
       ),
       jsonb_build_array(
         jsonb_build_object(
           'flat_id', (SELECT id FROM public.flats WHERE flat_number = '103'),
           'billing_month', pg_temp.rel_month(-1),
           'amount_paise', 250000
         )
       )
     ) $$,
  'Fixture: Flat 103 paid full 250000 for rel_month(-1) on rel_month(-1)-10'
);

-- Reject positive and zero reversing allocations
SELECT throws_ok(
  $$ SELECT public.admin_create_maintenance_refund(
       gen_random_uuid(),
       (SELECT id FROM public.flats WHERE flat_number = '103'),
       'upi_bank',
       public.today_ist(),
       'Bad positive refund',
       jsonb_build_array(jsonb_build_object('billing_month', pg_temp.rel_month(-1), 'amount_paise', 50000)),
       'Testing positive rejection'
     ) $$,
  '22023', NULL, 'admin_create_maintenance_refund rejects positive allocation amount'
);

SELECT throws_ok(
  $$ SELECT public.admin_create_maintenance_refund(
       gen_random_uuid(),
       (SELECT id FROM public.flats WHERE flat_number = '103'),
       'upi_bank',
       public.today_ist(),
       'Bad zero refund',
       jsonb_build_array(jsonb_build_object('billing_month', pg_temp.rel_month(-1), 'amount_paise', 0)),
       'Testing zero rejection'
     ) $$,
  '22023', NULL, 'admin_create_maintenance_refund rejects zero allocation amount'
);

-- Reject refund exceeding net_paid_paise (250000 paid, trying to refund -250001)
SELECT throws_ok(
  $$ SELECT public.admin_create_maintenance_refund(
       gen_random_uuid(),
       (SELECT id FROM public.flats WHERE flat_number = '103'),
       'upi_bank',
       public.today_ist(),
       'Over-refund attempt',
       jsonb_build_array(jsonb_build_object('billing_month', pg_temp.rel_month(-1), 'amount_paise', -250001)),
       'Exceeds net paid'
     ) $$,
  '23514', NULL, 'admin_create_maintenance_refund rejects refund exceeding net_paid_paise'
);

-- Capture prior-month closing balances BEFORE refund, execute partial refund of 100000 on today_ist(),
-- and verify:
--   1. Prior-month closing balances in get_monthly_summary(rel_month(-1)) are UNCHANGED
--   2. Flat 103 status in get_maintenance_grid(rel_month(-1)) flips from 'paid' to 'partial' (net_paid=150000)
--   3. audit_logs row written with action='maintenance_refund', before_json IS NULL, nested allocations in after_json
--   4. Idempotency-FIRST replay succeeds with is_duplicate=true even when invalid args are passed
DO $$
DECLARE
  v_flat103 UUID := (SELECT id FROM public.flats WHERE flat_number = '103');
  v_prior_month TEXT := pg_temp.rel_month(-1);
  v_summary_before JSONB;
  v_summary_after JSONB;
  v_grid_before JSONB;
  v_grid_after JSONB;
  v_flat_status_before TEXT;
  v_flat_status_after TEXT;
  v_flat_net_after BIGINT;
  v_refund JSONB;
  v_replay JSONB;
  v_audit public.audit_logs;
BEGIN
  v_summary_before := public.get_monthly_summary(v_prior_month);
  v_grid_before := public.get_flat_maintenance_grid(v_prior_month);

  SELECT elem->>'status' INTO v_flat_status_before
  FROM jsonb_array_elements(v_grid_before->'rows') AS elem
  WHERE (elem->>'flat_id')::uuid = v_flat103;

  IF v_flat_status_before <> 'Paid' THEN
    RAISE EXCEPTION 'Expected Flat 103 status=Paid before refund, got %', v_flat_status_before;
  END IF;

  v_refund := public.admin_create_maintenance_refund(
    '13b00000-0000-0000-0000-000000000010',
    v_flat103,
    'upi_bank',
    public.today_ist(),
    'Partial maintenance refund for Flat 103',
    jsonb_build_array(jsonb_build_object('billing_month', v_prior_month, 'amount_paise', -100000)),
    'Overpayment refunded via UPI'
  );

  IF (v_refund->>'is_duplicate')::boolean IS NOT FALSE
     OR (v_refund->>'is_deleted')::boolean IS NOT FALSE
     OR (v_refund->'transaction'->>'type') <> 'debit'
     OR (v_refund->'transaction'->>'amount_paise')::bigint <> 100000
     OR jsonb_array_length(v_refund->'allocations') <> 1
     OR (v_refund->'allocations'->0->>'amount_paise')::bigint <> -100000 THEN
    RAISE EXCEPTION 'Unexpected refund response: %', v_refund;
  END IF;

  -- Prior month closing balances unchanged
  v_summary_after := public.get_monthly_summary(v_prior_month);
  IF (v_summary_after->>'closing_cash_paise')::bigint <> (v_summary_before->>'closing_cash_paise')::bigint
     OR (v_summary_after->>'closing_bank_paise')::bigint <> (v_summary_before->>'closing_bank_paise')::bigint THEN
    RAISE EXCEPTION 'Prior month closing balances changed after refund! before=% after=%', v_summary_before, v_summary_after;
  END IF;

  -- Flat 103 flips from Paid -> Partial with net_paid_paise = 150000
  v_grid_after := public.get_flat_maintenance_grid(v_prior_month);
  SELECT elem->>'status', (elem->>'net_paid_paise')::bigint
  INTO v_flat_status_after, v_flat_net_after
  FROM jsonb_array_elements(v_grid_after->'rows') AS elem
  WHERE (elem->>'flat_id')::uuid = v_flat103;

  IF v_flat_status_after <> 'Partial' OR v_flat_net_after <> 150000 THEN
    RAISE EXCEPTION 'Expected Flat 103 status=Partial net_paid=150000 after refund, got status=% net=%', v_flat_status_after, v_flat_net_after;
  END IF;

  -- Audit log check
  SELECT * INTO v_audit
  FROM public.audit_logs
  WHERE entity_type = 'transaction'
    AND entity_id = (v_refund->>'id')
    AND action = 'maintenance_refund'
  LIMIT 1;

  IF NOT FOUND OR v_audit.before_json IS NOT NULL OR jsonb_array_length(v_audit.after_json->'allocations') <> 1 THEN
    RAISE EXCEPTION 'Invalid audit_logs entry for maintenance_refund: %', to_jsonb(v_audit);
  END IF;

  -- Idempotency-FIRST replay with intentionally invalid date, empty reason & empty allocations
  v_replay := public.admin_create_maintenance_refund(
    '13b00000-0000-0000-0000-000000000010',
    gen_random_uuid(),
    'invalid_mode',
    '1999-01-01'::date,
    '',
    '[]'::jsonb,
    ''
  );

  IF (v_replay->>'is_duplicate')::boolean IS NOT TRUE
     OR (v_replay->>'id') <> (v_refund->>'id')
     OR jsonb_array_length(v_replay->'allocations') <> 1 THEN
    RAISE EXCEPTION 'Idempotency replay failed: %', v_replay;
  END IF;
END;
$$;
SELECT pass('admin_create_maintenance_refund posts debit on refund date, flips Flat 103 Paid->Partial without altering prior month closing balances, writes audit_logs, and replays idempotently');

-- Maintenance refund edit lock (existing refund row cannot be edited!)
SELECT throws_ok(
  $$ SELECT public.admin_edit_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000010'),
       jsonb_build_object('description', 'Attempt to edit refund'),
       NULL,
       'Should be blocked',
       1
     ) $$,
  '22023', NULL, 'admin_edit_transaction rejects editing an existing maintenance_refund transaction'
);

-- Editing credit ...0004 to remove its allocation while refund ...0010 is active must fail (23514)
SELECT throws_ok(
  $$ SELECT public.admin_edit_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000004'),
       jsonb_build_object(
         'category_id', (SELECT id FROM public.categories WHERE slug = 'parking_misc_income')
       ),
       '[]'::jsonb,
       'Attempt removing credit allocation under active refund',
       1
     ) $$,
  '23514', NULL, 'admin_edit_transaction rejects removing credit allocation when active refund would cause negative net'
);

-- ============================================================================
-- 6. admin_soft_delete_transaction: Bilateral Guard, Flag Clear & Audit Log
-- ============================================================================
-- Soft-deleting credit ...0004 while refund ...0010 (-100000) is active must fail with 23514!
SELECT throws_ok(
  $$ SELECT public.admin_soft_delete_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000004'),
       'Try deleting credit with active refund',
       1
     ) $$,
  '23514', NULL, 'admin_soft_delete_transaction rejects soft-deleting credit when active refund depends on it'
);

-- Flag tx ...0001 (currently version 3), then soft-delete it -> clears flags, increments version, writes audit_logs
SELECT lives_ok(
  $$ SELECT public.flag_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000001'),
       'Duplicate entry',
       3
     ) $$,
  'Fixture: flag tx ...0001 before soft-delete (version becomes 4)'
);

SELECT throws_ok(
  $$ SELECT public.admin_soft_delete_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000001'),
       'Wrong version',
       3
     ) $$,
  '40001', NULL, 'admin_soft_delete_transaction rejects version mismatch with 40001'
);

DO $$
DECLARE
  v_tx_id UUID := (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000001');
  v_res JSONB;
  v_audit public.audit_logs;
BEGIN
  v_res := public.admin_soft_delete_transaction(v_tx_id, 'Confirmed duplicate bill', 4);

  IF (v_res->'transaction'->>'deleted_at') IS NULL
     OR (v_res->'transaction'->>'deleted_by')::uuid <> '11111111-1111-1111-1111-111111111111'::uuid
     OR (v_res->'transaction'->>'delete_reason') <> 'Confirmed duplicate bill'
     OR (v_res->'transaction'->>'is_flagged')::boolean IS NOT FALSE
     OR jsonb_typeof(v_res->'transaction'->'flag_note') <> 'null'
     OR (v_res->'transaction'->>'version')::int <> 5 THEN
    RAISE EXCEPTION 'Unexpected soft-delete result: %', v_res;
  END IF;

  SELECT * INTO v_audit
  FROM public.audit_logs
  WHERE entity_type = 'transaction' AND entity_id = v_tx_id::text AND action = 'soft_delete'
  ORDER BY created_at DESC LIMIT 1;

  IF NOT FOUND
     OR NOT (v_audit.before_json ? 'allocations')
     OR NOT (v_audit.after_json ? 'allocations')
     OR (v_audit.before_json->>'is_flagged')::boolean IS NOT TRUE
     OR (v_audit.after_json->>'is_flagged')::boolean IS NOT FALSE THEN
    RAISE EXCEPTION 'Unexpected soft_delete audit_logs entry: %', to_jsonb(v_audit);
  END IF;
END;
$$;
SELECT pass('admin_soft_delete_transaction clears flags, sets deletion columns, bumps version, and writes nested audit_logs');

-- Editing a soft-deleted tx is rejected (22023)
SELECT throws_ok(
  $$ SELECT public.admin_edit_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000001'),
       jsonb_build_object('description', 'Edit deleted'),
       NULL,
       'Should fail',
       5
     ) $$,
  '22023', NULL, 'admin_edit_transaction rejects soft-deleted transaction'
);

-- ============================================================================
-- 7. admin_restore_transaction: State Guards, Retired Category, Bounds & Audit
-- ============================================================================
-- Reject restoring an active (non-deleted) transaction
SELECT throws_ok(
  $$ SELECT public.admin_restore_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000003'),
       'Not deleted',
       1
     ) $$,
  '22023', NULL, 'admin_restore_transaction rejects active (non-deleted) transaction'
);

-- Reject version mismatch
SELECT throws_ok(
  $$ SELECT public.admin_restore_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000001'),
       'Stale version',
       4
     ) $$,
  '40001', NULL, 'admin_restore_transaction rejects version mismatch with 40001'
);

-- Restore tx ...0001 which uses RETIRED category 'to_be_retired_expense' (is_active=false) -> MUST SUCCEED!
DO $$
DECLARE
  v_tx_id UUID := (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000001');
  v_res JSONB;
  v_audit public.audit_logs;
BEGIN
  v_res := public.admin_restore_transaction(v_tx_id, 'Bill was actually valid', 5);

  IF jsonb_typeof(v_res->'transaction'->'deleted_at') <> 'null'
     OR jsonb_typeof(v_res->'transaction'->'deleted_by') <> 'null'
     OR jsonb_typeof(v_res->'transaction'->'delete_reason') <> 'null'
     OR (v_res->'transaction'->>'version')::int <> 6 THEN
    RAISE EXCEPTION 'Unexpected restore result: %', v_res;
  END IF;

  SELECT * INTO v_audit
  FROM public.audit_logs
  WHERE entity_type = 'transaction' AND entity_id = v_tx_id::text AND action = 'restore'
  ORDER BY created_at DESC LIMIT 1;

  IF NOT FOUND
     OR NOT (v_audit.before_json ? 'allocations')
     OR NOT (v_audit.after_json ? 'allocations') THEN
    RAISE EXCEPTION 'Expected restore audit_logs row with nested allocations';
  END IF;
END;
$$;
SELECT pass('admin_restore_transaction permits retaining retired category, clears deletion columns, bumps version, and writes nested audit_logs');

-- Restore rejects over-allocation (> due_paise):
-- Soft-delete tx ...0003 (Flat 102 current month 150000), create replacement 150000, then try to restore ...0003 -> 23514!
SELECT lives_ok(
  $$ SELECT public.admin_soft_delete_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000003'),
       'Temporarily remove to test restore overflow',
       1
     ) $$,
  'Fixture: soft-delete Flat 102 credit ...0003 (version becomes 2)'
);

SELECT lives_ok(
  $$ SELECT public.create_transaction(
       '13b00000-0000-0000-0000-000000000005',
       jsonb_build_object(
         'type', 'credit',
         'payment_mode', 'upi_bank',
         'amount_paise', 150000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'monthly_maintenance'),
         'description', 'Replacement payment filling Flat 102',
         'transaction_date', public.today_ist()::text
       ),
       jsonb_build_array(
         jsonb_build_object(
           'flat_id', (SELECT id FROM public.flats WHERE flat_number = '102'),
           'billing_month', public.current_ist_month(),
           'amount_paise', 150000
         )
       )
     ) $$,
  'Fixture: replacement payment fills Flat 102 current month to 250000'
);

SELECT throws_ok(
  $$ SELECT public.admin_restore_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000003'),
       'Restore would overflow due_paise',
       2
     ) $$,
  '23514', NULL, 'admin_restore_transaction rejects restore that would exceed due_paise'
);

-- Restore rejects negative net (soft-delete refund ...0010, then soft-delete credit ...0004, then try to restore refund ...0010 -> 23514!)
SELECT lives_ok(
  $$ SELECT public.admin_soft_delete_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000010'),
       'Soft-delete refund first',
       1
     ) $$,
  'Fixture: soft-delete refund ...0010 (version becomes 2)'
);

-- Verify refund idempotency replay reports is_deleted = true after soft-delete
SELECT is(
  (public.admin_create_maintenance_refund(
    '13b00000-0000-0000-0000-000000000010',
    gen_random_uuid(), 'cash', '1999-01-01'::date, '', '[]'::jsonb, ''
  )->>'is_deleted')::boolean,
  true, 'admin_create_maintenance_refund idempotency replay reports is_deleted=true after soft-delete'
);

SELECT lives_ok(
  $$ SELECT public.admin_soft_delete_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000004'),
       'Soft-delete credit now that refund is deleted',
       1
     ) $$,
  'Fixture: soft-delete credit ...0004 succeeds once refund is deleted (version becomes 2)'
);

SELECT throws_ok(
  $$ SELECT public.admin_restore_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000010'),
       'Try restoring refund without active credit',
       2
     ) $$,
  '23514', NULL, 'admin_restore_transaction rejects restoring refund when net active would become negative'
);

-- Restore rejects transaction_date < opening_balance_date and billing_month < billing_start_month
RESET ROLE;
UPDATE public.app_settings
SET opening_balance_date = public.today_ist()
WHERE id = 1;
SET LOCAL ROLE authenticated;
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');

SELECT throws_ok(
  $$ SELECT public.admin_restore_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000004'),
       'Transaction date now precedes opening_balance_date',
       2
     ) $$,
  '22023', NULL, 'admin_restore_transaction rejects restore when transaction_date < opening_balance_date'
);

RESET ROLE;
UPDATE public.app_settings
SET
  opening_balance_date = (public.today_ist() - 90),
  billing_start_month = public.current_ist_month()
WHERE id = 1;
SET LOCAL ROLE authenticated;
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');

SELECT throws_ok(
  $$ SELECT public.admin_restore_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13b00000-0000-0000-0000-000000000004'),
       'Allocation billing_month now precedes billing_start_month',
       2
     ) $$,
  '22023', NULL, 'admin_restore_transaction rejects restore when allocation billing_month < billing_start_month'
);

SELECT * FROM finish();
ROLLBACK;

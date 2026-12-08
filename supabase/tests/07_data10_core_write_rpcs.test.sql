-- pgTAP test suite for Sprint 4 Ticket DATA-10:
-- Core Treasurer/Admin Financial Write RPCs:
--   1. public.create_transaction(UUID, JSONB, JSONB, UUID, INT, JSONB)
--   2. public.attach_transaction_receipt(UUID, TEXT, INT)
--   3. public.treasurer_undo_recent_transaction(UUID, TEXT, INT)
--   4. public.flag_transaction(UUID, TEXT, INT)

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
  'public', 'create_transaction', ARRAY['uuid', 'jsonb', 'jsonb', 'uuid', 'integer', 'jsonb'],
  'create_transaction(uuid, jsonb, jsonb, uuid, int, jsonb) exists'
);
SELECT has_function(
  'public', 'attach_transaction_receipt', ARRAY['uuid', 'text', 'integer'],
  'attach_transaction_receipt(uuid, text, int) exists'
);
SELECT has_function(
  'public', 'treasurer_undo_recent_transaction', ARRAY['uuid', 'text', 'integer'],
  'treasurer_undo_recent_transaction(uuid, text, int) exists'
);
SELECT has_function(
  'public', 'flag_transaction', ARRAY['uuid', 'text', 'integer'],
  'flag_transaction(uuid, text, int) exists'
);

SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.create_transaction(uuid, jsonb, jsonb, uuid, integer, jsonb)'::regprocedure),
  true, 'create_transaction is SECURITY DEFINER'
);
SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.attach_transaction_receipt(uuid, text, integer)'::regprocedure),
  true, 'attach_transaction_receipt is SECURITY DEFINER'
);
SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.treasurer_undo_recent_transaction(uuid, text, integer)'::regprocedure),
  true, 'treasurer_undo_recent_transaction is SECURITY DEFINER'
);
SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.flag_transaction(uuid, text, integer)'::regprocedure),
  true, 'flag_transaction is SECURITY DEFINER'
);

SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=pg_catalog, public']
   FROM pg_proc WHERE oid = 'public.create_transaction(uuid, jsonb, jsonb, uuid, integer, jsonb)'::regprocedure),
  'create_transaction pins search_path=pg_catalog, public'
);
SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=pg_catalog, public']
   FROM pg_proc WHERE oid = 'public.attach_transaction_receipt(uuid, text, integer)'::regprocedure),
  'attach_transaction_receipt pins search_path=pg_catalog, public'
);
SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=pg_catalog, public']
   FROM pg_proc WHERE oid = 'public.treasurer_undo_recent_transaction(uuid, text, integer)'::regprocedure),
  'treasurer_undo_recent_transaction pins search_path=pg_catalog, public'
);
SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=pg_catalog, public']
   FROM pg_proc WHERE oid = 'public.flag_transaction(uuid, text, integer)'::regprocedure),
  'flag_transaction pins search_path=pg_catalog, public'
);

-- Public RPC grant checks
SELECT ok(NOT has_function_privilege('public', 'public.create_transaction(uuid, jsonb, jsonb, uuid, integer, jsonb)', 'EXECUTE'), 'PUBLIC cannot execute create_transaction');
SELECT ok(NOT has_function_privilege('anon', 'public.create_transaction(uuid, jsonb, jsonb, uuid, integer, jsonb)', 'EXECUTE'), 'anon cannot execute create_transaction');
SELECT ok(NOT has_function_privilege('service_role', 'public.create_transaction(uuid, jsonb, jsonb, uuid, integer, jsonb)', 'EXECUTE'), 'service_role cannot execute create_transaction');
SELECT ok(has_function_privilege('authenticated', 'public.create_transaction(uuid, jsonb, jsonb, uuid, integer, jsonb)', 'EXECUTE'), 'authenticated can execute create_transaction');

SELECT ok(NOT has_function_privilege('public', 'public.attach_transaction_receipt(uuid, text, integer)', 'EXECUTE'), 'PUBLIC cannot execute attach_transaction_receipt');
SELECT ok(NOT has_function_privilege('anon', 'public.attach_transaction_receipt(uuid, text, integer)', 'EXECUTE'), 'anon cannot execute attach_transaction_receipt');
SELECT ok(NOT has_function_privilege('service_role', 'public.attach_transaction_receipt(uuid, text, integer)', 'EXECUTE'), 'service_role cannot execute attach_transaction_receipt');
SELECT ok(has_function_privilege('authenticated', 'public.attach_transaction_receipt(uuid, text, integer)', 'EXECUTE'), 'authenticated can execute attach_transaction_receipt');

SELECT ok(NOT has_function_privilege('public', 'public.treasurer_undo_recent_transaction(uuid, text, integer)', 'EXECUTE'), 'PUBLIC cannot execute treasurer_undo_recent_transaction');
SELECT ok(NOT has_function_privilege('anon', 'public.treasurer_undo_recent_transaction(uuid, text, integer)', 'EXECUTE'), 'anon cannot execute treasurer_undo_recent_transaction');
SELECT ok(NOT has_function_privilege('service_role', 'public.treasurer_undo_recent_transaction(uuid, text, integer)', 'EXECUTE'), 'service_role cannot execute treasurer_undo_recent_transaction');
SELECT ok(has_function_privilege('authenticated', 'public.treasurer_undo_recent_transaction(uuid, text, integer)', 'EXECUTE'), 'authenticated can execute treasurer_undo_recent_transaction');

SELECT ok(NOT has_function_privilege('public', 'public.flag_transaction(uuid, text, integer)', 'EXECUTE'), 'PUBLIC cannot execute flag_transaction');
SELECT ok(NOT has_function_privilege('anon', 'public.flag_transaction(uuid, text, integer)', 'EXECUTE'), 'anon cannot execute flag_transaction');
SELECT ok(NOT has_function_privilege('service_role', 'public.flag_transaction(uuid, text, integer)', 'EXECUTE'), 'service_role cannot execute flag_transaction');
SELECT ok(has_function_privilege('authenticated', 'public.flag_transaction(uuid, text, integer)', 'EXECUTE'), 'authenticated can execute flag_transaction');

-- Private app_internal helper grant checks
SELECT ok(NOT has_function_privilege('authenticated', 'app_internal.validate_receipt_storage_path(uuid, text)', 'EXECUTE'), 'authenticated cannot execute app_internal.validate_receipt_storage_path');
SELECT ok(NOT has_function_privilege('authenticated', 'app_internal.recompute_ai_parse_log_status(uuid)', 'EXECUTE'), 'authenticated cannot execute app_internal.recompute_ai_parse_log_status');
SELECT ok(NOT has_function_privilege('authenticated', 'app_internal.project_transaction_jsonb(public.transactions, boolean)', 'EXECUTE'), 'authenticated cannot execute app_internal.project_transaction_jsonb');

-- ============================================================================
-- 2. Fixture Setup
-- ============================================================================
INSERT INTO auth.users (id, instance_id, aud, role, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'admin.local@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Admin User"}'::jsonb, now(), now()),
  ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'pending.d10@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Pending User"}'::jsonb, now(), now()),
  ('33333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'member.d10@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Member User"}'::jsonb, now(), now()),
  ('44444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'treasurer1.d10@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Treasurer One"}'::jsonb, now(), now()),
  ('44444444-4444-4444-4444-444444444445', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'treasurer2.d10@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Treasurer Two"}'::jsonb, now(), now()),
  ('55555555-5555-5555-5555-555555555555', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'revoked.d10@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Revoked User"}'::jsonb, now(), now());

UPDATE public.users SET role = 'member' WHERE id = '33333333-3333-3333-3333-333333333333';
UPDATE public.users SET role = 'treasurer' WHERE id IN ('44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444445');
UPDATE public.users SET role = 'revoked', revoked_at = now() - interval '1 day' WHERE id = '55555555-5555-5555-5555-555555555555';

-- Clean tables for deterministic assertions
DELETE FROM public.maintenance_allocations;
DELETE FROM public.maintenance_monthly_dues;
DELETE FROM public.transactions;
DELETE FROM public.ai_parse_logs;
DELETE FROM public.audit_logs;

-- Configure app_settings: opening_balance_date = 90 days ago, billing_start_month = rel_month(-1)
UPDATE public.app_settings
SET
  opening_cash_paise = 100000,
  opening_bank_paise = 200000,
  opening_balance_date = (public.today_ist() - 90),
  default_monthly_fee_paise = 250000,
  billing_start_month = pg_temp.rel_month(-1),
  high_amount_warning_paise = 2500000
WHERE id = 1;

UPDATE public.flats SET fee_override_paise = NULL, is_vacant = false;

-- Seed an inactive category to verify create_transaction rejects inactive categories
INSERT INTO public.categories (id, slug, name, kind, is_system, is_active, sort_order)
VALUES ('99999999-9999-9999-9999-999999999999', 'retired_expense', 'Retired Expense', 'debit', false, false, 99);

-- Seed valid receipt storage objects for Treasurer1 and Admin
INSERT INTO storage.objects (bucket_id, name, owner)
VALUES
  ('receipts', '44444444-4444-4444-4444-444444444444/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1.jpg', '44444444-4444-4444-4444-444444444444'),
  ('receipts', '44444444-4444-4444-4444-444444444444/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2.png', '44444444-4444-4444-4444-444444444444'),
  ('receipts', '11111111-1111-1111-1111-111111111111/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1.webp', '11111111-1111-1111-1111-111111111111')
ON CONFLICT DO NOTHING;

-- ============================================================================
-- 3. Auth / RBAC Enforcement (NULL UID, pending, member, revoked denied)
-- ============================================================================
SET LOCAL ROLE authenticated;

-- 3a. NULL auth.uid()
SELECT pg_temp.set_auth_user(NULL);
SELECT throws_ok(
  $$ SELECT public.create_transaction(gen_random_uuid(), jsonb_build_object('type', 'transfer', 'transfer_direction', 'cash_to_bank', 'amount_paise', 1000, 'transaction_date', public.today_ist()::text)) $$,
  '42501', NULL, 'NULL auth.uid() denied on create_transaction'
);
SELECT throws_ok(
  $$ SELECT public.attach_transaction_receipt(gen_random_uuid(), '44444444-4444-4444-4444-444444444444/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1.jpg', 1) $$,
  '42501', NULL, 'NULL auth.uid() denied on attach_transaction_receipt'
);
SELECT throws_ok(
  $$ SELECT public.treasurer_undo_recent_transaction(gen_random_uuid(), 'test', 1) $$,
  '42501', NULL, 'NULL auth.uid() denied on treasurer_undo_recent_transaction'
);
SELECT throws_ok(
  $$ SELECT public.flag_transaction(gen_random_uuid(), 'mistake', 1) $$,
  '42501', NULL, 'NULL auth.uid() denied on flag_transaction'
);

-- 3b. pending
SELECT pg_temp.set_auth_user('22222222-2222-2222-2222-222222222222');
SELECT throws_ok(
  $$ SELECT public.create_transaction(gen_random_uuid(), jsonb_build_object('type', 'transfer', 'transfer_direction', 'cash_to_bank', 'amount_paise', 1000, 'transaction_date', public.today_ist()::text)) $$,
  '42501', NULL, 'pending denied on create_transaction'
);
SELECT throws_ok(
  $$ SELECT public.attach_transaction_receipt(gen_random_uuid(), '22222222-2222-2222-2222-222222222222/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1.jpg', 1) $$,
  '42501', NULL, 'pending denied on attach_transaction_receipt'
);
SELECT throws_ok(
  $$ SELECT public.treasurer_undo_recent_transaction(gen_random_uuid(), 'test', 1) $$,
  '42501', NULL, 'pending denied on treasurer_undo_recent_transaction'
);
SELECT throws_ok(
  $$ SELECT public.flag_transaction(gen_random_uuid(), 'mistake', 1) $$,
  '42501', NULL, 'pending denied on flag_transaction'
);

-- 3c. member
SELECT pg_temp.set_auth_user('33333333-3333-3333-3333-333333333333');
SELECT throws_ok(
  $$ SELECT public.create_transaction(gen_random_uuid(), jsonb_build_object('type', 'transfer', 'transfer_direction', 'cash_to_bank', 'amount_paise', 1000, 'transaction_date', public.today_ist()::text)) $$,
  '42501', NULL, 'member denied on create_transaction'
);
SELECT throws_ok(
  $$ SELECT public.attach_transaction_receipt(gen_random_uuid(), '33333333-3333-3333-3333-333333333333/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1.jpg', 1) $$,
  '42501', NULL, 'member denied on attach_transaction_receipt'
);
SELECT throws_ok(
  $$ SELECT public.treasurer_undo_recent_transaction(gen_random_uuid(), 'test', 1) $$,
  '42501', NULL, 'member denied on treasurer_undo_recent_transaction'
);
SELECT throws_ok(
  $$ SELECT public.flag_transaction(gen_random_uuid(), 'mistake', 1) $$,
  '42501', NULL, 'member denied on flag_transaction'
);

-- 3d. revoked
SELECT pg_temp.set_auth_user('55555555-5555-5555-5555-555555555555');
SELECT throws_ok(
  $$ SELECT public.create_transaction(gen_random_uuid(), jsonb_build_object('type', 'transfer', 'transfer_direction', 'cash_to_bank', 'amount_paise', 1000, 'transaction_date', public.today_ist()::text)) $$,
  '42501', NULL, 'revoked denied on create_transaction'
);
SELECT throws_ok(
  $$ SELECT public.attach_transaction_receipt(gen_random_uuid(), '55555555-5555-5555-5555-555555555555/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1.jpg', 1) $$,
  '42501', NULL, 'revoked denied on attach_transaction_receipt'
);
SELECT throws_ok(
  $$ SELECT public.treasurer_undo_recent_transaction(gen_random_uuid(), 'test', 1) $$,
  '42501', NULL, 'revoked denied on treasurer_undo_recent_transaction'
);
SELECT throws_ok(
  $$ SELECT public.flag_transaction(gen_random_uuid(), 'mistake', 1) $$,
  '42501', NULL, 'revoked denied on flag_transaction'
);

-- ============================================================================
-- 4. create_transaction: Validation, Category Guards & Transfer Shape
-- ============================================================================
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');

-- Reject NULL client_request_id
SELECT throws_ok(
  $$ SELECT public.create_transaction(NULL, jsonb_build_object('type', 'transfer', 'transfer_direction', 'cash_to_bank', 'amount_paise', 1000, 'transaction_date', public.today_ist()::text)) $$,
  '22023', NULL, 'create_transaction rejects NULL client_request_id'
);

-- Reject amount out of bounds
SELECT throws_ok(
  $$ SELECT public.create_transaction(gen_random_uuid(), jsonb_build_object('type', 'transfer', 'transfer_direction', 'cash_to_bank', 'amount_paise', 0, 'transaction_date', public.today_ist()::text)) $$,
  '22023', NULL, 'create_transaction rejects amount_paise = 0'
);
SELECT throws_ok(
  $$ SELECT public.create_transaction(gen_random_uuid(), jsonb_build_object('type', 'transfer', 'transfer_direction', 'cash_to_bank', 'amount_paise', 1000000001, 'transaction_date', public.today_ist()::text)) $$,
  '22023', NULL, 'create_transaction rejects amount_paise > 1000000000'
);

-- Reject future transaction_date & pre-opening_balance_date
SELECT throws_ok(
  $$ SELECT public.create_transaction(gen_random_uuid(), jsonb_build_object('type', 'transfer', 'transfer_direction', 'cash_to_bank', 'amount_paise', 1000, 'transaction_date', (public.today_ist() + 1)::text)) $$,
  '22023', NULL, 'create_transaction rejects future transaction_date'
);
SELECT throws_ok(
  $$ SELECT public.create_transaction(gen_random_uuid(), jsonb_build_object('type', 'transfer', 'transfer_direction', 'cash_to_bank', 'amount_paise', 1000, 'transaction_date', (public.today_ist() - 91)::text)) $$,
  '22023', NULL, 'create_transaction rejects transaction_date < opening_balance_date'
);

-- Reject maintenance_refund explicitly (for Treasurer AND Admin)
SELECT throws_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object(
         'type', 'debit',
         'payment_mode', 'cash',
         'amount_paise', 50000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'maintenance_refund'),
         'description', 'Attempt refund via create_transaction',
         'transaction_date', public.today_ist()::text
       )
     ) $$,
  '42501', NULL, 'create_transaction rejects maintenance_refund for Treasurer'
);

SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');
SELECT throws_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object(
         'type', 'debit',
         'payment_mode', 'cash',
         'amount_paise', 50000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'maintenance_refund'),
         'description', 'Attempt refund via create_transaction as Admin',
         'transaction_date', public.today_ist()::text
       )
     ) $$,
  '42501', NULL, 'create_transaction rejects maintenance_refund even for Admin'
);

-- Reject inactive category
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');
SELECT throws_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object(
         'type', 'debit',
         'payment_mode', 'cash',
         'amount_paise', 50000,
         'category_id', '99999999-9999-9999-9999-999999999999',
         'description', 'Inactive category test',
         'transaction_date', public.today_ist()::text
       )
     ) $$,
  '22023', NULL, 'create_transaction rejects inactive category'
);

-- Reject category kind mismatch (debit category with credit type)
SELECT throws_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object(
         'type', 'credit',
         'payment_mode', 'cash',
         'amount_paise', 50000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'water_tanker'),
         'description', 'Kind mismatch',
         'transaction_date', public.today_ist()::text
       )
     ) $$,
  '22023', NULL, 'create_transaction rejects category kind mismatch'
);

-- Reject transfer with payment_mode or non-empty allocations
SELECT throws_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object(
         'type', 'transfer',
         'transfer_direction', 'cash_to_bank',
         'payment_mode', 'cash',
         'amount_paise', 50000,
         'transaction_date', public.today_ist()::text
       )
     ) $$,
  '22023', NULL, 'create_transaction rejects transfer with payment_mode'
);
SELECT throws_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object(
         'type', 'transfer',
         'transfer_direction', 'cash_to_bank',
         'amount_paise', 50000,
         'transaction_date', public.today_ist()::text
       ),
       jsonb_build_array(jsonb_build_object('flat_id', (SELECT id FROM public.flats WHERE flat_number = '101'), 'billing_month', public.current_ist_month(), 'amount_paise', 50000))
     ) $$,
  '22023', NULL, 'create_transaction rejects transfer with non-empty allocations'
);

-- Reject whitespace-only description
SELECT throws_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object(
         'type', 'transfer',
         'transfer_direction', 'cash_to_bank',
         'amount_paise', 50000,
         'description', '   ',
         'transaction_date', public.today_ist()::text
       )
     ) $$,
  '22023', NULL, 'create_transaction rejects whitespace-only description'
);

-- ============================================================================
-- 5. 7-Day Treasurer Grace Window vs Admin Unrestricted Backdating
-- ============================================================================
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');

-- 2 months ago is ALWAYS outside Treasurer's backdating window
SELECT throws_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object(
         'type', 'transfer',
         'transfer_direction', 'cash_to_bank',
         'amount_paise', 10000,
         'description', 'Two months ago by treasurer',
         'transaction_date', pg_temp.rel_month(-2) || '-15'
       )
     ) $$,
  '42501', NULL, 'Treasurer rejected when backdating 2 months ago'
);

-- Prior month: allowed on IST days 1..7, rejected on IST days 8+
DO $$
DECLARE
  v_day INT := EXTRACT(DAY FROM public.today_ist())::int;
  v_prior_date TEXT := pg_temp.rel_month(-1) || '-15';
  v_res JSONB;
BEGIN
  IF v_day <= 7 THEN
    v_res := public.create_transaction(
      gen_random_uuid(),
      jsonb_build_object(
        'type', 'transfer',
        'transfer_direction', 'cash_to_bank',
        'amount_paise', 10000,
        'description', 'Prior month within 7-day grace',
        'transaction_date', v_prior_date
      )
    );
    IF (v_res->>'id') IS NULL THEN
      RAISE EXCEPTION 'Expected Treasurer prior-month tx to succeed during days 1-7';
    END IF;
  ELSE
    BEGIN
      PERFORM public.create_transaction(
        gen_random_uuid(),
        jsonb_build_object(
          'type', 'transfer',
          'transfer_direction', 'cash_to_bank',
          'amount_paise', 10000,
          'description', 'Prior month after day 7',
          'transaction_date', v_prior_date
        )
      );
      RAISE EXCEPTION 'Expected Treasurer prior-month tx to fail on day 8+';
    EXCEPTION
      WHEN SQLSTATE '42501' THEN
        NULL; -- expected
    END;
  END IF;
END;
$$;
SELECT pass('Treasurer 7-day grace window enforced accurately for current IST day');

-- Admin can backdate unrestricted within [opening_balance_date, today_ist()]
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');
SELECT lives_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object(
         'type', 'transfer',
         'transfer_direction', 'bank_to_cash',
         'amount_paise', 15000,
         'description', 'Admin unrestricted backdate 2 months ago',
         'transaction_date', pg_temp.rel_month(-2) || '-15'
       )
     ) $$,
  'Admin allowed to backdate 2 months ago within [opening_balance_date, today_ist()]'
);

-- ============================================================================
-- 6. Receipt Storage Validation & STORAGE_OBJECT_NOT_FOUND
-- ============================================================================
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');

-- Missing blob raises STORAGE_OBJECT_NOT_FOUND
SELECT throws_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object(
         'type', 'debit',
         'payment_mode', 'cash',
         'amount_paise', 50000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'water_tanker'),
         'description', 'Missing receipt blob',
         'transaction_date', public.today_ist()::text,
         'receipt_storage_path', '44444444-4444-4444-4444-444444444444/ffffffff-ffff-ffff-ffff-ffffffffffff.jpg'
       )
     ) $$,
  'P0002', 'STORAGE_OBJECT_NOT_FOUND: receipt object (44444444-4444-4444-4444-444444444444/ffffffff-ffff-ffff-ffff-ffffffffffff.jpg) does not exist in receipts bucket', 'create_transaction raises STORAGE_OBJECT_NOT_FOUND when receipt blob missing'
);

-- Foreign UID prefix rejected
SELECT throws_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object(
         'type', 'debit',
         'payment_mode', 'cash',
         'amount_paise', 50000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'water_tanker'),
         'description', 'Foreign receipt path',
         'transaction_date', public.today_ist()::text,
         'receipt_storage_path', '11111111-1111-1111-1111-111111111111/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1.webp'
       )
     ) $$,
  '22023', NULL, 'create_transaction rejects foreign-owned receipt_storage_path'
);

-- Path traversal rejected
SELECT throws_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object(
         'type', 'debit',
         'payment_mode', 'cash',
         'amount_paise', 50000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'water_tanker'),
         'description', 'Traversal path',
         'transaction_date', public.today_ist()::text,
         'receipt_storage_path', '44444444-4444-4444-4444-444444444444/../aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1.jpg'
       )
     ) $$,
  '22023', NULL, 'create_transaction rejects path traversal in receipt_storage_path'
);

-- Valid existing receipt blob succeeds
SELECT lives_ok(
  $$ SELECT public.create_transaction(
       '10000000-0000-0000-0000-000000000001',
       jsonb_build_object(
         'type', 'debit',
         'payment_mode', 'cash',
         'amount_paise', 50000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'water_tanker'),
         'description', 'Water tanker with receipt',
         'transaction_date', public.today_ist()::text,
         'receipt_storage_path', '44444444-4444-4444-4444-444444444444/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1.jpg'
       )
     ) $$,
  'create_transaction succeeds with valid existing receipt object'
);

-- Reusing same receipt_storage_path on another transaction rejected (23505)
SELECT throws_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object(
         'type', 'debit',
         'payment_mode', 'cash',
         'amount_paise', 25000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'water_tanker'),
         'description', 'Duplicate receipt reuse',
         'transaction_date', public.today_ist()::text,
         'receipt_storage_path', '44444444-4444-4444-4444-444444444444/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1.jpg'
       )
     ) $$,
  '23505', NULL, 'create_transaction rejects globally duplicate receipt_storage_path'
);

-- ============================================================================
-- 7. Single-Flat Advance Materialization & Maintenance Allocation Bounds
-- ============================================================================
-- Confirm maintenance_monthly_dues is currently empty
SELECT is(
  (SELECT count(*)::int FROM public.maintenance_monthly_dues),
  0, 'maintenance_monthly_dues starts empty before first maintenance allocation'
);

-- Allocate flat 101 to future month rel_month(2) ONLY -> must materialize ONLY flat 101 for rel_month(2)
SELECT lives_ok(
  $$ SELECT public.create_transaction(
       '10000000-0000-0000-0000-000000000002',
       jsonb_build_object(
         'type', 'credit',
         'payment_mode', 'upi_bank',
         'amount_paise', 150000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'monthly_maintenance'),
         'description', 'Flat 101 advance payment',
         'transaction_date', public.today_ist()::text
       ),
       jsonb_build_array(
         jsonb_build_object(
           'flat_id', (SELECT id FROM public.flats WHERE flat_number = '101'),
           'billing_month', pg_temp.rel_month(2),
           'amount_paise', 150000
         )
       )
     ) $$,
  'create_transaction succeeds for single-flat advance month allocation'
);

SELECT is(
  (SELECT count(*)::int FROM public.maintenance_monthly_dues WHERE billing_month = pg_temp.rel_month(2)),
  1, 'Single-flat advance materialization creates exactly 1 row in future month (other 19 flats remain unmaterialized)'
);
SELECT is(
  (SELECT count(*)::int FROM public.maintenance_monthly_dues),
  1, 'No past/current months materialized when only a future month is allocated'
);

-- Reject allocating > remaining due (150000 already allocated out of 250000; 100001 overflows)
SELECT throws_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object(
         'type', 'credit',
         'payment_mode', 'upi_bank',
         'amount_paise', 100001,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'monthly_maintenance'),
         'description', 'Overflow advance payment',
         'transaction_date', public.today_ist()::text
       ),
       jsonb_build_array(
         jsonb_build_object(
           'flat_id', (SELECT id FROM public.flats WHERE flat_number = '101'),
           'billing_month', pg_temp.rel_month(2),
           'amount_paise', 100001
         )
       )
     ) $$,
  '23514', NULL, 'create_transaction rejects allocation exceeding remaining due_paise'
);

-- Reject billing_month > current_ist_month + 12
SELECT throws_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object(
         'type', 'credit',
         'payment_mode', 'upi_bank',
         'amount_paise', 100000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'monthly_maintenance'),
         'description', 'Beyond +12 horizon',
         'transaction_date', public.today_ist()::text
       ),
       jsonb_build_array(
         jsonb_build_object(
           'flat_id', (SELECT id FROM public.flats WHERE flat_number = '101'),
           'billing_month', pg_temp.rel_month(13),
           'amount_paise', 100000
         )
       )
     ) $$,
  '22023', NULL, 'create_transaction rejects allocation beyond current_ist_month + 12'
);

-- Reject multi-flat allocations in one transaction
SELECT throws_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object(
         'type', 'credit',
         'payment_mode', 'upi_bank',
         'amount_paise', 200000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'monthly_maintenance'),
         'description', 'Two flats in one tx',
         'transaction_date', public.today_ist()::text
       ),
       jsonb_build_array(
         jsonb_build_object('flat_id', (SELECT id FROM public.flats WHERE flat_number = '101'), 'billing_month', public.current_ist_month(), 'amount_paise', 100000),
         jsonb_build_object('flat_id', (SELECT id FROM public.flats WHERE flat_number = '102'), 'billing_month', public.current_ist_month(), 'amount_paise', 100000)
       )
     ) $$,
  '22023', NULL, 'create_transaction rejects multi-flat allocations'
);

-- Allocating to current month triggers contiguous backfill for all 20 flats across [billing_start_month .. current_ist_month]
SELECT lives_ok(
  $$ SELECT public.create_transaction(
       '10000000-0000-0000-0000-000000000003',
       jsonb_build_object(
         'type', 'credit',
         'payment_mode', 'cash',
         'amount_paise', 250000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'monthly_maintenance'),
         'description', 'Flat 101 current month full',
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
  'create_transaction succeeds for current month maintenance allocation'
);

SELECT is(
  (SELECT count(*)::int FROM public.maintenance_monthly_dues WHERE billing_month = public.current_ist_month()),
  20, 'Current month allocation contiguously materializes all 20 flats for current_ist_month()'
);
SELECT is(
  (SELECT count(*)::int FROM public.maintenance_monthly_dues WHERE billing_month = pg_temp.rel_month(-1)),
  20, 'Current month allocation contiguously materializes all 20 flats for billing_start_month (rel_month(-1))'
);

-- ============================================================================
-- 8. Idempotency-FIRST Replay & Narrow Non-Admin Projection
-- ============================================================================
-- 8a. Replay active Treasurer tx with intentionally invalid date/receipt -> idempotency wins FIRST!
DO $$
DECLARE
  v_replay JSONB;
BEGIN
  v_replay := public.create_transaction(
    '10000000-0000-0000-0000-000000000002',
    jsonb_build_object(
      'type', 'debit',
      'payment_mode', 'cash',
      'amount_paise', 999999999999, -- invalid amount
      'transaction_date', '1999-01-01', -- invalid date
      'receipt_storage_path', 'bad/path' -- invalid storage path
    )
  );
  IF (v_replay->>'is_duplicate')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'Expected is_duplicate = true';
  END IF;
  IF (v_replay->>'is_deleted')::boolean IS NOT FALSE THEN
    RAISE EXCEPTION 'Expected is_deleted = false';
  END IF;
  IF NOT (v_replay ? 'transaction') OR NOT (v_replay ? 'allocations') THEN
    RAISE EXCEPTION 'Expected active replay to include transaction and allocations';
  END IF;
  IF (v_replay->'transaction' ? 'delete_reason') OR (v_replay->'transaction' ? 'deleted_by') THEN
    RAISE EXCEPTION 'Non-admin active replay MUST omit delete_reason and deleted_by';
  END IF;
END;
$$;
SELECT pass('Idempotency-FIRST active replay returns narrow projection omitting delete_reason/deleted_by and bypasses field/date/storage checks');

-- 8b. Soft-delete Treasurer tx via treasurer_undo_recent_transaction, then replay as Treasurer
SELECT lives_ok(
  $$ SELECT public.treasurer_undo_recent_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '10000000-0000-0000-0000-000000000003'),
       NULL,
       1
     ) $$,
  'treasurer_undo_recent_transaction succeeds with NULL reason (defaults cleanly)'
);

DO $$
DECLARE
  v_replay JSONB;
BEGIN
  v_replay := public.create_transaction(
    '10000000-0000-0000-0000-000000000003',
    '{}'::jsonb
  );
  IF (v_replay->>'is_duplicate')::boolean IS NOT TRUE
     OR (v_replay->>'is_deleted')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'Expected is_duplicate=true and is_deleted=true, got %', v_replay;
  END IF;
  IF (v_replay ? 'transaction') OR (v_replay ? 'allocations')
     OR (v_replay ? 'delete_reason') OR (v_replay ? 'deleted_by') THEN
    RAISE EXCEPTION 'Non-admin soft-deleted replay MUST omit transaction, allocations, delete_reason, deleted_by; got %', v_replay;
  END IF;
END;
$$;
SELECT pass('Non-admin soft-deleted idempotency replay returns strictly {id, version, is_duplicate, is_deleted}');

-- 8c. Admin replay of soft-deleted Admin tx returns full row including delete_reason & deleted_by
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');
DO $$
DECLARE
  v_created JSONB;
  v_replay JSONB;
BEGIN
  v_created := public.create_transaction(
    '20000000-0000-0000-0000-000000000001',
    jsonb_build_object(
      'type', 'transfer',
      'transfer_direction', 'cash_to_bank',
      'amount_paise', 20000,
      'description', 'Admin tx for replay test',
      'transaction_date', public.today_ist()::text
    )
  );
  PERFORM public.treasurer_undo_recent_transaction((v_created->>'id')::uuid, 'Admin self-undo', 1);

  v_replay := public.create_transaction('20000000-0000-0000-0000-000000000001', '{}'::jsonb);
  IF (v_replay->>'is_duplicate')::boolean IS NOT TRUE
     OR (v_replay->>'is_deleted')::boolean IS NOT TRUE
     OR (v_replay->'transaction'->>'delete_reason') <> 'Admin self-undo'
     OR (v_replay->'transaction'->>'deleted_by') <> '11111111-1111-1111-1111-111111111111' THEN
    RAISE EXCEPTION 'Admin soft-deleted replay should include full transaction with delete_reason/deleted_by, got %', v_replay;
  END IF;
END;
$$;
SELECT pass('Admin soft-deleted idempotency replay includes full transaction with delete_reason and deleted_by');

-- ============================================================================
-- 9. AI Parse Log Linkage, Diff Merge & 3-Way Status
-- ============================================================================
RESET ROLE;
INSERT INTO public.ai_parse_logs (
  id, client_request_id, input_mode, status, parsed_entry_count, raw_text_input, skipped_entry_indices, created_by
)
VALUES
  (
    '30000000-0000-0000-0000-000000000001',
    gen_random_uuid(),
    'text',
    'parsed',
    3,
    'Three entries text',
    ARRAY[2],
    '44444444-4444-4444-4444-444444444444'
  ),
  (
    '30000000-0000-0000-0000-000000000002',
    gen_random_uuid(),
    'text',
    'parsed',
    2,
    'Two entries text',
    '{}',
    '44444444-4444-4444-4444-444444444444'
  );

SET LOCAL ROLE authenticated;

-- Foreign Treasurer2 cannot confirm Treasurer1's AI parse log
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444445');
SELECT throws_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object('type', 'transfer', 'transfer_direction', 'cash_to_bank', 'amount_paise', 10000, 'description', 'Foreign log', 'transaction_date', public.today_ist()::text),
       '[]'::jsonb,
       '30000000-0000-0000-0000-000000000001',
       0,
       '{"edited": true}'::jsonb
     ) $$,
  '42501', NULL, 'Foreign treasurer cannot confirm another treasurer AI parse log'
);

SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');

-- Reject skipped index 2 and out-of-bounds index 3
SELECT throws_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object('type', 'transfer', 'transfer_direction', 'cash_to_bank', 'amount_paise', 10000, 'description', 'Skipped idx', 'transaction_date', public.today_ist()::text),
       '[]'::jsonb,
       '30000000-0000-0000-0000-000000000001',
       2,
       '{}'::jsonb
     ) $$,
  '22023', NULL, 'create_transaction rejects confirming a skipped ai_parse_entry_index'
);
SELECT throws_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object('type', 'transfer', 'transfer_direction', 'cash_to_bank', 'amount_paise', 10000, 'description', 'OOB idx', 'transaction_date', public.today_ist()::text),
       '[]'::jsonb,
       '30000000-0000-0000-0000-000000000001',
       3,
       '{}'::jsonb
     ) $$,
  '22023', NULL, 'create_transaction rejects out-of-bounds ai_parse_entry_index'
);

-- Confirm index 0 of 3-entry log (index 2 skipped) -> status becomes partially_confirmed, diff merged
SELECT lives_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object('type', 'transfer', 'transfer_direction', 'cash_to_bank', 'amount_paise', 10000, 'description', 'AI entry 0', 'transaction_date', public.today_ist()::text),
       '[]'::jsonb,
       '30000000-0000-0000-0000-000000000001',
       0,
       '{"amount_paise": {"before": 9000, "after": 10000}}'::jsonb
     ) $$,
  'Confirming AI entry 0 succeeds'
);
SELECT is(
  (SELECT status FROM public.ai_parse_logs WHERE id = '30000000-0000-0000-0000-000000000001'),
  'partially_confirmed', '3-entry log transitions to partially_confirmed after entry 0 confirmed'
);
SELECT is(
  (SELECT final_confirmed_diff->'0'->'amount_paise'->>'after' FROM public.ai_parse_logs WHERE id = '30000000-0000-0000-0000-000000000001'),
  '10000', 'final_confirmed_diff merges entry 0 diff under key "0"'
);

-- Duplicate active confirmation of index 0 rejected (23505)
SELECT throws_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object('type', 'transfer', 'transfer_direction', 'cash_to_bank', 'amount_paise', 10000, 'description', 'Dup entry 0', 'transaction_date', public.today_ist()::text),
       '[]'::jsonb,
       '30000000-0000-0000-0000-000000000001',
       0,
       '{}'::jsonb
     ) $$,
  '23505', NULL, 'Duplicate active confirmation of same ai_parse_entry_index rejected'
);

-- Confirm index 1 -> all 3 resolved (0,1 confirmed + 2 skipped) -> terminal status stays partially_confirmed
SELECT lives_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object('type', 'transfer', 'transfer_direction', 'cash_to_bank', 'amount_paise', 12000, 'description', 'AI entry 1', 'transaction_date', public.today_ist()::text),
       '[]'::jsonb,
       '30000000-0000-0000-0000-000000000001',
       1,
       '{"edited": false}'::jsonb
     ) $$,
  'Confirming AI entry 1 succeeds'
);
SELECT is(
  (SELECT status FROM public.ai_parse_logs WHERE id = '30000000-0000-0000-0000-000000000001'),
  'partially_confirmed', '3-way terminal status: mix of confirmed + skipped stays partially_confirmed'
);

-- 2-entry log with 0 skipped: confirming both -> confirmed
SELECT lives_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object('type', 'transfer', 'transfer_direction', 'cash_to_bank', 'amount_paise', 5000, 'description', 'Log2 entry 0', 'transaction_date', public.today_ist()::text),
       '[]'::jsonb,
       '30000000-0000-0000-0000-000000000002',
       0,
       '{}'::jsonb
     ) $$,
  'Confirming 2-entry log index 0 succeeds'
);
SELECT is(
  (SELECT status FROM public.ai_parse_logs WHERE id = '30000000-0000-0000-0000-000000000002'),
  'partially_confirmed', '2-entry log is partially_confirmed after 1 of 2 confirmed'
);
SELECT lives_ok(
  $$ SELECT public.create_transaction(
       gen_random_uuid(),
       jsonb_build_object('type', 'transfer', 'transfer_direction', 'cash_to_bank', 'amount_paise', 6000, 'description', 'Log2 entry 1', 'transaction_date', public.today_ist()::text),
       '[]'::jsonb,
       '30000000-0000-0000-0000-000000000002',
       1,
       '{}'::jsonb
     ) $$,
  'Confirming 2-entry log index 1 succeeds'
);
SELECT is(
  (SELECT status FROM public.ai_parse_logs WHERE id = '30000000-0000-0000-0000-000000000002'),
  'confirmed', '2-entry log transitions to confirmed when all entries are confirmed'
);

-- ============================================================================
-- 10. attach_transaction_receipt Tests
-- ============================================================================
-- Treasurer1 creates a tx without receipt (already have client_request_id ...0002 with receipt NULL)
-- Treasurer2 cannot attach receipt to Treasurer1's tx
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444445');
SELECT throws_ok(
  $$ SELECT public.attach_transaction_receipt(
       (SELECT id FROM public.transactions WHERE client_request_id = '10000000-0000-0000-0000-000000000002'),
       '44444444-4444-4444-4444-444444444445/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa9.jpg',
       1
     ) $$,
  '42501', NULL, 'Treasurer cannot attach receipt to another user transaction'
);

SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');
-- Version mismatch rejected (40001)
SELECT throws_ok(
  $$ SELECT public.attach_transaction_receipt(
       (SELECT id FROM public.transactions WHERE client_request_id = '10000000-0000-0000-0000-000000000002'),
       '44444444-4444-4444-4444-444444444444/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2.png',
       99
     ) $$,
  '40001', NULL, 'attach_transaction_receipt rejects version mismatch'
);

-- Missing storage blob raises STORAGE_OBJECT_NOT_FOUND
SELECT throws_ok(
  $$ SELECT public.attach_transaction_receipt(
       (SELECT id FROM public.transactions WHERE client_request_id = '10000000-0000-0000-0000-000000000002'),
       '44444444-4444-4444-4444-444444444444/cccccccc-cccc-cccc-cccc-cccccccccccc.png',
       1
     ) $$,
  'P0002', 'STORAGE_OBJECT_NOT_FOUND: receipt object (44444444-4444-4444-4444-444444444444/cccccccc-cccc-cccc-cccc-cccccccccccc.png) does not exist in receipts bucket', 'attach_transaction_receipt raises STORAGE_OBJECT_NOT_FOUND when blob missing'
);

-- Valid attach by Treasurer1 succeeds, bumps version to 2, writes audit_logs
SELECT is(
  (public.attach_transaction_receipt(
    (SELECT id FROM public.transactions WHERE client_request_id = '10000000-0000-0000-0000-000000000002'),
    '44444444-4444-4444-4444-444444444444/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2.png',
    1
  )->>'version')::int,
  2, 'attach_transaction_receipt succeeds and increments version to 2'
);

-- Append-only: second attach rejected (22023)
SELECT throws_ok(
  $$ SELECT public.attach_transaction_receipt(
       (SELECT id FROM public.transactions WHERE client_request_id = '10000000-0000-0000-0000-000000000002'),
       '44444444-4444-4444-4444-444444444444/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2.png',
       2
     ) $$,
  '22023', NULL, 'attach_transaction_receipt rejects overwriting existing receipt (append-only)'
);

-- Admin CAN attach receipt to another user's active tx
SELECT lives_ok(
  $$ SELECT public.create_transaction(
       '10000000-0000-0000-0000-000000000004',
       jsonb_build_object('type', 'transfer', 'transfer_direction', 'cash_to_bank', 'amount_paise', 7000, 'description', 'For admin receipt attach', 'transaction_date', public.today_ist()::text)
     ) $$,
  'Treasurer creates tx without receipt for admin attach test'
);
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');
SELECT is(
  (public.attach_transaction_receipt(
    (SELECT id FROM public.transactions WHERE client_request_id = '10000000-0000-0000-0000-000000000004'),
    '11111111-1111-1111-1111-111111111111/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1.webp',
    1
  )->>'version')::int,
  2, 'Admin can attach receipt to another user active transaction'
);
SELECT is(
  (SELECT count(*)::int FROM public.audit_logs WHERE action = 'attach_receipt'),
  2, 'attach_transaction_receipt writes audit_logs rows'
);

-- ============================================================================
-- 11. flag_transaction Tests
-- ============================================================================
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');

-- Blank flag note rejected
SELECT throws_ok(
  $$ SELECT public.flag_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '10000000-0000-0000-0000-000000000001'),
       '   ',
       1
     ) $$,
  '22023', NULL, 'flag_transaction rejects blank flag note'
);

-- Version mismatch rejected
SELECT throws_ok(
  $$ SELECT public.flag_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '10000000-0000-0000-0000-000000000001'),
       'Wrong amount entered',
       99
     ) $$,
  '40001', NULL, 'flag_transaction rejects version mismatch'
);

-- Valid flag succeeds, increments version, writes audit_logs
SELECT is(
  (public.flag_transaction(
    (SELECT id FROM public.transactions WHERE client_request_id = '10000000-0000-0000-0000-000000000001'),
    '  Wrong amount entered  ',
    1
  )->>'flag_note'),
  'Wrong amount entered', 'flag_transaction trims flag_note and succeeds'
);

-- Reject flagging already-flagged tx
SELECT throws_ok(
  $$ SELECT public.flag_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '10000000-0000-0000-0000-000000000001'),
       'Second flag',
       2
     ) $$,
  '22023', NULL, 'flag_transaction rejects already-flagged transaction'
);

-- Reject flagging soft-deleted tx
SELECT throws_ok(
  $$ SELECT public.flag_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '10000000-0000-0000-0000-000000000003'),
       'Flag deleted',
       2
     ) $$,
  '22023', NULL, 'flag_transaction rejects soft-deleted transaction'
);

-- ============================================================================
-- 12. treasurer_undo_recent_transaction Tests (Window, Owner, Edit Block, Bilateral Guard, Flag Clear)
-- ============================================================================
-- 12a. Flagged tx undone within 2m clears flag columns & logs audit with allocations
SELECT is(
  (public.treasurer_undo_recent_transaction(
    (SELECT id FROM public.transactions WHERE client_request_id = '10000000-0000-0000-0000-000000000001'),
    'Wrong amount',
    2
  )->>'version')::int,
  3, 'treasurer_undo_recent_transaction succeeds on flagged own tx within 2m and clears flag'
);

-- 12b. Admin cannot quick-undo Treasurer1's tx (own entry only!)
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');
SELECT throws_ok(
  $$ SELECT public.treasurer_undo_recent_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '10000000-0000-0000-0000-000000000002'),
       'Not mine',
       2
     ) $$,
  '42501', NULL, 'treasurer_undo_recent_transaction rejects undoing another user transaction'
);

-- 12c. Expired (> 120s) window rejected
RESET ROLE;
UPDATE public.transactions
SET created_at = now() - interval '121 seconds'
WHERE client_request_id = '10000000-0000-0000-0000-000000000004';

SET LOCAL ROLE authenticated;
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');
SELECT throws_ok(
  $$ SELECT public.treasurer_undo_recent_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '10000000-0000-0000-0000-000000000004'),
       'Too late',
       2
     ) $$,
  '42501', NULL, 'treasurer_undo_recent_transaction rejects after 2-minute window expires'
);

-- 12d. Prior Admin edit blocks quick undo
SELECT lives_ok(
  $$ SELECT public.create_transaction(
       '10000000-0000-0000-0000-000000000005',
       jsonb_build_object('type', 'transfer', 'transfer_direction', 'cash_to_bank', 'amount_paise', 8000, 'description', 'Prior edit test', 'transaction_date', public.today_ist()::text)
     ) $$,
  'Treasurer creates tx for prior-admin-edit undo block test'
);

RESET ROLE;
INSERT INTO public.audit_logs (entity_type, entity_id, action, reason, before_json, after_json, actor_id)
VALUES (
  'transaction',
  (SELECT id::text FROM public.transactions WHERE client_request_id = '10000000-0000-0000-0000-000000000005'),
  'edit',
  'Admin edited description',
  '{}'::jsonb,
  '{}'::jsonb,
  '11111111-1111-1111-1111-111111111111'
);

SET LOCAL ROLE authenticated;
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');
SELECT throws_ok(
  $$ SELECT public.treasurer_undo_recent_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '10000000-0000-0000-0000-000000000005'),
       'Undo after admin edit',
       1
     ) $$,
  '42501', NULL, 'treasurer_undo_recent_transaction rejects when prior Admin edit exists in audit_logs'
);

-- 12e. Bilateral underflow guard: refund exists against flat 101 rel_month(2), so undoing the credit would make net_active < 0
RESET ROLE;
DO $$
DECLARE
  v_refund_tx_id UUID;
  v_flat_101 UUID := (SELECT id FROM public.flats WHERE flat_number = '101');
  v_refund_cat UUID := (SELECT id FROM public.categories WHERE slug = 'maintenance_refund');
BEGIN
  INSERT INTO public.transactions (
    client_request_id, type, payment_mode, amount_paise, category_id,
    description, transaction_date, created_by, updated_by
  )
  VALUES (
    gen_random_uuid(), 'debit', 'upi_bank', 50000, v_refund_cat,
    'Partial refund for flat 101 advance', public.today_ist(),
    '11111111-1111-1111-1111-111111111111', '11111111-1111-1111-1111-111111111111'
  )
  RETURNING id INTO v_refund_tx_id;

  INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
  VALUES (v_refund_tx_id, v_flat_101, pg_temp.rel_month(2), -50000);
END;
$$;

SET LOCAL ROLE authenticated;
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');
SELECT throws_ok(
  $$ SELECT public.treasurer_undo_recent_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '10000000-0000-0000-0000-000000000002'),
       'Undo refunded credit',
       2
     ) $$,
  '23514', NULL, 'treasurer_undo_recent_transaction rejects when undo would violate bilateral invariant (net_active < 0)'
);

-- Verify audit_logs for treasurer_undo contains nested allocations array
RESET ROLE;
SELECT ok(
  (SELECT (before_json ? 'allocations') AND (after_json ? 'allocations')
   FROM public.audit_logs
   WHERE action = 'treasurer_undo'
     AND entity_id = (SELECT id::text FROM public.transactions WHERE client_request_id = '10000000-0000-0000-0000-000000000003')
   LIMIT 1),
  'treasurer_undo audit_logs record includes nested allocations in before_json and after_json'
);
SELECT is(
  (SELECT reason
   FROM public.audit_logs
   WHERE action = 'treasurer_undo'
     AND entity_id = (SELECT id::text FROM public.transactions WHERE client_request_id = '10000000-0000-0000-0000-000000000003')
   LIMIT 1),
  'Treasurer quick undo within 2-minute window',
  'treasurer_undo audit_logs records default reason when NULL/blank supplied'
);

SELECT * FROM finish();
ROLLBACK;

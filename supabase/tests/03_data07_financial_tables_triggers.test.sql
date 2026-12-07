-- pgTAP test suite for Sprint 2 Ticket DATA-07:
-- Financial & AI Tables DDL, Private app_internal Helpers,
-- Dual-Table DEFERRABLE Bilateral Constraint Triggers, Direct-DML Revokes & 6-Role RLS Matrix.

BEGIN;

SET LOCAL client_min_messages = warning;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
RESET client_min_messages;
SET LOCAL search_path = public, extensions, pg_catalog;

SELECT plan(147);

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
-- 1. Tables, RLS Enabled, Required Indexes & app_internal Hardening
-- ============================================================================
SELECT has_table('public', 'ai_parse_logs', 'ai_parse_logs table exists');
SELECT has_table('public', 'transactions', 'transactions table exists');
SELECT has_table('public', 'maintenance_monthly_dues', 'maintenance_monthly_dues table exists');
SELECT has_table('public', 'maintenance_allocations', 'maintenance_allocations table exists');

SELECT is(
  (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public'
     AND c.relname IN ('ai_parse_logs', 'transactions', 'maintenance_monthly_dues', 'maintenance_allocations')
     AND c.relrowsecurity = true),
  4,
  'RLS is enabled on all 4 Sprint 2 tables'
);

-- Required indexes
SELECT has_index('public', 'transactions', 'transactions_active_ledger_idx', 'transactions has active ledger cursor index');
SELECT has_index('public', 'transactions', 'transactions_active_flagged_idx', 'transactions has active flagged queue index');
SELECT has_index('public', 'transactions', 'transactions_ai_parse_entry_active_uidx', 'transactions has partial unique (ai_parse_log_id, ai_parse_entry_index)');
SELECT has_index('public', 'transactions', 'transactions_receipt_storage_path_uidx', 'transactions has partial unique (receipt_storage_path)');
SELECT has_index('public', 'transactions', 'transactions_created_by_request_uniq', 'transactions has unique (created_by, client_request_id)');

SELECT has_index('public', 'maintenance_allocations', 'maintenance_allocations_month_flat_idx', 'maintenance_allocations has (billing_month, flat_id) index');
SELECT has_index('public', 'maintenance_allocations', 'maintenance_allocations_tx_idx', 'maintenance_allocations has (transaction_id) index');
SELECT has_index('public', 'maintenance_allocations', 'maintenance_allocations_tx_flat_month_uniq', 'maintenance_allocations has unique (transaction_id, flat_id, billing_month)');

SELECT has_index('public', 'maintenance_monthly_dues', 'maintenance_monthly_dues_flat_month_uniq', 'maintenance_monthly_dues has unique (flat_id, billing_month)');
SELECT has_index('public', 'maintenance_monthly_dues', 'maintenance_monthly_dues_month_flat_idx', 'maintenance_monthly_dues has (billing_month, flat_id) index');

SELECT has_index('public', 'ai_parse_logs', 'ai_parse_logs_created_by_created_idx', 'ai_parse_logs has (created_by, created_at DESC) index');
SELECT has_index('public', 'ai_parse_logs', 'ai_parse_logs_created_by_request_uniq', 'ai_parse_logs has unique (created_by, client_request_id)');
SELECT has_index('public', 'ai_parse_logs', 'ai_parse_logs_audio_path_active_uidx', 'ai_parse_logs has partial unique (audio_storage_path) where status <> failed');

-- app_internal functions & SECURITY DEFINER / search_path / privilege hardening
SELECT has_function('app_internal', 'ensure_single_flat_due', ARRAY['uuid', 'text'], 'app_internal.ensure_single_flat_due exists');
SELECT has_function('app_internal', 'ensure_monthly_dues_through', ARRAY['text'], 'app_internal.ensure_monthly_dues_through exists');

SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'app_internal.ensure_single_flat_due(uuid, text)'::regprocedure),
  true,
  'ensure_single_flat_due is SECURITY DEFINER'
);
SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=pg_catalog, public'] FROM pg_proc WHERE oid = 'app_internal.ensure_single_flat_due(uuid, text)'::regprocedure),
  'ensure_single_flat_due pins search_path = pg_catalog, public'
);
SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'app_internal.ensure_monthly_dues_through(text)'::regprocedure),
  true,
  'ensure_monthly_dues_through is SECURITY DEFINER'
);
SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=pg_catalog, public'] FROM pg_proc WHERE oid = 'app_internal.ensure_monthly_dues_through(text)'::regprocedure),
  'ensure_monthly_dues_through pins search_path = pg_catalog, public'
);

SELECT ok(NOT has_function_privilege('anon', 'app_internal.ensure_single_flat_due(uuid, text)', 'EXECUTE'), 'anon cannot execute ensure_single_flat_due');
SELECT ok(NOT has_function_privilege('authenticated', 'app_internal.ensure_single_flat_due(uuid, text)', 'EXECUTE'), 'authenticated cannot execute ensure_single_flat_due');
SELECT ok(NOT has_function_privilege('anon', 'app_internal.ensure_monthly_dues_through(text)', 'EXECUTE'), 'anon cannot execute ensure_monthly_dues_through');
SELECT ok(NOT has_function_privilege('authenticated', 'app_internal.ensure_monthly_dues_through(text)', 'EXECUTE'), 'authenticated cannot execute ensure_monthly_dues_through');
SELECT ok(NOT has_function_privilege('authenticated', 'app_internal.trg_transactions_validate_allocations()', 'EXECUTE'), 'authenticated cannot execute transactions constraint trigger fn');
SELECT ok(NOT has_function_privilege('authenticated', 'app_internal.trg_maintenance_allocations_validate()', 'EXECUTE'), 'authenticated cannot execute allocations constraint trigger fn');

-- ============================================================================
-- 2. Fixture Users (admin, pending, member, treasurer1, treasurer2, revoked)
-- ============================================================================
INSERT INTO auth.users (id, instance_id, aud, role, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'admin.local@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Admin User"}'::jsonb, now(), now()),
  ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'pending.s2@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Pending User"}'::jsonb, now(), now()),
  ('33333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'member.s2@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Member User"}'::jsonb, now(), now()),
  ('44444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'treasurer1.s2@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Treasurer One"}'::jsonb, now(), now()),
  ('44444444-4444-4444-4444-444444444445', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'treasurer2.s2@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Treasurer Two"}'::jsonb, now(), now()),
  ('55555555-5555-5555-5555-555555555555', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'revoked.s2@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Revoked User"}'::jsonb, now(), now());

UPDATE public.users SET role = 'member', flat_id = (SELECT id FROM public.flats WHERE flat_number = '101')
WHERE id = '33333333-3333-3333-3333-333333333333';
UPDATE public.users SET role = 'treasurer', flat_id = (SELECT id FROM public.flats WHERE flat_number = '102')
WHERE id = '44444444-4444-4444-4444-444444444444';
UPDATE public.users SET role = 'treasurer', flat_id = (SELECT id FROM public.flats WHERE flat_number = '103')
WHERE id = '44444444-4444-4444-4444-444444444445';
UPDATE public.users SET role = 'revoked', revoked_at = now()
WHERE id = '55555555-5555-5555-5555-555555555555';

-- Runtime 42501 checks for app_internal helpers from anon & authenticated (member/treasurer/admin)
SELECT pg_temp.set_auth_user(NULL);
SELECT throws_ok(
  $$SET LOCAL ROLE anon; SELECT app_internal.ensure_monthly_dues_through('2026-12')$$,
  '42501',
  NULL,
  'anon calling app_internal.ensure_monthly_dues_through raises 42501'
);
SELECT pg_temp.set_auth_user('33333333-3333-3333-3333-333333333333');
SELECT throws_ok(
  $$SET LOCAL ROLE authenticated; SELECT app_internal.ensure_monthly_dues_through('2026-12')$$,
  '42501',
  NULL,
  'member calling app_internal.ensure_monthly_dues_through raises 42501'
);
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');
SELECT throws_ok(
  $$SET LOCAL ROLE authenticated; SELECT app_internal.ensure_single_flat_due((SELECT id FROM public.flats WHERE flat_number = '101'), '2026-12')$$,
  '42501',
  NULL,
  'treasurer calling app_internal.ensure_single_flat_due raises 42501'
);
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');
SELECT throws_ok(
  $$SET LOCAL ROLE authenticated; SELECT app_internal.ensure_monthly_dues_through('2026-12')$$,
  '42501',
  NULL,
  'admin calling app_internal.ensure_monthly_dues_through raises 42501'
);

-- ============================================================================
-- 3. app_internal.ensure_monthly_dues_through & ensure_single_flat_due Tests
-- ============================================================================
UPDATE public.app_settings
SET billing_start_month = '2026-10',
    default_monthly_fee_paise = 250000
WHERE id = 1;

UPDATE public.flats SET fee_override_paise = 0 WHERE flat_number = '102';
UPDATE public.flats SET fee_override_paise = 300000 WHERE flat_number = '103';

SELECT lives_ok(
  $$SELECT app_internal.ensure_monthly_dues_through('2026-09')$$,
  'ensure_monthly_dues_through with cutoff < billing_start_month succeeds as no-op'
);
SELECT is(
  (SELECT count(*)::int FROM public.maintenance_monthly_dues),
  0,
  'ensure_monthly_dues_through no-op inserts 0 rows'
);

SELECT throws_ok(
  $$SELECT app_internal.ensure_monthly_dues_through('2026-13')$$,
  '22023',
  NULL,
  'ensure_monthly_dues_through rejects invalid YYYY-MM'
);

SELECT lives_ok(
  $$SELECT app_internal.ensure_monthly_dues_through('2026-11')$$,
  'ensure_monthly_dues_through(2026-11) materializes 2026-10 and 2026-11'
);
SELECT is(
  (SELECT count(*)::int FROM public.maintenance_monthly_dues),
  40,
  'ensure_monthly_dues_through created 20 flats * 2 months = 40 rows'
);
SELECT is(
  (SELECT count(*)::int FROM public.maintenance_monthly_dues WHERE updated_by IS NOT NULL OR override_reason IS NOT NULL),
  0,
  'Auto-snapshotted dues have updated_by IS NULL and override_reason IS NULL'
);
SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '101') AND billing_month = '2026-10'),
  250000::bigint,
  'Default flat inherits default_monthly_fee_paise'
);
SELECT is(
  (SELECT is_exempt FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '102') AND billing_month = '2026-10'),
  true,
  'Flat with fee_override_paise = 0 is auto-snapshotted with is_exempt = true'
);
SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '103') AND billing_month = '2026-10'),
  300000::bigint,
  'Flat with fee_override_paise = 300000 uses override'
);

-- Prove idempotency (ON CONFLICT DO NOTHING preserves existing overrides)
UPDATE public.maintenance_monthly_dues
SET due_paise = 200000,
    override_reason = 'Manual discount',
    updated_by = '11111111-1111-1111-1111-111111111111'
WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '101')
  AND billing_month = '2026-10';

SELECT lives_ok(
  $$SELECT app_internal.ensure_monthly_dues_through('2026-12')$$,
  'ensure_monthly_dues_through(2026-12) runs idempotently'
);
SELECT is(
  (SELECT count(*)::int FROM public.maintenance_monthly_dues),
  60,
  'Total materialized rows is now 20 * 3 = 60'
);
SELECT is(
  (SELECT due_paise FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '101') AND billing_month = '2026-10'),
  200000::bigint,
  'ON CONFLICT DO NOTHING preserved existing overridden due_paise'
);

-- Single-flat advance materialization
SELECT lives_ok(
  $$SELECT app_internal.ensure_single_flat_due((SELECT id FROM public.flats WHERE flat_number = '101'), '2027-01')$$,
  'ensure_single_flat_due materializes single future row'
);
SELECT is(
  (SELECT count(*)::int FROM public.maintenance_monthly_dues WHERE billing_month = '2027-01'),
  1,
  'Only 1 flat is materialized for future month 2027-01'
);
SELECT lives_ok(
  $$SELECT app_internal.ensure_single_flat_due((SELECT id FROM public.flats WHERE flat_number = '101'), '2027-01')$$,
  'ensure_single_flat_due is idempotent on repeat call'
);
SELECT throws_ok(
  $$SELECT app_internal.ensure_single_flat_due('99999999-9999-9999-9999-999999999999', '2027-01')$$,
  'P0002',
  NULL,
  'ensure_single_flat_due raises P0002 for missing flat'
);

-- ============================================================================
-- 4. Table Constraints (CHECKs, UNIQUEs, Partial UNIQUEs, Composite FKs)
-- ============================================================================

-- 4a. ai_parse_logs constraints
SELECT throws_ok(
  $$INSERT INTO public.ai_parse_logs (client_request_id, input_mode, status, raw_text_input, created_by)
    VALUES ('a0000000-0000-0000-0000-000000000001', 'sms', 'parsed', 'hi', '44444444-4444-4444-4444-444444444444')$$,
  '23514', NULL, 'ai_parse_logs rejects invalid input_mode'
);
SELECT throws_ok(
  $$INSERT INTO public.ai_parse_logs (client_request_id, input_mode, status, raw_text_input, created_by)
    VALUES ('a0000000-0000-0000-0000-000000000002', 'text', 'pending', 'hi', '44444444-4444-4444-4444-444444444444')$$,
  '23514', NULL, 'ai_parse_logs rejects invalid status'
);
SELECT throws_ok(
  $$INSERT INTO public.ai_parse_logs (client_request_id, input_mode, status, parsed_entry_count, raw_text_input, created_by)
    VALUES ('a0000000-0000-0000-0000-000000000003', 'text', 'parsed', 11, 'hi', '44444444-4444-4444-4444-444444444444')$$,
  '23514', NULL, 'ai_parse_logs rejects parsed_entry_count > 10'
);
SELECT throws_ok(
  $$INSERT INTO public.ai_parse_logs (client_request_id, input_mode, status, latency_ms, raw_text_input, created_by)
    VALUES ('a0000000-0000-0000-0000-000000000004', 'text', 'parsed', -5, 'hi', '44444444-4444-4444-4444-444444444444')$$,
  '23514', NULL, 'ai_parse_logs rejects negative latency_ms'
);
SELECT throws_ok(
  $$INSERT INTO public.ai_parse_logs (client_request_id, input_mode, status, created_by)
    VALUES ('a0000000-0000-0000-0000-000000000005', 'voice', 'parsed', '44444444-4444-4444-4444-444444444444')$$,
  '23514', NULL, 'ai_parse_logs rejects voice mode without audio_storage_path or audio_purged_at'
);
SELECT throws_ok(
  $$INSERT INTO public.ai_parse_logs (client_request_id, input_mode, status, raw_text_input, audio_storage_path, created_by)
    VALUES ('a0000000-0000-0000-0000-000000000006', 'text', 'parsed', 'hi', 'u/a.m4a', '44444444-4444-4444-4444-444444444444')$$,
  '23514', NULL, 'ai_parse_logs rejects text mode with audio_storage_path'
);

-- Purged voice log succeeds
SELECT lives_ok(
  $$INSERT INTO public.ai_parse_logs (id, client_request_id, input_mode, status, audio_purged_at, created_by)
    VALUES ('b0000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-000000000010', 'voice', 'discarded', now(), '44444444-4444-4444-4444-444444444444')$$,
  'ai_parse_logs allows purged voice row (audio_storage_path NULL, audio_purged_at NOT NULL)'
);

-- Partial unique audio_storage_path: failed -> parsed retry succeeds, second non-failed fails
SELECT lives_ok(
  $$INSERT INTO public.ai_parse_logs (id, client_request_id, input_mode, status, audio_storage_path, created_by)
    VALUES ('b0000000-0000-0000-0000-000000000002', 'a0000000-0000-0000-0000-000000000011', 'voice', 'failed', '44444444-4444-4444-4444-444444444444/retry.m4a', '44444444-4444-4444-4444-444444444444')$$,
  'ai_parse_logs accepts failed voice attempt'
);
SELECT lives_ok(
  $$INSERT INTO public.ai_parse_logs (id, client_request_id, input_mode, status, parsed_entry_count, audio_storage_path, created_by)
    VALUES ('b0000000-0000-0000-0000-000000000003', 'a0000000-0000-0000-0000-000000000012', 'voice', 'parsed', 2, '44444444-4444-4444-4444-444444444444/retry.m4a', '44444444-4444-4444-4444-444444444444')$$,
  'ai_parse_logs allows retrying same audio_storage_path after failed status'
);
SELECT throws_ok(
  $$INSERT INTO public.ai_parse_logs (client_request_id, input_mode, status, audio_storage_path, created_by)
    VALUES ('a0000000-0000-0000-0000-000000000013', 'voice', 'confirmed', '44444444-4444-4444-4444-444444444444/retry.m4a', '44444444-4444-4444-4444-444444444444')$$,
  '23505', NULL, 'ai_parse_logs rejects duplicate audio_storage_path when status <> failed'
);
SELECT throws_ok(
  $$INSERT INTO public.ai_parse_logs (client_request_id, input_mode, status, raw_text_input, created_by)
    VALUES ('a0000000-0000-0000-0000-000000000012', 'text', 'parsed', 'dup req id', '44444444-4444-4444-4444-444444444444')$$,
  '23505', NULL, 'ai_parse_logs enforces UNIQUE (created_by, client_request_id)'
);

-- Seed a second treasurer's ai_parse_log for RLS isolation tests later
INSERT INTO public.ai_parse_logs (id, client_request_id, input_mode, status, raw_text_input, created_by)
VALUES ('b0000000-0000-0000-0000-000000000004', 'a0000000-0000-0000-0000-000000000020', 'text', 'parsed', 'Water tanker 12000', '44444444-4444-4444-4444-444444444445');

-- 4b. transactions CHECK, composite FK, and partial UNIQUE constraints
SELECT throws_ok(
  $$INSERT INTO public.transactions (client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, created_by, updated_by)
    VALUES ('c0000000-0000-0000-0000-000000000001', 'debit', 'cash', 0, (SELECT id FROM public.categories WHERE slug = 'water_tanker'), 'Zero', '2026-11-01', '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444')$$,
  '23514', NULL, 'transactions rejects amount_paise = 0'
);
SELECT throws_ok(
  $$INSERT INTO public.transactions (client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, created_by, updated_by)
    VALUES ('c0000000-0000-0000-0000-000000000002', 'debit', 'cash', 1000000001, (SELECT id FROM public.categories WHERE slug = 'water_tanker'), 'Too huge', '2026-11-01', '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444')$$,
  '23514', NULL, 'transactions rejects amount_paise > 1000000000'
);
SELECT throws_ok(
  $$INSERT INTO public.transactions (client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, created_by, updated_by)
    VALUES ('c0000000-0000-0000-0000-000000000003', 'debit', 'cash', 1000, (SELECT id FROM public.categories WHERE slug = 'water_tanker'), '   ', '2026-11-01', '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444')$$,
  '23514', NULL, 'transactions rejects blank description'
);
SELECT throws_ok(
  $$INSERT INTO public.transactions (client_request_id, type, transfer_direction, payment_mode, amount_paise, description, transaction_date, created_by, updated_by)
    VALUES ('c0000000-0000-0000-0000-000000000004', 'transfer', 'cash_to_bank', 'cash', 1000, 'Bad transfer', '2026-11-01', '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444')$$,
  '23514', NULL, 'transactions rejects transfer with non-null payment_mode'
);
SELECT throws_ok(
  $$INSERT INTO public.transactions (client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, created_by, updated_by)
    VALUES ('c0000000-0000-0000-0000-000000000005', 'credit', 'cash', 1000, (SELECT id FROM public.categories WHERE slug = 'water_tanker'), 'Wrong kind', '2026-11-01', '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444')$$,
  '23503', NULL, 'transactions composite FK rejects credit with debit category'
);
SELECT throws_ok(
  $$INSERT INTO public.transactions (client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, is_flagged, flag_note, flagged_by, flagged_at, deleted_at, deleted_by, delete_reason, created_by, updated_by)
    VALUES ('c0000000-0000-0000-0000-000000000006', 'debit', 'cash', 1000, (SELECT id FROM public.categories WHERE slug = 'water_tanker'), 'Deleted+Flagged', '2026-11-01', true, 'Note', '44444444-4444-4444-4444-444444444444', now(), now(), '11111111-1111-1111-1111-111111111111', 'Reason', '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444')$$,
  '23514', NULL, 'transactions rejects deleted row with is_flagged = true'
);
SELECT throws_ok(
  $$INSERT INTO public.transactions (client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, is_flagged, flag_note, flagged_by, flagged_at, created_by, updated_by)
    VALUES ('c0000000-0000-0000-0000-000000000007', 'debit', 'cash', 1000, (SELECT id FROM public.categories WHERE slug = 'water_tanker'), 'Blank flag', '2026-11-01', true, '  ', '44444444-4444-4444-4444-444444444444', now(), '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444')$$,
  '23514', NULL, 'transactions rejects is_flagged = true with blank flag_note'
);
SELECT throws_ok(
  $$INSERT INTO public.transactions (client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, ai_parse_log_id, ai_parse_entry_index, created_by, updated_by)
    VALUES ('c0000000-0000-0000-0000-000000000008', 'debit', 'cash', 1000, (SELECT id FROM public.categories WHERE slug = 'water_tanker'), 'Neg idx', '2026-11-01', 'b0000000-0000-0000-0000-000000000003', -1, '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444')$$,
  '23514', NULL, 'transactions rejects negative ai_parse_entry_index'
);

-- Valid debit with receipt & ai_parse_log link
SELECT lives_ok(
  $$INSERT INTO public.transactions (id, client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, receipt_storage_path, ai_parse_log_id, ai_parse_entry_index, created_by, updated_by)
    VALUES ('d0000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000010', 'debit', 'cash', 1200000, (SELECT id FROM public.categories WHERE slug = 'water_tanker'), 'Water tanker', '2026-11-01', '44444444-4444-4444-4444-444444444444/rcpt1.jpg', 'b0000000-0000-0000-0000-000000000003', 0, '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444');
    SET CONSTRAINTS ALL IMMEDIATE;$$,
  'Valid non-maintenance debit with receipt and ai_parse_log inserts cleanly'
);
SET CONSTRAINTS ALL DEFERRED;

-- Duplicate receipt_storage_path rejected globally
SELECT throws_ok(
  $$INSERT INTO public.transactions (client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, receipt_storage_path, created_by, updated_by)
    VALUES ('c0000000-0000-0000-0000-000000000011', 'debit', 'cash', 50000, (SELECT id FROM public.categories WHERE slug = 'water_tanker'), 'Dup rcpt', '2026-11-01', '44444444-4444-4444-4444-444444444444/rcpt1.jpg', '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444')$$,
  '23505', NULL, 'transactions enforces unique receipt_storage_path'
);

-- Duplicate active (ai_parse_log_id, ai_parse_entry_index) rejected
SELECT throws_ok(
  $$INSERT INTO public.transactions (client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, ai_parse_log_id, ai_parse_entry_index, created_by, updated_by)
    VALUES ('c0000000-0000-0000-0000-000000000012', 'debit', 'cash', 50000, (SELECT id FROM public.categories WHERE slug = 'water_tanker'), 'Dup ai entry', '2026-11-01', 'b0000000-0000-0000-0000-000000000003', 0, '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444')$$,
  '23505', NULL, 'transactions enforces unique active (ai_parse_log_id, ai_parse_entry_index)'
);

-- Soft-deleted row with same (ai_parse_log_id, ai_parse_entry_index) is allowed by partial unique index
SELECT lives_ok(
  $$INSERT INTO public.transactions (client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, ai_parse_log_id, ai_parse_entry_index, deleted_at, deleted_by, delete_reason, created_by, updated_by)
    VALUES ('c0000000-0000-0000-0000-000000000013', 'debit', 'cash', 50000, (SELECT id FROM public.categories WHERE slug = 'water_tanker'), 'Deleted ai entry', '2026-11-01', 'b0000000-0000-0000-0000-000000000003', 0, now(), '11111111-1111-1111-1111-111111111111', 'Superseded', '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444');
    SET CONSTRAINTS ALL IMMEDIATE;$$,
  'Soft-deleted transaction does not collide with active (ai_parse_log_id, ai_parse_entry_index)'
);
SET CONSTRAINTS ALL DEFERRED;

-- 4c. maintenance_monthly_dues & maintenance_allocations constraints
SELECT throws_ok(
  $$INSERT INTO public.maintenance_monthly_dues (flat_id, billing_month, due_paise, is_exempt, resident_name_snapshot)
    VALUES ((SELECT id FROM public.flats WHERE flat_number = '101'), '2027-02', 250000, true, 'Test')$$,
  '23514', NULL, 'maintenance_monthly_dues enforces is_exempt = (due_paise = 0) when due > 0'
);
SELECT throws_ok(
  $$INSERT INTO public.maintenance_monthly_dues (flat_id, billing_month, due_paise, is_exempt, resident_name_snapshot)
    VALUES ((SELECT id FROM public.flats WHERE flat_number = '101'), '2027-02', 0, false, 'Test')$$,
  '23514', NULL, 'maintenance_monthly_dues enforces is_exempt = (due_paise = 0) when due = 0'
);
SELECT throws_ok(
  $$INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
    VALUES ('d0000000-0000-0000-0000-000000000001', (SELECT id FROM public.flats WHERE flat_number = '101'), '2026-10', 0)$$,
  '23514', NULL, 'maintenance_allocations rejects amount_paise = 0'
);
SELECT throws_ok(
  $$INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
    VALUES ('d0000000-0000-0000-0000-000000000001', (SELECT id FROM public.flats WHERE flat_number = '104'), '2027-05', 10000)$$,
  '23503', NULL, 'maintenance_allocations composite FK rejects unmaterialized (flat_id, billing_month)'
);

-- ============================================================================
-- 5. Dual-Table DEFERRABLE INITIALLY DEFERRED Bilateral Constraint Triggers
-- ============================================================================

-- 5a. Valid monthly_maintenance credit + multi-month positive allocations (101: 2026-10=200000, 2026-11=250000)
SELECT lives_ok(
  $$INSERT INTO public.transactions (id, client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, created_by, updated_by)
    VALUES ('d0000000-0000-0000-0000-000000000101', 'c0000000-0000-0000-0000-000000000101', 'credit', 'upi_bank', 450000, (SELECT id FROM public.categories WHERE slug = 'monthly_maintenance'), 'Flat 101 Oct+Nov', '2026-11-05', '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444');
    INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
    VALUES
      ('d0000000-0000-0000-0000-000000000101', (SELECT id FROM public.flats WHERE flat_number = '101'), '2026-10', 200000),
      ('d0000000-0000-0000-0000-000000000101', (SELECT id FROM public.flats WHERE flat_number = '101'), '2026-11', 250000);
    SET CONSTRAINTS ALL IMMEDIATE;$$,
  'Valid monthly_maintenance credit + multi-month positive allocations succeeds'
);
SET CONSTRAINTS ALL DEFERRED;

-- 5b. Missing allocations for monthly_maintenance credit rejected at commit
SELECT throws_ok(
  $$INSERT INTO public.transactions (id, client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, created_by, updated_by)
    VALUES ('d0000000-0000-0000-0000-000000000102', 'c0000000-0000-0000-0000-000000000102', 'credit', 'cash', 250000, (SELECT id FROM public.categories WHERE slug = 'monthly_maintenance'), 'No allocs', '2026-11-05', '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444');
    SET CONSTRAINTS ALL IMMEDIATE;$$,
  '23514',
  'Active monthly_maintenance credit (d0000000-0000-0000-0000-000000000102) must have at least one maintenance allocation',
  'monthly_maintenance credit without allocations rejected'
);

-- 5c. Allocation sum mismatch rejected
SELECT throws_ok(
  $$INSERT INTO public.transactions (id, client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, created_by, updated_by)
    VALUES ('d0000000-0000-0000-0000-000000000103', 'c0000000-0000-0000-0000-000000000103', 'credit', 'cash', 250000, (SELECT id FROM public.categories WHERE slug = 'monthly_maintenance'), 'Sum mismatch', '2026-11-05', '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444');
    INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
    VALUES ('d0000000-0000-0000-0000-000000000103', (SELECT id FROM public.flats WHERE flat_number = '104'), '2026-10', 200000);
    SET CONSTRAINTS ALL IMMEDIATE;$$,
  '23514',
  'Active monthly_maintenance credit (d0000000-0000-0000-0000-000000000103) allocation sum (200000) must equal transaction amount (250000)',
  'monthly_maintenance credit with allocation sum mismatch rejected'
);

-- 5d. Negative allocation on monthly_maintenance credit rejected
SELECT throws_ok(
  $$INSERT INTO public.transactions (id, client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, created_by, updated_by)
    VALUES ('d0000000-0000-0000-0000-000000000104', 'c0000000-0000-0000-0000-000000000104', 'credit', 'cash', 100000, (SELECT id FROM public.categories WHERE slug = 'monthly_maintenance'), 'Neg alloc', '2026-11-05', '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444');
    INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
    VALUES
      ('d0000000-0000-0000-0000-000000000104', (SELECT id FROM public.flats WHERE flat_number = '104'), '2026-10', 150000),
      ('d0000000-0000-0000-0000-000000000104', (SELECT id FROM public.flats WHERE flat_number = '104'), '2026-11', -50000);
    SET CONSTRAINTS ALL IMMEDIATE;$$,
  '23514',
  'Active monthly_maintenance credit (d0000000-0000-0000-0000-000000000104) allocations must all be positive',
  'monthly_maintenance credit with negative allocation rejected'
);

-- 5e. Multi-flat allocation on single monthly_maintenance credit rejected
SELECT throws_ok(
  $$INSERT INTO public.transactions (id, client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, created_by, updated_by)
    VALUES ('d0000000-0000-0000-0000-000000000105', 'c0000000-0000-0000-0000-000000000105', 'credit', 'cash', 200000, (SELECT id FROM public.categories WHERE slug = 'monthly_maintenance'), 'Multi flat', '2026-11-05', '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444');
    INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
    VALUES
      ('d0000000-0000-0000-0000-000000000105', (SELECT id FROM public.flats WHERE flat_number = '104'), '2026-10', 100000),
      ('d0000000-0000-0000-0000-000000000105', (SELECT id FROM public.flats WHERE flat_number = '201'), '2026-10', 100000);
    SET CONSTRAINTS ALL IMMEDIATE;$$,
  '23514',
  'Active monthly_maintenance credit (d0000000-0000-0000-0000-000000000105) must allocate to exactly one flat (found 2)',
  'monthly_maintenance credit spanning multiple flats rejected'
);

-- 5f. Non-maintenance credit with allocation rejected
SELECT throws_ok(
  $$INSERT INTO public.transactions (id, client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, created_by, updated_by)
    VALUES ('d0000000-0000-0000-0000-000000000106', 'c0000000-0000-0000-0000-000000000106', 'credit', 'cash', 100000, (SELECT id FROM public.categories WHERE slug = 'parking_misc_income'), 'Parking', '2026-11-05', '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444');
    INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
    VALUES ('d0000000-0000-0000-0000-000000000106', (SELECT id FROM public.flats WHERE flat_number = '104'), '2026-10', 100000);
    SET CONSTRAINTS ALL IMMEDIATE;$$,
  '23514',
  'Active non-maintenance transaction (d0000000-0000-0000-0000-000000000106) cannot have maintenance allocations (found 1)',
  'Non-maintenance credit with allocations rejected by deferred trigger'
);

-- 5g. Transfer with allocation rejected
SELECT throws_ok(
  $$INSERT INTO public.transactions (id, client_request_id, type, transfer_direction, amount_paise, description, transaction_date, created_by, updated_by)
    VALUES ('d0000000-0000-0000-0000-000000000107', 'c0000000-0000-0000-0000-000000000107', 'transfer', 'cash_to_bank', 100000, 'Deposit', '2026-11-05', '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444');
    INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
    VALUES ('d0000000-0000-0000-0000-000000000107', (SELECT id FROM public.flats WHERE flat_number = '104'), '2026-10', 100000);
    SET CONSTRAINTS ALL IMMEDIATE;$$,
  '23514',
  'Active non-maintenance transaction (d0000000-0000-0000-0000-000000000107) cannot have maintenance allocations (found 1)',
  'Transfer transaction with allocations rejected by deferred trigger'
);

-- 5h. Overpayment (net_active > due_paise) rejected (Flat 101 2026-10 is already 200000/200000)
SELECT throws_matching(
  $$INSERT INTO public.transactions (id, client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, created_by, updated_by)
    VALUES ('d0000000-0000-0000-0000-000000000108', 'c0000000-0000-0000-0000-000000000108', 'credit', 'cash', 1, (SELECT id FROM public.categories WHERE slug = 'monthly_maintenance'), 'Overpay', '2026-11-06', '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444');
    INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
    VALUES ('d0000000-0000-0000-0000-000000000108', (SELECT id FROM public.flats WHERE flat_number = '101'), '2026-10', 1);
    SET CONSTRAINTS ALL IMMEDIATE;$$,
  '^Bilateral allocation overflow for flat [0-9a-f-]+ month 2026-10: net active allocated \(200001\) exceeds due \(200000\)$',
  'Overpayment beyond due_paise rejected by bilateral trigger'
);

-- 5i. Valid maintenance_refund debit + negative allocation succeeds (Flat 101 2026-10: refund 50000 -> net 150000)
SELECT lives_ok(
  $$INSERT INTO public.transactions (id, client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, created_by, updated_by)
    VALUES ('d0000000-0000-0000-0000-000000000109', 'c0000000-0000-0000-0000-000000000109', 'debit', 'upi_bank', 50000, (SELECT id FROM public.categories WHERE slug = 'maintenance_refund'), 'Refund 101 Oct', '2026-11-06', '11111111-1111-1111-1111-111111111111', '11111111-1111-1111-1111-111111111111');
    INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
    VALUES ('d0000000-0000-0000-0000-000000000109', (SELECT id FROM public.flats WHERE flat_number = '101'), '2026-10', -50000);
    SET CONSTRAINTS ALL IMMEDIATE;$$,
  'Valid maintenance_refund debit + negative allocation succeeds'
);
SET CONSTRAINTS ALL DEFERRED;

-- 5j. Over-refund (net_active < 0) rejected
SELECT throws_matching(
  $$INSERT INTO public.transactions (id, client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, created_by, updated_by)
    VALUES ('d0000000-0000-0000-0000-000000000110', 'c0000000-0000-0000-0000-000000000110', 'debit', 'upi_bank', 200000, (SELECT id FROM public.categories WHERE slug = 'maintenance_refund'), 'Over-refund', '2026-11-06', '11111111-1111-1111-1111-111111111111', '11111111-1111-1111-1111-111111111111');
    INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
    VALUES ('d0000000-0000-0000-0000-000000000110', (SELECT id FROM public.flats WHERE flat_number = '101'), '2026-10', -200000);
    SET CONSTRAINTS ALL IMMEDIATE;$$,
  '^Bilateral allocation underflow for flat [0-9a-f-]+ month 2026-10: net active allocated \(-50000\) cannot be negative$',
  'Over-refund causing net_active < 0 rejected by bilateral trigger'
);

-- 5k. Soft-deleting original credit while refund is active leaves net_active = -50000 -> rejected!
SELECT throws_matching(
  $$UPDATE public.transactions
    SET deleted_at = now(), deleted_by = '11111111-1111-1111-1111-111111111111', delete_reason = 'Attempt delete with active refund'
    WHERE id = 'd0000000-0000-0000-0000-000000000101';
    SET CONSTRAINTS ALL IMMEDIATE;$$,
  '^Bilateral allocation underflow for flat [0-9a-f-]+ month 2026-10: net active allocated \(-50000\) cannot be negative$',
  'Soft-deleting credit that leaves active refund < 0 rejected by bilateral trigger'
);

-- 5l. Updating maintenance_monthly_dues.due_paise below net_active (150000) rejected!
SELECT throws_matching(
  $$UPDATE public.maintenance_monthly_dues
    SET due_paise = 100000
    WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '101')
      AND billing_month = '2026-10';
    SET CONSTRAINTS ALL IMMEDIATE;$$,
  '^Bilateral allocation overflow for flat [0-9a-f-]+ month 2026-10: net active allocated \(150000\) exceeds due \(100000\)$',
  'Lowering due_paise below net_active rejected by bilateral trigger'
);

-- 5m. Restoring a soft-deleted credit that would cause net_active > due_paise rejected!
-- Setup on Flat 104 2026-10 (due = 250000): create credit A (250000), soft-delete A, create credit B (250000), try restoring A -> overflow!
SELECT lives_ok(
  $$INSERT INTO public.transactions (id, client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, created_by, updated_by)
    VALUES ('d0000000-0000-0000-0000-000000000111', 'c0000000-0000-0000-0000-000000000111', 'credit', 'cash', 250000, (SELECT id FROM public.categories WHERE slug = 'monthly_maintenance'), '104 Oct A', '2026-11-06', '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444');
    INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
    VALUES ('d0000000-0000-0000-0000-000000000111', (SELECT id FROM public.flats WHERE flat_number = '104'), '2026-10', 250000);
    UPDATE public.transactions
    SET deleted_at = now(), deleted_by = '11111111-1111-1111-1111-111111111111', delete_reason = 'Duplicate entry'
    WHERE id = 'd0000000-0000-0000-0000-000000000111';
    INSERT INTO public.transactions (id, client_request_id, type, payment_mode, amount_paise, category_id, description, transaction_date, created_by, updated_by)
    VALUES ('d0000000-0000-0000-0000-000000000112', 'c0000000-0000-0000-0000-000000000112', 'credit', 'upi_bank', 250000, (SELECT id FROM public.categories WHERE slug = 'monthly_maintenance'), '104 Oct B', '2026-11-06', '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444');
    INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise)
    VALUES ('d0000000-0000-0000-0000-000000000112', (SELECT id FROM public.flats WHERE flat_number = '104'), '2026-10', 250000);
    SET CONSTRAINTS ALL IMMEDIATE;$$,
  'Soft-deleting credit A and creating replacement credit B for Flat 104 succeeds'
);
SET CONSTRAINTS ALL DEFERRED;

SELECT throws_matching(
  $$UPDATE public.transactions
    SET deleted_at = NULL, deleted_by = NULL, delete_reason = NULL
    WHERE id = 'd0000000-0000-0000-0000-000000000111';
    SET CONSTRAINTS ALL IMMEDIATE;$$,
  '^Bilateral allocation overflow for flat [0-9a-f-]+ month 2026-10: net active allocated \(500000\) exceeds due \(250000\)$',
  'Restoring credit A when credit B already fills due_paise rejected by bilateral trigger'
);

-- 5n. UPDATE maintenance_allocations moving billing_month leaves OLD (101, 2026-10) negative (-50000) -> rejected!
SELECT throws_matching(
  $$UPDATE public.maintenance_allocations
    SET billing_month = '2026-12'
    WHERE transaction_id = 'd0000000-0000-0000-0000-000000000101'
      AND billing_month = '2026-10';
    SET CONSTRAINTS ALL IMMEDIATE;$$,
  '^Bilateral allocation underflow for flat [0-9a-f-]+ month 2026-10: net active allocated \(-50000\) cannot be negative$',
  'UPDATE maintenance_allocations billing_month leaving OLD pair negative rejected by bilateral trigger'
);

-- 5o. DELETE FROM maintenance_allocations leaving active monthly_maintenance credit orphaned -> rejected!
SELECT throws_ok(
  $$DELETE FROM public.maintenance_allocations
    WHERE transaction_id = 'd0000000-0000-0000-0000-000000000112';
    SET CONSTRAINTS ALL IMMEDIATE;$$,
  '23514',
  'Active monthly_maintenance credit (d0000000-0000-0000-0000-000000000112) must have at least one maintenance allocation',
  'DELETE FROM maintenance_allocations leaving active credit orphaned rejected by deferred trigger'
);

-- 5p. UPDATE transactions category_id to non-maintenance while allocations exist -> rejected!
SELECT throws_ok(
  $$UPDATE public.transactions
    SET category_id = (SELECT id FROM public.categories WHERE slug = 'parking_misc_income')
    WHERE id = 'd0000000-0000-0000-0000-000000000112';
    SET CONSTRAINTS ALL IMMEDIATE;$$,
  '23514',
  'Active non-maintenance transaction (d0000000-0000-0000-0000-000000000112) cannot have maintenance allocations (found 1)',
  'UPDATE transactions category_id to non-maintenance with allocations rejected by deferred trigger'
);

-- 5q. UPDATE transactions amount_paise causing allocation sum mismatch -> rejected!
SELECT throws_ok(
  $$UPDATE public.transactions
    SET amount_paise = 200000
    WHERE id = 'd0000000-0000-0000-0000-000000000112';
    SET CONSTRAINTS ALL IMMEDIATE;$$,
  '23514',
  'Active monthly_maintenance credit (d0000000-0000-0000-0000-000000000112) allocation sum (250000) must equal transaction amount (200000)',
  'UPDATE transactions amount_paise causing allocation sum mismatch rejected by deferred trigger'
);

-- ON DELETE RESTRICT checks
SELECT throws_ok(
  $$DELETE FROM public.maintenance_monthly_dues WHERE flat_id = (SELECT id FROM public.flats WHERE flat_number = '101') AND billing_month = '2026-10'$$,
  '23503', NULL, 'ON DELETE RESTRICT blocks deleting maintenance_monthly_dues referenced by allocations'
);
SELECT throws_ok(
  $$DELETE FROM public.transactions WHERE id = 'd0000000-0000-0000-0000-000000000101'$$,
  '23503', NULL, 'ON DELETE RESTRICT blocks deleting transactions referenced by allocations'
);
SELECT throws_ok(
  $$DELETE FROM public.ai_parse_logs WHERE id = 'b0000000-0000-0000-0000-000000000003'$$,
  '23503', NULL, 'ON DELETE RESTRICT blocks deleting ai_parse_logs referenced by transactions'
);

-- ============================================================================
-- 6. Direct DML Denial Across All 4 Tables (anon & authenticated/admin)
-- ============================================================================
SELECT pg_temp.set_auth_user(NULL);
SELECT throws_ok($$SET LOCAL ROLE anon; SELECT count(*) FROM public.ai_parse_logs$$, '42501', NULL, 'anon SELECT ai_parse_logs denied (42501)');
SELECT throws_ok($$SET LOCAL ROLE anon; SELECT count(*) FROM public.transactions$$, '42501', NULL, 'anon SELECT transactions denied (42501)');
SELECT throws_ok($$SET LOCAL ROLE anon; SELECT count(*) FROM public.maintenance_monthly_dues$$, '42501', NULL, 'anon SELECT maintenance_monthly_dues denied (42501)');
SELECT throws_ok($$SET LOCAL ROLE anon; SELECT count(*) FROM public.maintenance_allocations$$, '42501', NULL, 'anon SELECT maintenance_allocations denied (42501)');

SELECT throws_ok($$SET LOCAL ROLE anon; INSERT INTO public.ai_parse_logs (client_request_id, input_mode, status, raw_text_input, created_by) VALUES (gen_random_uuid(), 'text', 'parsed', 'x', '44444444-4444-4444-4444-444444444444')$$, '42501', NULL, 'anon cannot INSERT ai_parse_logs');
SELECT throws_ok($$SET LOCAL ROLE anon; UPDATE public.ai_parse_logs SET status = 'discarded'$$, '42501', NULL, 'anon cannot UPDATE ai_parse_logs');
SELECT throws_ok($$SET LOCAL ROLE anon; DELETE FROM public.ai_parse_logs$$, '42501', NULL, 'anon cannot DELETE ai_parse_logs');

SELECT throws_ok($$SET LOCAL ROLE anon; INSERT INTO public.transactions (client_request_id, type, transfer_direction, amount_paise, description, transaction_date, created_by, updated_by) VALUES (gen_random_uuid(), 'transfer', 'cash_to_bank', 100, 'x', '2026-11-01', '44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444')$$, '42501', NULL, 'anon cannot INSERT transactions');
SELECT throws_ok($$SET LOCAL ROLE anon; UPDATE public.transactions SET description = 'x'$$, '42501', NULL, 'anon cannot UPDATE transactions');
SELECT throws_ok($$SET LOCAL ROLE anon; DELETE FROM public.transactions$$, '42501', NULL, 'anon cannot DELETE transactions');

SELECT throws_ok($$SET LOCAL ROLE anon; INSERT INTO public.maintenance_monthly_dues (flat_id, billing_month, due_paise, is_exempt, resident_name_snapshot) VALUES ((SELECT id FROM public.flats WHERE flat_number = '101'), '2027-03', 100, false, 'x')$$, '42501', NULL, 'anon cannot INSERT maintenance_monthly_dues');
SELECT throws_ok($$SET LOCAL ROLE anon; UPDATE public.maintenance_monthly_dues SET due_paise = 0$$, '42501', NULL, 'anon cannot UPDATE maintenance_monthly_dues');
SELECT throws_ok($$SET LOCAL ROLE anon; DELETE FROM public.maintenance_monthly_dues$$, '42501', NULL, 'anon cannot DELETE maintenance_monthly_dues');

SELECT throws_ok($$SET LOCAL ROLE anon; INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise) VALUES ('d0000000-0000-0000-0000-000000000101', (SELECT id FROM public.flats WHERE flat_number = '101'), '2026-12', 100)$$, '42501', NULL, 'anon cannot INSERT maintenance_allocations');
SELECT throws_ok($$SET LOCAL ROLE anon; UPDATE public.maintenance_allocations SET amount_paise = 1$$, '42501', NULL, 'anon cannot UPDATE maintenance_allocations');
SELECT throws_ok($$SET LOCAL ROLE anon; DELETE FROM public.maintenance_allocations$$, '42501', NULL, 'anon cannot DELETE maintenance_allocations');

-- authenticated (even as admin JWT!) DML denial across all 4 tables
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');
SELECT throws_ok($$SET LOCAL ROLE authenticated; INSERT INTO public.ai_parse_logs (client_request_id, input_mode, status, raw_text_input, created_by) VALUES (gen_random_uuid(), 'text', 'parsed', 'x', '11111111-1111-1111-1111-111111111111')$$, '42501', NULL, 'authenticated/admin cannot INSERT ai_parse_logs');
SELECT throws_ok($$SET LOCAL ROLE authenticated; UPDATE public.ai_parse_logs SET status = 'discarded'$$, '42501', NULL, 'authenticated/admin cannot UPDATE ai_parse_logs');
SELECT throws_ok($$SET LOCAL ROLE authenticated; DELETE FROM public.ai_parse_logs$$, '42501', NULL, 'authenticated/admin cannot DELETE ai_parse_logs');

SELECT throws_ok($$SET LOCAL ROLE authenticated; INSERT INTO public.transactions (client_request_id, type, transfer_direction, amount_paise, description, transaction_date, created_by, updated_by) VALUES (gen_random_uuid(), 'transfer', 'cash_to_bank', 100, 'x', '2026-11-01', '11111111-1111-1111-1111-111111111111', '11111111-1111-1111-1111-111111111111')$$, '42501', NULL, 'authenticated/admin cannot INSERT transactions');
SELECT throws_ok($$SET LOCAL ROLE authenticated; UPDATE public.transactions SET description = 'x'$$, '42501', NULL, 'authenticated/admin cannot UPDATE transactions');
SELECT throws_ok($$SET LOCAL ROLE authenticated; DELETE FROM public.transactions$$, '42501', NULL, 'authenticated/admin cannot DELETE transactions');

SELECT throws_ok($$SET LOCAL ROLE authenticated; INSERT INTO public.maintenance_monthly_dues (flat_id, billing_month, due_paise, is_exempt, resident_name_snapshot) VALUES ((SELECT id FROM public.flats WHERE flat_number = '101'), '2027-03', 100, false, 'x')$$, '42501', NULL, 'authenticated/admin cannot INSERT maintenance_monthly_dues');
SELECT throws_ok($$SET LOCAL ROLE authenticated; UPDATE public.maintenance_monthly_dues SET due_paise = 0$$, '42501', NULL, 'authenticated/admin cannot UPDATE maintenance_monthly_dues');
SELECT throws_ok($$SET LOCAL ROLE authenticated; DELETE FROM public.maintenance_monthly_dues$$, '42501', NULL, 'authenticated/admin cannot DELETE maintenance_monthly_dues');

SELECT throws_ok($$SET LOCAL ROLE authenticated; INSERT INTO public.maintenance_allocations (transaction_id, flat_id, billing_month, amount_paise) VALUES ('d0000000-0000-0000-0000-000000000101', (SELECT id FROM public.flats WHERE flat_number = '101'), '2026-12', 100)$$, '42501', NULL, 'authenticated/admin cannot INSERT maintenance_allocations');
SELECT throws_ok($$SET LOCAL ROLE authenticated; UPDATE public.maintenance_allocations SET amount_paise = 1$$, '42501', NULL, 'authenticated/admin cannot UPDATE maintenance_allocations');
SELECT throws_ok($$SET LOCAL ROLE authenticated; DELETE FROM public.maintenance_allocations$$, '42501', NULL, 'authenticated/admin cannot DELETE maintenance_allocations');

-- ============================================================================
-- 7. 6-Role SELECT RLS Matrix Across All 4 Tables
-- Current fixture state:
--   transactions: 6 total (4 active: 0001, 0101, 0109, 0112; 2 soft-deleted: deleted ai entry, 0111)
--   maintenance_monthly_dues: 61 total
--   maintenance_allocations: 5 total (4 active-parent: 2 on 0101, 1 on 0109, 1 on 0112; 1 soft-deleted-parent: 0111)
--   ai_parse_logs: 4 total (3 owned by treasurer1, 1 owned by treasurer2)
-- ============================================================================

-- 7a. pending
SELECT pg_temp.set_auth_user('22222222-2222-2222-2222-222222222222');
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(*)::int FROM public.transactions), 0, 'pending sees 0 transactions');
SELECT is((SELECT count(*)::int FROM public.maintenance_monthly_dues), 0, 'pending sees 0 maintenance_monthly_dues');
SELECT is((SELECT count(*)::int FROM public.maintenance_allocations), 0, 'pending sees 0 maintenance_allocations');
SELECT is((SELECT count(*)::int FROM public.ai_parse_logs), 0, 'pending sees 0 ai_parse_logs');
RESET ROLE;

-- 7b. revoked
SELECT pg_temp.set_auth_user('55555555-5555-5555-5555-555555555555');
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(*)::int FROM public.transactions), 0, 'revoked sees 0 transactions');
SELECT is((SELECT count(*)::int FROM public.maintenance_monthly_dues), 0, 'revoked sees 0 maintenance_monthly_dues');
SELECT is((SELECT count(*)::int FROM public.maintenance_allocations), 0, 'revoked sees 0 maintenance_allocations');
SELECT is((SELECT count(*)::int FROM public.ai_parse_logs), 0, 'revoked sees 0 ai_parse_logs');
RESET ROLE;

-- 7c. member
SELECT pg_temp.set_auth_user('33333333-3333-3333-3333-333333333333');
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(*)::int FROM public.transactions), 4, 'member sees only 4 active transactions (hides soft-deleted)');
SELECT is((SELECT count(*)::int FROM public.maintenance_monthly_dues), 61, 'member sees all 61 maintenance_monthly_dues');
SELECT is((SELECT count(*)::int FROM public.maintenance_allocations), 4, 'member sees only 4 active-parent maintenance_allocations (hides soft-deleted parent)');
SELECT is((SELECT count(*)::int FROM public.ai_parse_logs), 0, 'member sees 0 ai_parse_logs');
RESET ROLE;

-- 7d. treasurer1
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(*)::int FROM public.transactions), 4, 'treasurer1 sees only 4 active transactions (hides soft-deleted)');
SELECT is((SELECT count(*)::int FROM public.maintenance_monthly_dues), 61, 'treasurer1 sees all 61 maintenance_monthly_dues');
SELECT is((SELECT count(*)::int FROM public.maintenance_allocations), 4, 'treasurer1 sees only 4 active-parent maintenance_allocations (hides soft-deleted parent)');
SELECT is((SELECT count(*)::int FROM public.ai_parse_logs), 3, 'treasurer1 sees only own 3 ai_parse_logs (hides treasurer2)');
RESET ROLE;

-- 7e. treasurer2
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444445');
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(*)::int FROM public.ai_parse_logs), 1, 'treasurer2 sees only own 1 ai_parse_log (hides treasurer1)');
RESET ROLE;

-- 7f. admin
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(*)::int FROM public.transactions), 6, 'admin sees all 6 transactions including soft-deleted');
SELECT is((SELECT count(*)::int FROM public.maintenance_monthly_dues), 61, 'admin sees all 61 maintenance_monthly_dues');
SELECT is((SELECT count(*)::int FROM public.maintenance_allocations), 5, 'admin sees all 5 maintenance_allocations including soft-deleted parent');
SELECT is((SELECT count(*)::int FROM public.ai_parse_logs), 4, 'admin sees all 4 ai_parse_logs across all users');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;

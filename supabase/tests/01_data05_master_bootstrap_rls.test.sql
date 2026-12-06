-- pgTAP test suite for Sprint 1 Ticket DATA-05:
-- Master tables, audit_logs, handle_new_auth_user bootstrap trigger, seed data, DML revokes & 6-role SELECT RLS matrix.

BEGIN;

SET LOCAL client_min_messages = warning;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
RESET client_min_messages;
SET LOCAL search_path = public, extensions, pg_catalog;

SELECT plan(194);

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
-- 1. Schema, Functions, Tables, Indexes & Security Definer Hardening
-- ============================================================================
SELECT has_schema('app_internal', 'Private schema app_internal exists');
SELECT ok(NOT has_schema_privilege('public', 'app_internal', 'USAGE'), 'PUBLIC has no USAGE on app_internal');
SELECT ok(NOT has_schema_privilege('anon', 'app_internal', 'USAGE'), 'anon has no USAGE on app_internal');
SELECT ok(NOT has_schema_privilege('authenticated', 'app_internal', 'USAGE'), 'authenticated has no USAGE on app_internal');

SELECT has_function('public', 'today_ist', ARRAY[]::text[], 'today_ist() exists');
SELECT has_function('public', 'current_ist_month', ARRAY[]::text[], 'current_ist_month() exists');
SELECT has_function('public', 'current_user_role', ARRAY[]::text[], 'current_user_role() exists');
SELECT has_function('public', 'handle_new_auth_user', ARRAY[]::text[], 'handle_new_auth_user() exists');
SELECT has_function('app_internal', 'enforce_app_settings_invariants', ARRAY[]::text[], 'app_internal.enforce_app_settings_invariants() exists');

SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.current_user_role()'::regprocedure),
  true,
  'current_user_role() is SECURITY DEFINER'
);
SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=pg_catalog, public'] FROM pg_proc WHERE oid = 'public.current_user_role()'::regprocedure),
  'current_user_role() pins search_path = pg_catalog, public'
);
SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.handle_new_auth_user()'::regprocedure),
  true,
  'handle_new_auth_user() is SECURITY DEFINER'
);
SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=pg_catalog, public'] FROM pg_proc WHERE oid = 'public.handle_new_auth_user()'::regprocedure),
  'handle_new_auth_user() pins search_path = pg_catalog, public'
);

SELECT ok(NOT has_function_privilege('anon', 'public.today_ist()', 'EXECUTE'), 'anon cannot execute today_ist()');
SELECT ok(NOT has_function_privilege('anon', 'public.current_ist_month()', 'EXECUTE'), 'anon cannot execute current_ist_month()');
SELECT ok(NOT has_function_privilege('anon', 'public.current_user_role()', 'EXECUTE'), 'anon cannot execute current_user_role()');
SELECT ok(has_function_privilege('authenticated', 'public.current_user_role()', 'EXECUTE'), 'authenticated can execute current_user_role()');
SELECT ok(NOT has_function_privilege('anon', 'public.handle_new_auth_user()', 'EXECUTE'), 'anon cannot execute handle_new_auth_user()');
SELECT ok(NOT has_function_privilege('authenticated', 'public.handle_new_auth_user()', 'EXECUTE'), 'authenticated cannot execute handle_new_auth_user()');
SELECT ok(NOT has_function_privilege('authenticated', 'app_internal.enforce_app_settings_invariants()', 'EXECUTE'), 'authenticated cannot execute app_internal trigger fn');

SELECT is(
  public.today_ist(),
  (pg_catalog.now() AT TIME ZONE 'Asia/Kolkata')::date,
  'today_ist() matches Asia/Kolkata current date'
);
SELECT is(
  public.current_ist_month(),
  pg_catalog.to_char((pg_catalog.now() AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM'),
  'current_ist_month() matches Asia/Kolkata YYYY-MM'
);

-- All 7 tables exist and have RLS enabled
SELECT has_table('public', 'internal_bootstrap_config', 'internal_bootstrap_config table exists');
SELECT has_table('public', 'app_settings', 'app_settings table exists');
SELECT has_table('public', 'flats', 'flats table exists');
SELECT has_table('public', 'users', 'users table exists');
SELECT has_table('public', 'app_release_config', 'app_release_config table exists');
SELECT has_table('public', 'categories', 'categories table exists');
SELECT has_table('public', 'audit_logs', 'audit_logs table exists');

SELECT is(
  (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public'
     AND c.relname IN ('internal_bootstrap_config', 'app_settings', 'flats', 'users', 'app_release_config', 'categories', 'audit_logs')
     AND c.relrowsecurity = true),
  7,
  'RLS is enabled on all 7 Sprint 1 tables'
);

SELECT is(
  (SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public' AND tablename = 'internal_bootstrap_config'),
  0,
  'internal_bootstrap_config has zero client RLS policies'
);

SELECT has_index('public', 'users', 'users_lower_email_uidx', 'users has unique lower(email) index');
SELECT has_index('public', 'users', 'users_role_idx', 'users has index on (role)');
SELECT has_index('public', 'audit_logs', 'audit_logs_entity_created_idx', 'audit_logs has index on (entity_type, entity_id, created_at DESC)');
SELECT has_index('public', 'audit_logs', 'audit_logs_created_idx', 'audit_logs has index on (created_at DESC)');
SELECT has_index('public', 'categories', 'categories_id_kind_uniq', 'categories has composite unique (id, kind)');

-- ============================================================================
-- 2. Seed Verification
-- ============================================================================
SELECT is((SELECT count(*)::int FROM public.internal_bootstrap_config), 1, 'Seed has 1 internal_bootstrap_config row');
SELECT is((SELECT initial_admin_email FROM public.internal_bootstrap_config WHERE id = 1), 'admin.local@example.com', 'Seed uses non-PII local bootstrap email');
SELECT is((SELECT count(*)::int FROM public.app_settings), 1, 'Seed has 1 app_settings row');
SELECT is((SELECT default_monthly_fee_paise FROM public.app_settings WHERE id = 1), 250000::bigint, 'Seed default_monthly_fee_paise is 250000');
SELECT is((SELECT high_amount_warning_paise FROM public.app_settings WHERE id = 1), 2500000::bigint, 'Seed high_amount_warning_paise is 2500000');
SELECT is((SELECT count(*)::int FROM public.app_release_config), 1, 'Seed has 1 app_release_config row');
SELECT is((SELECT latest_apk_version_code FROM public.app_release_config WHERE id = 1), 1, 'Seed apk version_code is 1');
SELECT is((SELECT count(*)::int FROM public.flats), 20, 'Seed has 20 flats');
SELECT is((SELECT min(sort_order) FROM public.flats), 1, 'Seed flats min sort_order is 1');
SELECT is((SELECT max(sort_order) FROM public.flats), 20, 'Seed flats max sort_order is 20');
SELECT is((SELECT count(*)::int FROM public.categories), 12, 'Seed has 12 default categories');
SELECT is((SELECT count(*)::int FROM public.categories WHERE is_system = true), 2, 'Seed has 2 system categories');
SELECT ok(EXISTS(SELECT 1 FROM public.categories WHERE slug = 'monthly_maintenance' AND kind = 'credit' AND is_system = true), 'monthly_maintenance is credit system category');
SELECT ok(EXISTS(SELECT 1 FROM public.categories WHERE slug = 'maintenance_refund' AND kind = 'debit' AND is_system = true), 'maintenance_refund is debit system category');

-- ============================================================================
-- 3. Table Constraints & app_settings Future-Date Trigger
-- ============================================================================
SELECT throws_ok(
  $$UPDATE public.app_settings SET opening_balance_date = public.today_ist() + 1 WHERE id = 1$$,
  '23514',
  NULL,
  'app_settings BEFORE UPDATE trigger rejects future opening_balance_date'
);
SELECT throws_ok(
  $$INSERT INTO public.app_settings (id, opening_balance_date) VALUES (1, public.today_ist() + 1)
    ON CONFLICT (id) DO UPDATE SET opening_balance_date = EXCLUDED.opening_balance_date$$,
  '23514',
  NULL,
  'app_settings BEFORE INSERT/UPDATE trigger rejects future opening_balance_date on upsert'
);
SELECT throws_ok(
  $$DELETE FROM public.app_settings WHERE id = 1;
    INSERT INTO public.app_settings (id, opening_balance_date) VALUES (1, public.today_ist() + 1)$$,
  '23514',
  NULL,
  'app_settings BEFORE INSERT trigger rejects future opening_balance_date on pure INSERT'
);
SELECT lives_ok(
  $$UPDATE public.app_settings SET opening_balance_date = public.today_ist() WHERE id = 1$$,
  'app_settings accepts today_ist() opening_balance_date'
);
SELECT throws_ok(
  $$UPDATE public.app_settings SET opening_cash_paise = -1 WHERE id = 1$$,
  '23514',
  NULL,
  'app_settings rejects negative opening_cash_paise'
);
SELECT throws_ok(
  $$UPDATE public.app_settings SET billing_start_month = '2026-13' WHERE id = 1$$,
  '23514',
  NULL,
  'app_settings rejects invalid YYYY-MM billing_start_month'
);
SELECT throws_ok(
  $$INSERT INTO public.app_settings (id) VALUES (2)$$,
  '23514',
  NULL,
  'app_settings enforces singleton id = 1'
);

SELECT throws_ok(
  $$UPDATE public.app_release_config SET latest_apk_version_code = 0 WHERE id = 1$$,
  '23514',
  NULL,
  'app_release_config rejects version_code < 1'
);
SELECT throws_ok(
  $$UPDATE public.app_release_config SET latest_apk_url = 'https://evil.example.com/releases/download/v1/app.apk' WHERE id = 1$$,
  '23514',
  NULL,
  'app_release_config rejects unpinned APK URL domain'
);
SELECT throws_ok(
  $$UPDATE public.app_release_config SET latest_apk_url = 'https://github.com/akkolluru/Building-Management/releases/download/../evil.apk' WHERE id = 1$$,
  '23514',
  NULL,
  'app_release_config rejects APK URL with ..'
);
SELECT throws_ok(
  $$UPDATE public.app_release_config SET latest_apk_url = 'https://github.com/akkolluru/Building-Management/releases/download/user@host/app.apk' WHERE id = 1$$,
  '23514',
  NULL,
  'app_release_config rejects APK URL with @'
);
SELECT throws_ok(
  $$UPDATE public.app_release_config SET latest_apk_sha256 = repeat('A', 64) WHERE id = 1$$,
  '23514',
  NULL,
  'app_release_config rejects uppercase SHA-256'
);

SELECT throws_ok(
  $$INSERT INTO public.flats (flat_number, resident_name, fee_override_paise, sort_order) VALUES ('999', 'Test', -100, 99)$$,
  '23514',
  NULL,
  'flats rejects negative fee_override_paise'
);
SELECT throws_ok(
  $$INSERT INTO public.flats (flat_number, resident_name, sort_order) VALUES ('101', 'Duplicate', 99)$$,
  '23505',
  NULL,
  'flats enforces unique flat_number'
);
SELECT throws_ok(
  $$INSERT INTO public.flats (flat_number, resident_name, sort_order) VALUES ('999', 'Duplicate Order', 1)$$,
  '23505',
  NULL,
  'flats enforces unique sort_order'
);
SELECT throws_ok(
  $$INSERT INTO public.categories (slug, name, kind, sort_order) VALUES ('bad_cat', 'Bad', 'transfer', 99)$$,
  '23514',
  NULL,
  'categories rejects invalid kind'
);
SELECT throws_ok(
  $$INSERT INTO public.categories (slug, name, kind, sort_order) VALUES ('water_tanker', 'Dup', 'debit', 99)$$,
  '23505',
  NULL,
  'categories enforces unique slug'
);

-- ============================================================================
-- 4. handle_new_auth_user() Bootstrap & Fail-Closed Auth Trigger Tests
-- ============================================================================
SELECT throws_ok(
  $$
    INSERT INTO auth.users (id, instance_id, aud, role, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    VALUES ('90000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
            'nongoogle@example.com', now(), '{"provider":"email"}'::jsonb, '{"email_verified":true}'::jsonb, now(), now());
  $$,
  '42501',
  'Only Google OAuth sign-in is allowed',
  'handle_new_auth_user rejects non-Google provider with 42501'
);

SELECT throws_ok(
  $$
    INSERT INTO auth.users (id, instance_id, aud, role, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    VALUES ('90000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
            'unverified@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":false}'::jsonb, now(), now());
  $$,
  '42501',
  'Google account email_verified must be true',
  'handle_new_auth_user rejects email_verified = false with 42501'
);

SELECT throws_ok(
  $$
    INSERT INTO auth.users (id, instance_id, aud, role, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    VALUES ('90000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
            'missingverified@example.com', now(), '{"provider":"google"}'::jsonb, '{}'::jsonb, now(), now());
  $$,
  '42501',
  'Google account email_verified must be true',
  'handle_new_auth_user fails closed when email_verified is missing (42501)'
);

SELECT throws_ok(
  $$
    INSERT INTO auth.users (id, instance_id, aud, role, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    VALUES ('90000000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
            'badbool@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":"not_bool"}'::jsonb, now(), now());
  $$,
  '42501',
  'Google account email_verified must be true',
  'handle_new_auth_user fails closed when email_verified is malformed text (42501)'
);

-- Unconfirmed auth.users row (GoTrue pre-Confirm INSERT step) creates zero public.users row
INSERT INTO auth.users (id, instance_id, aud, role, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('90000000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'unconfirmed.google@example.com', NULL, '{"provider":"google"}'::jsonb, '{"email_verified":true}'::jsonb, now(), now()),
  ('90000000-0000-0000-0000-000000000007', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'unconfirmed.email@example.com', NULL, '{"provider":"email"}'::jsonb, '{"email_verified":true}'::jsonb, now(), now()),
  ('90000000-0000-0000-0000-000000000008', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'unconfirmed.unverified@example.com', NULL, '{"provider":"google"}'::jsonb, '{"email_verified":false}'::jsonb, now(), now());

SELECT is(
  (SELECT count(*)::int FROM public.users WHERE id IN (
    '90000000-0000-0000-0000-000000000005',
    '90000000-0000-0000-0000-000000000007',
    '90000000-0000-0000-0000-000000000008'
  )),
  0,
  'Unconfirmed auth.users rows (email_confirmed_at IS NULL) never create public.users rows'
);

SELECT throws_ok(
  $$UPDATE auth.users SET email_confirmed_at = now() WHERE id = '90000000-0000-0000-0000-000000000007'$$,
  '42501',
  'Only Google OAuth sign-in is allowed',
  'Confirming non-Google auth.users row raises 42501'
);

SELECT throws_ok(
  $$UPDATE auth.users SET email_confirmed_at = now() WHERE id = '90000000-0000-0000-0000-000000000008'$$,
  '42501',
  'Google account email_verified must be true',
  'Confirming unverified Google auth.users row raises 42501'
);

UPDATE auth.users SET email_confirmed_at = now() WHERE id = '90000000-0000-0000-0000-000000000005';
SELECT is(
  (SELECT role FROM public.users WHERE id = '90000000-0000-0000-0000-000000000005'),
  'pending',
  'GoTrue two-step INSERT (NULL confirmed) -> UPDATE (email_confirmed_at) provisions pending user'
);
SELECT lives_ok(
  $$UPDATE auth.users SET last_sign_in_at = now() WHERE id = '90000000-0000-0000-0000-000000000005'$$,
  'Subsequent auth.users login metadata updates succeed cleanly'
);
DELETE FROM public.users WHERE id = '90000000-0000-0000-0000-000000000005';
DELETE FROM auth.users WHERE id IN (
  '90000000-0000-0000-0000-000000000005',
  '90000000-0000-0000-0000-000000000007',
  '90000000-0000-0000-0000-000000000008'
);

SELECT throws_ok(
  $$
    INSERT INTO auth.users (id, instance_id, aud, role, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    VALUES ('90000000-0000-0000-0000-000000000006', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
            '   ', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true}'::jsonb, now(), now());
  $$,
  '42501',
  'Authenticated user email is required',
  'handle_new_auth_user rejects blank email with 42501'
);

-- First-Admin bootstrap with mixed-case/padded email
SELECT lives_ok(
  $$
    INSERT INTO auth.users (id, instance_id, aud, role, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    VALUES ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
            '  Admin.Local@Example.COM ', now(), '{"provider":"google"}'::jsonb,
            '{"email_verified":true,"full_name":"First Admin"}'::jsonb, now(), now());
  $$,
  'First-Admin bootstrap succeeds'
);

SELECT is(
  (SELECT role FROM public.users WHERE id = '11111111-1111-1111-1111-111111111111'),
  'admin',
  'First bootstrap user is assigned role = admin'
);
SELECT is(
  (SELECT email FROM public.users WHERE id = '11111111-1111-1111-1111-111111111111'),
  'admin.local@example.com',
  'First bootstrap user email is canonicalized lowercase/trimmed'
);

-- Prove second user matching bootstrap email cannot become a second admin when an admin already exists
UPDATE public.users
SET email = 'renamed.admin@example.com'
WHERE id = '11111111-1111-1111-1111-111111111111';

SELECT lives_ok(
  $$
    INSERT INTO auth.users (id, instance_id, aud, role, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    VALUES ('11111111-1111-1111-1111-111111111112', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
            'admin.local@example.com', now(), '{"provider":"google"}'::jsonb,
            '{"email_verified":true,"full_name":"Second Bootstrap Attempt"}'::jsonb, now(), now());
  $$,
  'Second user matching bootstrap email inserts without error'
);
SELECT is(
  (SELECT role FROM public.users WHERE id = '11111111-1111-1111-1111-111111111112'),
  'pending',
  'Second user matching bootstrap email gets pending (never a second admin)'
);

DELETE FROM public.users WHERE id = '11111111-1111-1111-1111-111111111112';
DELETE FROM auth.users WHERE id = '11111111-1111-1111-1111-111111111112';
UPDATE public.users
SET email = 'admin.local@example.com'
WHERE id = '11111111-1111-1111-1111-111111111111';

-- Non-bootstrap Google users start as pending
SELECT lives_ok(
  $$
    INSERT INTO auth.users (id, instance_id, aud, role, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    VALUES
      ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
       'pending.user@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"name":"Pending User"}'::jsonb, now(), now()),
      ('33333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
       'member.user@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Member User"}'::jsonb, now(), now()),
      ('44444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
       'treasurer.user@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Treasurer User"}'::jsonb, now(), now()),
      ('55555555-5555-5555-5555-555555555555', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
       'revoked.user@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Revoked User"}'::jsonb, now(), now());
  $$,
  'Non-bootstrap Google users insert cleanly'
);

SELECT is((SELECT role FROM public.users WHERE id = '22222222-2222-2222-2222-222222222222'), 'pending', 'Non-bootstrap user defaults to pending');

-- Prepare role fixtures + 1 audit_log row for constraint & RLS tests
UPDATE public.users
SET role = 'member',
    flat_id = (SELECT id FROM public.flats WHERE flat_number = '101')
WHERE id = '33333333-3333-3333-3333-333333333333';

UPDATE public.users
SET role = 'treasurer',
    flat_id = (SELECT id FROM public.flats WHERE flat_number = '102')
WHERE id = '44444444-4444-4444-4444-444444444444';

UPDATE public.users
SET role = 'revoked',
    revoked_at = now()
WHERE id = '55555555-5555-5555-5555-555555555555';

INSERT INTO public.audit_logs (entity_type, entity_id, action, reason, before_json, after_json, actor_id)
VALUES (
  'user',
  '33333333-3333-3333-3333-333333333333',
  'user_approve',
  'Initial fixture member approval',
  '{"role":"pending"}'::jsonb,
  '{"role":"member"}'::jsonb,
  '11111111-1111-1111-1111-111111111111'
);

-- ============================================================================
-- 5. users & audit_logs Constraint & ON DELETE RESTRICT Tests
-- ============================================================================
SELECT throws_ok(
  $$UPDATE public.users SET email = 'Upper@Example.com' WHERE id = '22222222-2222-2222-2222-222222222222'$$,
  '23514',
  NULL,
  'users rejects non-canonical email'
);
SELECT throws_ok(
  $$UPDATE public.users SET email = 'admin.local@example.com' WHERE id = '22222222-2222-2222-2222-222222222222'$$,
  '23505',
  NULL,
  'users enforces unique lower(email)'
);
SELECT throws_ok(
  $$UPDATE public.users SET role = 'superadmin' WHERE id = '22222222-2222-2222-2222-222222222222'$$,
  '23514',
  NULL,
  'users rejects invalid role'
);
SELECT throws_ok(
  $$UPDATE public.users SET role = 'revoked', revoked_at = NULL WHERE id = '22222222-2222-2222-2222-222222222222'$$,
  '23514',
  NULL,
  'users rejects role = revoked with NULL revoked_at'
);
SELECT throws_ok(
  $$UPDATE public.users SET revoked_at = now() WHERE id = '33333333-3333-3333-3333-333333333333'$$,
  '23514',
  NULL,
  'users rejects non-revoked role with non-NULL revoked_at'
);
SELECT throws_ok(
  $$UPDATE public.users SET requested_name = repeat('x', 101) WHERE id = '22222222-2222-2222-2222-222222222222'$$,
  '23514',
  NULL,
  'users rejects requested_name > 100 chars'
);
SELECT throws_ok(
  $$UPDATE public.users SET requested_flat_number = repeat('1', 21) WHERE id = '22222222-2222-2222-2222-222222222222'$$,
  '23514',
  NULL,
  'users rejects requested_flat_number > 20 chars'
);
SELECT throws_ok(
  $$INSERT INTO public.audit_logs (entity_type, entity_id, action, reason, actor_id)
    VALUES ('user', '1', 'user_update', '   ', '11111111-1111-1111-1111-111111111111')$$,
  '23514',
  NULL,
  'audit_logs rejects blank reason'
);
SELECT throws_ok(
  $$INSERT INTO public.audit_logs (entity_type, entity_id, action, reason, actor_id)
    VALUES ('unknown', '1', 'user_update', 'Valid', '11111111-1111-1111-1111-111111111111')$$,
  '23514',
  NULL,
  'audit_logs rejects invalid entity_type'
);
SELECT throws_ok(
  $$INSERT INTO public.audit_logs (entity_type, entity_id, action, reason, actor_id)
    VALUES ('user', '1', 'unknown_action', 'Valid', '11111111-1111-1111-1111-111111111111')$$,
  '23514',
  NULL,
  'audit_logs rejects invalid action'
);
SELECT throws_ok(
  $$DELETE FROM public.flats WHERE flat_number = '101'$$,
  '23503',
  NULL,
  'flats ON DELETE RESTRICT blocks deleting flat referenced by users'
);
SELECT throws_ok(
  $$DELETE FROM auth.users WHERE id = '33333333-3333-3333-3333-333333333333'$$,
  '23503',
  NULL,
  'users ON DELETE RESTRICT blocks deleting referenced auth.users row'
);
SELECT throws_ok(
  $$DELETE FROM public.users WHERE id = '11111111-1111-1111-1111-111111111111'$$,
  '23503',
  NULL,
  'audit_logs ON DELETE RESTRICT blocks deleting actor user'
);

-- ============================================================================
-- 6. Direct DML Denial Across All 7 Tables (anon & authenticated admin/pending/member/treasurer/revoked)
-- ============================================================================
-- anon DML denial across all 7 tables
SELECT throws_ok($$SET LOCAL ROLE anon; INSERT INTO public.internal_bootstrap_config (id, initial_admin_email) VALUES (1, 'a@b.com')$$, '42501', NULL, 'anon cannot INSERT internal_bootstrap_config');
SELECT throws_ok($$SET LOCAL ROLE anon; UPDATE public.internal_bootstrap_config SET initial_admin_email = 'a@b.com'$$, '42501', NULL, 'anon cannot UPDATE internal_bootstrap_config');
SELECT throws_ok($$SET LOCAL ROLE anon; DELETE FROM public.internal_bootstrap_config$$, '42501', NULL, 'anon cannot DELETE internal_bootstrap_config');

SELECT throws_ok($$SET LOCAL ROLE anon; INSERT INTO public.app_settings (id) VALUES (1)$$, '42501', NULL, 'anon cannot INSERT app_settings');
SELECT throws_ok($$SET LOCAL ROLE anon; UPDATE public.app_settings SET opening_cash_paise = 1$$, '42501', NULL, 'anon cannot UPDATE app_settings');
SELECT throws_ok($$SET LOCAL ROLE anon; DELETE FROM public.app_settings$$, '42501', NULL, 'anon cannot DELETE app_settings');

SELECT throws_ok($$SET LOCAL ROLE anon; INSERT INTO public.app_release_config (id, latest_apk_version_code, latest_apk_version_name, latest_apk_url, latest_apk_sha256) VALUES (1, 2, '2.0.0', 'https://github.com/akkolluru/Building-Management/releases/download/v2/a.apk', repeat('0', 64))$$, '42501', NULL, 'anon cannot INSERT app_release_config');
SELECT throws_ok($$SET LOCAL ROLE anon; UPDATE public.app_release_config SET release_notes = 'x'$$, '42501', NULL, 'anon cannot UPDATE app_release_config');
SELECT throws_ok($$SET LOCAL ROLE anon; DELETE FROM public.app_release_config$$, '42501', NULL, 'anon cannot DELETE app_release_config');

SELECT throws_ok($$SET LOCAL ROLE anon; INSERT INTO public.flats (flat_number, resident_name, sort_order) VALUES ('901', 'X', 99)$$, '42501', NULL, 'anon cannot INSERT flats');
SELECT throws_ok($$SET LOCAL ROLE anon; UPDATE public.flats SET resident_name = 'X'$$, '42501', NULL, 'anon cannot UPDATE flats');
SELECT throws_ok($$SET LOCAL ROLE anon; DELETE FROM public.flats$$, '42501', NULL, 'anon cannot DELETE flats');

SELECT throws_ok($$SET LOCAL ROLE anon; INSERT INTO public.users (id, email) VALUES ('11111111-1111-1111-1111-111111111111', 'x@y.com')$$, '42501', NULL, 'anon cannot INSERT users');
SELECT throws_ok($$SET LOCAL ROLE anon; UPDATE public.users SET full_name = 'X'$$, '42501', NULL, 'anon cannot UPDATE users');
SELECT throws_ok($$SET LOCAL ROLE anon; DELETE FROM public.users$$, '42501', NULL, 'anon cannot DELETE users');

SELECT throws_ok($$SET LOCAL ROLE anon; INSERT INTO public.categories (slug, name, kind, sort_order) VALUES ('x', 'X', 'debit', 99)$$, '42501', NULL, 'anon cannot INSERT categories');
SELECT throws_ok($$SET LOCAL ROLE anon; UPDATE public.categories SET name = 'X'$$, '42501', NULL, 'anon cannot UPDATE categories');
SELECT throws_ok($$SET LOCAL ROLE anon; DELETE FROM public.categories$$, '42501', NULL, 'anon cannot DELETE categories');

SELECT throws_ok($$SET LOCAL ROLE anon; INSERT INTO public.audit_logs (entity_type, entity_id, action, reason, actor_id) VALUES ('user', '1', 'user_update', 'x', '11111111-1111-1111-1111-111111111111')$$, '42501', NULL, 'anon cannot INSERT audit_logs');
SELECT throws_ok($$SET LOCAL ROLE anon; UPDATE public.audit_logs SET reason = 'x'$$, '42501', NULL, 'anon cannot UPDATE audit_logs');
SELECT throws_ok($$SET LOCAL ROLE anon; DELETE FROM public.audit_logs$$, '42501', NULL, 'anon cannot DELETE audit_logs');

-- authenticated (even as admin JWT!) DML denial across all 7 tables
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');
SELECT throws_ok($$SET LOCAL ROLE authenticated; INSERT INTO public.internal_bootstrap_config (id, initial_admin_email) VALUES (1, 'a@b.com')$$, '42501', NULL, 'authenticated/admin cannot INSERT internal_bootstrap_config');
SELECT throws_ok($$SET LOCAL ROLE authenticated; UPDATE public.internal_bootstrap_config SET initial_admin_email = 'a@b.com'$$, '42501', NULL, 'authenticated/admin cannot UPDATE internal_bootstrap_config');
SELECT throws_ok($$SET LOCAL ROLE authenticated; DELETE FROM public.internal_bootstrap_config$$, '42501', NULL, 'authenticated/admin cannot DELETE internal_bootstrap_config');

SELECT throws_ok($$SET LOCAL ROLE authenticated; INSERT INTO public.app_settings (id) VALUES (1)$$, '42501', NULL, 'authenticated/admin cannot INSERT app_settings');
SELECT throws_ok($$SET LOCAL ROLE authenticated; UPDATE public.app_settings SET opening_cash_paise = 1$$, '42501', NULL, 'authenticated/admin cannot UPDATE app_settings');
SELECT throws_ok($$SET LOCAL ROLE authenticated; DELETE FROM public.app_settings$$, '42501', NULL, 'authenticated/admin cannot DELETE app_settings');

SELECT throws_ok($$SET LOCAL ROLE authenticated; INSERT INTO public.app_release_config (id, latest_apk_version_code, latest_apk_version_name, latest_apk_url, latest_apk_sha256) VALUES (1, 2, '2.0.0', 'https://github.com/akkolluru/Building-Management/releases/download/v2/a.apk', repeat('0', 64))$$, '42501', NULL, 'authenticated/admin cannot INSERT app_release_config');
SELECT throws_ok($$SET LOCAL ROLE authenticated; UPDATE public.app_release_config SET release_notes = 'x'$$, '42501', NULL, 'authenticated/admin cannot UPDATE app_release_config');
SELECT throws_ok($$SET LOCAL ROLE authenticated; DELETE FROM public.app_release_config$$, '42501', NULL, 'authenticated/admin cannot DELETE app_release_config');

SELECT throws_ok($$SET LOCAL ROLE authenticated; INSERT INTO public.flats (flat_number, resident_name, sort_order) VALUES ('901', 'X', 99)$$, '42501', NULL, 'authenticated/admin cannot INSERT flats');
SELECT throws_ok($$SET LOCAL ROLE authenticated; UPDATE public.flats SET resident_name = 'X'$$, '42501', NULL, 'authenticated/admin cannot UPDATE flats');
SELECT throws_ok($$SET LOCAL ROLE authenticated; DELETE FROM public.flats$$, '42501', NULL, 'authenticated/admin cannot DELETE flats');

SELECT throws_ok($$SET LOCAL ROLE authenticated; INSERT INTO public.users (id, email) VALUES ('11111111-1111-1111-1111-111111111111', 'x@y.com')$$, '42501', NULL, 'authenticated/admin cannot INSERT users');
SELECT throws_ok($$SET LOCAL ROLE authenticated; UPDATE public.users SET full_name = 'X'$$, '42501', NULL, 'authenticated/admin cannot UPDATE users');
SELECT throws_ok($$SET LOCAL ROLE authenticated; DELETE FROM public.users$$, '42501', NULL, 'authenticated/admin cannot DELETE users');

SELECT throws_ok($$SET LOCAL ROLE authenticated; INSERT INTO public.categories (slug, name, kind, sort_order) VALUES ('x', 'X', 'debit', 99)$$, '42501', NULL, 'authenticated/admin cannot INSERT categories');
SELECT throws_ok($$SET LOCAL ROLE authenticated; UPDATE public.categories SET name = 'X'$$, '42501', NULL, 'authenticated/admin cannot UPDATE categories');
SELECT throws_ok($$SET LOCAL ROLE authenticated; DELETE FROM public.categories$$, '42501', NULL, 'authenticated/admin cannot DELETE categories');

SELECT throws_ok($$SET LOCAL ROLE authenticated; INSERT INTO public.audit_logs (entity_type, entity_id, action, reason, actor_id) VALUES ('user', '1', 'user_update', 'x', '11111111-1111-1111-1111-111111111111')$$, '42501', NULL, 'authenticated/admin cannot INSERT audit_logs');
SELECT throws_ok($$SET LOCAL ROLE authenticated; UPDATE public.audit_logs SET reason = 'x'$$, '42501', NULL, 'authenticated/admin cannot UPDATE audit_logs');
SELECT throws_ok($$SET LOCAL ROLE authenticated; DELETE FROM public.audit_logs$$, '42501', NULL, 'authenticated/admin cannot DELETE audit_logs');

-- Verify non-admin authenticated roles (pending, member, treasurer, revoked) also cannot write directly
SELECT pg_temp.set_auth_user('22222222-2222-2222-2222-222222222222');
SELECT throws_ok($$SET LOCAL ROLE authenticated; UPDATE public.users SET role = 'admin' WHERE id = auth.uid()$$, '42501', NULL, 'pending cannot self-escalate via UPDATE users');
SELECT pg_temp.set_auth_user('33333333-3333-3333-3333-333333333333');
SELECT throws_ok($$SET LOCAL ROLE authenticated; UPDATE public.flats SET is_vacant = true$$, '42501', NULL, 'member cannot UPDATE flats');
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');
SELECT throws_ok($$SET LOCAL ROLE authenticated; INSERT INTO public.categories (slug, name, kind, sort_order) VALUES ('y', 'Y', 'debit', 99)$$, '42501', NULL, 'treasurer cannot INSERT categories');
SELECT pg_temp.set_auth_user('55555555-5555-5555-5555-555555555555');
SELECT throws_ok($$SET LOCAL ROLE authenticated; UPDATE public.users SET role = 'member' WHERE id = auth.uid()$$, '42501', NULL, 'revoked cannot self-reactivate via UPDATE users');

-- ============================================================================
-- 7. Baseline 6-Role SELECT RLS Matrix (anon, pending, revoked, member, treasurer, admin)
-- ============================================================================

-- 7a. anon
SELECT pg_temp.set_auth_user(NULL);
SELECT throws_ok($$SET LOCAL ROLE anon; SELECT count(*) FROM public.internal_bootstrap_config$$, '42501', NULL, 'anon SELECT internal_bootstrap_config denied (42501)');
SET LOCAL ROLE anon;
SELECT is((SELECT count(*)::int FROM public.app_release_config), 1, 'anon can SELECT app_release_config');
SELECT is((SELECT count(*)::int FROM public.app_settings), 0, 'anon sees 0 app_settings rows');
SELECT is((SELECT count(*)::int FROM public.flats), 0, 'anon sees 0 flats rows');
SELECT is((SELECT count(*)::int FROM public.categories), 0, 'anon sees 0 categories rows');
SELECT is((SELECT count(*)::int FROM public.users), 0, 'anon sees 0 users rows');
SELECT is((SELECT count(*)::int FROM public.audit_logs), 0, 'anon sees 0 audit_logs rows');
RESET ROLE;

-- 7b. pending
SELECT pg_temp.set_auth_user('22222222-2222-2222-2222-222222222222');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT count(*) FROM public.internal_bootstrap_config$$, '42501', NULL, 'pending SELECT internal_bootstrap_config denied (42501)');
SET LOCAL ROLE authenticated;
SELECT is(public.current_user_role(), 'pending', 'current_user_role() returns pending');
SELECT is((SELECT count(*)::int FROM public.app_release_config), 1, 'pending can SELECT app_release_config');
SELECT is((SELECT count(*)::int FROM public.app_settings), 0, 'pending sees 0 app_settings rows');
SELECT is((SELECT count(*)::int FROM public.flats), 0, 'pending sees 0 flats rows');
SELECT is((SELECT count(*)::int FROM public.categories), 0, 'pending sees 0 categories rows');
SELECT is((SELECT count(*)::int FROM public.users), 1, 'pending sees only 1 users row (self)');
SELECT is((SELECT id FROM public.users), '22222222-2222-2222-2222-222222222222'::uuid, 'pending users row is strictly self');
SELECT is((SELECT count(*)::int FROM public.audit_logs), 0, 'pending sees 0 audit_logs rows');
RESET ROLE;

-- 7c. revoked
SELECT pg_temp.set_auth_user('55555555-5555-5555-5555-555555555555');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT count(*) FROM public.internal_bootstrap_config$$, '42501', NULL, 'revoked SELECT internal_bootstrap_config denied (42501)');
SET LOCAL ROLE authenticated;
SELECT is(public.current_user_role(), 'revoked', 'current_user_role() returns revoked');
SELECT is((SELECT count(*)::int FROM public.app_release_config), 1, 'revoked can SELECT app_release_config');
SELECT is((SELECT count(*)::int FROM public.app_settings), 0, 'revoked sees 0 app_settings rows');
SELECT is((SELECT count(*)::int FROM public.flats), 0, 'revoked sees 0 flats rows');
SELECT is((SELECT count(*)::int FROM public.categories), 0, 'revoked sees 0 categories rows');
SELECT is((SELECT count(*)::int FROM public.users), 1, 'revoked sees only 1 users row (self)');
SELECT is((SELECT id FROM public.users), '55555555-5555-5555-5555-555555555555'::uuid, 'revoked users row is strictly self');
SELECT is((SELECT count(*)::int FROM public.audit_logs), 0, 'revoked sees 0 audit_logs rows');
RESET ROLE;

-- 7d. member
SELECT pg_temp.set_auth_user('33333333-3333-3333-3333-333333333333');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT count(*) FROM public.internal_bootstrap_config$$, '42501', NULL, 'member SELECT internal_bootstrap_config denied (42501)');
SET LOCAL ROLE authenticated;
SELECT is(public.current_user_role(), 'member', 'current_user_role() returns member');
SELECT is((SELECT count(*)::int FROM public.app_release_config), 1, 'member can SELECT app_release_config');
SELECT is((SELECT count(*)::int FROM public.app_settings), 1, 'member can SELECT app_settings');
SELECT is((SELECT count(*)::int FROM public.flats), 20, 'member can SELECT all 20 flats');
SELECT is((SELECT count(*)::int FROM public.categories), 12, 'member can SELECT all 12 categories');
SELECT is((SELECT count(*)::int FROM public.users), 1, 'member sees only 1 users row (self)');
SELECT is((SELECT id FROM public.users), '33333333-3333-3333-3333-333333333333'::uuid, 'member users row is strictly self');
SELECT is((SELECT count(*)::int FROM public.audit_logs), 0, 'member sees 0 audit_logs rows');
RESET ROLE;

-- 7e. treasurer
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT count(*) FROM public.internal_bootstrap_config$$, '42501', NULL, 'treasurer SELECT internal_bootstrap_config denied (42501)');
SET LOCAL ROLE authenticated;
SELECT is(public.current_user_role(), 'treasurer', 'current_user_role() returns treasurer');
SELECT is((SELECT count(*)::int FROM public.app_release_config), 1, 'treasurer can SELECT app_release_config');
SELECT is((SELECT count(*)::int FROM public.app_settings), 1, 'treasurer can SELECT app_settings');
SELECT is((SELECT count(*)::int FROM public.flats), 20, 'treasurer can SELECT all 20 flats');
SELECT is((SELECT count(*)::int FROM public.categories), 12, 'treasurer can SELECT all 12 categories');
SELECT is((SELECT count(*)::int FROM public.users), 1, 'treasurer sees only 1 users row (self)');
SELECT is((SELECT id FROM public.users), '44444444-4444-4444-4444-444444444444'::uuid, 'treasurer users row is strictly self');
SELECT is((SELECT count(*)::int FROM public.audit_logs), 0, 'treasurer sees 0 audit_logs rows');
RESET ROLE;

-- 7f. admin
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT count(*) FROM public.internal_bootstrap_config$$, '42501', NULL, 'admin SELECT internal_bootstrap_config denied (42501)');
SET LOCAL ROLE authenticated;
SELECT is(public.current_user_role(), 'admin', 'current_user_role() returns admin');
SELECT is((SELECT count(*)::int FROM public.app_release_config), 1, 'admin can SELECT app_release_config');
SELECT is((SELECT count(*)::int FROM public.app_settings), 1, 'admin can SELECT app_settings');
SELECT is((SELECT count(*)::int FROM public.flats), 20, 'admin can SELECT all 20 flats');
SELECT is((SELECT count(*)::int FROM public.categories), 12, 'admin can SELECT all 12 categories');
SELECT is((SELECT count(*)::int FROM public.users), 5, 'admin can SELECT all 5 users');
SELECT is((SELECT count(*)::int FROM public.audit_logs), 1, 'admin can SELECT audit_logs');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;

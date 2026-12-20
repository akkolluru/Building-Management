-- pgTAP test suite for Sprint 7 Ticket DATA-11:
-- AI Parse Log Lifecycle RPCs & Atomic Purge Claim:
--   1. public.create_ai_parse_log(...)
--   2. public.claim_expired_voice_logs_for_purge(INTEGER)
--   3. public.discard_ai_parse_log(UUID)
--   4. public.skip_ai_parse_entry(UUID, INTEGER)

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

-- ============================================================================
-- 1. Function Existence, SECURITY DEFINER, search_path & Grant Matrix
-- ============================================================================
SELECT has_function(
  'public', 'create_ai_parse_log',
  ARRAY['uuid', 'uuid', 'text', 'text', 'integer', 'text', 'text', 'text', 'jsonb', 'text', 'integer', 'text'],
  'create_ai_parse_log(...) exists with exact parameter types'
);

SELECT has_function(
  'public', 'claim_expired_voice_logs_for_purge', ARRAY['integer'],
  'claim_expired_voice_logs_for_purge(integer) exists'
);

SELECT has_function(
  'public', 'discard_ai_parse_log', ARRAY['uuid'],
  'discard_ai_parse_log(uuid) exists'
);

SELECT has_function(
  'public', 'skip_ai_parse_entry', ARRAY['uuid', 'integer'],
  'skip_ai_parse_entry(uuid, integer) exists'
);

-- SECURITY DEFINER checks
SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.create_ai_parse_log(uuid, uuid, text, text, integer, text, text, text, jsonb, text, integer, text)'::regprocedure),
  true, 'create_ai_parse_log is SECURITY DEFINER'
);
SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.claim_expired_voice_logs_for_purge(integer)'::regprocedure),
  true, 'claim_expired_voice_logs_for_purge is SECURITY DEFINER'
);
SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.discard_ai_parse_log(uuid)'::regprocedure),
  true, 'discard_ai_parse_log is SECURITY DEFINER'
);
SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.skip_ai_parse_entry(uuid, integer)'::regprocedure),
  true, 'skip_ai_parse_entry is SECURITY DEFINER'
);

-- search_path pinning checks
SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=pg_catalog, public']
   FROM pg_proc WHERE oid = 'public.create_ai_parse_log(uuid, uuid, text, text, integer, text, text, text, jsonb, text, integer, text)'::regprocedure),
  'create_ai_parse_log pins search_path=pg_catalog, public'
);
SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=pg_catalog, public']
   FROM pg_proc WHERE oid = 'public.claim_expired_voice_logs_for_purge(integer)'::regprocedure),
  'claim_expired_voice_logs_for_purge pins search_path=pg_catalog, public'
);
SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=pg_catalog, public']
   FROM pg_proc WHERE oid = 'public.discard_ai_parse_log(uuid)'::regprocedure),
  'discard_ai_parse_log pins search_path=pg_catalog, public'
);
SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=pg_catalog, public']
   FROM pg_proc WHERE oid = 'public.skip_ai_parse_entry(uuid, integer)'::regprocedure),
  'skip_ai_parse_entry pins search_path=pg_catalog, public'
);

-- Privilege matrix: service_role-only RPCs
SELECT ok(
  NOT has_function_privilege('public', 'public.create_ai_parse_log(uuid, uuid, text, text, integer, text, text, text, jsonb, text, integer, text)', 'EXECUTE'),
  'PUBLIC cannot execute create_ai_parse_log'
);
SELECT ok(
  NOT has_function_privilege('anon', 'public.create_ai_parse_log(uuid, uuid, text, text, integer, text, text, text, jsonb, text, integer, text)', 'EXECUTE'),
  'anon cannot execute create_ai_parse_log'
);
SELECT ok(
  NOT has_function_privilege('authenticated', 'public.create_ai_parse_log(uuid, uuid, text, text, integer, text, text, text, jsonb, text, integer, text)', 'EXECUTE'),
  'authenticated cannot execute create_ai_parse_log'
);
SELECT ok(
  has_function_privilege('service_role', 'public.create_ai_parse_log(uuid, uuid, text, text, integer, text, text, text, jsonb, text, integer, text)', 'EXECUTE'),
  'service_role can execute create_ai_parse_log'
);

SELECT ok(
  NOT has_function_privilege('public', 'public.claim_expired_voice_logs_for_purge(integer)', 'EXECUTE'),
  'PUBLIC cannot execute claim_expired_voice_logs_for_purge'
);
SELECT ok(
  NOT has_function_privilege('anon', 'public.claim_expired_voice_logs_for_purge(integer)', 'EXECUTE'),
  'anon cannot execute claim_expired_voice_logs_for_purge'
);
SELECT ok(
  NOT has_function_privilege('authenticated', 'public.claim_expired_voice_logs_for_purge(integer)', 'EXECUTE'),
  'authenticated cannot execute claim_expired_voice_logs_for_purge'
);
SELECT ok(
  has_function_privilege('service_role', 'public.claim_expired_voice_logs_for_purge(integer)', 'EXECUTE'),
  'service_role can execute claim_expired_voice_logs_for_purge'
);

-- Privilege matrix: authenticated RPCs
SELECT ok(
  NOT has_function_privilege('public', 'public.discard_ai_parse_log(uuid)', 'EXECUTE'),
  'PUBLIC cannot execute discard_ai_parse_log'
);
SELECT ok(
  NOT has_function_privilege('anon', 'public.discard_ai_parse_log(uuid)', 'EXECUTE'),
  'anon cannot execute discard_ai_parse_log'
);
SELECT ok(
  NOT has_function_privilege('service_role', 'public.discard_ai_parse_log(uuid)', 'EXECUTE'),
  'service_role cannot execute discard_ai_parse_log'
);
SELECT ok(
  has_function_privilege('authenticated', 'public.discard_ai_parse_log(uuid)', 'EXECUTE'),
  'authenticated can execute discard_ai_parse_log'
);

SELECT ok(
  NOT has_function_privilege('public', 'public.skip_ai_parse_entry(uuid, integer)', 'EXECUTE'),
  'PUBLIC cannot execute skip_ai_parse_entry'
);
SELECT ok(
  NOT has_function_privilege('anon', 'public.skip_ai_parse_entry(uuid, integer)', 'EXECUTE'),
  'anon cannot execute skip_ai_parse_entry'
);
SELECT ok(
  NOT has_function_privilege('service_role', 'public.skip_ai_parse_entry(uuid, integer)', 'EXECUTE'),
  'service_role cannot execute skip_ai_parse_entry'
);
SELECT ok(
  has_function_privilege('authenticated', 'public.skip_ai_parse_entry(uuid, integer)', 'EXECUTE'),
  'authenticated can execute skip_ai_parse_entry'
);

-- ============================================================================
-- 2. Fixture Setup
-- ============================================================================
INSERT INTO auth.users (id, instance_id, aud, role, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'admin.local@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Admin User"}'::jsonb, now(), now()),
  ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'pending.d11@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Pending User"}'::jsonb, now(), now()),
  ('33333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'member.d11@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Member User"}'::jsonb, now(), now()),
  ('44444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'treasurer1.d11@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Treasurer One"}'::jsonb, now(), now()),
  ('66666666-6666-6666-6666-666666666666', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'treasurer2.d11@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Treasurer Two"}'::jsonb, now(), now()),
  ('55555555-5555-5555-5555-555555555555', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'revoked.d11@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Revoked User"}'::jsonb, now(), now());

UPDATE public.users SET role = 'member' WHERE id = '33333333-3333-3333-3333-333333333333';
UPDATE public.users SET role = 'treasurer' WHERE id IN ('44444444-4444-4444-4444-444444444444', '66666666-6666-6666-6666-666666666666');
UPDATE public.users SET role = 'revoked', revoked_at = now() - interval '1 day' WHERE id = '55555555-5555-5555-5555-555555555555';

DELETE FROM public.maintenance_allocations;
DELETE FROM public.maintenance_monthly_dues;
DELETE FROM public.transactions;
DELETE FROM public.ai_parse_logs;
DELETE FROM public.audit_logs;

UPDATE public.app_settings
SET
  opening_cash_paise = 100000,
  opening_bank_paise = 200000,
  opening_balance_date = (public.today_ist() - 30)
WHERE id = 1;

-- ============================================================================
-- 3. Role Denials (42501) for service_role-only RPCs
-- ============================================================================
-- anon
SET LOCAL ROLE anon;
SELECT throws_ok(
  $$ SELECT public.create_ai_parse_log(
       '44444444-4444-4444-4444-444444444444',
       'd1100000-0000-0000-0000-000000000001',
       'text', 'parsed', 1, NULL, 'Paid 500 for tanker'
     ) $$,
  '42501', NULL, 'anon denied create_ai_parse_log'
);
SELECT throws_ok(
  $$ SELECT * FROM public.claim_expired_voice_logs_for_purge(10) $$,
  '42501', NULL, 'anon denied claim_expired_voice_logs_for_purge'
);

-- authenticated: member, treasurer, admin
RESET ROLE;
SET LOCAL ROLE authenticated;

SELECT pg_temp.set_auth_user('33333333-3333-3333-3333-333333333333');
SELECT throws_ok(
  $$ SELECT public.create_ai_parse_log(
       '44444444-4444-4444-4444-444444444444',
       'd1100000-0000-0000-0000-000000000001',
       'text', 'parsed', 1, NULL, 'Paid 500 for tanker'
     ) $$,
  '42501', NULL, 'member denied create_ai_parse_log'
);
SELECT throws_ok(
  $$ SELECT * FROM public.claim_expired_voice_logs_for_purge(10) $$,
  '42501', NULL, 'member denied claim_expired_voice_logs_for_purge'
);

SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');
SELECT throws_ok(
  $$ SELECT public.create_ai_parse_log(
       '44444444-4444-4444-4444-444444444444',
       'd1100000-0000-0000-0000-000000000001',
       'text', 'parsed', 1, NULL, 'Paid 500 for tanker'
     ) $$,
  '42501', NULL, 'treasurer denied create_ai_parse_log'
);
SELECT throws_ok(
  $$ SELECT * FROM public.claim_expired_voice_logs_for_purge(10) $$,
  '42501', NULL, 'treasurer denied claim_expired_voice_logs_for_purge'
);

SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');
SELECT throws_ok(
  $$ SELECT public.create_ai_parse_log(
       '44444444-4444-4444-4444-444444444444',
       'd1100000-0000-0000-0000-000000000001',
       'text', 'parsed', 1, NULL, 'Paid 500 for tanker'
     ) $$,
  '42501', NULL, 'admin denied create_ai_parse_log'
);
SELECT throws_ok(
  $$ SELECT * FROM public.claim_expired_voice_logs_for_purge(10) $$,
  '42501', NULL, 'admin denied claim_expired_voice_logs_for_purge'
);

-- ============================================================================
-- 4. create_ai_parse_log (service_role): Validation, Happy Paths & Retry
-- ============================================================================
RESET ROLE;
SET LOCAL ROLE service_role;

-- Validation errors (22023)
SELECT throws_ok(
  $$ SELECT public.create_ai_parse_log(NULL, 'd1100000-0000-0000-0000-000000000001', 'text', 'parsed', 1, NULL, 'hi') $$,
  '22023', NULL, 'create_ai_parse_log rejects NULL p_created_by'
);
SELECT throws_ok(
  $$ SELECT public.create_ai_parse_log('44444444-4444-4444-4444-444444444444', NULL, 'text', 'parsed', 1, NULL, 'hi') $$,
  '22023', NULL, 'create_ai_parse_log rejects NULL p_client_request_id'
);
SELECT throws_ok(
  $$ SELECT public.create_ai_parse_log('44444444-4444-4444-4444-444444444444', 'd1100000-0000-0000-0000-000000000001', 'image', 'parsed', 1, NULL, 'hi') $$,
  '22023', NULL, 'create_ai_parse_log rejects invalid p_input_mode'
);
SELECT throws_ok(
  $$ SELECT public.create_ai_parse_log('44444444-4444-4444-4444-444444444444', 'd1100000-0000-0000-0000-000000000001', 'text', 'confirmed', 1, NULL, 'hi') $$,
  '22023', NULL, 'create_ai_parse_log rejects status other than parsed/failed'
);
SELECT throws_ok(
  $$ SELECT public.create_ai_parse_log('44444444-4444-4444-4444-444444444444', 'd1100000-0000-0000-0000-000000000001', 'text', 'parsed', 0, NULL, 'hi') $$,
  '22023', NULL, 'create_ai_parse_log rejects parsed with parsed_entry_count = 0'
);
SELECT throws_ok(
  $$ SELECT public.create_ai_parse_log('44444444-4444-4444-4444-444444444444', 'd1100000-0000-0000-0000-000000000001', 'text', 'parsed', 11, NULL, 'hi') $$,
  '22023', NULL, 'create_ai_parse_log rejects parsed with parsed_entry_count = 11'
);
SELECT throws_ok(
  $$ SELECT public.create_ai_parse_log('44444444-4444-4444-4444-444444444444', 'd1100000-0000-0000-0000-000000000001', 'text', 'failed', 1, NULL, 'hi') $$,
  '22023', NULL, 'create_ai_parse_log rejects failed with parsed_entry_count = 1'
);
SELECT throws_ok(
  $$ SELECT public.create_ai_parse_log('44444444-4444-4444-4444-444444444444', 'd1100000-0000-0000-0000-000000000001', 'voice', 'parsed', 1, NULL, NULL) $$,
  '22023', NULL, 'create_ai_parse_log rejects voice mode without audio_storage_path'
);
SELECT throws_ok(
  $$ SELECT public.create_ai_parse_log('44444444-4444-4444-4444-444444444444', 'd1100000-0000-0000-0000-000000000001', 'text', 'parsed', 1, '44444444-4444-4444-4444-444444444444/a.m4a', 'hi') $$,
  '22023', NULL, 'create_ai_parse_log rejects text mode with audio_storage_path'
);
SELECT throws_ok(
  $$ SELECT public.create_ai_parse_log('44444444-4444-4444-4444-444444444444', 'd1100000-0000-0000-0000-000000000001', 'text', 'parsed', 1, NULL, 'hi', NULL, NULL, NULL, -10, NULL) $$,
  '22023', NULL, 'create_ai_parse_log rejects negative latency_ms'
);

-- Happy path: retry after failed with SAME audio_storage_path and NEW client_request_id succeeds (zero 23505)
DO $$
DECLARE
  v_fail JSONB;
  v_retry JSONB;
BEGIN
  v_fail := public.create_ai_parse_log(
    p_created_by => '44444444-4444-4444-4444-444444444444',
    p_client_request_id => 'd1100000-0000-0000-0000-000000000010',
    p_input_mode => 'voice',
    p_status => 'failed',
    p_parsed_entry_count => 0,
    p_audio_storage_path => '44444444-4444-4444-4444-444444444444/11111111-1111-1111-1111-111111111110.m4a',
    p_model_name => 'gemini-2.5-flash',
    p_latency_ms => 320,
    p_error_message => 'Upstream timeout'
  );

  IF (v_fail->>'status') <> 'failed' OR (v_fail->>'parsed_entry_count')::int <> 0 THEN
    RAISE EXCEPTION 'Unexpected failed parse log payload: %', v_fail;
  END IF;

  v_retry := public.create_ai_parse_log(
    p_created_by => '44444444-4444-4444-4444-444444444444',
    p_client_request_id => 'd1100000-0000-0000-0000-000000000011',
    p_input_mode => 'voice',
    p_status => 'parsed',
    p_parsed_entry_count => 2,
    p_audio_storage_path => '44444444-4444-4444-4444-444444444444/11111111-1111-1111-1111-111111111110.m4a',
    p_transcript => 'Paid 500 tanker and 300 electricity',
    p_raw_ai_response => '{"entries":[{"amount_paise":50000},{"amount_paise":30000}]}'::jsonb,
    p_model_name => 'gemini-2.5-flash',
    p_latency_ms => 450
  );

  IF (v_retry->>'status') <> 'parsed'
     OR (v_retry->>'parsed_entry_count')::int <> 2
     OR (v_retry->>'audio_storage_path') <> '44444444-4444-4444-4444-444444444444/11111111-1111-1111-1111-111111111110.m4a'
     OR (v_retry->>'transcript') <> 'Paid 500 tanker and 300 electricity' THEN
    RAISE EXCEPTION 'Unexpected retry parse log payload: %', v_retry;
  END IF;
END;
$$;
SELECT pass('service_role create_ai_parse_log succeeds and allows retry after failed with same audio_storage_path and new client_request_id');

-- Duplicate (created_by, client_request_id) raises 23505
SELECT throws_ok(
  $$ SELECT public.create_ai_parse_log(
       '44444444-4444-4444-4444-444444444444',
       'd1100000-0000-0000-0000-000000000011',
       'text', 'parsed', 1, NULL, 'duplicate request'
     ) $$,
  '23505', NULL, 'create_ai_parse_log raises 23505 on duplicate (created_by, client_request_id)'
);

-- Seed additional logs for discard & skip tests
SELECT lives_ok(
  $$ SELECT public.create_ai_parse_log(
       '44444444-4444-4444-4444-444444444444',
       'd1100000-0000-0000-0000-000000000020',
       'text', 'parsed', 2, NULL, 'Log for owner discard'
     ) $$,
  'Fixture: create text log for owner discard (...0020)'
);
SELECT lives_ok(
  $$ SELECT public.create_ai_parse_log(
       '44444444-4444-4444-4444-444444444444',
       'd1100000-0000-0000-0000-000000000021',
       'text', 'parsed', 2, NULL, 'Log for admin discard'
     ) $$,
  'Fixture: create text log for admin discard (...0021)'
);
SELECT lives_ok(
  $$ SELECT public.create_ai_parse_log(
       '44444444-4444-4444-4444-444444444444',
       'd1100000-0000-0000-0000-000000000022',
       'text', 'parsed', 2, NULL, 'Log for skip all -> discarded'
     ) $$,
  'Fixture: create text log for skip-all test (...0022)'
);
SELECT lives_ok(
  $$ SELECT public.create_ai_parse_log(
       '44444444-4444-4444-4444-444444444444',
       'd1100000-0000-0000-0000-000000000023',
       'text', 'parsed', 2, NULL, 'Log for 1 confirmed + 1 skipped -> partially_confirmed'
     ) $$,
  'Fixture: create text log for mixed confirm+skip test (...0023)'
);
SELECT lives_ok(
  $$ SELECT public.create_ai_parse_log(
       '44444444-4444-4444-4444-444444444444',
       'd1100000-0000-0000-0000-000000000024',
       'text', 'parsed', 2, NULL, 'Log for all confirmed -> confirmed'
     ) $$,
  'Fixture: create text log for all-confirmed test (...0024)'
);

-- ============================================================================
-- 5. discard_ai_parse_log: Role Denials, Ownership, Guards & Happy Paths
-- ============================================================================
-- service_role denied on discard_ai_parse_log & skip_ai_parse_entry
SELECT throws_ok(
  $$ SELECT public.discard_ai_parse_log(gen_random_uuid()) $$,
  '42501', NULL, 'service_role denied discard_ai_parse_log'
);
SELECT throws_ok(
  $$ SELECT public.skip_ai_parse_entry(gen_random_uuid(), 0) $$,
  '42501', NULL, 'service_role denied skip_ai_parse_entry'
);

-- anon denied
RESET ROLE;
SET LOCAL ROLE anon;
SELECT throws_ok(
  $$ SELECT public.discard_ai_parse_log(gen_random_uuid()) $$,
  '42501', NULL, 'anon denied discard_ai_parse_log'
);
SELECT throws_ok(
  $$ SELECT public.skip_ai_parse_entry(gen_random_uuid(), 0) $$,
  '42501', NULL, 'anon denied skip_ai_parse_entry'
);

-- authenticated non-officer denials (NULL, pending, revoked, member)
RESET ROLE;
SET LOCAL ROLE authenticated;

SELECT pg_temp.set_auth_user(NULL);
SELECT throws_ok(
  $$ SELECT public.discard_ai_parse_log(gen_random_uuid()) $$,
  '42501', NULL, 'NULL auth.uid() denied discard_ai_parse_log'
);
SELECT throws_ok(
  $$ SELECT public.skip_ai_parse_entry(gen_random_uuid(), 0) $$,
  '42501', NULL, 'NULL auth.uid() denied skip_ai_parse_entry'
);

SELECT pg_temp.set_auth_user('22222222-2222-2222-2222-222222222222');
SELECT throws_ok(
  $$ SELECT public.discard_ai_parse_log(gen_random_uuid()) $$,
  '42501', NULL, 'pending role denied discard_ai_parse_log'
);
SELECT throws_ok(
  $$ SELECT public.skip_ai_parse_entry(gen_random_uuid(), 0) $$,
  '42501', NULL, 'pending role denied skip_ai_parse_entry'
);

SELECT pg_temp.set_auth_user('55555555-5555-5555-5555-555555555555');
SELECT throws_ok(
  $$ SELECT public.discard_ai_parse_log(gen_random_uuid()) $$,
  '42501', NULL, 'revoked role denied discard_ai_parse_log'
);
SELECT throws_ok(
  $$ SELECT public.skip_ai_parse_entry(gen_random_uuid(), 0) $$,
  '42501', NULL, 'revoked role denied skip_ai_parse_entry'
);

SELECT pg_temp.set_auth_user('33333333-3333-3333-3333-333333333333');
SELECT throws_ok(
  $$ SELECT public.discard_ai_parse_log(gen_random_uuid()) $$,
  '42501', NULL, 'member role denied discard_ai_parse_log'
);
SELECT throws_ok(
  $$ SELECT public.skip_ai_parse_entry(gen_random_uuid(), 0) $$,
  '42501', NULL, 'member role denied skip_ai_parse_entry'
);

-- Non-owner treasurer (Treasurer Two) cannot see Treasurer One's log via RLS
SELECT pg_temp.set_auth_user('66666666-6666-6666-6666-666666666666');
SELECT is(
  (SELECT count(*)::int FROM public.ai_parse_logs WHERE client_request_id = 'd1100000-0000-0000-0000-000000000020'),
  0,
  'RLS hides another treasurer ai_parse_logs row'
);

-- Fetch exact UUIDs as admin to test non-owner treasurer denial directly
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');
DO $$
DECLARE
  v_log20 UUID := (SELECT id FROM public.ai_parse_logs WHERE client_request_id = 'd1100000-0000-0000-0000-000000000020');
  v_log21 UUID := (SELECT id FROM public.ai_parse_logs WHERE client_request_id = 'd1100000-0000-0000-0000-000000000021');
  v_log22 UUID := (SELECT id FROM public.ai_parse_logs WHERE client_request_id = 'd1100000-0000-0000-0000-000000000022');
BEGIN
  PERFORM set_config('d11.log20', v_log20::text, true);
  PERFORM set_config('d11.log21', v_log21::text, true);
  PERFORM set_config('d11.log22', v_log22::text, true);
END;
$$;

-- Non-owner treasurer denied with 42501
SELECT pg_temp.set_auth_user('66666666-6666-6666-6666-666666666666');
SELECT throws_ok(
  $$ SELECT public.discard_ai_parse_log(current_setting('d11.log20')::uuid) $$,
  '42501', NULL, 'non-owner treasurer denied discard_ai_parse_log with 42501'
);
SELECT throws_ok(
  $$ SELECT public.skip_ai_parse_entry(current_setting('d11.log22')::uuid, 0) $$,
  '42501', NULL, 'non-owner treasurer denied skip_ai_parse_entry with 42501'
);

-- Admin allowed to discard another treasurer's log (...0021)
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');
SELECT is(
  public.discard_ai_parse_log(current_setting('d11.log21')::uuid),
  jsonb_build_object('id', current_setting('d11.log21')::uuid, 'status', 'discarded'),
  'admin can discard another treasurer parsed log -> discarded'
);
SELECT is(
  (SELECT status FROM public.ai_parse_logs WHERE id = current_setting('d11.log21')::uuid),
  'discarded',
  'admin discard persisted status = discarded'
);

-- Input & state guards on discard_ai_parse_log
SELECT throws_ok(
  $$ SELECT public.discard_ai_parse_log(NULL) $$,
  '22023', NULL, 'discard_ai_parse_log rejects NULL id'
);
SELECT throws_ok(
  $$ SELECT public.discard_ai_parse_log('deadbeef-dead-beef-dead-beef00000011') $$,
  'P0002', NULL, 'discard_ai_parse_log raises P0002 for missing log'
);
SELECT throws_ok(
  $$ SELECT public.discard_ai_parse_log(current_setting('d11.log21')::uuid) $$,
  '22023', NULL, 'discard_ai_parse_log rejects already-discarded log'
);
SELECT throws_ok(
  $$ SELECT public.discard_ai_parse_log(
       (SELECT id FROM public.ai_parse_logs WHERE client_request_id = 'd1100000-0000-0000-0000-000000000010')
     ) $$,
  '22023', NULL, 'discard_ai_parse_log rejects failed log'
);

-- Owner treasurer discards own parsed log with 0 linked txns (...0020)
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');
SELECT is(
  public.discard_ai_parse_log(current_setting('d11.log20')::uuid),
  jsonb_build_object('id', current_setting('d11.log20')::uuid, 'status', 'discarded'),
  'owner treasurer discards own parsed log with 0 linked txns -> discarded'
);

-- ============================================================================
-- 6. skip_ai_parse_entry & Full 3-Way Status Lifecycle
-- ============================================================================
-- Validation & bounds checks
SELECT throws_ok(
  $$ SELECT public.skip_ai_parse_entry(NULL, 0) $$,
  '22023', NULL, 'skip_ai_parse_entry rejects NULL p_parse_log_id'
);
SELECT throws_ok(
  $$ SELECT public.skip_ai_parse_entry('deadbeef-dead-beef-dead-beef00000012', 0) $$,
  'P0002', NULL, 'skip_ai_parse_entry raises P0002 for missing log'
);
SELECT throws_ok(
  $$ SELECT public.skip_ai_parse_entry(current_setting('d11.log22')::uuid, NULL) $$,
  '22023', NULL, 'skip_ai_parse_entry rejects NULL p_entry_index'
);
SELECT throws_ok(
  $$ SELECT public.skip_ai_parse_entry(current_setting('d11.log22')::uuid, -1) $$,
  '22023', NULL, 'skip_ai_parse_entry rejects negative p_entry_index'
);
SELECT throws_ok(
  $$ SELECT public.skip_ai_parse_entry(current_setting('d11.log22')::uuid, 2) $$,
  '22023', NULL, 'skip_ai_parse_entry rejects p_entry_index >= parsed_entry_count'
);
SELECT throws_ok(
  $$ SELECT public.skip_ai_parse_entry(current_setting('d11.log20')::uuid, 0) $$,
  '22023', NULL, 'skip_ai_parse_entry rejects already-discarded log'
);

-- Case A: Idempotent repeat skip + all skipped -> 'discarded' (...0022, 2 entries)
SELECT is(
  public.skip_ai_parse_entry(current_setting('d11.log22')::uuid, 1),
  jsonb_build_object('id', current_setting('d11.log22')::uuid, 'status', 'parsed', 'skipped_entry_indices', jsonb_build_array(1)),
  'skip index 1 on 2-entry log keeps status parsed and records [1]'
);
SELECT is(
  public.skip_ai_parse_entry(current_setting('d11.log22')::uuid, 1),
  jsonb_build_object('id', current_setting('d11.log22')::uuid, 'status', 'parsed', 'skipped_entry_indices', jsonb_build_array(1)),
  'idempotent repeat skip of index 1 returns identical [1] and status parsed'
);
SELECT is(
  public.skip_ai_parse_entry(current_setting('d11.log22')::uuid, 0),
  jsonb_build_object('id', current_setting('d11.log22')::uuid, 'status', 'discarded', 'skipped_entry_indices', jsonb_build_array(0, 1)),
  'skipping remaining index 0 sorts skipped_entry_indices to [0, 1] and transitions status to discarded'
);

-- Case B: 1 confirmed + 1 skipped -> 'partially_confirmed' (...0023, 2 entries)
SELECT lives_ok(
  $$ SELECT public.create_transaction(
       'd1110000-0000-0000-0000-000000000001',
       jsonb_build_object(
         'type', 'debit',
         'payment_mode', 'cash',
         'amount_paise', 50000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'water_tanker'),
         'description', 'Confirmed entry 0',
         'transaction_date', public.today_ist()::text
       ),
       '[]'::jsonb,
       (SELECT id FROM public.ai_parse_logs WHERE client_request_id = 'd1100000-0000-0000-0000-000000000023'),
       0,
       '{}'::jsonb
     ) $$,
  'Confirm entry 0 of log ...0023'
);

-- discard_ai_parse_log rejected once a transaction is linked (status is now partially_confirmed)
SELECT throws_ok(
  $$ SELECT public.discard_ai_parse_log(
       (SELECT id FROM public.ai_parse_logs WHERE client_request_id = 'd1100000-0000-0000-0000-000000000023')
     ) $$,
  '22023', NULL, 'discard_ai_parse_log rejects log with linked transaction'
);

-- skip_ai_parse_entry rejects already-confirmed index 0 with 23505
SELECT throws_ok(
  $$ SELECT public.skip_ai_parse_entry(
       (SELECT id FROM public.ai_parse_logs WHERE client_request_id = 'd1100000-0000-0000-0000-000000000023'),
       0
     ) $$,
  '23505', NULL, 'skip_ai_parse_entry rejects already-confirmed entry index 0 with 23505'
);

-- Skip entry 1 -> terminal 'partially_confirmed'
SELECT is(
  public.skip_ai_parse_entry(
    (SELECT id FROM public.ai_parse_logs WHERE client_request_id = 'd1100000-0000-0000-0000-000000000023'),
    1
  ),
  jsonb_build_object(
    'id', (SELECT id FROM public.ai_parse_logs WHERE client_request_id = 'd1100000-0000-0000-0000-000000000023'),
    'status', 'partially_confirmed',
    'skipped_entry_indices', jsonb_build_array(1)
  ),
  '1 confirmed + 1 skipped transitions log ...0023 to partially_confirmed with skipped_entry_indices [1]'
);

-- Case C: All confirmed -> 'confirmed' (...0024, 2 entries)
SELECT lives_ok(
  $$ SELECT public.create_transaction(
       'd1110000-0000-0000-0000-000000000002',
       jsonb_build_object(
         'type', 'debit',
         'payment_mode', 'cash',
         'amount_paise', 15000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'water_tanker'),
         'description', 'Confirmed entry 0 of log 24',
         'transaction_date', public.today_ist()::text
       ),
       '[]'::jsonb,
       (SELECT id FROM public.ai_parse_logs WHERE client_request_id = 'd1100000-0000-0000-0000-000000000024'),
       0,
       '{}'::jsonb
     ) $$,
  'Confirm entry 0 of log ...0024'
);
SELECT lives_ok(
  $$ SELECT public.create_transaction(
       'd1110000-0000-0000-0000-000000000003',
       jsonb_build_object(
         'type', 'debit',
         'payment_mode', 'upi_bank',
         'amount_paise', 25000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'water_tanker'),
         'description', 'Confirmed entry 1 of log 24',
         'transaction_date', public.today_ist()::text
       ),
       '[]'::jsonb,
       (SELECT id FROM public.ai_parse_logs WHERE client_request_id = 'd1100000-0000-0000-0000-000000000024'),
       1,
       '{}'::jsonb
     ) $$,
  'Confirm entry 1 of log ...0024'
);
SELECT is(
  (SELECT status FROM public.ai_parse_logs WHERE client_request_id = 'd1100000-0000-0000-0000-000000000024'),
  'confirmed',
  'All entries confirmed transitions log ...0024 to confirmed'
);
SELECT throws_ok(
  $$ SELECT public.discard_ai_parse_log(
       (SELECT id FROM public.ai_parse_logs WHERE client_request_id = 'd1100000-0000-0000-0000-000000000024')
     ) $$,
  '22023', NULL, 'discard_ai_parse_log rejects confirmed log'
);
SELECT throws_ok(
  $$ SELECT public.skip_ai_parse_entry(
       (SELECT id FROM public.ai_parse_logs WHERE client_request_id = 'd1100000-0000-0000-0000-000000000024'),
       0
     ) $$,
  '22023', NULL, 'skip_ai_parse_entry rejects confirmed log'
);

-- Even if a linked transaction is soft-deleted and status returns to parsed, discard_ai_parse_log must still reject due to linked transaction existence
SELECT lives_ok(
  $$ SELECT public.create_transaction(
       'd1110000-0000-0000-0000-000000000004',
       jsonb_build_object(
         'type', 'debit',
         'payment_mode', 'cash',
         'amount_paise', 10000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'water_tanker'),
         'description', 'Undo linked tx',
         'transaction_date', public.today_ist()::text
       ),
       '[]'::jsonb,
       (SELECT id FROM public.ai_parse_logs WHERE client_request_id = 'd1100000-0000-0000-0000-000000000011'),
       0,
       '{}'::jsonb
     ) $$,
  'Confirm entry 0 of voice log ...0011'
);
SELECT lives_ok(
  $$ SELECT public.treasurer_undo_recent_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = 'd1110000-0000-0000-0000-000000000004'),
       'Undo to test discard guard',
       1
     ) $$,
  'Soft-delete linked tx of voice log ...0011'
);
SELECT throws_ok(
  $$ SELECT public.discard_ai_parse_log(
       (SELECT id FROM public.ai_parse_logs WHERE client_request_id = 'd1100000-0000-0000-0000-000000000011')
     ) $$,
  '22023', NULL, 'discard_ai_parse_log rejects log that has a soft-deleted linked transaction'
);

-- ============================================================================
-- 7. claim_expired_voice_logs_for_purge (service_role)
-- ============================================================================
RESET ROLE;

-- Seed controlled voice logs with backdated created_at timestamps
DELETE FROM public.maintenance_allocations;
DELETE FROM public.transactions;
DELETE FROM public.ai_parse_logs;

INSERT INTO public.ai_parse_logs (
  id, created_by, client_request_id, input_mode, status, parsed_entry_count,
  audio_storage_path, audio_purged_at, created_at
)
VALUES
  -- A: <30d failed -> IGNORED
  ('a0000000-0000-0000-0000-000000000001', '44444444-4444-4444-4444-444444444444', 'd1120000-0000-0000-0000-000000000001',
   'voice', 'failed', 0, '44444444-4444-4444-4444-444444444444/recent-failed.m4a', NULL, now() - interval '29 days'),
  -- B: <30d discarded -> IGNORED
  ('a0000000-0000-0000-0000-000000000002', '44444444-4444-4444-4444-444444444444', 'd1120000-0000-0000-0000-000000000002',
   'voice', 'discarded', 1, '44444444-4444-4444-4444-444444444444/recent-discarded.m4a', NULL, now() - interval '29 days'),
  -- C: >30d parsed -> IGNORED
  ('a0000000-0000-0000-0000-000000000003', '44444444-4444-4444-4444-444444444444', 'd1120000-0000-0000-0000-000000000003',
   'voice', 'parsed', 1, '44444444-4444-4444-4444-444444444444/old-parsed.m4a', NULL, now() - interval '45 days'),
  -- D: >30d confirmed -> IGNORED
  ('a0000000-0000-0000-0000-000000000004', '44444444-4444-4444-4444-444444444444', 'd1120000-0000-0000-0000-000000000004',
   'voice', 'confirmed', 1, '44444444-4444-4444-4444-444444444444/old-confirmed.m4a', NULL, now() - interval '45 days'),
  -- E1 + E2: >30d failed sharing audio_storage_path with confirmed retry -> IGNORED
  ('a0000000-0000-0000-0000-000000000005', '44444444-4444-4444-4444-444444444444', 'd1120000-0000-0000-0000-000000000005',
   'voice', 'failed', 0, '44444444-4444-4444-4444-444444444444/shared-retried.m4a', NULL, now() - interval '45 days'),
  ('a0000000-0000-0000-0000-000000000006', '44444444-4444-4444-4444-444444444444', 'd1120000-0000-0000-0000-000000000006',
   'voice', 'confirmed', 1, '44444444-4444-4444-4444-444444444444/shared-retried.m4a', NULL, now() - interval '44 days'),
  -- F: >30d failed -> ELIGIBLE
  ('a0000000-0000-0000-0000-000000000007', '44444444-4444-4444-4444-444444444444', 'd1120000-0000-0000-0000-000000000007',
   'voice', 'failed', 0, '44444444-4444-4444-4444-444444444444/eligible-failed.m4a', NULL, now() - interval '35 days'),
  -- G: >30d discarded -> ELIGIBLE
  ('a0000000-0000-0000-0000-000000000008', '44444444-4444-4444-4444-444444444444', 'd1120000-0000-0000-0000-000000000008',
   'voice', 'discarded', 2, '44444444-4444-4444-4444-444444444444/eligible-discarded.m4a', NULL, now() - interval '40 days'),
  -- H: >30d discarded already purged -> IGNORED
  ('a0000000-0000-0000-0000-000000000009', '44444444-4444-4444-4444-444444444444', 'd1120000-0000-0000-0000-000000000009',
   'voice', 'discarded', 1, NULL, now() - interval '5 days', now() - interval '50 days');

SET LOCAL ROLE service_role;

-- Limit validation
SELECT throws_ok(
  $$ SELECT * FROM public.claim_expired_voice_logs_for_purge(NULL) $$,
  '22023', NULL, 'claim_expired_voice_logs_for_purge rejects NULL p_limit'
);
SELECT throws_ok(
  $$ SELECT * FROM public.claim_expired_voice_logs_for_purge(0) $$,
  '22023', NULL, 'claim_expired_voice_logs_for_purge rejects p_limit = 0'
);
SELECT throws_ok(
  $$ SELECT * FROM public.claim_expired_voice_logs_for_purge(-5) $$,
  '22023', NULL, 'claim_expired_voice_logs_for_purge rejects negative p_limit'
);

-- First claim (passing p_limit = 250 also verifies clamping to 100 works without error)
DO $$
DECLARE
  v_rows JSONB;
BEGIN
  SELECT COALESCE(
    jsonb_agg(jsonb_build_object('id', r.id, 'audio_storage_path', r.audio_storage_path) ORDER BY r.id ASC),
    '[]'::jsonb
  )
  INTO v_rows
  FROM public.claim_expired_voice_logs_for_purge(250) AS r;

  IF jsonb_array_length(v_rows) <> 2 THEN
    RAISE EXCEPTION 'Expected exactly 2 claimed rows, got %: %', jsonb_array_length(v_rows), v_rows;
  END IF;

  IF (v_rows->0->>'id') <> 'a0000000-0000-0000-0000-000000000007'
     OR (v_rows->0->>'audio_storage_path') <> '44444444-4444-4444-4444-444444444444/eligible-failed.m4a' THEN
    RAISE EXCEPTION 'Unexpected first claimed row: %', v_rows->0;
  END IF;

  IF (v_rows->1->>'id') <> 'a0000000-0000-0000-0000-000000000008'
     OR (v_rows->1->>'audio_storage_path') <> '44444444-4444-4444-4444-444444444444/eligible-discarded.m4a' THEN
    RAISE EXCEPTION 'Unexpected second claimed row: %', v_rows->1;
  END IF;
END;
$$;
SELECT pass('claim_expired_voice_logs_for_purge claims only eligible >30d discarded/failed rows and returns original audio_storage_path');

-- Second call returns 0 rows (atomic claim prevents double-purge)
SELECT is(
  (SELECT count(*)::int FROM public.claim_expired_voice_logs_for_purge(50)),
  0,
  'Second call to claim_expired_voice_logs_for_purge returns 0 rows'
);

-- Verify database state of claimed vs untouched rows
RESET ROLE;
SELECT is(
  (SELECT count(*)::int FROM public.ai_parse_logs
   WHERE id IN ('a0000000-0000-0000-0000-000000000007', 'a0000000-0000-0000-0000-000000000008')
     AND audio_purged_at IS NOT NULL
     AND audio_storage_path IS NULL),
  2,
  'Claimed rows have audio_purged_at stamped and audio_storage_path cleared to NULL'
);

SELECT is(
  (SELECT count(*)::int FROM public.ai_parse_logs
   WHERE id IN (
     'a0000000-0000-0000-0000-000000000001',
     'a0000000-0000-0000-0000-000000000002',
     'a0000000-0000-0000-0000-000000000003',
     'a0000000-0000-0000-0000-000000000004',
     'a0000000-0000-0000-0000-000000000005',
     'a0000000-0000-0000-0000-000000000006'
   )
   AND audio_purged_at IS NULL
   AND audio_storage_path IS NOT NULL),
  6,
  'Recent (<30d), parsed/confirmed, and retried shared-path rows remain untouched'
);

SELECT * FROM finish();
ROLLBACK;

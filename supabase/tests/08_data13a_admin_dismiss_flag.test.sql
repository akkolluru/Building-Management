-- pgTAP test suite for Sprint 4 Ticket DATA-13a:
-- Admin-Only Flag Dismissal RPC:
--   public.admin_dismiss_flag(UUID, TEXT, INT)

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
  'public', 'admin_dismiss_flag', ARRAY['uuid', 'text', 'integer'],
  'admin_dismiss_flag(uuid, text, int) exists'
);

SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.admin_dismiss_flag(uuid, text, integer)'::regprocedure),
  true, 'admin_dismiss_flag is SECURITY DEFINER'
);

SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=pg_catalog, public']
   FROM pg_proc WHERE oid = 'public.admin_dismiss_flag(uuid, text, integer)'::regprocedure),
  'admin_dismiss_flag pins search_path=pg_catalog, public'
);

SELECT ok(
  NOT has_function_privilege('public', 'public.admin_dismiss_flag(uuid, text, integer)', 'EXECUTE'),
  'PUBLIC cannot execute admin_dismiss_flag'
);
SELECT ok(
  NOT has_function_privilege('anon', 'public.admin_dismiss_flag(uuid, text, integer)', 'EXECUTE'),
  'anon cannot execute admin_dismiss_flag'
);
SELECT ok(
  NOT has_function_privilege('service_role', 'public.admin_dismiss_flag(uuid, text, integer)', 'EXECUTE'),
  'service_role cannot execute admin_dismiss_flag'
);
SELECT ok(
  has_function_privilege('authenticated', 'public.admin_dismiss_flag(uuid, text, integer)', 'EXECUTE'),
  'authenticated can execute admin_dismiss_flag'
);

-- ============================================================================
-- 2. Fixture Setup
-- ============================================================================
INSERT INTO auth.users (id, instance_id, aud, role, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'admin.local@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Admin User"}'::jsonb, now(), now()),
  ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'pending.d13a@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Pending User"}'::jsonb, now(), now()),
  ('33333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'member.d13a@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Member User"}'::jsonb, now(), now()),
  ('44444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'treasurer.d13a@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Treasurer User"}'::jsonb, now(), now()),
  ('55555555-5555-5555-5555-555555555555', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'revoked.d13a@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Revoked User"}'::jsonb, now(), now());

UPDATE public.users SET role = 'member' WHERE id = '33333333-3333-3333-3333-333333333333';
UPDATE public.users SET role = 'treasurer' WHERE id = '44444444-4444-4444-4444-444444444444';
UPDATE public.users SET role = 'revoked', revoked_at = now() - interval '1 day' WHERE id = '55555555-5555-5555-5555-555555555555';

-- Clean tables for deterministic assertions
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

-- Create three transactions via Treasurer:
--   1. Active + Flagged transaction (client_request_id ...0001)
--   2. Active + Unflagged transaction (client_request_id ...0002)
--   3. Soft-Deleted transaction (client_request_id ...0003)
SET LOCAL ROLE authenticated;
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');

SELECT lives_ok(
  $$ SELECT public.create_transaction(
       '13a00000-0000-0000-0000-000000000001',
       jsonb_build_object(
         'type', 'debit',
         'payment_mode', 'cash',
         'amount_paise', 45000,
         'category_id', (SELECT id FROM public.categories WHERE slug = 'water_tanker'),
         'description', 'Water tanker flagged tx',
         'transaction_date', public.today_ist()::text
       )
     ) $$,
  'Fixture: Treasurer creates tx 1 (to be flagged)'
);

SELECT lives_ok(
  $$ SELECT public.flag_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13a00000-0000-0000-0000-000000000001'),
       'Double-check tanker bill amount',
       1
     ) $$,
  'Fixture: Treasurer flags tx 1 (version becomes 2)'
);

SELECT lives_ok(
  $$ SELECT public.create_transaction(
       '13a00000-0000-0000-0000-000000000002',
       jsonb_build_object(
         'type', 'transfer',
         'transfer_direction', 'cash_to_bank',
         'amount_paise', 20000,
         'description', 'Unflagged active tx',
         'transaction_date', public.today_ist()::text
       )
     ) $$,
  'Fixture: Treasurer creates tx 2 (active unflagged)'
);

SELECT lives_ok(
  $$ SELECT public.create_transaction(
       '13a00000-0000-0000-0000-000000000003',
       jsonb_build_object(
         'type', 'transfer',
         'transfer_direction', 'bank_to_cash',
         'amount_paise', 10000,
         'description', 'To be soft-deleted tx',
         'transaction_date', public.today_ist()::text
       )
     ) $$,
  'Fixture: Treasurer creates tx 3 (to be soft-deleted)'
);

SELECT lives_ok(
  $$ SELECT public.treasurer_undo_recent_transaction(
       (SELECT id FROM public.transactions WHERE client_request_id = '13a00000-0000-0000-0000-000000000003'),
       'Accidental tap',
       1
     ) $$,
  'Fixture: Treasurer soft-deletes tx 3 (version becomes 2)'
);

-- ============================================================================
-- 3. Role Denials (anon, NULL UID, pending, revoked, member, treasurer -> 42501)
-- ============================================================================
RESET ROLE;
SET LOCAL ROLE anon;
SELECT throws_ok(
  $$ SELECT public.admin_dismiss_flag(gen_random_uuid(), 'False alarm', 1) $$,
  '42501', NULL, 'anon role denied executing admin_dismiss_flag'
);

RESET ROLE;
SET LOCAL ROLE authenticated;

-- NULL auth.uid()
SELECT pg_temp.set_auth_user(NULL);
SELECT throws_ok(
  $$ SELECT public.admin_dismiss_flag(gen_random_uuid(), 'False alarm', 1) $$,
  '42501', NULL, 'NULL auth.uid() denied on admin_dismiss_flag'
);

-- pending
SELECT pg_temp.set_auth_user('22222222-2222-2222-2222-222222222222');
SELECT throws_ok(
  $$ SELECT public.admin_dismiss_flag(gen_random_uuid(), 'False alarm', 1) $$,
  '42501', NULL, 'pending role denied on admin_dismiss_flag'
);

-- revoked
SELECT pg_temp.set_auth_user('55555555-5555-5555-5555-555555555555');
SELECT throws_ok(
  $$ SELECT public.admin_dismiss_flag(gen_random_uuid(), 'False alarm', 1) $$,
  '42501', NULL, 'revoked role denied on admin_dismiss_flag'
);

-- member
SELECT pg_temp.set_auth_user('33333333-3333-3333-3333-333333333333');
SELECT throws_ok(
  $$ SELECT public.admin_dismiss_flag(gen_random_uuid(), 'False alarm', 1) $$,
  '42501', NULL, 'member role denied on admin_dismiss_flag'
);

-- treasurer
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');
SELECT throws_ok(
  $$ SELECT public.admin_dismiss_flag(
       (SELECT id FROM public.transactions WHERE client_request_id = '13a00000-0000-0000-0000-000000000001'),
       'Treasurer trying to dismiss own flag',
       2
     ) $$,
  '42501', NULL, 'treasurer role denied on admin_dismiss_flag'
);

-- ============================================================================
-- 4. Validation Errors, Non-Existent Tx, State Guards & Optimistic Concurrency
-- ============================================================================
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');

-- NULL transaction id
SELECT throws_ok(
  $$ SELECT public.admin_dismiss_flag(NULL, 'Verified bill', 2) $$,
  '22023', NULL, 'admin_dismiss_flag rejects NULL p_transaction_id'
);

-- NULL / empty / whitespace-only reason
SELECT throws_ok(
  $$ SELECT public.admin_dismiss_flag(
       (SELECT id FROM public.transactions WHERE client_request_id = '13a00000-0000-0000-0000-000000000001'),
       NULL,
       2
     ) $$,
  '22023', NULL, 'admin_dismiss_flag rejects NULL p_reason'
);
SELECT throws_ok(
  $$ SELECT public.admin_dismiss_flag(
       (SELECT id FROM public.transactions WHERE client_request_id = '13a00000-0000-0000-0000-000000000001'),
       '',
       2
     ) $$,
  '22023', NULL, 'admin_dismiss_flag rejects empty p_reason'
);
SELECT throws_ok(
  $$ SELECT public.admin_dismiss_flag(
       (SELECT id FROM public.transactions WHERE client_request_id = '13a00000-0000-0000-0000-000000000001'),
       E'  \t\n  ',
       2
     ) $$,
  '22023', NULL, 'admin_dismiss_flag rejects whitespace-only p_reason'
);

-- Invalid expected_version (NULL, 0, negative)
SELECT throws_ok(
  $$ SELECT public.admin_dismiss_flag(
       (SELECT id FROM public.transactions WHERE client_request_id = '13a00000-0000-0000-0000-000000000001'),
       'Verified bill',
       NULL
     ) $$,
  '22023', NULL, 'admin_dismiss_flag rejects NULL p_expected_version'
);
SELECT throws_ok(
  $$ SELECT public.admin_dismiss_flag(
       (SELECT id FROM public.transactions WHERE client_request_id = '13a00000-0000-0000-0000-000000000001'),
       'Verified bill',
       0
     ) $$,
  '22023', NULL, 'admin_dismiss_flag rejects p_expected_version = 0'
);
SELECT throws_ok(
  $$ SELECT public.admin_dismiss_flag(
       (SELECT id FROM public.transactions WHERE client_request_id = '13a00000-0000-0000-0000-000000000001'),
       'Verified bill',
       -3
     ) $$,
  '22023', NULL, 'admin_dismiss_flag rejects negative p_expected_version'
);

-- Non-existent transaction (P0002)
SELECT throws_ok(
  $$ SELECT public.admin_dismiss_flag('deadbeef-dead-beef-dead-beef00000000', 'Verified bill', 1) $$,
  'P0002', NULL, 'admin_dismiss_flag raises P0002 for non-existent transaction'
);

-- Unflagged active transaction rejected (22023)
SELECT throws_ok(
  $$ SELECT public.admin_dismiss_flag(
       (SELECT id FROM public.transactions WHERE client_request_id = '13a00000-0000-0000-0000-000000000002'),
       'Nothing to dismiss',
       1
     ) $$,
  '22023', NULL, 'admin_dismiss_flag rejects unflagged active transaction'
);

-- Soft-deleted transaction rejected (22023)
SELECT throws_ok(
  $$ SELECT public.admin_dismiss_flag(
       (SELECT id FROM public.transactions WHERE client_request_id = '13a00000-0000-0000-0000-000000000003'),
       'Cannot dismiss on deleted',
       2
     ) $$,
  '22023', NULL, 'admin_dismiss_flag rejects soft-deleted transaction'
);

-- Optimistic concurrency expected_version mismatch rejected (40001)
SELECT throws_ok(
  $$ SELECT public.admin_dismiss_flag(
       (SELECT id FROM public.transactions WHERE client_request_id = '13a00000-0000-0000-0000-000000000001'),
       'Verified bill with stale version',
       1
     ) $$,
  '40001', NULL, 'admin_dismiss_flag rejects stale expected_version with 40001'
);

-- ============================================================================
-- 5. Happy Path Admin Dismiss, Return Payload & Immutable Audit Log
-- ============================================================================
DO $$
DECLARE
  v_tx_id UUID := (SELECT id FROM public.transactions WHERE client_request_id = '13a00000-0000-0000-0000-000000000001');
  v_res JSONB;
  v_tx public.transactions;
  v_audit public.audit_logs;
BEGIN
  v_res := public.admin_dismiss_flag(v_tx_id, E'  Verified tanker receipt matches ₹450  \n', 2);

  -- Assert returned JSONB keys and values
  IF (v_res->>'id')::uuid IS DISTINCT FROM v_tx_id THEN
    RAISE EXCEPTION 'Expected returned id %, got %', v_tx_id, v_res->>'id';
  END IF;
  IF (v_res->>'version')::int IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'Expected returned version 3, got %', v_res->>'version';
  END IF;
  IF (v_res->>'is_flagged')::boolean IS NOT FALSE THEN
    RAISE EXCEPTION 'Expected returned is_flagged=false, got %', v_res->>'is_flagged';
  END IF;
  IF NOT (v_res ? 'flag_note') OR jsonb_typeof(v_res->'flag_note') <> 'null' THEN
    RAISE EXCEPTION 'Expected returned flag_note=null, got %', v_res->'flag_note';
  END IF;
  IF NOT (v_res ? 'flagged_by') OR jsonb_typeof(v_res->'flagged_by') <> 'null' THEN
    RAISE EXCEPTION 'Expected returned flagged_by=null, got %', v_res->'flagged_by';
  END IF;
  IF NOT (v_res ? 'flagged_at') OR jsonb_typeof(v_res->'flagged_at') <> 'null' THEN
    RAISE EXCEPTION 'Expected returned flagged_at=null, got %', v_res->'flagged_at';
  END IF;
  IF (v_res->>'updated_at') IS NULL THEN
    RAISE EXCEPTION 'Expected non-null updated_at in return payload';
  END IF;
  IF (v_res->>'updated_by')::uuid IS DISTINCT FROM '11111111-1111-1111-1111-111111111111'::uuid THEN
    RAISE EXCEPTION 'Expected updated_by=admin, got %', v_res->>'updated_by';
  END IF;

  -- Assert persisted transaction row state
  SELECT * INTO v_tx FROM public.transactions WHERE id = v_tx_id;
  IF v_tx.is_flagged IS NOT FALSE
     OR v_tx.flag_note IS NOT NULL
     OR v_tx.flagged_by IS NOT NULL
     OR v_tx.flagged_at IS NOT NULL THEN
    RAISE EXCEPTION 'Expected all 4 flag columns cleared on transactions row';
  END IF;
  IF v_tx.version <> 3 OR v_tx.updated_by <> '11111111-1111-1111-1111-111111111111'::uuid THEN
    RAISE EXCEPTION 'Expected version=3 and updated_by=admin on transactions row';
  END IF;

  -- Assert audit_logs entry
  SELECT * INTO v_audit
  FROM public.audit_logs
  WHERE entity_type = 'transaction'
    AND entity_id = v_tx_id::text
    AND action = 'dismiss_flag'
  ORDER BY created_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expected dismiss_flag audit_logs row';
  END IF;
  IF v_audit.reason <> 'Verified tanker receipt matches ₹450' THEN
    RAISE EXCEPTION 'Expected trimmed audit reason, got %', v_audit.reason;
  END IF;
  IF v_audit.actor_id <> '11111111-1111-1111-1111-111111111111'::uuid THEN
    RAISE EXCEPTION 'Expected actor_id=admin, got %', v_audit.actor_id;
  END IF;

  -- before_json preserves original flag fields
  IF (v_audit.before_json->>'is_flagged')::boolean IS NOT TRUE
     OR (v_audit.before_json->>'flag_note') <> 'Double-check tanker bill amount'
     OR (v_audit.before_json->>'flagged_by') <> '44444444-4444-4444-4444-444444444444'
     OR (v_audit.before_json->>'flagged_at') IS NULL
     OR (v_audit.before_json->>'version')::int <> 2 THEN
    RAISE EXCEPTION 'before_json did not preserve original flag fields: %', v_audit.before_json;
  END IF;

  -- after_json shows cleared flag fields & bumped version
  IF (v_audit.after_json->>'is_flagged')::boolean IS NOT FALSE
     OR jsonb_typeof(v_audit.after_json->'flag_note') <> 'null'
     OR jsonb_typeof(v_audit.after_json->'flagged_by') <> 'null'
     OR jsonb_typeof(v_audit.after_json->'flagged_at') <> 'null'
     OR (v_audit.after_json->>'version')::int <> 3
     OR (v_audit.after_json->>'updated_by') <> '11111111-1111-1111-1111-111111111111' THEN
    RAISE EXCEPTION 'after_json did not record cleared flag fields cleanly: %', v_audit.after_json;
  END IF;
END;
$$;
SELECT pass('Admin dismisses flag cleanly: clears 4 flag columns, increments version, returns JSONB, and writes immutable audit_logs');

-- Dismissing again on now-unflagged tx is rejected (22023)
SELECT throws_ok(
  $$ SELECT public.admin_dismiss_flag(
       (SELECT id FROM public.transactions WHERE client_request_id = '13a00000-0000-0000-0000-000000000001'),
       'Second dismiss attempt',
       3
     ) $$,
  '22023', NULL, 'admin_dismiss_flag rejects already-dismissed (unflagged) transaction'
);

-- ============================================================================
-- 6. Re-Flagging After Dismissal Works Cleanly with Incremented Version
-- ============================================================================
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');
SELECT is(
  (public.flag_transaction(
    (SELECT id FROM public.transactions WHERE client_request_id = '13a00000-0000-0000-0000-000000000001'),
    'Re-flagged after vendor revised invoice',
    3
  )->>'version')::int,
  4, 'Treasurer can cleanly re-flag transaction after dismissal using incremented version (3 -> 4)'
);

SELECT is(
  (SELECT flag_note FROM public.transactions WHERE client_request_id = '13a00000-0000-0000-0000-000000000001'),
  'Re-flagged after vendor revised invoice',
  'Re-flagged transaction stores new flag_note'
);

SELECT * FROM finish();
ROLLBACK;

-- pgTAP test suite for Sprint 1 Ticket DATA-06:
-- Identity & Early Master SECURITY DEFINER RPCs:
--   1. public.submit_access_request(TEXT, TEXT)
--   2. public.get_active_user_display_names()
--   3. public.admin_manage_user(UUID, TEXT, UUID, TEXT, TEXT)
--   4. public.admin_manage_category(JSONB, TEXT)
--   5. public.admin_update_release_config(INT, TEXT, TEXT, TEXT, TEXT, TEXT)

BEGIN;

SET LOCAL client_min_messages = warning;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
RESET client_min_messages;
SET LOCAL search_path = public, extensions, pg_catalog;

SELECT plan(173);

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
SELECT has_function('public', 'submit_access_request', ARRAY['text', 'text'], 'submit_access_request(text, text) exists');
SELECT has_function('public', 'get_active_user_display_names', ARRAY[]::text[], 'get_active_user_display_names() exists');
SELECT has_function('public', 'admin_manage_user', ARRAY['uuid', 'text', 'uuid', 'text', 'text'], 'admin_manage_user(...) exists');
SELECT has_function('public', 'admin_manage_category', ARRAY['jsonb', 'text'], 'admin_manage_category(jsonb, text) exists');
SELECT has_function('public', 'admin_update_release_config', ARRAY['integer', 'text', 'text', 'text', 'text', 'text'], 'admin_update_release_config(...) exists');

SELECT is((SELECT prosecdef FROM pg_proc WHERE oid = 'public.submit_access_request(text, text)'::regprocedure), true, 'submit_access_request is SECURITY DEFINER');
SELECT is((SELECT prosecdef FROM pg_proc WHERE oid = 'public.get_active_user_display_names()'::regprocedure), true, 'get_active_user_display_names is SECURITY DEFINER');
SELECT is((SELECT prosecdef FROM pg_proc WHERE oid = 'public.admin_manage_user(uuid, text, uuid, text, text)'::regprocedure), true, 'admin_manage_user is SECURITY DEFINER');
SELECT is((SELECT prosecdef FROM pg_proc WHERE oid = 'public.admin_manage_category(jsonb, text)'::regprocedure), true, 'admin_manage_category is SECURITY DEFINER');
SELECT is((SELECT prosecdef FROM pg_proc WHERE oid = 'public.admin_update_release_config(integer, text, text, text, text, text)'::regprocedure), true, 'admin_update_release_config is SECURITY DEFINER');

SELECT ok((SELECT proconfig @> ARRAY['search_path=pg_catalog, public'] FROM pg_proc WHERE oid = 'public.submit_access_request(text, text)'::regprocedure), 'submit_access_request pins search_path');
SELECT ok((SELECT proconfig @> ARRAY['search_path=pg_catalog, public'] FROM pg_proc WHERE oid = 'public.get_active_user_display_names()'::regprocedure), 'get_active_user_display_names pins search_path');
SELECT ok((SELECT proconfig @> ARRAY['search_path=pg_catalog, public'] FROM pg_proc WHERE oid = 'public.admin_manage_user(uuid, text, uuid, text, text)'::regprocedure), 'admin_manage_user pins search_path');
SELECT ok((SELECT proconfig @> ARRAY['search_path=pg_catalog, public'] FROM pg_proc WHERE oid = 'public.admin_manage_category(jsonb, text)'::regprocedure), 'admin_manage_category pins search_path');
SELECT ok((SELECT proconfig @> ARRAY['search_path=pg_catalog, public'] FROM pg_proc WHERE oid = 'public.admin_update_release_config(integer, text, text, text, text, text)'::regprocedure), 'admin_update_release_config pins search_path');

SELECT ok(NOT has_function_privilege('public', 'public.submit_access_request(text, text)', 'EXECUTE'), 'PUBLIC cannot execute submit_access_request');
SELECT ok(NOT has_function_privilege('anon', 'public.submit_access_request(text, text)', 'EXECUTE'), 'anon cannot execute submit_access_request');
SELECT ok(NOT has_function_privilege('service_role', 'public.submit_access_request(text, text)', 'EXECUTE'), 'service_role cannot execute submit_access_request');
SELECT ok(has_function_privilege('authenticated', 'public.submit_access_request(text, text)', 'EXECUTE'), 'authenticated can execute submit_access_request');

SELECT ok(NOT has_function_privilege('public', 'public.get_active_user_display_names()', 'EXECUTE'), 'PUBLIC cannot execute get_active_user_display_names');
SELECT ok(NOT has_function_privilege('anon', 'public.get_active_user_display_names()', 'EXECUTE'), 'anon cannot execute get_active_user_display_names');
SELECT ok(NOT has_function_privilege('service_role', 'public.get_active_user_display_names()', 'EXECUTE'), 'service_role cannot execute get_active_user_display_names');
SELECT ok(has_function_privilege('authenticated', 'public.get_active_user_display_names()', 'EXECUTE'), 'authenticated can execute get_active_user_display_names');

SELECT ok(NOT has_function_privilege('public', 'public.admin_manage_user(uuid, text, uuid, text, text)', 'EXECUTE'), 'PUBLIC cannot execute admin_manage_user');
SELECT ok(NOT has_function_privilege('anon', 'public.admin_manage_user(uuid, text, uuid, text, text)', 'EXECUTE'), 'anon cannot execute admin_manage_user');
SELECT ok(NOT has_function_privilege('service_role', 'public.admin_manage_user(uuid, text, uuid, text, text)', 'EXECUTE'), 'service_role cannot execute admin_manage_user');
SELECT ok(has_function_privilege('authenticated', 'public.admin_manage_user(uuid, text, uuid, text, text)', 'EXECUTE'), 'authenticated can execute admin_manage_user');

SELECT ok(NOT has_function_privilege('public', 'public.admin_manage_category(jsonb, text)', 'EXECUTE'), 'PUBLIC cannot execute admin_manage_category');
SELECT ok(NOT has_function_privilege('anon', 'public.admin_manage_category(jsonb, text)', 'EXECUTE'), 'anon cannot execute admin_manage_category');
SELECT ok(NOT has_function_privilege('service_role', 'public.admin_manage_category(jsonb, text)', 'EXECUTE'), 'service_role cannot execute admin_manage_category');
SELECT ok(has_function_privilege('authenticated', 'public.admin_manage_category(jsonb, text)', 'EXECUTE'), 'authenticated can execute admin_manage_category');

SELECT ok(NOT has_function_privilege('public', 'public.admin_update_release_config(integer, text, text, text, text, text)', 'EXECUTE'), 'PUBLIC cannot execute admin_update_release_config');
SELECT ok(NOT has_function_privilege('anon', 'public.admin_update_release_config(integer, text, text, text, text, text)', 'EXECUTE'), 'anon cannot execute admin_update_release_config');
SELECT ok(NOT has_function_privilege('service_role', 'public.admin_update_release_config(integer, text, text, text, text, text)', 'EXECUTE'), 'service_role cannot execute admin_update_release_config');
SELECT ok(has_function_privilege('authenticated', 'public.admin_update_release_config(integer, text, text, text, text, text)', 'EXECUTE'), 'authenticated can execute admin_update_release_config');

-- ============================================================================
-- 2. Fixture Setup (Admin, Pending x2, Member x2, Treasurer, Revoked)
-- ============================================================================
INSERT INTO auth.users (id, instance_id, aud, role, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'admin.local@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Zed Admin"}'::jsonb, now(), now()),
  ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'pending.one@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Pending One"}'::jsonb, now(), now()),
  ('22222222-2222-2222-2222-222222222223', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'pending.two@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Pending Two"}'::jsonb, now(), now()),
  ('33333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'member.one@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Alice Member"}'::jsonb, now(), now()),
  ('33333333-3333-3333-3333-333333333334', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'member.two@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Alice Member"}'::jsonb, now(), now()),
  ('44444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'treasurer.one@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Bob Treasurer"}'::jsonb, now(), now()),
  ('55555555-5555-5555-5555-555555555555', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
   'revoked.one@example.com', now(), '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Revoked User"}'::jsonb, now(), now());

UPDATE public.users
SET role = 'member', flat_id = (SELECT id FROM public.flats WHERE flat_number = '101')
WHERE id = '33333333-3333-3333-3333-333333333333';

UPDATE public.users
SET role = 'member', flat_id = (SELECT id FROM public.flats WHERE flat_number = '102')
WHERE id = '33333333-3333-3333-3333-333333333334';

UPDATE public.users
SET role = 'treasurer', flat_id = (SELECT id FROM public.flats WHERE flat_number = '103')
WHERE id = '44444444-4444-4444-4444-444444444444';

UPDATE public.users
SET role = 'revoked', revoked_at = now() - interval '5 days'
WHERE id = '55555555-5555-5555-5555-555555555555';

-- ============================================================================
-- 3. 6-Role + Ghost-User + Null-UID Privilege Matrix (42501)
-- ============================================================================
-- 3a. anon role cannot call any of the 5 RPCs
SELECT pg_temp.set_auth_user(NULL);
SELECT throws_ok($$SET LOCAL ROLE anon; SELECT public.submit_access_request('A', '101')$$, '42501', NULL, 'anon blocked from submit_access_request');
SELECT throws_ok($$SET LOCAL ROLE anon; SELECT * FROM public.get_active_user_display_names()$$, '42501', NULL, 'anon blocked from get_active_user_display_names');
SELECT throws_ok($$SET LOCAL ROLE anon; SELECT public.admin_manage_user('22222222-2222-2222-2222-222222222222', 'member', NULL, NULL, 'r')$$, '42501', NULL, 'anon blocked from admin_manage_user');
SELECT throws_ok($$SET LOCAL ROLE anon; SELECT public.admin_manage_category('{"slug":"x","name":"X","kind":"debit"}'::jsonb, 'r')$$, '42501', NULL, 'anon blocked from admin_manage_category');
SELECT throws_ok($$SET LOCAL ROLE anon; SELECT public.admin_update_release_config(2, '2.0.0', 'https://github.com/akkolluru/Building-Management/releases/download/v2/a.apk', repeat('a', 64), 'notes', 'r')$$, '42501', NULL, 'anon blocked from admin_update_release_config');

-- 3b. authenticated with NULL auth.uid() blocked with 42501 on all 5 RPCs
SELECT pg_temp.set_auth_user(NULL);
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.submit_access_request('A', '101')$$, '42501', NULL, 'NULL auth.uid() blocked from submit_access_request');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT * FROM public.get_active_user_display_names()$$, '42501', NULL, 'NULL auth.uid() blocked from get_active_user_display_names');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.admin_manage_user('22222222-2222-2222-2222-222222222222', 'member', NULL, NULL, 'r')$$, '42501', NULL, 'NULL auth.uid() blocked from admin_manage_user');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.admin_manage_category('{"slug":"x","name":"X","kind":"debit"}'::jsonb, 'r')$$, '42501', NULL, 'NULL auth.uid() blocked from admin_manage_category');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.admin_update_release_config(2, '2.0.0', 'https://github.com/akkolluru/Building-Management/releases/download/v2/a.apk', repeat('a', 64), 'notes', 'r')$$, '42501', NULL, 'NULL auth.uid() blocked from admin_update_release_config');

-- 3c. authenticated ghost user (valid UUID, missing public.users row -> current_user_role() IS NULL) blocked on all 5
SELECT pg_temp.set_auth_user('66666666-6666-6666-6666-666666666666');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.submit_access_request('A', '101')$$, '42501', NULL, 'ghost user blocked from submit_access_request');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT * FROM public.get_active_user_display_names()$$, '42501', NULL, 'ghost user blocked from get_active_user_display_names');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.admin_manage_user('22222222-2222-2222-2222-222222222222', 'member', NULL, NULL, 'r')$$, '42501', NULL, 'ghost user blocked from admin_manage_user');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.admin_manage_category('{"slug":"x","name":"X","kind":"debit"}'::jsonb, 'r')$$, '42501', NULL, 'ghost user blocked from admin_manage_category');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.admin_update_release_config(2, '2.0.0', 'https://github.com/akkolluru/Building-Management/releases/download/v2/a.apk', repeat('a', 64), 'notes', 'r')$$, '42501', NULL, 'ghost user blocked from admin_update_release_config');

-- 3d. pending blocked from get_active_user_display_names & all admin_* RPCs
SELECT pg_temp.set_auth_user('22222222-2222-2222-2222-222222222222');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT * FROM public.get_active_user_display_names()$$, '42501', NULL, 'pending blocked from get_active_user_display_names');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.admin_manage_user('22222222-2222-2222-2222-222222222222', 'member', NULL, NULL, 'r')$$, '42501', NULL, 'pending blocked from admin_manage_user');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.admin_manage_category('{"slug":"x","name":"X","kind":"debit"}'::jsonb, 'r')$$, '42501', NULL, 'pending blocked from admin_manage_category');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.admin_update_release_config(2, '2.0.0', 'https://github.com/akkolluru/Building-Management/releases/download/v2/a.apk', repeat('a', 64), 'notes', 'r')$$, '42501', NULL, 'pending blocked from admin_update_release_config');

-- 3e. revoked blocked from ALL 5 RPCs
SELECT pg_temp.set_auth_user('55555555-5555-5555-5555-555555555555');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.submit_access_request('A', '101')$$, '42501', NULL, 'revoked blocked from submit_access_request');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT * FROM public.get_active_user_display_names()$$, '42501', NULL, 'revoked blocked from get_active_user_display_names');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.admin_manage_user('22222222-2222-2222-2222-222222222222', 'member', NULL, NULL, 'r')$$, '42501', NULL, 'revoked blocked from admin_manage_user');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.admin_manage_category('{"slug":"x","name":"X","kind":"debit"}'::jsonb, 'r')$$, '42501', NULL, 'revoked blocked from admin_manage_category');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.admin_update_release_config(2, '2.0.0', 'https://github.com/akkolluru/Building-Management/releases/download/v2/a.apk', repeat('a', 64), 'notes', 'r')$$, '42501', NULL, 'revoked blocked from admin_update_release_config');

-- 3f. member blocked from submit_access_request & all admin_* RPCs
SELECT pg_temp.set_auth_user('33333333-3333-3333-3333-333333333333');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.submit_access_request('A', '101')$$, '42501', NULL, 'member blocked from submit_access_request');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.admin_manage_user('22222222-2222-2222-2222-222222222222', 'member', NULL, NULL, 'r')$$, '42501', NULL, 'member blocked from admin_manage_user');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.admin_manage_category('{"slug":"x","name":"X","kind":"debit"}'::jsonb, 'r')$$, '42501', NULL, 'member blocked from admin_manage_category');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.admin_update_release_config(2, '2.0.0', 'https://github.com/akkolluru/Building-Management/releases/download/v2/a.apk', repeat('a', 64), 'notes', 'r')$$, '42501', NULL, 'member blocked from admin_update_release_config');

-- 3g. treasurer blocked from submit_access_request & all admin_* RPCs
SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.submit_access_request('A', '101')$$, '42501', NULL, 'treasurer blocked from submit_access_request');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.admin_manage_user('22222222-2222-2222-2222-222222222222', 'member', NULL, NULL, 'r')$$, '42501', NULL, 'treasurer blocked from admin_manage_user');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.admin_manage_category('{"slug":"x","name":"X","kind":"debit"}'::jsonb, 'r')$$, '42501', NULL, 'treasurer blocked from admin_manage_category');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.admin_update_release_config(2, '2.0.0', 'https://github.com/akkolluru/Building-Management/releases/download/v2/a.apk', repeat('a', 64), 'notes', 'r')$$, '42501', NULL, 'treasurer blocked from admin_update_release_config');

-- 3h. admin blocked from submit_access_request
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');
SELECT throws_ok($$SET LOCAL ROLE authenticated; SELECT public.submit_access_request('A', '101')$$, '42501', NULL, 'admin blocked from submit_access_request');

-- ============================================================================
-- 4. submit_access_request() Functional & Boundary Tests
-- ============================================================================
SELECT pg_temp.set_auth_user('22222222-2222-2222-2222-222222222222');
SET LOCAL ROLE authenticated;

SELECT is(
  (SELECT requested_name FROM public.submit_access_request('  Priya Sharma  ', '  204  ')),
  'Priya Sharma',
  'submit_access_request trims requested_name'
);
SELECT is(
  (SELECT requested_flat_number FROM public.users WHERE id = '22222222-2222-2222-2222-222222222222'),
  '204',
  'submit_access_request trims requested_flat_number'
);
SELECT is(
  (SELECT role FROM public.users WHERE id = '22222222-2222-2222-2222-222222222222'),
  'pending',
  'submit_access_request preserves role = pending'
);
SELECT is(
  (SELECT full_name FROM public.users WHERE id = '22222222-2222-2222-2222-222222222222'),
  'Pending One',
  'submit_access_request does not overwrite full_name'
);

-- Whitespace-only (spaces and control whitespace \t\n\r\f\v) trims to NULL
SELECT is(
  (SELECT requested_name IS NULL AND requested_flat_number IS NULL
   FROM public.submit_access_request('   ', '   ')),
  true,
  'submit_access_request converts ASCII space inputs to NULL'
);
SELECT is(
  (SELECT requested_name IS NULL AND requested_flat_number IS NULL
   FROM public.submit_access_request(E' \t\n\r\f\v', E'\n\t\r\v\f ')),
  true,
  'submit_access_request converts tab/newline/formfeed inputs to NULL'
);
SELECT is(
  (SELECT (requested_name = 'Priya' AND requested_flat_number = '204')
   FROM public.submit_access_request(E'\t\n  Priya  \r\v', E'\f 204 \t')),
  true,
  'submit_access_request strips tab/newline/formfeed padding cleanly'
);

-- Exact boundary lengths with outer whitespace
SELECT lives_ok(
  $$SELECT public.submit_access_request('  ' || repeat('N', 100) || '  ', '  ' || repeat('F', 20) || '  ')$$,
  'submit_access_request allows padded 100-char name and 20-char flat'
);

SELECT throws_ok(
  $$SELECT public.submit_access_request(repeat('N', 101), '101')$$,
  '22023',
  NULL,
  'submit_access_request rejects requested_name > 100 chars'
);
SELECT throws_ok(
  $$SELECT public.submit_access_request('Valid Name', repeat('F', 21))$$,
  '22023',
  NULL,
  'submit_access_request rejects requested_flat_number > 20 chars'
);

-- Re-populate pending1 request fields for subsequent admin_approve test
SELECT lives_ok(
  $$SELECT public.submit_access_request('Priya Sharma', '204')$$,
  'submit_access_request sets values cleanly'
);
RESET ROLE;

SELECT is((SELECT count(*)::int FROM public.audit_logs), 0, 'submit_access_request writes zero audit_logs rows');

-- ============================================================================
-- 5. get_active_user_display_names() Privacy & Ordering Tests
-- ============================================================================
-- Verify member, treasurer, and admin can call it and see exact active rows ordered by (full_name ASC, id ASC)
SELECT pg_temp.set_auth_user('33333333-3333-3333-3333-333333333333');
SET LOCAL ROLE authenticated;
SELECT results_eq(
  $$SELECT id, full_name, role FROM public.get_active_user_display_names()$$,
  $$VALUES
    ('33333333-3333-3333-3333-333333333333'::uuid, 'Alice Member'::text, 'member'::text),
    ('33333333-3333-3333-3333-333333333334'::uuid, 'Alice Member'::text, 'member'::text),
    ('44444444-4444-4444-4444-444444444444'::uuid, 'Bob Treasurer'::text, 'treasurer'::text),
    ('11111111-1111-1111-1111-111111111111'::uuid, 'Zed Admin'::text, 'admin'::text)
  $$,
  'member gets active users ordered by full_name ASC, id ASC excluding pending & revoked'
);
RESET ROLE;

SELECT pg_temp.set_auth_user('44444444-4444-4444-4444-444444444444');
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(*)::int FROM public.get_active_user_display_names()), 4, 'treasurer sees 4 active users');
RESET ROLE;

SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(*)::int FROM public.get_active_user_display_names()), 4, 'admin sees 4 active users (no pending/revoked)');
SELECT is(
  (SELECT array_agg(attname::text ORDER BY attnum)
   FROM pg_attribute
   WHERE attrelid = (
     SELECT t.oid FROM pg_proc p
     JOIN pg_type t ON t.oid = p.prorettype
     WHERE p.oid = 'public.get_active_user_display_names()'::regprocedure
   )
   AND attnum > 0),
  NULL::text[],
  'get_active_user_display_names return type is RECORD/TABLE without users row exposure'
);
SELECT is(
  (SELECT array_agg(k ORDER BY k)
   FROM jsonb_object_keys(
     (SELECT to_jsonb(r) FROM public.get_active_user_display_names() r LIMIT 1)
   ) k),
  ARRAY['full_name', 'id', 'role'],
  'get_active_user_display_names exposes strictly (id, full_name, role) and never email'
);
RESET ROLE;

-- ============================================================================
-- 6. admin_manage_user() Validation, Last-Admin Protection, Transitions & Audits
-- ============================================================================
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');
SET LOCAL ROLE authenticated;

-- 6a. Validation rejections
SELECT throws_ok(
  $$SELECT public.admin_manage_user(NULL, 'member', NULL, NULL, 'Valid reason')$$,
  '22023', NULL, 'admin_manage_user rejects NULL target user id'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_user('33333333-3333-3333-3333-333333333333', 'pending', NULL, NULL, 'Valid reason')$$,
  '22023', NULL, 'admin_manage_user rejects transitioning to pending'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_user('33333333-3333-3333-3333-333333333333', 'superadmin', NULL, NULL, 'Valid reason')$$,
  '22023', NULL, 'admin_manage_user rejects invalid role'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_user('33333333-3333-3333-3333-333333333333', 'member', NULL, NULL, '   ')$$,
  '22023', NULL, 'admin_manage_user rejects whitespace-only reason'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_user('33333333-3333-3333-3333-333333333333', 'member', NULL, NULL, E'\t\n\r\f\v')$$,
  '22023', NULL, 'admin_manage_user rejects tab/newline-only reason'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_user('33333333-3333-3333-3333-333333333333', 'member', NULL, NULL, NULL)$$,
  '22023', NULL, 'admin_manage_user rejects NULL reason'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_user('33333333-3333-3333-3333-333333333333', 'member', '99999999-9999-9999-9999-999999999999', NULL, 'Valid reason')$$,
  '23503', NULL, 'admin_manage_user rejects non-existent flat_id'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_user('33333333-3333-3333-3333-333333333333', 'member', NULL, repeat('X', 101), 'Valid reason')$$,
  '22023', NULL, 'admin_manage_user rejects full_name > 100 chars'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_user('99999999-9999-9999-9999-999999999999', 'member', NULL, NULL, 'Valid reason')$$,
  'P0002', NULL, 'admin_manage_user raises clear error when target user does not exist'
);

-- 6b. Last-Admin protection (when admin1 is the sole admin)
SELECT throws_ok(
  $$SELECT public.admin_manage_user('11111111-1111-1111-1111-111111111111', 'member', NULL, NULL, 'Try demote last admin')$$,
  'P0001',
  'LAST_ADMIN_PROTECTED: Cannot demote or revoke the last remaining Admin',
  'admin_manage_user blocks demoting sole admin to member'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_user('11111111-1111-1111-1111-111111111111', 'treasurer', NULL, NULL, 'Try demote last admin')$$,
  'P0001',
  'LAST_ADMIN_PROTECTED: Cannot demote or revoke the last remaining Admin',
  'admin_manage_user blocks demoting sole admin to treasurer'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_user('11111111-1111-1111-1111-111111111111', 'revoked', NULL, NULL, 'Try revoke last admin')$$,
  'P0001',
  'LAST_ADMIN_PROTECTED: Cannot demote or revoke the last remaining Admin',
  'admin_manage_user blocks revoking sole admin'
);

-- Updating sole admin while keeping role = admin succeeds (user_update)
SELECT is(
  (SELECT full_name FROM public.admin_manage_user(
    '11111111-1111-1111-1111-111111111111',
    'admin',
    (SELECT id FROM public.flats WHERE flat_number = '504'),
    '  Zed Updated Admin  ',
    'Assign flat 504 to admin'
  )),
  'Zed Updated Admin',
  'admin_manage_user allows updating sole admin metadata while role stays admin'
);
SELECT is(
  (SELECT action FROM public.audit_logs WHERE entity_type = 'user' AND entity_id = '11111111-1111-1111-1111-111111111111' AND reason = 'Assign flat 504 to admin'),
  'user_update',
  'Same-role admin update records action = user_update'
);

-- Named-arg call omitting p_full_name preserves full_name, and tab/newline-only p_full_name preserves full_name
SELECT is(
  (SELECT (full_name = 'Alice Member' AND flat_id = (SELECT id FROM public.flats WHERE flat_number = '104'))
   FROM public.admin_manage_user(
     p_target_user_id => '33333333-3333-3333-3333-333333333334',
     p_role => 'member',
     p_flat_id => (SELECT id FROM public.flats WHERE flat_number = '104'),
     p_reason => 'Named-arg flat update omitting full_name'
   )),
  true,
  'admin_manage_user named-arg call omitting p_full_name preserves existing full_name'
);
SELECT is(
  (SELECT full_name = 'Alice Member'
   FROM public.admin_manage_user(
     '33333333-3333-3333-3333-333333333334',
     'member',
     (SELECT id FROM public.flats WHERE flat_number = '102'),
     E'\t\n\r\f\v ',
     'Tab-only full_name preserves existing full_name'
   )),
  true,
  'admin_manage_user tab/newline-only p_full_name preserves existing full_name'
);

-- 6c. Approve pending1 -> member preserving full_name when p_full_name is blank
SELECT is(
  (SELECT (role = 'member' AND full_name = 'Pending One' AND revoked_at IS NULL AND flat_id = (SELECT id FROM public.flats WHERE flat_number = '204'))
   FROM public.admin_manage_user(
     '22222222-2222-2222-2222-222222222222',
     'member',
     (SELECT id FROM public.flats WHERE flat_number = '204'),
     '   ',
     '  Approved resident of flat 204  '
   )),
  true,
  'admin_manage_user approves pending user, sets flat_id, preserves full_name when blank'
);
SELECT is(
  (SELECT action || ':' || reason FROM public.audit_logs WHERE entity_type = 'user' AND entity_id = '22222222-2222-2222-2222-222222222222' AND reason = 'Approved resident of flat 204'),
  'user_approve:Approved resident of flat 204',
  'Approval records action = user_approve and trimmed reason'
);
SELECT is(
  (SELECT (before_json->>'role') || '->' || (after_json->>'role')
   FROM public.audit_logs WHERE entity_type = 'user' AND entity_id = '22222222-2222-2222-2222-222222222222' AND reason = 'Approved resident of flat 204'),
  'pending->member',
  'Approval audit log captures accurate before_json and after_json'
);

-- 6d. Revoke pending2 directly -> user_revoke
SELECT is(
  (SELECT (role = 'revoked' AND revoked_at IS NOT NULL)
   FROM public.admin_manage_user(
     '22222222-2222-2222-2222-222222222223',
     'revoked',
     NULL,
     NULL,
     'Unknown requester rejected'
   )),
  true,
  'admin_manage_user can directly revoke a pending user and sets revoked_at'
);
SELECT is(
  (SELECT action FROM public.audit_logs WHERE entity_type = 'user' AND entity_id = '22222222-2222-2222-2222-222222222223' AND reason = 'Unknown requester rejected'),
  'user_revoke',
  'Pending -> revoked records action = user_revoke (not user_approve)'
);

-- Updating already-revoked user preserves original past revoked_at and logs user_update
SELECT is(
  (SELECT (u.revoked_at < now() - interval '4 days' AND u.full_name = 'Revoked Renamed')
   FROM public.admin_manage_user(
     '55555555-5555-5555-5555-555555555555',
     'revoked',
     NULL,
     'Revoked Renamed',
     'Update note on revoked user'
   ) u),
  true,
  'Updating an already-revoked user preserves historical revoked_at'
);
SELECT is(
  (SELECT action
   FROM public.audit_logs
   WHERE entity_type = 'user'
     AND entity_id = '55555555-5555-5555-5555-555555555555'
     AND reason = 'Update note on revoked user'),
  'user_update',
  'Updating an already-revoked user records action = user_update'
);

-- 6e. Reactivate revoked1 -> member clears revoked_at and logs role_change
SELECT is(
  (SELECT (role = 'member' AND revoked_at IS NULL AND flat_id = (SELECT id FROM public.flats WHERE flat_number = '301'))
   FROM public.admin_manage_user(
     '55555555-5555-5555-5555-555555555555',
     'member',
     (SELECT id FROM public.flats WHERE flat_number = '301'),
     'Reactivated Member',
     'Re-onboarding flat 301'
   )),
  true,
  'Reactivating revoked user clears revoked_at and assigns role/flat'
);
SELECT is(
  (SELECT action FROM public.audit_logs WHERE entity_type = 'user' AND entity_id = '55555555-5555-5555-5555-555555555555' AND reason = 'Re-onboarding flat 301'),
  'role_change',
  'Reactivation from revoked records action = role_change'
);

-- 6f. Promote member1 -> admin, then demote admin1 -> member, then block demoting final admin member1
SELECT is(
  (SELECT role FROM public.admin_manage_user(
    '33333333-3333-3333-3333-333333333333',
    'admin',
    (SELECT id FROM public.flats WHERE flat_number = '101'),
    NULL,
    'Promote Alice to co-admin'
  )),
  'admin',
  'Promoting member1 to admin succeeds'
);
SELECT is(
  (SELECT action FROM public.audit_logs WHERE entity_type = 'user' AND entity_id = '33333333-3333-3333-3333-333333333333' AND reason = 'Promote Alice to co-admin'),
  'role_change',
  'Promoting member to admin records action = role_change'
);
SELECT is(
  (SELECT role FROM public.admin_manage_user(
    '11111111-1111-1111-1111-111111111111',
    'member',
    (SELECT id FROM public.flats WHERE flat_number = '504'),
    NULL,
    'Handover primary admin role'
  )),
  'member',
  'Demoting admin1 succeeds while member1 remains admin'
);

-- Switch JWT to member1 (now sole admin) and verify Last-Admin blocks demoting member1
RESET ROLE;
SELECT pg_temp.set_auth_user('33333333-3333-3333-3333-333333333333');
SET LOCAL ROLE authenticated;

SELECT throws_ok(
  $$SELECT public.admin_manage_user('33333333-3333-3333-3333-333333333333', 'treasurer', NULL, NULL, 'Cannot leave zero admins')$$,
  'P0001',
  'LAST_ADMIN_PROTECTED: Cannot demote or revoke the last remaining Admin',
  'Last-Admin check protects new sole admin after handover'
);

-- Promote admin1 back to admin so remaining tests use admin1 cleanly
SELECT is(
  (SELECT role FROM public.admin_manage_user(
    '11111111-1111-1111-1111-111111111111',
    'admin',
    (SELECT id FROM public.flats WHERE flat_number = '504'),
    NULL,
    'Restore admin1'
  )),
  'admin',
  'New admin can promote admin1 back'
);
RESET ROLE;

-- ============================================================================
-- 7. admin_manage_category() Create, Update, System-Category Locks & Audits
-- ============================================================================
SELECT pg_temp.set_auth_user('11111111-1111-1111-1111-111111111111');
SET LOCAL ROLE authenticated;

-- 7a. Validation checks
SELECT throws_ok(
  $$SELECT public.admin_manage_category('{"slug":"new_cat","name":"New Cat","kind":"debit"}'::jsonb, '   ')$$,
  '22023', NULL, 'admin_manage_category rejects blank reason'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category('{"slug":"new_cat","name":"New Cat","kind":"debit"}'::jsonb, E'\t\n\r\f\v')$$,
  '22023', NULL, 'admin_manage_category rejects tab/newline-only reason'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category('[]'::jsonb, 'Valid reason')$$,
  '22023', NULL, 'admin_manage_category rejects non-object JSONB array'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category('123'::jsonb, 'Valid reason')$$,
  '22023', NULL, 'admin_manage_category rejects scalar numeric JSONB'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category('"str"'::jsonb, 'Valid reason')$$,
  '22023', NULL, 'admin_manage_category rejects scalar string JSONB'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category('true'::jsonb, 'Valid reason')$$,
  '22023', NULL, 'admin_manage_category rejects scalar boolean JSONB'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category(NULL, 'Valid reason')$$,
  '22023', NULL, 'admin_manage_category rejects NULL payload'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category('{"id":"","slug":"new_cat","name":"New Cat","kind":"debit"}'::jsonb, 'Valid reason')$$,
  '22023', NULL, 'admin_manage_category rejects empty-string id instead of falling through to create'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category('{"id":"   ","slug":"new_cat","name":"New Cat","kind":"debit"}'::jsonb, 'Valid reason')$$,
  '22023', NULL, 'admin_manage_category rejects whitespace-only id instead of falling through to create'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category(jsonb_build_object('id', E'\t\n\r', 'slug', 'new_cat', 'name', 'New Cat', 'kind', 'debit'), 'Valid reason')$$,
  '22023', NULL, 'admin_manage_category rejects control-whitespace-only id'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category('{"id":123,"name":"X"}'::jsonb, 'Valid reason')$$,
  '22023', NULL, 'admin_manage_category rejects non-string id'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category('{"id":"not-a-uuid","name":"X"}'::jsonb, 'Valid reason')$$,
  '22023', NULL, 'admin_manage_category rejects malformed UUID id'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category('{"id":"99999999-9999-9999-9999-999999999999","name":"X"}'::jsonb, 'Valid reason')$$,
  'P0002', NULL, 'admin_manage_category rejects missing category id'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category('{"slug":"Bad-Slug","name":"Bad","kind":"debit"}'::jsonb, 'Valid reason')$$,
  '22023', NULL, 'admin_manage_category rejects invalid slug pattern'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category('{"slug":"valid_slug","name":"   ","kind":"debit"}'::jsonb, 'Valid reason')$$,
  '22023', NULL, 'admin_manage_category rejects blank name'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category(jsonb_build_object('slug', 'valid_slug', 'name', E'\t\n\r\f\v', 'kind', 'debit'), 'Valid reason')$$,
  '22023', NULL, 'admin_manage_category rejects tab/newline-only name'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category('{"slug":"valid_slug","name":"Valid","kind":"transfer"}'::jsonb, 'Valid reason')$$,
  '22023', NULL, 'admin_manage_category rejects invalid kind'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category('{"slug":"valid_slug","name":"Valid","kind":"debit","sort_order":0}'::jsonb, 'Valid reason')$$,
  '22023', NULL, 'admin_manage_category rejects sort_order < 1'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category('{"slug":"valid_slug","name":"Valid","kind":"debit","sort_order":1.5}'::jsonb, 'Valid reason')$$,
  '22023', NULL, 'admin_manage_category rejects non-integer sort_order'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category('{"slug":"valid_slug","name":"Valid","kind":"debit","is_active":"yes"}'::jsonb, 'Valid reason')$$,
  '22023', NULL, 'admin_manage_category rejects non-boolean is_active'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category('{"slug":"water_tanker","name":"Dup","kind":"debit"}'::jsonb, 'Valid reason')$$,
  '23505', NULL, 'admin_manage_category rejects duplicate slug'
);

-- 7b. Create mode (defaults sort_order = 13, is_active = true, forces is_system = false)
SELECT is(
  (SELECT (slug = 'solar_panel_upkeep'
           AND name = 'Solar Panel Upkeep'
           AND kind = 'debit'
           AND is_system = false
           AND is_active = true
           AND sort_order = 13)
   FROM public.admin_manage_category(
     '{"slug":"solar_panel_upkeep","name":"  Solar Panel Upkeep  ","kind":"debit","is_system":true}'::jsonb,
     'Add solar upkeep category'
   )),
  true,
  'admin_manage_category creates custom category with MAX+1 sort_order and forces is_system = false'
);
SELECT is(
  (SELECT (action = 'category_create' AND before_json IS NULL AND after_json->>'slug' = 'solar_panel_upkeep')
   FROM public.audit_logs
   WHERE entity_type = 'category'
     AND reason = 'Add solar upkeep category'),
  true,
  'admin_manage_category create logs category_create with NULL before_json'
);

-- 7c. Update mode on custom category (deactivate, rename, reorder)
SELECT is(
  (SELECT (name = 'Solar Upkeep Archive' AND is_active = false AND sort_order = 30 AND slug = 'solar_archive')
   FROM public.admin_manage_category(
     jsonb_build_object(
       'id', (SELECT id::text FROM public.categories WHERE slug = 'solar_panel_upkeep'),
       'slug', 'solar_archive',
       'name', 'Solar Upkeep Archive',
       'is_active', false,
       'sort_order', 30
     ),
     'Archive solar category'
   )),
  true,
  'admin_manage_category updates custom category slug/name/is_active/sort_order'
);
SELECT is(
  (SELECT (action = 'category_update'
           AND before_json->>'slug' = 'solar_panel_upkeep'
           AND after_json->>'slug' = 'solar_archive')
   FROM public.audit_logs
   WHERE entity_type = 'category'
     AND reason = 'Archive solar category'),
  true,
  'admin_manage_category update logs category_update with before_json & after_json'
);

-- Explicit null optional fields on update must be rejected (22023)
SELECT throws_ok(
  $$SELECT public.admin_manage_category(
      jsonb_build_object('id', (SELECT id::text FROM public.categories WHERE slug = 'solar_archive'), 'name', NULL),
      'Null name on update'
    )$$,
  '22023', NULL, 'admin_manage_category rejects explicit null name on update'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category(
      jsonb_build_object('id', (SELECT id::text FROM public.categories WHERE slug = 'solar_archive'), 'is_active', NULL),
      'Null is_active on update'
    )$$,
  '22023', NULL, 'admin_manage_category rejects explicit null is_active on update'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category(
      jsonb_build_object('id', (SELECT id::text FROM public.categories WHERE slug = 'solar_archive'), 'sort_order', NULL),
      'Null sort_order on update'
    )$$,
  '22023', NULL, 'admin_manage_category rejects explicit null sort_order on update'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category(
      jsonb_build_object('id', (SELECT id::text FROM public.categories WHERE slug = 'solar_archive'), 'kind', NULL),
      'Null kind on update'
    )$$,
  '22023', NULL, 'admin_manage_category rejects explicit null kind on update'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category(
      jsonb_build_object('id', (SELECT id::text FROM public.categories WHERE slug = 'solar_archive'), 'slug', NULL),
      'Null slug on update'
    )$$,
  '22023', NULL, 'admin_manage_category rejects explicit null slug on update'
);

-- Partial update omitting optional fields preserves existing slug/kind/is_active/sort_order
SELECT is(
  (SELECT (slug = 'solar_archive' AND name = 'Solar Partial Rename' AND kind = 'debit' AND is_active = false AND sort_order = 30)
   FROM public.admin_manage_category(
     jsonb_build_object(
       'id', (SELECT id::text FROM public.categories WHERE slug = 'solar_archive'),
       'name', 'Solar Partial Rename'
     ),
     'Partial rename preserving other fields'
   )),
  true,
  'admin_manage_category partial update preserves omitted slug/kind/is_active/sort_order'
);

-- Duplicate slug on update must fail with 23505
SELECT throws_ok(
  $$SELECT public.admin_manage_category(
      jsonb_build_object(
        'id', (SELECT id::text FROM public.categories WHERE slug = 'solar_archive'),
        'slug', 'water_tanker'
      ),
      'Duplicate slug on update'
    )$$,
  '23505', NULL, 'admin_manage_category rejects duplicate slug on update'
);

-- Forbid changing kind on any existing custom category
SELECT throws_ok(
  $$SELECT public.admin_manage_category(
      jsonb_build_object(
        'id', (SELECT id::text FROM public.categories WHERE slug = 'water_tanker'),
        'kind', 'credit'
      ),
      'Try changing kind'
    )$$,
  'P0001',
  'Category kind cannot be changed after creation',
  'admin_manage_category forbids changing kind on existing custom category'
);

-- 7d. System category locks (monthly_maintenance & maintenance_refund)
SELECT throws_ok(
  $$SELECT public.admin_manage_category(
      jsonb_build_object(
        'id', (SELECT id::text FROM public.categories WHERE slug = 'monthly_maintenance'),
        'is_active', false
      ),
      'Try deactivate system category'
    )$$,
  'P0001', NULL, 'admin_manage_category forbids deactivating system category'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category(
      jsonb_build_object(
        'id', (SELECT id::text FROM public.categories WHERE slug = 'monthly_maintenance'),
        'slug', 'custom_maint'
      ),
      'Try rename system slug'
    )$$,
  'P0001', NULL, 'admin_manage_category forbids changing slug on system category'
);
SELECT throws_ok(
  $$SELECT public.admin_manage_category(
      jsonb_build_object(
        'id', (SELECT id::text FROM public.categories WHERE slug = 'maintenance_refund'),
        'kind', 'credit'
      ),
      'Try change system kind'
    )$$,
  'P0001', NULL, 'admin_manage_category forbids changing kind on system category'
);

-- Allowed display name / sort_order edit on system category when slug/kind/is_active unchanged
SELECT is(
  (SELECT (name = 'Monthly Dues' AND is_system = true AND is_active = true AND slug = 'monthly_maintenance')
   FROM public.admin_manage_category(
     jsonb_build_object(
       'id', (SELECT id::text FROM public.categories WHERE slug = 'monthly_maintenance'),
       'slug', 'monthly_maintenance',
       'kind', 'credit',
       'is_active', true,
       'name', 'Monthly Dues'
     ),
     'Rename display label on system category'
   )),
  true,
  'admin_manage_category allows display name update on system category without mutating slug/kind/is_active'
);

-- ============================================================================
-- 8. admin_update_release_config() Validation, Monotonic Version & Audits
-- ============================================================================
-- 8a. Validation checks
SELECT throws_ok(
  $$SELECT public.admin_update_release_config(1, '1.0.0', 'https://github.com/akkolluru/Building-Management/releases/download/v1.0.0/treasurer-v1.0.0.apk', repeat('0', 64), 'Notes', '   ')$$,
  '22023', NULL, 'admin_update_release_config rejects blank reason'
);
SELECT throws_ok(
  $$SELECT public.admin_update_release_config(1, '1.0.0', 'https://github.com/akkolluru/Building-Management/releases/download/v1.0.0/treasurer-v1.0.0.apk', repeat('0', 64), 'Notes', E'\t\n\r\f\v')$$,
  '22023', NULL, 'admin_update_release_config rejects tab/newline-only reason'
);
SELECT throws_ok(
  $$SELECT public.admin_update_release_config(0, '1.0.0', 'https://github.com/akkolluru/Building-Management/releases/download/v1.0.0/treasurer-v1.0.0.apk', repeat('0', 64), 'Notes', 'Reason')$$,
  '22023', NULL, 'admin_update_release_config rejects version_code < 1'
);
SELECT throws_ok(
  $$SELECT public.admin_update_release_config(2, '', 'https://github.com/akkolluru/Building-Management/releases/download/v2.0.0/app.apk', repeat('0', 64), 'Notes', 'Reason')$$,
  '22023', NULL, 'admin_update_release_config rejects empty version_name'
);
SELECT throws_ok(
  $$SELECT public.admin_update_release_config(2, repeat('1', 41), 'https://github.com/akkolluru/Building-Management/releases/download/v2.0.0/app.apk', repeat('0', 64), 'Notes', 'Reason')$$,
  '22023', NULL, 'admin_update_release_config rejects version_name > 40 chars'
);
SELECT throws_ok(
  $$SELECT public.admin_update_release_config(2, '2.0.0', 'https://evil.example.com/releases/download/v2.0.0/app.apk', repeat('0', 64), 'Notes', 'Reason')$$,
  '22023', NULL, 'admin_update_release_config rejects unpinned URL domain'
);
SELECT throws_ok(
  $$SELECT public.admin_update_release_config(2, '2.0.0', 'https://github.com/akkolluru/Building-Management/releases/download/../v2.0.0/app.apk', repeat('0', 64), 'Notes', 'Reason')$$,
  '22023', NULL, 'admin_update_release_config rejects URL containing ..'
);
SELECT throws_ok(
  $$SELECT public.admin_update_release_config(2, '2.0.0', 'https://github.com/akkolluru/Building-Management/releases/download/user@host/app.apk', repeat('0', 64), 'Notes', 'Reason')$$,
  '22023', NULL, 'admin_update_release_config rejects URL containing @'
);
SELECT throws_ok(
  $$SELECT public.admin_update_release_config(2, '2.0.0', 'https://github.com/akkolluru/Building-Management/releases/download/v2.0.0/app.apk?raw=1', repeat('0', 64), 'Notes', 'Reason')$$,
  '22023', NULL, 'admin_update_release_config rejects URL with query string'
);
SELECT throws_ok(
  $$SELECT public.admin_update_release_config(2, '2.0.0', 'https://github.com/akkolluru/Building-Management/releases/download/v2.0.0/app.apk', repeat('A', 64), 'Notes', 'Reason')$$,
  '22023', NULL, 'admin_update_release_config rejects uppercase SHA-256'
);
SELECT throws_ok(
  $$SELECT public.admin_update_release_config(2, '2.0.0', 'https://github.com/akkolluru/Building-Management/releases/download/v2.0.0/app.apk', repeat('a', 63), 'Notes', 'Reason')$$,
  '22023', NULL, 'admin_update_release_config rejects short SHA-256'
);
SELECT throws_ok(
  $$SELECT public.admin_update_release_config(2, '2.0.0', 'https://github.com/akkolluru/Building-Management/releases/download/v2.0.0/app.apk', repeat('a', 64), repeat('z', 2001), 'Reason')$$,
  '22023', NULL, 'admin_update_release_config rejects release_notes > 2000 chars'
);

-- 8b. Release-notes-only edit allowed at version_code >= current (1 = 1)
SELECT is(
  (SELECT (latest_apk_version_code = 1
           AND release_notes = 'Clarified changelog notes'
           AND updated_by = '11111111-1111-1111-1111-111111111111'::uuid)
   FROM public.admin_update_release_config(
     1,
     '1.0.0',
     'https://github.com/akkolluru/Building-Management/releases/download/v1.0.0/treasurer-v1.0.0.apk',
     repeat('0', 64),
     'Clarified changelog notes',
     'Update release notes only'
   )),
  true,
  'admin_update_release_config allows release_notes-only edit at same version_code'
);
SELECT is(
  (SELECT (latest_apk_version_code = 1
           AND latest_apk_version_name = '1.0.0'
           AND release_notes = '')
   FROM public.admin_update_release_config(
     1,
     E' \t1.0.0\n ',
     E'\thttps://github.com/akkolluru/Building-Management/releases/download/v1.0.0/treasurer-v1.0.0.apk\n',
     E' ' || repeat('0', 64) || E'\r',
     NULL,
     'Clear release notes with padded unchanged metadata'
   )),
  true,
  'admin_update_release_config coalesces NULL release_notes to empty string and trims padded unchanged metadata on same version_code'
);

-- 8c. Changing apk_url, sha256, or version_name without strictly higher version_code fails (P0001)
SELECT throws_ok(
  $$SELECT public.admin_update_release_config(
      1,
      '1.0.0',
      'https://github.com/akkolluru/Building-Management/releases/download/v1.0.1/treasurer-v1.0.1.apk',
      repeat('0', 64),
      'Notes',
      'Changed URL without bump'
    )$$,
  'P0001', NULL, 'admin_update_release_config requires higher version_code when apk_url changes'
);
SELECT throws_ok(
  $$SELECT public.admin_update_release_config(
      1,
      '1.0.0',
      'https://github.com/akkolluru/Building-Management/releases/download/v1.0.0/treasurer-v1.0.0.apk',
      repeat('f', 64),
      'Notes',
      'Changed sha256 without bump'
    )$$,
  'P0001', NULL, 'admin_update_release_config requires higher version_code when sha256 changes'
);
SELECT throws_ok(
  $$SELECT public.admin_update_release_config(
      1,
      '1.0.1',
      'https://github.com/akkolluru/Building-Management/releases/download/v1.0.0/treasurer-v1.0.0.apk',
      repeat('0', 64),
      'Notes',
      'Changed version_name without bump'
    )$$,
  'P0001', NULL, 'admin_update_release_config requires higher version_code when version_name changes'
);

-- 8d. Valid version bump updates all fields and records audit_logs
SELECT is(
  (SELECT (latest_apk_version_code = 2
           AND latest_apk_version_name = '1.1.0'
           AND latest_apk_sha256 = repeat('a', 64)
           AND updated_by = '11111111-1111-1111-1111-111111111111'::uuid)
   FROM public.admin_update_release_config(
     2,
     '  1.1.0  ',
     'https://github.com/akkolluru/Building-Management/releases/download/v1.1.0/treasurer-v1.1.0.apk',
     repeat('a', 64),
     'Bug fixes and receipt upload',
     'Publish v1.1.0 APK'
   )),
  true,
  'admin_update_release_config updates all fields when version_code increases'
);

-- Downgrading version_code even on notes-only edit fails
SELECT throws_ok(
  $$SELECT public.admin_update_release_config(
      1,
      '1.1.0',
      'https://github.com/akkolluru/Building-Management/releases/download/v1.1.0/treasurer-v1.1.0.apk',
      repeat('a', 64),
      'Try downgrade',
      'Invalid downgrade'
    )$$,
  'P0001', NULL, 'admin_update_release_config rejects version_code downgrade'
);

SELECT is(
  (SELECT count(*)::int
   FROM public.audit_logs
   WHERE entity_type = 'app_release_config'
     AND entity_id = '1'
     AND action = 'release_config_update'),
  3,
  'All 3 release_config updates wrote audit_logs rows'
);
SELECT is(
  (SELECT (entity_type = 'app_release_config'
           AND entity_id = '1'
           AND action = 'release_config_update'
           AND reason = 'Publish v1.1.0 APK'
           AND (before_json->>'latest_apk_version_code')::int = 1
           AND (after_json->>'latest_apk_version_code')::int = 2)
   FROM public.audit_logs
   WHERE entity_type = 'app_release_config'
     AND reason = 'Publish v1.1.0 APK'),
  true,
  'admin_update_release_config writes complete audit_logs entry'
);

RESET ROLE;

SELECT * FROM finish();
ROLLBACK;

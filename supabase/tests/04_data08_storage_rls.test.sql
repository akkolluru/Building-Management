-- pgTAP test suite for Sprint 2 Ticket DATA-08:
-- Private Storage Buckets (`receipts`, `voice-notes`) & Hardened `storage.objects` RLS.

BEGIN;

SET LOCAL client_min_messages = warning;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
RESET client_min_messages;
SET LOCAL search_path = public, extensions, pg_catalog;

SELECT plan(64);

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
-- 1. Bucket Configuration & Storage RLS Policy Assertions
-- ============================================================================
SELECT is(
  (SELECT public FROM storage.buckets WHERE id = 'receipts'),
  false,
  'receipts bucket exists and is private (public = false)'
);
SELECT is(
  (SELECT file_size_limit FROM storage.buckets WHERE id = 'receipts'),
  1048576::bigint,
  'receipts bucket enforces 1 MB file_size_limit'
);
SELECT is(
  (SELECT allowed_mime_types FROM storage.buckets WHERE id = 'receipts'),
  ARRAY['image/jpeg', 'image/png', 'image/webp']::text[],
  'receipts bucket restricts allowed_mime_types to jpeg/png/webp'
);

SELECT is(
  (SELECT public FROM storage.buckets WHERE id = 'voice-notes'),
  false,
  'voice-notes bucket exists and is private (public = false)'
);
SELECT is(
  (SELECT file_size_limit FROM storage.buckets WHERE id = 'voice-notes'),
  2097152::bigint,
  'voice-notes bucket enforces 2 MB file_size_limit'
);
SELECT is(
  (SELECT allowed_mime_types FROM storage.buckets WHERE id = 'voice-notes'),
  ARRAY['audio/mp4']::text[],
  'voice-notes bucket restricts allowed_mime_types to audio/mp4'
);

SELECT is(
  (SELECT c.relrowsecurity
   FROM pg_class c
   JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'storage' AND c.relname = 'objects'),
  true,
  'RLS is enabled on storage.objects'
);

SELECT is(
  (SELECT count(*)::int
   FROM pg_policies
   WHERE schemaname = 'storage'
     AND tablename = 'objects'
     AND policyname IN (
       'receipts_insert_treasurer_or_admin',
       'voice_notes_insert_treasurer_or_admin',
       'receipts_select_active_tx_or_admin',
       'voice_notes_select_own_treasurer_or_admin',
       'storage_objects_update_admin_only',
       'storage_objects_delete_admin_only'
     )),
  6,
  'all 6 hardened storage.objects RLS policies exist'
);

SELECT is(
  (SELECT count(*)::int
   FROM pg_policies
   WHERE schemaname = 'storage'
     AND tablename = 'objects'
     AND 'anon' = ANY(roles)),
  0,
  'no storage.objects policies grant access to anon'
);

-- ============================================================================
-- 2. Seed Fixture Users (6 Roles), Storage Objects & Transactions
-- ============================================================================
DO $$
DECLARE
  v_admin_email TEXT;
  v_cat_water UUID;
  v_admin_id      CONSTANT UUID := '88880001-0000-0000-0000-000000000001';
  v_treasurer1_id CONSTANT UUID := '88880002-0000-0000-0000-000000000002';
  v_treasurer2_id CONSTANT UUID := '88880003-0000-0000-0000-000000000003';
  v_member_id     CONSTANT UUID := '88880004-0000-0000-0000-000000000004';
  v_pending_id    CONSTANT UUID := '88880005-0000-0000-0000-000000000005';
  v_revoked_id    CONSTANT UUID := '88880006-0000-0000-0000-000000000006';
BEGIN
  SELECT initial_admin_email INTO v_admin_email
  FROM public.internal_bootstrap_config
  WHERE id = 1;

  INSERT INTO auth.users (
    id, instance_id, aud, role, email, email_confirmed_at,
    raw_app_meta_data, raw_user_meta_data, created_at, updated_at
  )
  VALUES
    (v_admin_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
     v_admin_email, now(), '{"provider":"google"}'::jsonb,
     '{"email_verified":true,"full_name":"Storage Admin"}'::jsonb, now(), now()),
    (v_treasurer1_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
     'storage.t1@example.com', now(), '{"provider":"google"}'::jsonb,
     '{"email_verified":true,"full_name":"Storage Treasurer 1"}'::jsonb, now(), now()),
    (v_treasurer2_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
     'storage.t2@example.com', now(), '{"provider":"google"}'::jsonb,
     '{"email_verified":true,"full_name":"Storage Treasurer 2"}'::jsonb, now(), now()),
    (v_member_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
     'storage.member@example.com', now(), '{"provider":"google"}'::jsonb,
     '{"email_verified":true,"full_name":"Storage Member"}'::jsonb, now(), now()),
    (v_pending_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
     'storage.pending@example.com', now(), '{"provider":"google"}'::jsonb,
     '{"email_verified":true,"full_name":"Storage Pending"}'::jsonb, now(), now()),
    (v_revoked_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
     'storage.revoked@example.com', now(), '{"provider":"google"}'::jsonb,
     '{"email_verified":true,"full_name":"Storage Revoked"}'::jsonb, now(), now());

  UPDATE public.users SET role = 'treasurer' WHERE id IN (v_treasurer1_id, v_treasurer2_id);
  UPDATE public.users SET role = 'member' WHERE id = v_member_id;
  UPDATE public.users SET role = 'revoked', revoked_at = now() WHERE id = v_revoked_id;

  SELECT id INTO v_cat_water FROM public.categories WHERE slug = 'water_tanker';

  -- Seed storage objects for SELECT/UPDATE/DELETE tests
  INSERT INTO storage.objects (bucket_id, name, owner, owner_id)
  VALUES
    ('receipts', v_treasurer1_id::text || '/11111111-1111-4111-8111-111111111111.jpg', v_treasurer1_id, v_treasurer1_id::text),
    ('receipts', v_treasurer1_id::text || '/22222222-2222-4222-8222-222222222222.jpg', v_treasurer1_id, v_treasurer1_id::text),
    ('receipts', v_treasurer1_id::text || '/33333333-3333-4333-8333-333333333333.png', v_treasurer1_id, v_treasurer1_id::text),
    ('voice-notes', v_treasurer1_id::text || '/44444444-4444-4444-8444-444444444444.m4a', v_treasurer1_id, v_treasurer1_id::text),
    ('voice-notes', v_treasurer2_id::text || '/55555555-5555-4555-8555-555555555555.m4a', v_treasurer2_id, v_treasurer2_id::text);

  -- Active transaction referencing receipt 1111...
  INSERT INTO public.transactions (
    client_request_id, type, payment_mode, amount_paise, category_id,
    description, transaction_date, receipt_storage_path, created_by, updated_by
  )
  VALUES (
    gen_random_uuid(), 'debit', 'cash', 120000, v_cat_water,
    'Active tx with receipt', public.today_ist(),
    v_treasurer1_id::text || '/11111111-1111-4111-8111-111111111111.jpg',
    v_treasurer1_id, v_treasurer1_id
  );

  -- Soft-deleted transaction referencing receipt 2222...
  INSERT INTO public.transactions (
    client_request_id, type, payment_mode, amount_paise, category_id,
    description, transaction_date, receipt_storage_path,
    deleted_at, deleted_by, delete_reason, created_by, updated_by
  )
  VALUES (
    gen_random_uuid(), 'debit', 'cash', 150000, v_cat_water,
    'Soft-deleted tx with receipt', public.today_ist(),
    v_treasurer1_id::text || '/22222222-2222-4222-8222-222222222222.jpg',
    now(), v_admin_id, 'Duplicate entry', v_treasurer1_id, v_admin_id
  );
END $$;

-- ============================================================================
-- 3. INSERT RLS Tests (Roles + Strict Path Regex + Traversal Rejection)
-- ============================================================================

-- Treasurer1 valid uploads to receipts (.jpg, .jpeg, .png, .webp) & voice-notes (.m4a)
SELECT pg_temp.set_auth_user('88880002-0000-0000-0000-000000000002');
SET LOCAL ROLE authenticated;

SELECT lives_ok(
  $$INSERT INTO storage.objects (bucket_id, name, owner, owner_id)
    VALUES ('receipts', '88880002-0000-0000-0000-000000000002/a1111111-1111-4111-8111-111111111111.jpg',
            '88880002-0000-0000-0000-000000000002', '88880002-0000-0000-0000-000000000002')$$,
  'treasurer can INSERT valid .jpg receipt under own uid'
);
SELECT lives_ok(
  $$INSERT INTO storage.objects (bucket_id, name, owner, owner_id)
    VALUES ('receipts', '88880002-0000-0000-0000-000000000002/a2222222-2222-4222-8222-222222222222.jpeg',
            '88880002-0000-0000-0000-000000000002', '88880002-0000-0000-0000-000000000002')$$,
  'treasurer can INSERT valid .jpeg receipt under own uid'
);
SELECT lives_ok(
  $$INSERT INTO storage.objects (bucket_id, name, owner, owner_id)
    VALUES ('receipts', '88880002-0000-0000-0000-000000000002/a3333333-3333-4333-8333-333333333333.png',
            '88880002-0000-0000-0000-000000000002', '88880002-0000-0000-0000-000000000002')$$,
  'treasurer can INSERT valid .png receipt under own uid'
);
SELECT lives_ok(
  $$INSERT INTO storage.objects (bucket_id, name, owner, owner_id)
    VALUES ('receipts', '88880002-0000-0000-0000-000000000002/a4444444-4444-4444-8444-444444444444.webp',
            '88880002-0000-0000-0000-000000000002', '88880002-0000-0000-0000-000000000002')$$,
  'treasurer can INSERT valid .webp receipt under own uid'
);
SELECT lives_ok(
  $$INSERT INTO storage.objects (bucket_id, name, owner, owner_id)
    VALUES ('voice-notes', '88880002-0000-0000-0000-000000000002/a5555555-5555-4555-8555-555555555555.m4a',
            '88880002-0000-0000-0000-000000000002', '88880002-0000-0000-0000-000000000002')$$,
  'treasurer can INSERT valid .m4a voice-note under own uid'
);

-- Treasurer1 invalid paths rejected (42501)
SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name)
    VALUES ('receipts', '88880003-0000-0000-0000-000000000003/b1111111-1111-4111-8111-111111111111.jpg')$$,
  '42501', NULL,
  'treasurer cannot INSERT receipt under another user uid prefix'
);
SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name)
    VALUES ('voice-notes', '88880003-0000-0000-0000-000000000003/b1111111-1111-4111-8111-111111111111.m4a')$$,
  '42501', NULL,
  'treasurer cannot INSERT voice-note under another user uid prefix'
);
SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name)
    VALUES ('receipts', '88880002-0000-0000-0000-000000000002/not-a-uuid.jpg')$$,
  '42501', NULL,
  'receipts rejects non-UUID filename'
);
SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name)
    VALUES ('receipts', '88880002-0000-0000-0000-000000000002/AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA.jpg')$$,
  '42501', NULL,
  'receipts rejects uppercase UUID filename'
);
SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name)
    VALUES ('receipts', '/88880002-0000-0000-0000-000000000002/b2222222-2222-4222-8222-222222222222.jpg')$$,
  '42501', NULL,
  'receipts rejects leading slash'
);
SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name)
    VALUES ('receipts', '88880002-0000-0000-0000-000000000002/sub/b2222222-2222-4222-8222-222222222222.jpg')$$,
  '42501', NULL,
  'receipts rejects nested subdirectory'
);
SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name)
    VALUES ('receipts', '88880002-0000-0000-0000-000000000002/../b2222222-2222-4222-8222-222222222222.jpg')$$,
  '42501', NULL,
  'receipts rejects .. traversal'
);
SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name)
    VALUES ('receipts', '88880002-0000-0000-0000-000000000002/b2222222-2222-4222-8222-222222222222.svg')$$,
  '42501', NULL,
  'receipts rejects disallowed extension (.svg)'
);
SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name)
    VALUES ('voice-notes', '88880002-0000-0000-0000-000000000002/b2222222-2222-4222-8222-222222222222.ogg')$$,
  '42501', NULL,
  'voice-notes rejects disallowed extension (.ogg)'
);
SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name)
    VALUES ('voice-notes', '88880002-0000-0000-0000-000000000002/../b2222222-2222-4222-8222-222222222222.m4a')$$,
  '42501', NULL,
  'voice-notes rejects .. traversal'
);

-- Admin valid uploads under own uid
RESET ROLE;
SELECT pg_temp.set_auth_user('88880001-0000-0000-0000-000000000001');
SET LOCAL ROLE authenticated;

SELECT lives_ok(
  $$INSERT INTO storage.objects (bucket_id, name, owner, owner_id)
    VALUES ('receipts', '88880001-0000-0000-0000-000000000001/c1111111-1111-4111-8111-111111111111.jpg',
            '88880001-0000-0000-0000-000000000001', '88880001-0000-0000-0000-000000000001')$$,
  'admin can INSERT valid receipt under own uid'
);
SELECT lives_ok(
  $$INSERT INTO storage.objects (bucket_id, name, owner, owner_id)
    VALUES ('voice-notes', '88880001-0000-0000-0000-000000000001/c2222222-2222-4222-8222-222222222222.m4a',
            '88880001-0000-0000-0000-000000000001', '88880001-0000-0000-0000-000000000001')$$,
  'admin can INSERT valid voice-note under own uid'
);

-- Member denied INSERT on both buckets
RESET ROLE;
SELECT pg_temp.set_auth_user('88880004-0000-0000-0000-000000000004');
SET LOCAL ROLE authenticated;

SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name)
    VALUES ('receipts', '88880004-0000-0000-0000-000000000004/d1111111-1111-4111-8111-111111111111.jpg')$$,
  '42501', NULL,
  'member cannot INSERT into receipts'
);
SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name)
    VALUES ('voice-notes', '88880004-0000-0000-0000-000000000004/d1111111-1111-4111-8111-111111111111.m4a')$$,
  '42501', NULL,
  'member cannot INSERT into voice-notes'
);

-- Pending denied INSERT on both buckets
RESET ROLE;
SELECT pg_temp.set_auth_user('88880005-0000-0000-0000-000000000005');
SET LOCAL ROLE authenticated;

SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name)
    VALUES ('receipts', '88880005-0000-0000-0000-000000000005/d2222222-2222-4222-8222-222222222222.jpg')$$,
  '42501', NULL,
  'pending cannot INSERT into receipts'
);
SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name)
    VALUES ('voice-notes', '88880005-0000-0000-0000-000000000005/d2222222-2222-4222-8222-222222222222.m4a')$$,
  '42501', NULL,
  'pending cannot INSERT into voice-notes'
);

-- Revoked denied INSERT on both buckets
RESET ROLE;
SELECT pg_temp.set_auth_user('88880006-0000-0000-0000-000000000006');
SET LOCAL ROLE authenticated;

SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name)
    VALUES ('receipts', '88880006-0000-0000-0000-000000000006/d3333333-3333-4333-8333-333333333333.jpg')$$,
  '42501', NULL,
  'revoked cannot INSERT into receipts'
);
SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name)
    VALUES ('voice-notes', '88880006-0000-0000-0000-000000000006/d3333333-3333-4333-8333-333333333333.m4a')$$,
  '42501', NULL,
  'revoked cannot INSERT into voice-notes'
);

-- Anon denied INSERT on both buckets
RESET ROLE;
SELECT pg_temp.set_auth_user(NULL);
SET LOCAL ROLE anon;

SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name)
    VALUES ('receipts', '88880002-0000-0000-0000-000000000002/d4444444-4444-4444-8444-444444444444.jpg')$$,
  '42501', NULL,
  'anon cannot INSERT into receipts'
);
SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name)
    VALUES ('voice-notes', '88880002-0000-0000-0000-000000000002/d4444444-4444-4444-8444-444444444444.m4a')$$,
  '42501', NULL,
  'anon cannot INSERT into voice-notes'
);

-- ============================================================================
-- 4. SELECT RLS Tests Across All 6 Roles (Active vs Soft-Deleted vs Unlinked,
--    Bucket Listing Denial, and Cross-Treasurer Voice-Notes Isolation)
-- ============================================================================

-- Anon sees 0 rows in both buckets
SELECT is(
  (SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'receipts'),
  0,
  'anon sees 0 receipts'
);
SELECT is(
  (SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'voice-notes'),
  0,
  'anon sees 0 voice-notes'
);

-- Pending sees 0 rows in both buckets
RESET ROLE;
SELECT pg_temp.set_auth_user('88880005-0000-0000-0000-000000000005');
SET LOCAL ROLE authenticated;

SELECT is(
  (SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'receipts'),
  0,
  'pending sees 0 receipts'
);
SELECT is(
  (SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'voice-notes'),
  0,
  'pending sees 0 voice-notes'
);

-- Revoked sees 0 rows in both buckets
RESET ROLE;
SELECT pg_temp.set_auth_user('88880006-0000-0000-0000-000000000006');
SET LOCAL ROLE authenticated;

SELECT is(
  (SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'receipts'),
  0,
  'revoked sees 0 receipts'
);
SELECT is(
  (SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'voice-notes'),
  0,
  'revoked sees 0 voice-notes'
);

-- Member: sees ONLY active tx receipt (1 row), 0 voice-notes, 0 receipts during object.list
RESET ROLE;
SELECT pg_temp.set_auth_user('88880004-0000-0000-0000-000000000004');
SET LOCAL ROLE authenticated;

SELECT is(
  (SELECT array_agg(name ORDER BY name) FROM storage.objects WHERE bucket_id = 'receipts'),
  ARRAY['88880002-0000-0000-0000-000000000002/11111111-1111-4111-8111-111111111111.jpg']::text[],
  'member sees ONLY receipt linked to active transaction (not soft-deleted or unlinked)'
);
SELECT is(
  (SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'voice-notes'),
  0,
  'member sees 0 voice-notes'
);

-- Verify object.list and object.list_v2 operations are blocked for member on receipts
SELECT set_config('storage.operation', 'storage.object.list', true);
SELECT is(
  (SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'receipts'),
  0,
  'member sees 0 receipts when storage.operation is storage.object.list'
);
SELECT set_config('storage.operation', 'storage.object.list_v2', true);
SELECT is(
  (SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'receipts'),
  0,
  'member sees 0 receipts when storage.operation is storage.object.list_v2'
);
SELECT set_config('storage.operation', '', true);

-- Treasurer1: sees ONLY active tx receipt (not soft-deleted/unlinked), 0 on object.list,
-- and ONLY own voice-notes (not Treasurer2's or Admin's)
RESET ROLE;
SELECT pg_temp.set_auth_user('88880002-0000-0000-0000-000000000002');
SET LOCAL ROLE authenticated;

SELECT is(
  (SELECT array_agg(name ORDER BY name) FROM storage.objects WHERE bucket_id = 'receipts'),
  ARRAY['88880002-0000-0000-0000-000000000002/11111111-1111-4111-8111-111111111111.jpg']::text[],
  'treasurer1 sees ONLY receipt linked to active transaction'
);

SELECT set_config('storage.operation', 'storage.object.list', true);
SELECT is(
  (SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'receipts'),
  0,
  'treasurer1 sees 0 receipts when storage.operation is storage.object.list'
);
SELECT set_config('storage.operation', 'storage.object.list_v2', true);
SELECT is(
  (SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'receipts'),
  0,
  'treasurer1 sees 0 receipts when storage.operation is storage.object.list_v2'
);
SELECT set_config('storage.operation', '', true);

SELECT is(
  (SELECT count(*)::int FROM storage.objects
   WHERE bucket_id = 'voice-notes'
     AND name LIKE '88880002-0000-0000-0000-000000000002/%'),
  2,
  'treasurer1 sees own voice-notes'
);
SELECT is(
  (SELECT count(*)::int FROM storage.objects
   WHERE bucket_id = 'voice-notes'
     AND name NOT LIKE '88880002-0000-0000-0000-000000000002/%'),
  0,
  'treasurer1 cannot see treasurer2 or admin voice-notes'
);

-- Treasurer2: sees ONLY own voice-note (not Treasurer1's)
RESET ROLE;
SELECT pg_temp.set_auth_user('88880003-0000-0000-0000-000000000003');
SET LOCAL ROLE authenticated;

SELECT is(
  (SELECT array_agg(name ORDER BY name) FROM storage.objects WHERE bucket_id = 'voice-notes'),
  ARRAY['88880003-0000-0000-0000-000000000003/55555555-5555-4555-8555-555555555555.m4a']::text[],
  'treasurer2 sees ONLY own voice-note and cannot see treasurer1 voice-notes'
);

-- Admin: sees ALL receipts (active, soft-deleted, unlinked) even on object.list, and ALL voice-notes
RESET ROLE;
SELECT pg_temp.set_auth_user('88880001-0000-0000-0000-000000000001');
SET LOCAL ROLE authenticated;

SELECT is(
  (SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'receipts'),
  8,
  'admin sees all receipts including active, soft-deleted, and unlinked'
);

SELECT set_config('storage.operation', 'storage.object.list', true);
SELECT is(
  (SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'receipts'),
  8,
  'admin can list all receipts when storage.operation is storage.object.list'
);
SELECT set_config('storage.operation', 'storage.object.list_v2', true);
SELECT is(
  (SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'receipts'),
  8,
  'admin can list all receipts when storage.operation is storage.object.list_v2'
);
SELECT set_config('storage.operation', '', true);

SELECT is(
  (SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'voice-notes'),
  4,
  'admin sees all voice-notes across all users'
);

-- ============================================================================
-- 5. UPDATE & DELETE RLS Tests (Strictly Admin Only)
-- ============================================================================
SELECT set_config('storage.allow_delete_query', 'true', true);

-- Treasurer1 cannot UPDATE or DELETE own receipts or voice-notes
RESET ROLE;
SELECT pg_temp.set_auth_user('88880002-0000-0000-0000-000000000002');
SET LOCAL ROLE authenticated;

WITH upd AS (
  UPDATE storage.objects
  SET metadata = '{"tampered":true}'::jsonb
  WHERE bucket_id = 'receipts'
    AND name = '88880002-0000-0000-0000-000000000002/11111111-1111-4111-8111-111111111111.jpg'
  RETURNING id
)
SELECT is((SELECT count(*)::int FROM upd), 0, 'treasurer1 cannot UPDATE own receipt');

WITH upd AS (
  UPDATE storage.objects
  SET metadata = '{"tampered":true}'::jsonb
  WHERE bucket_id = 'voice-notes'
    AND name = '88880002-0000-0000-0000-000000000002/44444444-4444-4444-8444-444444444444.m4a'
  RETURNING id
)
SELECT is((SELECT count(*)::int FROM upd), 0, 'treasurer1 cannot UPDATE own voice-note');

WITH del AS (
  DELETE FROM storage.objects
  WHERE bucket_id = 'receipts'
    AND name = '88880002-0000-0000-0000-000000000002/11111111-1111-4111-8111-111111111111.jpg'
  RETURNING id
)
SELECT is((SELECT count(*)::int FROM del), 0, 'treasurer1 cannot DELETE own receipt');

WITH del AS (
  DELETE FROM storage.objects
  WHERE bucket_id = 'voice-notes'
    AND name = '88880002-0000-0000-0000-000000000002/44444444-4444-4444-8444-444444444444.m4a'
  RETURNING id
)
SELECT is((SELECT count(*)::int FROM del), 0, 'treasurer1 cannot DELETE own voice-note');

-- Member cannot UPDATE or DELETE active receipt
RESET ROLE;
SELECT pg_temp.set_auth_user('88880004-0000-0000-0000-000000000004');
SET LOCAL ROLE authenticated;

WITH upd AS (
  UPDATE storage.objects
  SET metadata = '{"tampered":true}'::jsonb
  WHERE bucket_id = 'receipts'
    AND name = '88880002-0000-0000-0000-000000000002/11111111-1111-4111-8111-111111111111.jpg'
  RETURNING id
)
SELECT is((SELECT count(*)::int FROM upd), 0, 'member cannot UPDATE active receipt');

WITH del AS (
  DELETE FROM storage.objects
  WHERE bucket_id = 'receipts'
    AND name = '88880002-0000-0000-0000-000000000002/11111111-1111-4111-8111-111111111111.jpg'
  RETURNING id
)
SELECT is((SELECT count(*)::int FROM del), 0, 'member cannot DELETE active receipt');

-- Admin CAN UPDATE and DELETE both receipts and voice-notes
RESET ROLE;
SELECT pg_temp.set_auth_user('88880001-0000-0000-0000-000000000001');
SET LOCAL ROLE authenticated;

WITH upd AS (
  UPDATE storage.objects
  SET metadata = '{"reviewed":true}'::jsonb
  WHERE bucket_id = 'receipts'
    AND name = '88880002-0000-0000-0000-000000000002/33333333-3333-4333-8333-333333333333.png'
  RETURNING id
)
SELECT is((SELECT count(*)::int FROM upd), 1, 'admin can UPDATE receipt');

WITH upd AS (
  UPDATE storage.objects
  SET metadata = '{"reviewed":true}'::jsonb
  WHERE bucket_id = 'voice-notes'
    AND name = '88880002-0000-0000-0000-000000000002/44444444-4444-4444-8444-444444444444.m4a'
  RETURNING id
)
SELECT is((SELECT count(*)::int FROM upd), 1, 'admin can UPDATE voice-note');

WITH del AS (
  DELETE FROM storage.objects
  WHERE bucket_id = 'receipts'
    AND name = '88880002-0000-0000-0000-000000000002/33333333-3333-4333-8333-333333333333.png'
  RETURNING id
)
SELECT is((SELECT count(*)::int FROM del), 1, 'admin can DELETE receipt');

WITH del AS (
  DELETE FROM storage.objects
  WHERE bucket_id = 'voice-notes'
    AND name = '88880002-0000-0000-0000-000000000002/44444444-4444-4444-8444-444444444444.m4a'
  RETURNING id
)
SELECT is((SELECT count(*)::int FROM del), 1, 'admin can DELETE voice-note');

RESET ROLE;

SELECT * FROM finish();
ROLLBACK;

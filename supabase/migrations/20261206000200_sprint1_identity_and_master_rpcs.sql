-- Sprint 1 (DATA-06): Identity & Early Master SECURITY DEFINER RPCs.
-- Strictly aligned with 20261206000100_sprint1_master_tables_and_bootstrap.sql,
-- packages/shared/src/types.ts, and packages/shared/src/schemas.ts.

-- 1. Pending user self-service access request submission
CREATE OR REPLACE FUNCTION public.submit_access_request(
  p_requested_name TEXT,
  p_requested_flat_number TEXT
)
RETURNS public.users
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor_id UUID := auth.uid();
  v_actor_role TEXT := public.current_user_role();
  v_requested_name TEXT;
  v_requested_flat_number TEXT;
  v_updated_user public.users;
BEGIN
  IF v_actor_id IS NULL OR v_actor_role IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'Forbidden: only pending users may submit an access request'
      USING ERRCODE = '42501';
  END IF;

  v_requested_name := NULLIF(pg_catalog.btrim(p_requested_name, E' \t\n\r\f\v'), '');
  v_requested_flat_number := NULLIF(pg_catalog.btrim(p_requested_flat_number, E' \t\n\r\f\v'), '');

  IF v_requested_name IS NOT NULL AND pg_catalog.length(v_requested_name) > 100 THEN
    RAISE EXCEPTION 'requested_name must not exceed 100 characters'
      USING ERRCODE = '22023';
  END IF;

  IF v_requested_flat_number IS NOT NULL AND pg_catalog.length(v_requested_flat_number) > 20 THEN
    RAISE EXCEPTION 'requested_flat_number must not exceed 20 characters'
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.users u
  SET
    requested_name = v_requested_name,
    requested_flat_number = v_requested_flat_number
  WHERE u.id = v_actor_id
    AND u.role = 'pending'
  RETURNING u.* INTO v_updated_user;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Forbidden: only pending users may submit an access request'
      USING ERRCODE = '42501';
  END IF;

  RETURN v_updated_user;
END;
$$;

REVOKE ALL ON FUNCTION public.submit_access_request(TEXT, TEXT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.submit_access_request(TEXT, TEXT) TO authenticated;

-- 2. Privacy-safe active user display-name lookup (never exposes email, pending, or revoked)
CREATE OR REPLACE FUNCTION public.get_active_user_display_names()
RETURNS TABLE (
  id UUID,
  full_name TEXT,
  role TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor_id UUID := auth.uid();
  v_actor_role TEXT := public.current_user_role();
BEGIN
  IF v_actor_id IS NULL
     OR v_actor_role IS NULL
     OR v_actor_role NOT IN ('member', 'treasurer', 'admin') THEN
    RAISE EXCEPTION 'Forbidden: active account role required'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT u.id, u.full_name, u.role
  FROM public.users u
  WHERE u.role IN ('member', 'treasurer', 'admin')
  ORDER BY u.full_name ASC, u.id ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_active_user_display_names() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.get_active_user_display_names() TO authenticated;

-- 3. Admin user approval, role change, flat assignment, revocation, and reactivation
CREATE OR REPLACE FUNCTION public.admin_manage_user(
  p_target_user_id UUID,
  p_role TEXT,
  p_flat_id UUID,
  p_full_name TEXT DEFAULT NULL,
  p_reason TEXT DEFAULT NULL
)
RETURNS public.users
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor_id UUID := auth.uid();
  v_actor_role TEXT := public.current_user_role();
  v_reason TEXT;
  v_trimmed_full_name TEXT;
  v_before public.users;
  v_after public.users;
  v_remaining_admins INTEGER := 0;
  v_audit_action TEXT;
BEGIN
  IF v_actor_id IS NULL OR v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Forbidden: only admins may manage users'
      USING ERRCODE = '42501';
  END IF;

  IF p_target_user_id IS NULL THEN
    RAISE EXCEPTION 'p_target_user_id is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_role IS NULL OR p_role NOT IN ('member', 'treasurer', 'admin', 'revoked') THEN
    RAISE EXCEPTION 'Invalid target role: %. Allowed roles are member, treasurer, admin, revoked',
      COALESCE(p_role, '<null>')
      USING ERRCODE = '22023';
  END IF;

  v_reason := NULLIF(pg_catalog.btrim(p_reason, E' \t\n\r\f\v'), '');
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'A non-empty reason is required'
      USING ERRCODE = '22023';
  END IF;

  v_trimmed_full_name := NULLIF(pg_catalog.btrim(p_full_name, E' \t\n\r\f\v'), '');
  IF v_trimmed_full_name IS NOT NULL AND pg_catalog.length(v_trimmed_full_name) > 100 THEN
    RAISE EXCEPTION 'full_name must not exceed 100 characters'
      USING ERRCODE = '22023';
  END IF;

  -- Serialize all Admin role transitions and lock actor, admins, and target in deterministic id ASC order
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('admin_manage_user_role_lock'));
  PERFORM u.id
  FROM public.users u
  WHERE u.role = 'admin'
     OR u.id IN (v_actor_id, p_target_user_id)
  ORDER BY u.id ASC
  FOR UPDATE;

  -- Re-check live committed actor role after acquiring lock (prevents TOCTOU privilege escalation)
  SELECT u.role
  INTO v_actor_role
  FROM public.users u
  WHERE u.id = v_actor_id;

  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Admin role required'
      USING ERRCODE = '42501';
  END IF;

  IF p_flat_id IS NOT NULL THEN
    PERFORM 1
    FROM public.flats f
    WHERE f.id = p_flat_id
    FOR KEY SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'flat_id (%) does not exist', p_flat_id
        USING ERRCODE = '23503';
    END IF;
  END IF;

  SELECT u.*
  INTO v_before
  FROM public.users u
  WHERE u.id = p_target_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target user (%) does not exist', p_target_user_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_before.role = 'admin' AND p_role <> 'admin' THEN
    SELECT pg_catalog.count(*)::integer
    INTO v_remaining_admins
    FROM public.users u
    WHERE u.role = 'admin'
      AND u.id <> p_target_user_id;

    IF v_remaining_admins < 1 THEN
      RAISE EXCEPTION 'LAST_ADMIN_PROTECTED: Cannot demote or revoke the last remaining Admin'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  v_audit_action := CASE
    WHEN v_before.role = p_role THEN 'user_update'
    WHEN p_role = 'revoked' THEN 'user_revoke'
    WHEN v_before.role = 'pending' THEN 'user_approve'
    ELSE 'role_change'
  END;

  UPDATE public.users u
  SET
    role = p_role,
    flat_id = p_flat_id,
    full_name = COALESCE(v_trimmed_full_name, v_before.full_name),
    revoked_at = CASE
      WHEN p_role = 'revoked' THEN COALESCE(v_before.revoked_at, pg_catalog.now())
      ELSE NULL
    END
  WHERE u.id = p_target_user_id
  RETURNING u.* INTO v_after;

  INSERT INTO public.audit_logs (
    entity_type,
    entity_id,
    action,
    reason,
    before_json,
    after_json,
    actor_id
  )
  VALUES (
    'user',
    p_target_user_id::text,
    v_audit_action,
    v_reason,
    pg_catalog.to_jsonb(v_before),
    pg_catalog.to_jsonb(v_after),
    v_actor_id
  );

  RETURN v_after;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_manage_user(UUID, TEXT, UUID, TEXT, TEXT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_manage_user(UUID, TEXT, UUID, TEXT, TEXT) TO authenticated;

-- 4. Admin category creation & update (protecting system categories and existing category kind)
CREATE OR REPLACE FUNCTION public.admin_manage_category(
  p_category_payload JSONB,
  p_reason TEXT
)
RETURNS public.categories
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor_id UUID := auth.uid();
  v_actor_role TEXT := public.current_user_role();
  v_reason TEXT;
  v_raw_id TEXT;
  v_category_id UUID;
  v_is_update BOOLEAN := false;
  v_before public.categories;
  v_after public.categories;
  v_slug TEXT;
  v_name TEXT;
  v_kind TEXT;
  v_is_active BOOLEAN;
  v_sort_order_num NUMERIC;
  v_sort_order INTEGER;
BEGIN
  IF v_actor_id IS NULL OR v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Forbidden: only admins may manage categories'
      USING ERRCODE = '42501';
  END IF;

  v_reason := NULLIF(pg_catalog.btrim(p_reason, E' \t\n\r\f\v'), '');
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'A non-empty reason is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_category_payload IS NULL OR pg_catalog.jsonb_typeof(p_category_payload) <> 'object' THEN
    RAISE EXCEPTION 'p_category_payload must be a JSON object'
      USING ERRCODE = '22023';
  END IF;

  IF p_category_payload ? 'id' AND pg_catalog.jsonb_typeof(p_category_payload->'id') <> 'null' THEN
    IF pg_catalog.jsonb_typeof(p_category_payload->'id') <> 'string' THEN
      RAISE EXCEPTION 'Category id must be a non-empty UUID string'
        USING ERRCODE = '22023';
    END IF;

    v_raw_id := NULLIF(pg_catalog.btrim(p_category_payload->>'id', E' \t\n\r\f\v'), '');
    IF v_raw_id IS NULL THEN
      RAISE EXCEPTION 'Category id must not be empty or whitespace'
        USING ERRCODE = '22023';
    END IF;

    BEGIN
      v_category_id := v_raw_id::uuid;
    EXCEPTION
      WHEN invalid_text_representation THEN
        RAISE EXCEPTION 'Category id (%) is not a valid UUID', v_raw_id
          USING ERRCODE = '22023';
    END;
    v_is_update := true;
  END IF;

  -- Lock actor row FOR SHARE and verify live committed role before locking/mutating categories
  SELECT u.role
  INTO v_actor_role
  FROM public.users u
  WHERE u.id = v_actor_id
  FOR SHARE;

  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Admin role required'
      USING ERRCODE = '42501';
  END IF;

  IF v_is_update THEN
    SELECT c.*
    INTO v_before
    FROM public.categories c
    WHERE c.id = v_category_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Category (%) does not exist', v_category_id
        USING ERRCODE = 'P0002';
    END IF;

    IF p_category_payload ? 'kind' THEN
      IF pg_catalog.jsonb_typeof(p_category_payload->'kind') <> 'string' THEN
        RAISE EXCEPTION 'Category kind cannot be null and must be credit or debit'
          USING ERRCODE = '22023';
      END IF;
      v_kind := pg_catalog.btrim(p_category_payload->>'kind', E' \t\n\r\f\v');
      IF v_kind IS DISTINCT FROM v_before.kind THEN
        RAISE EXCEPTION 'Category kind cannot be changed after creation'
          USING ERRCODE = 'P0001';
      END IF;
    END IF;

    IF p_category_payload ? 'slug' THEN
      IF pg_catalog.jsonb_typeof(p_category_payload->'slug') <> 'string' THEN
        RAISE EXCEPTION 'Category slug must be a non-empty string'
          USING ERRCODE = '22023';
      END IF;
      v_slug := pg_catalog.btrim(p_category_payload->>'slug', E' \t\n\r\f\v');
      IF v_slug !~ '^[a-z0-9_]{1,64}$' THEN
        RAISE EXCEPTION 'Category slug (%) must match ^[a-z0-9_]{1,64}$', v_slug
          USING ERRCODE = '22023';
      END IF;
      IF v_before.is_system AND v_slug IS DISTINCT FROM v_before.slug THEN
        RAISE EXCEPTION 'System category (%) slug cannot be changed', v_before.slug
          USING ERRCODE = 'P0001';
      END IF;
    ELSE
      v_slug := v_before.slug;
    END IF;

    IF p_category_payload ? 'name' THEN
      IF pg_catalog.jsonb_typeof(p_category_payload->'name') <> 'string' THEN
        RAISE EXCEPTION 'Category name must be a non-empty string'
          USING ERRCODE = '22023';
      END IF;
      v_name := NULLIF(pg_catalog.btrim(p_category_payload->>'name', E' \t\n\r\f\v'), '');
      IF v_name IS NULL OR pg_catalog.length(v_name) > 100 THEN
        RAISE EXCEPTION 'Category name must be between 1 and 100 characters'
          USING ERRCODE = '22023';
      END IF;
    ELSE
      v_name := v_before.name;
    END IF;

    IF p_category_payload ? 'is_active' THEN
      IF pg_catalog.jsonb_typeof(p_category_payload->'is_active') <> 'boolean' THEN
        RAISE EXCEPTION 'Category is_active must be a boolean'
          USING ERRCODE = '22023';
      END IF;
      v_is_active := (p_category_payload->>'is_active')::boolean;
      IF v_before.is_system AND v_is_active IS NOT TRUE THEN
        RAISE EXCEPTION 'System category (%) cannot be deactivated', v_before.slug
          USING ERRCODE = 'P0001';
      END IF;
    ELSE
      v_is_active := v_before.is_active;
    END IF;

    IF p_category_payload ? 'sort_order' THEN
      IF pg_catalog.jsonb_typeof(p_category_payload->'sort_order') <> 'number' THEN
        RAISE EXCEPTION 'Category sort_order must be an integer >= 1'
          USING ERRCODE = '22023';
      END IF;
      v_sort_order_num := (p_category_payload->>'sort_order')::numeric;
      IF v_sort_order_num <> pg_catalog.trunc(v_sort_order_num)
         OR v_sort_order_num < 1
         OR v_sort_order_num > 2147483647 THEN
        RAISE EXCEPTION 'Category sort_order must be an integer >= 1'
          USING ERRCODE = '22023';
      END IF;
      v_sort_order := v_sort_order_num::integer;
    ELSE
      v_sort_order := v_before.sort_order;
    END IF;

    UPDATE public.categories c
    SET
      slug = v_slug,
      name = v_name,
      is_active = v_is_active,
      sort_order = v_sort_order
    WHERE c.id = v_category_id
    RETURNING c.* INTO v_after;

    INSERT INTO public.audit_logs (
      entity_type,
      entity_id,
      action,
      reason,
      before_json,
      after_json,
      actor_id
    )
    VALUES (
      'category',
      v_after.id::text,
      'category_update',
      v_reason,
      pg_catalog.to_jsonb(v_before),
      pg_catalog.to_jsonb(v_after),
      v_actor_id
    );

    RETURN v_after;
  END IF;

  -- Create mode
  IF NOT (p_category_payload ? 'slug')
     OR pg_catalog.jsonb_typeof(p_category_payload->'slug') <> 'string' THEN
    RAISE EXCEPTION 'Category slug is required and must be a string'
      USING ERRCODE = '22023';
  END IF;
  v_slug := pg_catalog.btrim(p_category_payload->>'slug', E' \t\n\r\f\v');
  IF v_slug !~ '^[a-z0-9_]{1,64}$' THEN
    RAISE EXCEPTION 'Category slug (%) must match ^[a-z0-9_]{1,64}$', v_slug
      USING ERRCODE = '22023';
  END IF;

  IF NOT (p_category_payload ? 'name')
     OR pg_catalog.jsonb_typeof(p_category_payload->'name') <> 'string' THEN
    RAISE EXCEPTION 'Category name is required and must be a string'
      USING ERRCODE = '22023';
  END IF;
  v_name := NULLIF(pg_catalog.btrim(p_category_payload->>'name', E' \t\n\r\f\v'), '');
  IF v_name IS NULL OR pg_catalog.length(v_name) > 100 THEN
    RAISE EXCEPTION 'Category name must be between 1 and 100 characters'
      USING ERRCODE = '22023';
  END IF;

  IF NOT (p_category_payload ? 'kind')
     OR pg_catalog.jsonb_typeof(p_category_payload->'kind') <> 'string' THEN
    RAISE EXCEPTION 'Category kind is required (credit or debit)'
      USING ERRCODE = '22023';
  END IF;
  v_kind := pg_catalog.btrim(p_category_payload->>'kind', E' \t\n\r\f\v');
  IF v_kind NOT IN ('credit', 'debit') THEN
    RAISE EXCEPTION 'Invalid category kind: %. Must be credit or debit', v_kind
      USING ERRCODE = '22023';
  END IF;

  IF p_category_payload ? 'is_active'
     AND pg_catalog.jsonb_typeof(p_category_payload->'is_active') <> 'null' THEN
    IF pg_catalog.jsonb_typeof(p_category_payload->'is_active') <> 'boolean' THEN
      RAISE EXCEPTION 'Category is_active must be a boolean'
        USING ERRCODE = '22023';
    END IF;
    v_is_active := (p_category_payload->>'is_active')::boolean;
  ELSE
    v_is_active := true;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('admin_manage_category_lock'));

  IF p_category_payload ? 'sort_order'
     AND pg_catalog.jsonb_typeof(p_category_payload->'sort_order') <> 'null' THEN
    IF pg_catalog.jsonb_typeof(p_category_payload->'sort_order') <> 'number' THEN
      RAISE EXCEPTION 'Category sort_order must be an integer >= 1'
        USING ERRCODE = '22023';
    END IF;
    v_sort_order_num := (p_category_payload->>'sort_order')::numeric;
    IF v_sort_order_num <> pg_catalog.trunc(v_sort_order_num)
       OR v_sort_order_num < 1
       OR v_sort_order_num > 2147483647 THEN
      RAISE EXCEPTION 'Category sort_order must be an integer >= 1'
        USING ERRCODE = '22023';
    END IF;
    v_sort_order := v_sort_order_num::integer;
  ELSE
    SELECT COALESCE(pg_catalog.max(c.sort_order), 0) + 1
    INTO v_sort_order
    FROM public.categories c;
  END IF;

  INSERT INTO public.categories (
    slug,
    name,
    kind,
    is_system,
    is_active,
    sort_order
  )
  VALUES (
    v_slug,
    v_name,
    v_kind,
    false,
    v_is_active,
    v_sort_order
  )
  RETURNING * INTO v_after;

  INSERT INTO public.audit_logs (
    entity_type,
    entity_id,
    action,
    reason,
    before_json,
    after_json,
    actor_id
  )
  VALUES (
    'category',
    v_after.id::text,
    'category_create',
    v_reason,
    NULL,
    pg_catalog.to_jsonb(v_after),
    v_actor_id
  );

  RETURN v_after;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_manage_category(JSONB, TEXT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_manage_category(JSONB, TEXT) TO authenticated;

-- 5. Admin APK release configuration update (monotonic version_code & pinned GitHub Releases URL)
CREATE OR REPLACE FUNCTION public.admin_update_release_config(
  p_version_code INT,
  p_version_name TEXT,
  p_apk_url TEXT,
  p_sha256 TEXT,
  p_release_notes TEXT,
  p_reason TEXT
)
RETURNS public.app_release_config
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor_id UUID := auth.uid();
  v_actor_role TEXT := public.current_user_role();
  v_reason TEXT;
  v_version_name TEXT;
  v_apk_url TEXT;
  v_sha256 TEXT;
  v_release_notes TEXT;
  v_before public.app_release_config;
  v_after public.app_release_config;
  v_binary_or_name_changed BOOLEAN;
BEGIN
  IF v_actor_id IS NULL OR v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Forbidden: only admins may update release config'
      USING ERRCODE = '42501';
  END IF;

  v_reason := NULLIF(pg_catalog.btrim(p_reason, E' \t\n\r\f\v'), '');
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'A non-empty reason is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_version_code IS NULL OR p_version_code < 1 THEN
    RAISE EXCEPTION 'p_version_code must be >= 1'
      USING ERRCODE = '22023';
  END IF;

  v_version_name := NULLIF(pg_catalog.btrim(p_version_name, E' \t\n\r\f\v'), '');
  IF v_version_name IS NULL OR pg_catalog.length(v_version_name) > 40 THEN
    RAISE EXCEPTION 'p_version_name must be between 1 and 40 characters'
      USING ERRCODE = '22023';
  END IF;

  v_apk_url := NULLIF(pg_catalog.btrim(p_apk_url, E' \t\n\r\f\v'), '');
  IF v_apk_url IS NULL
     OR v_apk_url !~ '^https://github\.com/akkolluru/Building-Management/releases/download/[^\s?#]+\.apk$'
     OR pg_catalog.strpos(v_apk_url, '..') > 0
     OR pg_catalog.strpos(v_apk_url, '@') > 0 THEN
    RAISE EXCEPTION 'p_apk_url must be a pinned GitHub Releases .apk URL without .. or @'
      USING ERRCODE = '22023';
  END IF;

  v_sha256 := NULLIF(pg_catalog.btrim(p_sha256, E' \t\n\r\f\v'), '');
  IF v_sha256 IS NULL OR v_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'p_sha256 must be 64 lowercase hexadecimal characters'
      USING ERRCODE = '22023';
  END IF;

  v_release_notes := COALESCE(p_release_notes, '');
  IF pg_catalog.length(v_release_notes) > 2000 THEN
    RAISE EXCEPTION 'p_release_notes must not exceed 2000 characters'
      USING ERRCODE = '22023';
  END IF;

  -- Lock actor row FOR SHARE and verify live committed role before locking app_release_config
  SELECT u.role
  INTO v_actor_role
  FROM public.users u
  WHERE u.id = v_actor_id
  FOR SHARE;

  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Admin role required'
      USING ERRCODE = '42501';
  END IF;

  SELECT arc.*
  INTO v_before
  FROM public.app_release_config arc
  WHERE arc.id = 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'app_release_config singleton row (id = 1) does not exist'
      USING ERRCODE = 'P0002';
  END IF;

  v_binary_or_name_changed :=
    v_apk_url IS DISTINCT FROM v_before.latest_apk_url
    OR v_sha256 IS DISTINCT FROM v_before.latest_apk_sha256
    OR v_version_name IS DISTINCT FROM v_before.latest_apk_version_name;

  IF v_binary_or_name_changed THEN
    IF p_version_code <= v_before.latest_apk_version_code THEN
      RAISE EXCEPTION 'latest_apk_version_code (%) must strictly exceed current (%) when apk_url, sha256, or version_name changes',
        p_version_code, v_before.latest_apk_version_code
        USING ERRCODE = 'P0001';
    END IF;
  ELSE
    IF p_version_code < v_before.latest_apk_version_code THEN
      RAISE EXCEPTION 'latest_apk_version_code (%) cannot be less than current (%)',
        p_version_code, v_before.latest_apk_version_code
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  UPDATE public.app_release_config arc
  SET
    latest_apk_version_code = p_version_code,
    latest_apk_version_name = v_version_name,
    latest_apk_url = v_apk_url,
    latest_apk_sha256 = v_sha256,
    release_notes = v_release_notes,
    updated_by = v_actor_id,
    updated_at = pg_catalog.now()
  WHERE arc.id = 1
  RETURNING arc.* INTO v_after;

  INSERT INTO public.audit_logs (
    entity_type,
    entity_id,
    action,
    reason,
    before_json,
    after_json,
    actor_id
  )
  VALUES (
    'app_release_config',
    '1',
    'release_config_update',
    v_reason,
    pg_catalog.to_jsonb(v_before),
    pg_catalog.to_jsonb(v_after),
    v_actor_id
  );

  RETURN v_after;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_update_release_config(INT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_update_release_config(INT, TEXT, TEXT, TEXT, TEXT, TEXT) TO authenticated;

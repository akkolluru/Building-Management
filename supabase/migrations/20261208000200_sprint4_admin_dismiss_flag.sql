-- Sprint 4 (DATA-13a): Admin-Only Flag Dismissal SECURITY DEFINER RPC.
-- Strictly aligned with requirements_spec.md (§3.1.6, §5.3–§5.5) and
-- 20261208000100_sprint4_core_write_rpcs.sql conventions.

-- ============================================================================
-- public.admin_dismiss_flag(p_transaction_id, p_reason, p_expected_version)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.admin_dismiss_flag(
  p_transaction_id UUID,
  p_reason TEXT,
  p_expected_version INT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor_id UUID := auth.uid();
  v_actor_role TEXT := public.current_user_role();
  v_reason TEXT;
  v_before public.transactions;
  v_after public.transactions;
BEGIN
  -- 1. Live admin role check as first executable guard
  IF v_actor_id IS NULL OR v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Forbidden: only admins may dismiss transaction flags'
      USING ERRCODE = '42501';
  END IF;

  -- Lock actor row FOR SHARE and re-verify live committed role (prevents TOCTOU escalation)
  SELECT u.role
  INTO v_actor_role
  FROM public.users u
  WHERE u.id = v_actor_id
  FOR SHARE;

  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Forbidden: only admins may dismiss transaction flags'
      USING ERRCODE = '42501';
  END IF;

  -- 2. Input validation
  IF p_transaction_id IS NULL THEN
    RAISE EXCEPTION 'p_transaction_id is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_expected_version IS NULL OR p_expected_version < 1 THEN
    RAISE EXCEPTION 'p_expected_version must be a positive integer'
      USING ERRCODE = '22023';
  END IF;

  v_reason := NULLIF(pg_catalog.btrim(p_reason, E' \t\n\r\f\v'), '');
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'A non-empty reason is required to dismiss a flag'
      USING ERRCODE = '22023';
  END IF;

  -- 3. Lock target transaction row FOR UPDATE and validate state transitions
  SELECT t.*
  INTO v_before
  FROM public.transactions t
  WHERE t.id = p_transaction_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Transaction (%) does not exist', p_transaction_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_before.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot dismiss flag on a soft-deleted transaction (%)', p_transaction_id
      USING ERRCODE = '22023';
  END IF;

  IF NOT v_before.is_flagged THEN
    RAISE EXCEPTION 'Transaction (%) is not flagged', p_transaction_id
      USING ERRCODE = '22023';
  END IF;

  IF v_before.version IS DISTINCT FROM p_expected_version THEN
    RAISE EXCEPTION 'Version mismatch for transaction (%): expected %, current %',
      p_transaction_id, p_expected_version, v_before.version
      USING ERRCODE = '40001';
  END IF;

  -- 4. Clear all flag columns, increment version, and stamp audit metadata
  UPDATE public.transactions t
  SET
    is_flagged = false,
    flag_note = NULL,
    flagged_by = NULL,
    flagged_at = NULL,
    version = t.version + 1,
    updated_at = pg_catalog.now(),
    updated_by = v_actor_id
  WHERE t.id = p_transaction_id
  RETURNING t.* INTO v_after;

  -- 5. Write immutable audit_logs entry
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
    'transaction',
    p_transaction_id::text,
    'dismiss_flag',
    v_reason,
    pg_catalog.to_jsonb(v_before),
    pg_catalog.to_jsonb(v_after),
    v_actor_id
  );

  RETURN pg_catalog.jsonb_build_object(
    'id', v_after.id,
    'version', v_after.version,
    'is_flagged', v_after.is_flagged,
    'flag_note', v_after.flag_note,
    'flagged_by', v_after.flagged_by,
    'flagged_at', v_after.flagged_at,
    'updated_at', v_after.updated_at,
    'updated_by', v_after.updated_by
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_dismiss_flag(UUID, TEXT, INT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_dismiss_flag(UUID, TEXT, INT) TO authenticated;

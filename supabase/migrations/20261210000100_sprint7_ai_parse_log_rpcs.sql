-- Sprint 7 (DATA-11): AI Parse Log Lifecycle RPCs & Atomic Purge Claim.
-- Strictly aligned with requirements_spec.md (§2.2, §3.1, §3.4, §5.3–§5.5),
-- apps/web/src/lib/supabase/service-role.ts, and Sprint 2/4 migrations.

-- ============================================================================
-- 1. public.create_ai_parse_log(...) — service_role ONLY
-- ============================================================================
CREATE OR REPLACE FUNCTION public.create_ai_parse_log(
  p_created_by UUID,
  p_client_request_id UUID,
  p_input_mode TEXT,
  p_status TEXT,
  p_parsed_entry_count INTEGER,
  p_audio_storage_path TEXT DEFAULT NULL,
  p_raw_text_input TEXT DEFAULT NULL,
  p_transcript TEXT DEFAULT NULL,
  p_raw_ai_response JSONB DEFAULT NULL,
  p_model_name TEXT DEFAULT NULL,
  p_latency_ms INTEGER DEFAULT NULL,
  p_error_message TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_row public.ai_parse_logs;
BEGIN
  IF p_created_by IS NULL THEN
    RAISE EXCEPTION 'p_created_by is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_client_request_id IS NULL THEN
    RAISE EXCEPTION 'p_client_request_id is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_input_mode IS NULL OR p_input_mode NOT IN ('voice', 'text') THEN
    RAISE EXCEPTION 'p_input_mode (%) must be voice or text', COALESCE(p_input_mode, '<null>')
      USING ERRCODE = '22023';
  END IF;

  IF p_status IS NULL OR p_status NOT IN ('parsed', 'failed') THEN
    RAISE EXCEPTION 'p_status (%) must be parsed or failed', COALESCE(p_status, '<null>')
      USING ERRCODE = '22023';
  END IF;

  IF p_parsed_entry_count IS NULL THEN
    RAISE EXCEPTION 'p_parsed_entry_count is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_status = 'parsed' AND (p_parsed_entry_count < 1 OR p_parsed_entry_count > 10) THEN
    RAISE EXCEPTION 'p_parsed_entry_count (%) must be between 1 and 10 when status is parsed',
      p_parsed_entry_count
      USING ERRCODE = '22023';
  END IF;

  IF p_status = 'failed' AND p_parsed_entry_count <> 0 THEN
    RAISE EXCEPTION 'p_parsed_entry_count (%) must be 0 when status is failed',
      p_parsed_entry_count
      USING ERRCODE = '22023';
  END IF;

  IF p_latency_ms IS NOT NULL AND p_latency_ms < 0 THEN
    RAISE EXCEPTION 'p_latency_ms (%) must be non-negative', p_latency_ms
      USING ERRCODE = '22023';
  END IF;

  IF p_input_mode = 'voice' THEN
    IF p_audio_storage_path IS NULL OR NULLIF(pg_catalog.btrim(p_audio_storage_path, E' \t\n\r\f\v'), '') IS NULL THEN
      RAISE EXCEPTION 'p_audio_storage_path is required when p_input_mode is voice'
        USING ERRCODE = '22023';
    END IF;
  ELSE
    IF p_raw_text_input IS NULL OR NULLIF(pg_catalog.btrim(p_raw_text_input, E' \t\n\r\f\v'), '') IS NULL THEN
      RAISE EXCEPTION 'p_raw_text_input is required when p_input_mode is text'
        USING ERRCODE = '22023';
    END IF;
    IF p_audio_storage_path IS NOT NULL THEN
      RAISE EXCEPTION 'p_audio_storage_path must be null when p_input_mode is text'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  INSERT INTO public.ai_parse_logs (
    created_by,
    client_request_id,
    input_mode,
    status,
    parsed_entry_count,
    audio_storage_path,
    raw_text_input,
    transcript,
    raw_ai_response,
    model_name,
    latency_ms,
    error_message
  )
  VALUES (
    p_created_by,
    p_client_request_id,
    p_input_mode,
    p_status,
    p_parsed_entry_count,
    p_audio_storage_path,
    p_raw_text_input,
    p_transcript,
    p_raw_ai_response,
    p_model_name,
    p_latency_ms,
    p_error_message
  )
  RETURNING * INTO v_row;

  RETURN pg_catalog.to_jsonb(v_row);
END;
$$;

REVOKE ALL ON FUNCTION public.create_ai_parse_log(
  UUID, UUID, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, JSONB, TEXT, INTEGER, TEXT
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.create_ai_parse_log(
  UUID, UUID, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, JSONB, TEXT, INTEGER, TEXT
) TO service_role;

-- ============================================================================
-- 2. public.claim_expired_voice_logs_for_purge(p_limit) — service_role ONLY
-- ============================================================================
CREATE OR REPLACE FUNCTION public.claim_expired_voice_logs_for_purge(
  p_limit INTEGER DEFAULT 50
)
RETURNS TABLE (
  id UUID,
  audio_storage_path TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_limit INTEGER;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 THEN
    RAISE EXCEPTION 'p_limit must be a positive integer'
      USING ERRCODE = '22023';
  END IF;

  v_limit := LEAST(p_limit, 100);

  RETURN QUERY
  WITH claimed AS (
    SELECT
      l.id AS claimed_id,
      l.audio_storage_path AS orig_audio_storage_path
    FROM public.ai_parse_logs l
    WHERE l.input_mode = 'voice'
      AND l.audio_storage_path IS NOT NULL
      AND l.audio_purged_at IS NULL
      AND l.status IN ('discarded', 'failed')
      AND l.created_at < pg_catalog.now() - interval '30 days'
      AND NOT EXISTS (
        SELECT 1
        FROM public.ai_parse_logs other
        WHERE other.id <> l.id
          AND other.audio_storage_path = l.audio_storage_path
          AND other.status NOT IN ('discarded', 'failed')
      )
    ORDER BY l.created_at ASC, l.id ASC
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  ),
  updated AS (
    UPDATE public.ai_parse_logs target
    SET
      audio_purged_at = pg_catalog.now(),
      audio_storage_path = NULL
    FROM claimed c
    WHERE target.id = c.claimed_id
    RETURNING target.id AS updated_id, c.orig_audio_storage_path
  )
  SELECT
    u.updated_id AS id,
    u.orig_audio_storage_path AS audio_storage_path
  FROM updated u;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_expired_voice_logs_for_purge(INTEGER)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.claim_expired_voice_logs_for_purge(INTEGER)
  TO service_role;

-- ============================================================================
-- 3. public.discard_ai_parse_log(p_parse_log_id) — authenticated (treasurer/admin)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.discard_ai_parse_log(
  p_parse_log_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor_id UUID := auth.uid();
  v_role TEXT := public.current_user_role();
  v_log public.ai_parse_logs;
BEGIN
  -- 1. Live role check as first executable guard
  IF v_actor_id IS NULL OR v_role IS NULL OR v_role NOT IN ('treasurer', 'admin') THEN
    RAISE EXCEPTION 'Forbidden: only treasurers and admins may discard AI parse logs'
      USING ERRCODE = '42501';
  END IF;

  -- Lock actor row FOR SHARE and re-verify live committed role (prevents TOCTOU escalation)
  SELECT u.role
  INTO v_role
  FROM public.users u
  WHERE u.id = v_actor_id
  FOR SHARE;

  IF v_role IS NULL OR v_role NOT IN ('treasurer', 'admin') THEN
    RAISE EXCEPTION 'Forbidden: only treasurers and admins may discard AI parse logs'
      USING ERRCODE = '42501';
  END IF;

  -- 2. Validate input
  IF p_parse_log_id IS NULL THEN
    RAISE EXCEPTION 'p_parse_log_id is required'
      USING ERRCODE = '22023';
  END IF;

  -- 3. Lock target ai_parse_logs row FOR UPDATE
  SELECT l.*
  INTO v_log
  FROM public.ai_parse_logs l
  WHERE l.id = p_parse_log_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ai_parse_logs row (%) does not exist', p_parse_log_id
      USING ERRCODE = 'P0002';
  END IF;

  -- 4. Owner/admin check
  IF v_log.created_by IS DISTINCT FROM v_actor_id AND v_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Forbidden: treasurers may only discard their own AI parse logs'
      USING ERRCODE = '42501';
  END IF;

  -- 5. Status guard
  IF v_log.status IS DISTINCT FROM 'parsed' THEN
    RAISE EXCEPTION 'AI parse log (%) has status (%) and cannot be discarded (must be parsed)',
      p_parse_log_id, v_log.status
      USING ERRCODE = '22023';
  END IF;

  -- 6. Zero linked transactions guard
  IF EXISTS (
    SELECT 1
    FROM public.transactions t
    WHERE t.ai_parse_log_id = p_parse_log_id
  ) THEN
    RAISE EXCEPTION 'AI parse log (%) has linked transactions and cannot be discarded',
      p_parse_log_id
      USING ERRCODE = '22023';
  END IF;

  -- 7. Transition status to discarded
  UPDATE public.ai_parse_logs l
  SET status = 'discarded'
  WHERE l.id = p_parse_log_id;

  RETURN pg_catalog.jsonb_build_object(
    'id', v_log.id,
    'status', 'discarded'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.discard_ai_parse_log(UUID)
  FROM PUBLIC, anon, service_role;

GRANT EXECUTE ON FUNCTION public.discard_ai_parse_log(UUID)
  TO authenticated;

-- ============================================================================
-- 4. public.skip_ai_parse_entry(p_parse_log_id, p_entry_index) — authenticated
-- ============================================================================
CREATE OR REPLACE FUNCTION public.skip_ai_parse_entry(
  p_parse_log_id UUID,
  p_entry_index INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor_id UUID := auth.uid();
  v_role TEXT := public.current_user_role();
  v_log public.ai_parse_logs;
  v_updated_skipped INTEGER[];
  v_new_status TEXT;
BEGIN
  -- 1. Live role check as first executable guard
  IF v_actor_id IS NULL OR v_role IS NULL OR v_role NOT IN ('treasurer', 'admin') THEN
    RAISE EXCEPTION 'Forbidden: only treasurers and admins may skip AI parse entries'
      USING ERRCODE = '42501';
  END IF;

  -- Lock actor row FOR SHARE and re-verify live committed role (prevents TOCTOU escalation)
  SELECT u.role
  INTO v_role
  FROM public.users u
  WHERE u.id = v_actor_id
  FOR SHARE;

  IF v_role IS NULL OR v_role NOT IN ('treasurer', 'admin') THEN
    RAISE EXCEPTION 'Forbidden: only treasurers and admins may skip AI parse entries'
      USING ERRCODE = '42501';
  END IF;

  -- 2. Validate log id
  IF p_parse_log_id IS NULL THEN
    RAISE EXCEPTION 'p_parse_log_id is required'
      USING ERRCODE = '22023';
  END IF;

  -- 3. Lock target ai_parse_logs row FOR UPDATE
  SELECT l.*
  INTO v_log
  FROM public.ai_parse_logs l
  WHERE l.id = p_parse_log_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ai_parse_logs row (%) does not exist', p_parse_log_id
      USING ERRCODE = 'P0002';
  END IF;

  -- 4. Owner/admin check
  IF v_log.created_by IS DISTINCT FROM v_actor_id AND v_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Forbidden: treasurers may only skip entries on their own AI parse logs'
      USING ERRCODE = '42501';
  END IF;

  -- 5. Status guard
  IF v_log.status NOT IN ('parsed', 'partially_confirmed') THEN
    RAISE EXCEPTION 'AI parse log (%) has status (%) and cannot skip entries',
      p_parse_log_id, v_log.status
      USING ERRCODE = '22023';
  END IF;

  -- 6. Bounds check
  IF p_entry_index IS NULL OR p_entry_index < 0 OR p_entry_index >= v_log.parsed_entry_count THEN
    RAISE EXCEPTION 'p_entry_index (%) is out of bounds for parsed_entry_count (%)',
      p_entry_index, v_log.parsed_entry_count
      USING ERRCODE = '22023';
  END IF;

  -- 7. Active linked transaction check
  IF EXISTS (
    SELECT 1
    FROM public.transactions t
    WHERE t.ai_parse_log_id = p_parse_log_id
      AND t.ai_parse_entry_index = p_entry_index
      AND t.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'AI parse entry index (%) already has an active confirmed transaction',
      p_entry_index
      USING ERRCODE = '23505';
  END IF;

  -- 8. Idempotently merge p_entry_index into sorted, deduplicated skipped_entry_indices
  SELECT COALESCE(pg_catalog.array_agg(s.idx ORDER BY s.idx ASC), '{}'::integer[])
  INTO v_updated_skipped
  FROM (
    SELECT DISTINCT idx
    FROM pg_catalog.unnest(
      pg_catalog.array_append(v_log.skipped_entry_indices, p_entry_index)
    ) AS idx
  ) s;

  IF v_updated_skipped IS DISTINCT FROM v_log.skipped_entry_indices THEN
    UPDATE public.ai_parse_logs l
    SET skipped_entry_indices = v_updated_skipped
    WHERE l.id = p_parse_log_id;
  END IF;

  -- 9. Recompute 3-way status via Sprint 4 private helper
  v_new_status := app_internal.recompute_ai_parse_log_status(p_parse_log_id);

  RETURN pg_catalog.jsonb_build_object(
    'id', p_parse_log_id,
    'status', v_new_status,
    'skipped_entry_indices', v_updated_skipped
  );
END;
$$;

REVOKE ALL ON FUNCTION public.skip_ai_parse_entry(UUID, INTEGER)
  FROM PUBLIC, anon, service_role;

GRANT EXECUTE ON FUNCTION public.skip_ai_parse_entry(UUID, INTEGER)
  TO authenticated;

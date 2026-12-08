-- Sprint 4 (DATA-10): Core Treasurer/Admin Financial Write SECURITY DEFINER RPCs.
-- Strictly aligned with requirements_spec.md (§3.1, §3.3, §3.4, §5.3–5.5),
-- packages/shared/src/{constants.ts,schemas.ts,types.ts}, and Sprint 1–3 migrations.

-- ============================================================================
-- 0. Private app_internal Helpers (Not Callable by Clients)
-- ============================================================================

-- 0a. Validate bucket-relative receipt storage path, global uniqueness, and storage.objects existence
CREATE OR REPLACE FUNCTION app_internal.validate_receipt_storage_path(
  p_actor_id UUID,
  p_receipt_path TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_actor_id IS NULL THEN
    RAISE EXCEPTION 'Forbidden: actor_id is required'
      USING ERRCODE = '42501';
  END IF;

  IF p_receipt_path IS NULL OR pg_catalog.length(p_receipt_path) = 0 THEN
    RAISE EXCEPTION 'receipt_storage_path must be a non-empty bucket-relative path'
      USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.strpos(p_receipt_path, '..') > 0 THEN
    RAISE EXCEPTION 'receipt_storage_path cannot contain path traversal segments (..)'
      USING ERRCODE = '22023';
  END IF;

  IF p_receipt_path !~ (
    '^' || p_actor_id::text || '/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\.(jpg|jpeg|png|webp)$'
  ) THEN
    RAISE EXCEPTION 'receipt_storage_path (%) must match <auth.uid()>/<uuid>.(jpg|jpeg|png|webp)',
      p_receipt_path
      USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.transactions t
    WHERE t.receipt_storage_path = p_receipt_path
  ) THEN
    RAISE EXCEPTION 'receipt_storage_path (%) is already attached to a transaction',
      p_receipt_path
      USING ERRCODE = '23505';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM storage.objects o
    WHERE o.bucket_id = 'receipts'
      AND o.name = p_receipt_path
  ) THEN
    RAISE EXCEPTION 'STORAGE_OBJECT_NOT_FOUND: receipt object (%) does not exist in receipts bucket',
      p_receipt_path
      USING ERRCODE = 'P0002';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION app_internal.validate_receipt_storage_path(UUID, TEXT) FROM PUBLIC, anon, authenticated;

-- 0b. Recompute 3-way terminal/in-progress status of ai_parse_logs
CREATE OR REPLACE FUNCTION app_internal.recompute_ai_parse_log_status(
  p_parse_log_id UUID
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_log public.ai_parse_logs;
  v_confirmed_count INTEGER := 0;
  v_resolved_count INTEGER := 0;
  v_new_status TEXT;
BEGIN
  IF p_parse_log_id IS NULL THEN
    RAISE EXCEPTION 'p_parse_log_id is required'
      USING ERRCODE = '22023';
  END IF;

  SELECT l.*
  INTO v_log
  FROM public.ai_parse_logs l
  WHERE l.id = p_parse_log_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ai_parse_logs row (%) does not exist', p_parse_log_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_log.status = 'failed' OR v_log.parsed_entry_count = 0 THEN
    RETURN v_log.status;
  END IF;

  SELECT pg_catalog.count(DISTINCT t.ai_parse_entry_index)::integer
  INTO v_confirmed_count
  FROM public.transactions t
  WHERE t.ai_parse_log_id = p_parse_log_id
    AND t.deleted_at IS NULL
    AND t.ai_parse_entry_index IS NOT NULL
    AND t.ai_parse_entry_index >= 0
    AND t.ai_parse_entry_index < v_log.parsed_entry_count;

  SELECT pg_catalog.count(DISTINCT idx)::integer
  INTO v_resolved_count
  FROM (
    SELECT t.ai_parse_entry_index AS idx
    FROM public.transactions t
    WHERE t.ai_parse_log_id = p_parse_log_id
      AND t.deleted_at IS NULL
      AND t.ai_parse_entry_index IS NOT NULL
      AND t.ai_parse_entry_index >= 0
      AND t.ai_parse_entry_index < v_log.parsed_entry_count
    UNION
    SELECT s_idx AS idx
    FROM pg_catalog.unnest(v_log.skipped_entry_indices) AS s_idx
    WHERE s_idx >= 0
      AND s_idx < v_log.parsed_entry_count
  ) resolved;

  IF v_resolved_count >= v_log.parsed_entry_count THEN
    IF v_confirmed_count = v_log.parsed_entry_count THEN
      v_new_status := 'confirmed';
    ELSIF v_confirmed_count >= 1 THEN
      v_new_status := 'partially_confirmed';
    ELSE
      v_new_status := 'discarded';
    END IF;
  ELSE
    IF v_confirmed_count >= 1 THEN
      v_new_status := 'partially_confirmed';
    ELSE
      v_new_status := 'parsed';
    END IF;
  END IF;

  IF v_new_status IS DISTINCT FROM v_log.status THEN
    UPDATE public.ai_parse_logs l
    SET status = v_new_status
    WHERE l.id = p_parse_log_id;
  END IF;

  RETURN v_new_status;
END;
$$;

REVOKE ALL ON FUNCTION app_internal.recompute_ai_parse_log_status(UUID) FROM PUBLIC, anon, authenticated;

-- 0c. Role-aware JSONB projection of a transaction row
CREATE OR REPLACE FUNCTION app_internal.project_transaction_jsonb(
  p_tx public.transactions,
  p_is_admin BOOLEAN
)
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN p_is_admin THEN pg_catalog.to_jsonb(p_tx)
    ELSE pg_catalog.to_jsonb(p_tx) - 'deleted_by' - 'delete_reason'
  END;
$$;

REVOKE ALL ON FUNCTION app_internal.project_transaction_jsonb(public.transactions, BOOLEAN) FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- 1. public.create_transaction(...)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.create_transaction(
  p_client_request_id UUID,
  p_fields JSONB,
  p_allocations JSONB DEFAULT '[]'::jsonb,
  p_ai_parse_log_id UUID DEFAULT NULL,
  p_ai_entry_index INT DEFAULT NULL,
  p_confirmed_diff JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor_id UUID := auth.uid();
  v_actor_role TEXT := public.current_user_role();
  v_is_admin BOOLEAN := false;

  v_existing public.transactions;
  v_existing_allocs JSONB;

  v_unknown_key TEXT;
  v_type TEXT;
  v_transfer_direction TEXT;
  v_payment_mode TEXT;
  v_amount_num NUMERIC;
  v_amount_paise BIGINT;
  v_category_id_raw TEXT;
  v_category_id UUID;
  v_category public.categories;
  v_description TEXT;
  v_raw_date TEXT;
  v_transaction_date DATE;
  v_receipt_storage_path TEXT;

  v_opening_balance_date DATE;
  v_billing_start_month TEXT;
  v_today_ist DATE;
  v_current_month TEXT;
  v_current_month_date DATE;
  v_previous_month TEXT;
  v_max_advance_month TEXT;
  v_tx_month TEXT;

  v_allocations JSONB;
  v_alloc_count INTEGER := 0;
  v_alloc_elem JSONB;
  v_alloc_unknown_key TEXT;
  v_alloc_flat_id_raw TEXT;
  v_alloc_flat_id UUID;
  v_target_flat_id UUID := NULL;
  v_alloc_month TEXT;
  v_alloc_amount_num NUMERIC;
  v_alloc_amount BIGINT;
  v_alloc_sum BIGINT := 0;
  v_alloc_months TEXT[] := '{}';
  v_alloc_amounts BIGINT[] := '{}';
  v_has_past_or_current BOOLEAN := false;
  v_future_month TEXT;
  v_due_row RECORD;
  v_locked_count INTEGER := 0;
  v_net_active BIGINT;
  v_idx INTEGER;

  v_parse_log public.ai_parse_logs;
  v_inserted public.transactions;
  v_inserted_allocs JSONB;
BEGIN
  -- 1. Live role check as first executable guard
  IF v_actor_id IS NULL OR v_actor_role IS NULL OR v_actor_role NOT IN ('treasurer', 'admin') THEN
    RAISE EXCEPTION 'Forbidden: only treasurers and admins may create transactions'
      USING ERRCODE = '42501';
  END IF;

  -- Lock actor row FOR SHARE and re-verify live committed role (prevents TOCTOU escalation)
  SELECT u.role
  INTO v_actor_role
  FROM public.users u
  WHERE u.id = v_actor_id
  FOR SHARE;

  IF v_actor_role IS NULL OR v_actor_role NOT IN ('treasurer', 'admin') THEN
    RAISE EXCEPTION 'Forbidden: only treasurers and admins may create transactions'
      USING ERRCODE = '42501';
  END IF;

  v_is_admin := (v_actor_role = 'admin');

  -- 2. Require p_client_request_id
  IF p_client_request_id IS NULL THEN
    RAISE EXCEPTION 'p_client_request_id is required'
      USING ERRCODE = '22023';
  END IF;

  -- 3. Idempotency-FIRST check BEFORE date/due/storage/category validations
  SELECT t.*
  INTO v_existing
  FROM public.transactions t
  WHERE t.created_by = v_actor_id
    AND t.client_request_id = p_client_request_id;

  IF FOUND THEN
    IF NOT v_is_admin AND v_existing.deleted_at IS NOT NULL THEN
      RETURN pg_catalog.jsonb_build_object(
        'id', v_existing.id,
        'version', v_existing.version,
        'is_duplicate', true,
        'is_deleted', true
      );
    END IF;

    SELECT COALESCE(
      pg_catalog.jsonb_agg(pg_catalog.to_jsonb(ma) ORDER BY ma.billing_month ASC, ma.id ASC),
      '[]'::jsonb
    )
    INTO v_existing_allocs
    FROM public.maintenance_allocations ma
    WHERE ma.transaction_id = v_existing.id;

    RETURN pg_catalog.jsonb_build_object(
      'id', v_existing.id,
      'version', v_existing.version,
      'is_duplicate', true,
      'is_deleted', (v_existing.deleted_at IS NOT NULL),
      'transaction', app_internal.project_transaction_jsonb(v_existing, v_is_admin),
      'allocations', v_existing_allocs
    );
  END IF;

  -- 4. Validate p_fields structure and keys
  IF p_fields IS NULL OR pg_catalog.jsonb_typeof(p_fields) <> 'object' THEN
    RAISE EXCEPTION 'p_fields must be a JSON object'
      USING ERRCODE = '22023';
  END IF;

  SELECT k
  INTO v_unknown_key
  FROM pg_catalog.jsonb_object_keys(p_fields) AS k
  WHERE k NOT IN (
    'type',
    'transfer_direction',
    'payment_mode',
    'amount_paise',
    'category_id',
    'description',
    'transaction_date',
    'receipt_storage_path'
  )
  LIMIT 1;

  IF v_unknown_key IS NOT NULL THEN
    RAISE EXCEPTION 'Unknown field in p_fields: %', v_unknown_key
      USING ERRCODE = '22023';
  END IF;

  -- 4a. type
  IF NOT (p_fields ? 'type') OR pg_catalog.jsonb_typeof(p_fields->'type') <> 'string' THEN
    RAISE EXCEPTION 'type is required and must be credit, debit, or transfer'
      USING ERRCODE = '22023';
  END IF;
  v_type := p_fields->>'type';
  IF v_type NOT IN ('credit', 'debit', 'transfer') THEN
    RAISE EXCEPTION 'Invalid type (%): must be credit, debit, or transfer', v_type
      USING ERRCODE = '22023';
  END IF;

  -- 4b. amount_paise
  IF NOT (p_fields ? 'amount_paise') OR pg_catalog.jsonb_typeof(p_fields->'amount_paise') <> 'number' THEN
    RAISE EXCEPTION 'amount_paise must be an integer between 1 and 1000000000'
      USING ERRCODE = '22023';
  END IF;
  v_amount_num := (p_fields->>'amount_paise')::numeric;
  IF v_amount_num <> pg_catalog.trunc(v_amount_num) OR v_amount_num < 1 OR v_amount_num > 1000000000 THEN
    RAISE EXCEPTION 'amount_paise must be an integer between 1 and 1000000000'
      USING ERRCODE = '22023';
  END IF;
  v_amount_paise := v_amount_num::bigint;

  -- 4c. transaction_date
  IF NOT (p_fields ? 'transaction_date') OR pg_catalog.jsonb_typeof(p_fields->'transaction_date') <> 'string' THEN
    RAISE EXCEPTION 'transaction_date must be a valid YYYY-MM-DD date string'
      USING ERRCODE = '22023';
  END IF;
  v_raw_date := pg_catalog.btrim(p_fields->>'transaction_date', E' \t\n\r\f\v');
  IF v_raw_date !~ '^\d{4}-\d{2}-\d{2}$' THEN
    RAISE EXCEPTION 'transaction_date (%) must match YYYY-MM-DD', v_raw_date
      USING ERRCODE = '22023';
  END IF;
  BEGIN
    v_transaction_date := v_raw_date::date;
  EXCEPTION
    WHEN invalid_datetime_format OR datetime_field_overflow THEN
      RAISE EXCEPTION 'transaction_date (%) is not a valid calendar date', v_raw_date
        USING ERRCODE = '22023';
  END;

  -- Read singleton app_settings FOR SHARE
  SELECT s.opening_balance_date, s.billing_start_month
  INTO v_opening_balance_date, v_billing_start_month
  FROM public.app_settings s
  WHERE s.id = 1
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'app_settings singleton row (id = 1) does not exist'
      USING ERRCODE = 'P0002';
  END IF;

  v_today_ist := public.today_ist();
  v_current_month := public.current_ist_month();
  v_current_month_date := pg_catalog.to_date(v_current_month || '-01', 'YYYY-MM-DD');
  v_previous_month := pg_catalog.to_char((v_current_month_date - interval '1 month')::date, 'YYYY-MM');
  v_max_advance_month := pg_catalog.to_char((v_current_month_date + interval '12 months')::date, 'YYYY-MM');

  IF v_transaction_date < v_opening_balance_date THEN
    RAISE EXCEPTION 'transaction_date (%) precedes opening_balance_date (%)',
      v_transaction_date, v_opening_balance_date
      USING ERRCODE = '22023';
  END IF;

  IF v_transaction_date > v_today_ist THEN
    RAISE EXCEPTION 'transaction_date (%) cannot be in the future (today_ist is %)',
      v_transaction_date, v_today_ist
      USING ERRCODE = '22023';
  END IF;

  -- 4d. 7-day Treasurer backdating grace window vs Admin unrestricted backdating
  IF NOT v_is_admin THEN
    v_tx_month := pg_catalog.to_char(v_transaction_date, 'YYYY-MM');
    IF v_tx_month <> v_current_month THEN
      IF NOT (v_tx_month = v_previous_month AND EXTRACT(DAY FROM v_today_ist)::integer <= 7) THEN
        RAISE EXCEPTION 'Transaction date (%) is outside the Treasurer backdating window (current IST month %; prior month % allowed only on days 1-7)',
          v_transaction_date, v_current_month, v_previous_month
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  -- 4e. Normalize p_allocations
  v_allocations := COALESCE(p_allocations, '[]'::jsonb);
  IF pg_catalog.jsonb_typeof(v_allocations) <> 'array' THEN
    RAISE EXCEPTION 'p_allocations must be a JSON array'
      USING ERRCODE = '22023';
  END IF;
  v_alloc_count := pg_catalog.jsonb_array_length(v_allocations);

  -- 4f. Transfer vs Credit/Debit shape & category validation
  IF v_type = 'transfer' THEN
    IF NOT (p_fields ? 'transfer_direction') OR pg_catalog.jsonb_typeof(p_fields->'transfer_direction') <> 'string' THEN
      RAISE EXCEPTION 'transfer_direction is required for transfer transactions'
        USING ERRCODE = '22023';
    END IF;
    v_transfer_direction := p_fields->>'transfer_direction';
    IF v_transfer_direction NOT IN ('cash_to_bank', 'bank_to_cash') THEN
      RAISE EXCEPTION 'Invalid transfer_direction (%)', v_transfer_direction
        USING ERRCODE = '22023';
    END IF;

    IF (p_fields ? 'payment_mode') AND pg_catalog.jsonb_typeof(p_fields->'payment_mode') <> 'null' THEN
      RAISE EXCEPTION 'payment_mode must be null for transfer transactions'
        USING ERRCODE = '22023';
    END IF;
    v_payment_mode := NULL;

    IF (p_fields ? 'category_id') AND pg_catalog.jsonb_typeof(p_fields->'category_id') <> 'null' THEN
      RAISE EXCEPTION 'category_id must be null for transfer transactions'
        USING ERRCODE = '22023';
    END IF;
    v_category_id := NULL;

    IF v_alloc_count > 0 THEN
      RAISE EXCEPTION 'p_allocations must be empty for transfer transactions'
        USING ERRCODE = '22023';
    END IF;
  ELSE
    IF (p_fields ? 'transfer_direction') AND pg_catalog.jsonb_typeof(p_fields->'transfer_direction') <> 'null' THEN
      RAISE EXCEPTION 'transfer_direction must be null for credit/debit transactions'
        USING ERRCODE = '22023';
    END IF;
    v_transfer_direction := NULL;

    IF NOT (p_fields ? 'payment_mode') OR pg_catalog.jsonb_typeof(p_fields->'payment_mode') <> 'string' THEN
      RAISE EXCEPTION 'payment_mode is required for credit/debit transactions'
        USING ERRCODE = '22023';
    END IF;
    v_payment_mode := p_fields->>'payment_mode';
    IF v_payment_mode NOT IN ('cash', 'upi_bank') THEN
      RAISE EXCEPTION 'Invalid payment_mode (%)', v_payment_mode
        USING ERRCODE = '22023';
    END IF;

    IF NOT (p_fields ? 'category_id') OR pg_catalog.jsonb_typeof(p_fields->'category_id') <> 'string' THEN
      RAISE EXCEPTION 'category_id is required for credit/debit transactions'
        USING ERRCODE = '22023';
    END IF;
    v_category_id_raw := p_fields->>'category_id';
    BEGIN
      v_category_id := v_category_id_raw::uuid;
    EXCEPTION
      WHEN invalid_text_representation THEN
        RAISE EXCEPTION 'category_id (%) is not a valid UUID', v_category_id_raw
          USING ERRCODE = '22023';
    END;

    SELECT c.*
    INTO v_category
    FROM public.categories c
    WHERE c.id = v_category_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Category (%) does not exist', v_category_id
        USING ERRCODE = 'P0002';
    END IF;

    IF v_category.kind IS DISTINCT FROM v_type THEN
      RAISE EXCEPTION 'Category (%) has kind (%) which does not match transaction type (%)',
        v_category.slug, v_category.kind, v_type
        USING ERRCODE = '22023';
    END IF;

    IF NOT v_category.is_active THEN
      RAISE EXCEPTION 'Category (%) is inactive and cannot be used for new transactions',
        v_category.slug
        USING ERRCODE = '22023';
    END IF;

    IF v_category.slug = 'maintenance_refund' THEN
      RAISE EXCEPTION 'maintenance_refund cannot be created via create_transaction; use admin_create_maintenance_refund'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  -- 4g. description (optional if null/omitted -> default label; if string, must be non-empty trimmed <= 500 chars)
  IF (p_fields ? 'description') AND pg_catalog.jsonb_typeof(p_fields->'description') <> 'null' THEN
    IF pg_catalog.jsonb_typeof(p_fields->'description') <> 'string' THEN
      RAISE EXCEPTION 'description must be a string'
        USING ERRCODE = '22023';
    END IF;
    v_description := NULLIF(pg_catalog.btrim(p_fields->>'description', E' \t\n\r\f\v'), '');
    IF v_description IS NULL OR pg_catalog.length(v_description) > 500 THEN
      RAISE EXCEPTION 'description must be a non-empty string up to 500 characters'
        USING ERRCODE = '22023';
    END IF;
  ELSE
    IF v_type = 'transfer' THEN
      v_description := CASE
        WHEN v_transfer_direction = 'cash_to_bank' THEN 'Cash to Bank transfer'
        ELSE 'Bank to Cash transfer'
      END;
    ELSE
      v_description := v_category.name;
    END IF;
  END IF;

  -- 4h. receipt_storage_path validation
  IF (p_fields ? 'receipt_storage_path') AND pg_catalog.jsonb_typeof(p_fields->'receipt_storage_path') <> 'null' THEN
    IF pg_catalog.jsonb_typeof(p_fields->'receipt_storage_path') <> 'string' THEN
      RAISE EXCEPTION 'receipt_storage_path must be a string or null'
        USING ERRCODE = '22023';
    END IF;
    v_receipt_storage_path := p_fields->>'receipt_storage_path';
    PERFORM app_internal.validate_receipt_storage_path(v_actor_id, v_receipt_storage_path);
  ELSE
    v_receipt_storage_path := NULL;
  END IF;

  -- 5. Maintenance allocations validation, materialization & canonical sorted locking
  IF v_type = 'credit' AND v_category.slug = 'monthly_maintenance' THEN
    IF v_alloc_count < 1 THEN
      RAISE EXCEPTION 'monthly_maintenance transactions require at least one allocation'
        USING ERRCODE = '22023';
    END IF;

    FOR v_alloc_elem IN
      SELECT elem
      FROM pg_catalog.jsonb_array_elements(v_allocations) AS elem
    LOOP
      IF pg_catalog.jsonb_typeof(v_alloc_elem) <> 'object' THEN
        RAISE EXCEPTION 'Each allocation entry must be a JSON object'
          USING ERRCODE = '22023';
      END IF;

      SELECT k
      INTO v_alloc_unknown_key
      FROM pg_catalog.jsonb_object_keys(v_alloc_elem) AS k
      WHERE k NOT IN ('flat_id', 'billing_month', 'amount_paise')
      LIMIT 1;

      IF v_alloc_unknown_key IS NOT NULL THEN
        RAISE EXCEPTION 'Unknown allocation key: %', v_alloc_unknown_key
          USING ERRCODE = '22023';
      END IF;

      IF NOT (v_alloc_elem ? 'flat_id') OR pg_catalog.jsonb_typeof(v_alloc_elem->'flat_id') <> 'string' THEN
        RAISE EXCEPTION 'Allocation flat_id must be a valid UUID string'
          USING ERRCODE = '22023';
      END IF;
      v_alloc_flat_id_raw := v_alloc_elem->>'flat_id';
      BEGIN
        v_alloc_flat_id := v_alloc_flat_id_raw::uuid;
      EXCEPTION
        WHEN invalid_text_representation THEN
          RAISE EXCEPTION 'Allocation flat_id (%) is not a valid UUID', v_alloc_flat_id_raw
            USING ERRCODE = '22023';
      END;

      IF v_target_flat_id IS NULL THEN
        v_target_flat_id := v_alloc_flat_id;
      ELSIF v_target_flat_id IS DISTINCT FROM v_alloc_flat_id THEN
        RAISE EXCEPTION 'All allocations in a transaction must target exactly one flat_id'
          USING ERRCODE = '22023';
      END IF;

      IF NOT (v_alloc_elem ? 'billing_month') OR pg_catalog.jsonb_typeof(v_alloc_elem->'billing_month') <> 'string' THEN
        RAISE EXCEPTION 'Allocation billing_month must be a YYYY-MM string'
          USING ERRCODE = '22023';
      END IF;
      v_alloc_month := pg_catalog.btrim(v_alloc_elem->>'billing_month', E' \t\n\r\f\v');
      IF v_alloc_month !~ '^\d{4}-(0[1-9]|1[0-2])$' THEN
        RAISE EXCEPTION 'Allocation billing_month (%) must match YYYY-MM', v_alloc_month
          USING ERRCODE = '22023';
      END IF;

      IF v_alloc_month < v_billing_start_month THEN
        RAISE EXCEPTION 'Allocation billing_month (%) precedes billing_start_month (%)',
          v_alloc_month, v_billing_start_month
          USING ERRCODE = '22023';
      END IF;

      IF v_alloc_month > v_max_advance_month THEN
        RAISE EXCEPTION 'Allocation billing_month (%) exceeds max advance horizon (%)',
          v_alloc_month, v_max_advance_month
          USING ERRCODE = '22023';
      END IF;

      IF v_alloc_month = ANY(v_alloc_months) THEN
        RAISE EXCEPTION 'Duplicate allocation billing_month (%) within one transaction', v_alloc_month
          USING ERRCODE = '22023';
      END IF;

      IF NOT (v_alloc_elem ? 'amount_paise') OR pg_catalog.jsonb_typeof(v_alloc_elem->'amount_paise') <> 'number' THEN
        RAISE EXCEPTION 'Allocation amount_paise must be a positive integer'
          USING ERRCODE = '22023';
      END IF;
      v_alloc_amount_num := (v_alloc_elem->>'amount_paise')::numeric;
      IF v_alloc_amount_num <> pg_catalog.trunc(v_alloc_amount_num)
         OR v_alloc_amount_num < 1
         OR v_alloc_amount_num > 1000000000 THEN
        RAISE EXCEPTION 'Allocation amount_paise must be a positive integer between 1 and 1000000000'
          USING ERRCODE = '22023';
      END IF;
      v_alloc_amount := v_alloc_amount_num::bigint;

      v_alloc_months := pg_catalog.array_append(v_alloc_months, v_alloc_month);
      v_alloc_amounts := pg_catalog.array_append(v_alloc_amounts, v_alloc_amount);
      v_alloc_sum := v_alloc_sum + v_alloc_amount;

      IF v_alloc_month <= v_current_month THEN
        v_has_past_or_current := true;
      END IF;
    END LOOP;

    IF v_alloc_sum <> v_amount_paise THEN
      RAISE EXCEPTION 'Sum of allocation amounts (%) must equal transaction amount_paise (%)',
        v_alloc_sum, v_amount_paise
        USING ERRCODE = '22023';
    END IF;

    -- Verify flat exists
    IF NOT EXISTS (SELECT 1 FROM public.flats f WHERE f.id = v_target_flat_id) THEN
      RAISE EXCEPTION 'Flat (%) does not exist', v_target_flat_id
        USING ERRCODE = 'P0002';
    END IF;

    -- Materialization: contiguous through current month if any <= current; single-flat for future months
    IF v_has_past_or_current THEN
      PERFORM app_internal.ensure_monthly_dues_through(v_current_month);
    END IF;

    FOR v_future_month IN
      SELECT m
      FROM pg_catalog.unnest(v_alloc_months) AS m
      WHERE m > v_current_month
      ORDER BY m ASC
    LOOP
      PERFORM app_internal.ensure_single_flat_due(v_target_flat_id, v_future_month);
    END LOOP;

    -- Canonical sorted FOR UPDATE lock + bilateral bound verification
    v_locked_count := 0;
    FOR v_due_row IN
      SELECT mmd.flat_id, mmd.billing_month, mmd.due_paise
      FROM public.maintenance_monthly_dues mmd
      WHERE mmd.flat_id = v_target_flat_id
        AND mmd.billing_month = ANY(v_alloc_months)
      ORDER BY mmd.flat_id ASC, mmd.billing_month ASC
      FOR UPDATE
    LOOP
      v_locked_count := v_locked_count + 1;

      v_idx := pg_catalog.array_position(v_alloc_months, v_due_row.billing_month);
      v_alloc_amount := v_alloc_amounts[v_idx];

      SELECT COALESCE(pg_catalog.sum(ma.amount_paise), 0)::bigint
      INTO v_net_active
      FROM public.maintenance_allocations ma
      JOIN public.transactions tx ON tx.id = ma.transaction_id
      WHERE ma.flat_id = v_due_row.flat_id
        AND ma.billing_month = v_due_row.billing_month
        AND tx.deleted_at IS NULL;

      IF (v_net_active + v_alloc_amount) < 0 OR (v_net_active + v_alloc_amount) > v_due_row.due_paise THEN
        RAISE EXCEPTION 'Allocation of % paise for flat % month % exceeds remaining due (due: %, already allocated: %)',
          v_alloc_amount, v_due_row.flat_id, v_due_row.billing_month, v_due_row.due_paise, v_net_active
          USING ERRCODE = '23514';
      END IF;
    END LOOP;

    IF v_locked_count <> v_alloc_count THEN
      RAISE EXCEPTION 'Failed to lock all required maintenance_monthly_dues rows (expected %, locked %)',
        v_alloc_count, v_locked_count
        USING ERRCODE = 'P0002';
    END IF;
  ELSE
    IF v_alloc_count > 0 THEN
      RAISE EXCEPTION 'p_allocations must be empty for non-maintenance transactions'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  -- 6. AI Parse Log linkage validation (if provided)
  IF p_ai_parse_log_id IS NULL AND p_ai_entry_index IS NOT NULL THEN
    RAISE EXCEPTION 'p_ai_entry_index cannot be provided without p_ai_parse_log_id'
      USING ERRCODE = '22023';
  END IF;

  IF p_ai_parse_log_id IS NOT NULL THEN
    IF p_ai_entry_index IS NULL OR p_ai_entry_index < 0 THEN
      RAISE EXCEPTION 'p_ai_entry_index must be a non-negative integer when p_ai_parse_log_id is provided'
        USING ERRCODE = '22023';
    END IF;

    IF p_confirmed_diff IS NOT NULL AND pg_catalog.jsonb_typeof(p_confirmed_diff) <> 'object' THEN
      RAISE EXCEPTION 'p_confirmed_diff must be a JSON object or null'
        USING ERRCODE = '22023';
    END IF;

    SELECT l.*
    INTO v_parse_log
    FROM public.ai_parse_logs l
    WHERE l.id = p_ai_parse_log_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'ai_parse_logs row (%) does not exist', p_ai_parse_log_id
        USING ERRCODE = 'P0002';
    END IF;

    IF NOT v_is_admin AND v_parse_log.created_by IS DISTINCT FROM v_actor_id THEN
      RAISE EXCEPTION 'Forbidden: treasurers may only confirm entries from their own AI parse logs'
        USING ERRCODE = '42501';
    END IF;

    IF v_parse_log.status NOT IN ('parsed', 'partially_confirmed') THEN
      RAISE EXCEPTION 'AI parse log (%) has status (%) and cannot accept new confirmations',
        p_ai_parse_log_id, v_parse_log.status
        USING ERRCODE = '22023';
    END IF;

    IF p_ai_entry_index >= v_parse_log.parsed_entry_count THEN
      RAISE EXCEPTION 'p_ai_entry_index (%) is out of bounds for parsed_entry_count (%)',
        p_ai_entry_index, v_parse_log.parsed_entry_count
        USING ERRCODE = '22023';
    END IF;

    IF p_ai_entry_index = ANY(v_parse_log.skipped_entry_indices) THEN
      RAISE EXCEPTION 'AI parse entry index (%) has already been skipped',
        p_ai_entry_index
        USING ERRCODE = '22023';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.transactions t
      WHERE t.ai_parse_log_id = p_ai_parse_log_id
        AND t.ai_parse_entry_index = p_ai_entry_index
        AND t.deleted_at IS NULL
    ) THEN
      RAISE EXCEPTION 'AI parse entry index (%) is already confirmed by an active transaction',
        p_ai_entry_index
        USING ERRCODE = '23505';
    END IF;
  END IF;

  -- 7. Insert transaction and allocations
  INSERT INTO public.transactions (
    client_request_id,
    type,
    transfer_direction,
    payment_mode,
    amount_paise,
    category_id,
    description,
    transaction_date,
    receipt_storage_path,
    ai_parse_log_id,
    ai_parse_entry_index,
    created_by,
    updated_by
  )
  VALUES (
    p_client_request_id,
    v_type,
    v_transfer_direction,
    v_payment_mode,
    v_amount_paise,
    v_category_id,
    v_description,
    v_transaction_date,
    v_receipt_storage_path,
    p_ai_parse_log_id,
    p_ai_entry_index,
    v_actor_id,
    v_actor_id
  )
  RETURNING * INTO v_inserted;

  IF v_alloc_count > 0 THEN
    FOR v_idx IN 1..v_alloc_count LOOP
      INSERT INTO public.maintenance_allocations (
        transaction_id,
        flat_id,
        billing_month,
        amount_paise
      )
      VALUES (
        v_inserted.id,
        v_target_flat_id,
        v_alloc_months[v_idx],
        v_alloc_amounts[v_idx]
      );
    END LOOP;
  END IF;

  -- 8. Update ai_parse_logs diff (write-once per entry index) and recompute 3-way status
  IF p_ai_parse_log_id IS NOT NULL THEN
    IF NOT (COALESCE(v_parse_log.final_confirmed_diff, '{}'::jsonb) ? p_ai_entry_index::text) THEN
      UPDATE public.ai_parse_logs l
      SET final_confirmed_diff =
        COALESCE(l.final_confirmed_diff, '{}'::jsonb)
        || pg_catalog.jsonb_build_object(
             p_ai_entry_index::text,
             COALESCE(p_confirmed_diff, '{}'::jsonb)
           )
      WHERE l.id = p_ai_parse_log_id;
    END IF;

    PERFORM app_internal.recompute_ai_parse_log_status(p_ai_parse_log_id);
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(pg_catalog.to_jsonb(ma) ORDER BY ma.billing_month ASC, ma.id ASC),
    '[]'::jsonb
  )
  INTO v_inserted_allocs
  FROM public.maintenance_allocations ma
  WHERE ma.transaction_id = v_inserted.id;

  RETURN pg_catalog.jsonb_build_object(
    'id', v_inserted.id,
    'version', v_inserted.version,
    'is_duplicate', false,
    'is_deleted', false,
    'transaction', app_internal.project_transaction_jsonb(v_inserted, v_is_admin),
    'allocations', v_inserted_allocs
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_transaction(UUID, JSONB, JSONB, UUID, INT, JSONB) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.create_transaction(UUID, JSONB, JSONB, UUID, INT, JSONB) TO authenticated;

-- ============================================================================
-- 2. public.attach_transaction_receipt(...)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.attach_transaction_receipt(
  p_transaction_id UUID,
  p_receipt_storage_path TEXT,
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
  v_before public.transactions;
  v_after public.transactions;
BEGIN
  IF v_actor_id IS NULL OR v_actor_role IS NULL OR v_actor_role NOT IN ('treasurer', 'admin') THEN
    RAISE EXCEPTION 'Forbidden: only treasurers and admins may attach receipts'
      USING ERRCODE = '42501';
  END IF;

  -- Lock actor row FOR SHARE and re-verify live committed role
  SELECT u.role
  INTO v_actor_role
  FROM public.users u
  WHERE u.id = v_actor_id
  FOR SHARE;

  IF v_actor_role IS NULL OR v_actor_role NOT IN ('treasurer', 'admin') THEN
    RAISE EXCEPTION 'Forbidden: only treasurers and admins may attach receipts'
      USING ERRCODE = '42501';
  END IF;

  IF p_transaction_id IS NULL THEN
    RAISE EXCEPTION 'p_transaction_id is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_expected_version IS NULL OR p_expected_version < 1 THEN
    RAISE EXCEPTION 'p_expected_version must be a positive integer'
      USING ERRCODE = '22023';
  END IF;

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
    RAISE EXCEPTION 'Cannot attach receipt to a soft-deleted transaction (%)' , p_transaction_id
      USING ERRCODE = '22023';
  END IF;

  IF v_actor_role = 'treasurer' AND v_before.created_by IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'Forbidden: treasurers may only attach receipts to their own transactions'
      USING ERRCODE = '42501';
  END IF;

  IF v_before.receipt_storage_path IS NOT NULL THEN
    RAISE EXCEPTION 'Transaction (%) already has a receipt attached (receipts are append-only)', p_transaction_id
      USING ERRCODE = '22023';
  END IF;

  IF v_before.version IS DISTINCT FROM p_expected_version THEN
    RAISE EXCEPTION 'Version mismatch for transaction (%): expected %, current %',
      p_transaction_id, p_expected_version, v_before.version
      USING ERRCODE = '40001';
  END IF;

  PERFORM app_internal.validate_receipt_storage_path(v_actor_id, p_receipt_storage_path);

  UPDATE public.transactions t
  SET
    receipt_storage_path = p_receipt_storage_path,
    version = t.version + 1,
    updated_at = pg_catalog.now(),
    updated_by = v_actor_id
  WHERE t.id = p_transaction_id
  RETURNING t.* INTO v_after;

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
    'attach_receipt',
    'Receipt attached',
    pg_catalog.to_jsonb(v_before),
    pg_catalog.to_jsonb(v_after),
    v_actor_id
  );

  RETURN pg_catalog.jsonb_build_object(
    'id', v_after.id,
    'version', v_after.version,
    'receipt_storage_path', v_after.receipt_storage_path,
    'updated_at', v_after.updated_at
  );
END;
$$;

REVOKE ALL ON FUNCTION public.attach_transaction_receipt(UUID, TEXT, INT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.attach_transaction_receipt(UUID, TEXT, INT) TO authenticated;

-- ============================================================================
-- 3. public.treasurer_undo_recent_transaction(...)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.treasurer_undo_recent_transaction(
  p_transaction_id UUID,
  p_reason TEXT DEFAULT NULL,
  p_expected_version INT DEFAULT NULL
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
  v_allocs_jsonb JSONB;
  v_due_row RECORD;
  v_net_after BIGINT;
BEGIN
  IF v_actor_id IS NULL OR v_actor_role IS NULL OR v_actor_role NOT IN ('treasurer', 'admin') THEN
    RAISE EXCEPTION 'Forbidden: only treasurers and admins may quick-undo recent transactions'
      USING ERRCODE = '42501';
  END IF;

  -- Lock actor row FOR SHARE and re-verify live committed role
  SELECT u.role
  INTO v_actor_role
  FROM public.users u
  WHERE u.id = v_actor_id
  FOR SHARE;

  IF v_actor_role IS NULL OR v_actor_role NOT IN ('treasurer', 'admin') THEN
    RAISE EXCEPTION 'Forbidden: only treasurers and admins may quick-undo recent transactions'
      USING ERRCODE = '42501';
  END IF;

  IF p_transaction_id IS NULL THEN
    RAISE EXCEPTION 'p_transaction_id is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_expected_version IS NULL OR p_expected_version < 1 THEN
    RAISE EXCEPTION 'p_expected_version must be a positive integer'
      USING ERRCODE = '22023';
  END IF;

  v_reason := COALESCE(
    NULLIF(pg_catalog.btrim(p_reason, E' \t\n\r\f\v'), ''),
    'Treasurer quick undo within 2-minute window'
  );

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
    RAISE EXCEPTION 'Transaction (%) is already soft-deleted', p_transaction_id
      USING ERRCODE = '22023';
  END IF;

  IF v_before.created_by IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'Forbidden: only the transaction creator may perform a quick undo'
      USING ERRCODE = '42501';
  END IF;

  IF (pg_catalog.now() - v_before.created_at) > interval '2 minutes' THEN
    RAISE EXCEPTION 'Quick undo window of 2 minutes has expired for transaction (%); flag the transaction instead',
      p_transaction_id
      USING ERRCODE = '42501';
  END IF;

  IF v_before.version IS DISTINCT FROM p_expected_version THEN
    RAISE EXCEPTION 'Version mismatch for transaction (%): expected %, current %',
      p_transaction_id, p_expected_version, v_before.version
      USING ERRCODE = '40001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.audit_logs al
    WHERE al.entity_type = 'transaction'
      AND al.entity_id = p_transaction_id::text
      AND al.action = 'edit'
  ) THEN
    RAISE EXCEPTION 'Cannot quick-undo transaction (%) because it has already been edited by an Admin',
      p_transaction_id
      USING ERRCODE = '42501';
  END IF;

  -- Snapshot allocations for audit log
  SELECT COALESCE(
    pg_catalog.jsonb_agg(pg_catalog.to_jsonb(ma) ORDER BY ma.billing_month ASC, ma.id ASC),
    '[]'::jsonb
  )
  INTO v_allocs_jsonb
  FROM public.maintenance_allocations ma
  WHERE ma.transaction_id = p_transaction_id;

  -- Lock all affected maintenance_monthly_dues in canonical sorted order & verify bilateral invariant
  FOR v_due_row IN
    SELECT mmd.flat_id, mmd.billing_month, mmd.due_paise
    FROM public.maintenance_monthly_dues mmd
    WHERE (mmd.flat_id, mmd.billing_month) IN (
      SELECT ma.flat_id, ma.billing_month
      FROM public.maintenance_allocations ma
      WHERE ma.transaction_id = p_transaction_id
    )
    ORDER BY mmd.flat_id ASC, mmd.billing_month ASC
    FOR UPDATE
  LOOP
    SELECT COALESCE(pg_catalog.sum(ma.amount_paise), 0)::bigint
    INTO v_net_after
    FROM public.maintenance_allocations ma
    JOIN public.transactions tx ON tx.id = ma.transaction_id
    WHERE ma.flat_id = v_due_row.flat_id
      AND ma.billing_month = v_due_row.billing_month
      AND tx.deleted_at IS NULL
      AND tx.id <> p_transaction_id;

    IF v_net_after < 0 OR v_net_after > v_due_row.due_paise THEN
      RAISE EXCEPTION 'Cannot undo transaction (%): bilateral allocation invariant violated for flat % month % (resulting net active: %, due: %)',
        p_transaction_id, v_due_row.flat_id, v_due_row.billing_month, v_net_after, v_due_row.due_paise
        USING ERRCODE = '23514';
    END IF;
  END LOOP;

  UPDATE public.transactions t
  SET
    deleted_at = pg_catalog.now(),
    deleted_by = v_actor_id,
    delete_reason = v_reason,
    is_flagged = false,
    flag_note = NULL,
    flagged_by = NULL,
    flagged_at = NULL,
    version = t.version + 1,
    updated_at = pg_catalog.now(),
    updated_by = v_actor_id
  WHERE t.id = p_transaction_id
  RETURNING t.* INTO v_after;

  IF v_after.ai_parse_log_id IS NOT NULL THEN
    PERFORM app_internal.recompute_ai_parse_log_status(v_after.ai_parse_log_id);
  END IF;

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
    'treasurer_undo',
    v_reason,
    pg_catalog.to_jsonb(v_before) || pg_catalog.jsonb_build_object('allocations', v_allocs_jsonb),
    pg_catalog.to_jsonb(v_after) || pg_catalog.jsonb_build_object('allocations', v_allocs_jsonb),
    v_actor_id
  );

  RETURN pg_catalog.jsonb_build_object(
    'id', v_after.id,
    'version', v_after.version,
    'deleted_at', v_after.deleted_at,
    'delete_reason', v_after.delete_reason
  );
END;
$$;

REVOKE ALL ON FUNCTION public.treasurer_undo_recent_transaction(UUID, TEXT, INT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.treasurer_undo_recent_transaction(UUID, TEXT, INT) TO authenticated;

-- ============================================================================
-- 4. public.flag_transaction(...)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.flag_transaction(
  p_transaction_id UUID,
  p_flag_note TEXT,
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
  v_flag_note TEXT;
  v_before public.transactions;
  v_after public.transactions;
BEGIN
  IF v_actor_id IS NULL OR v_actor_role IS NULL OR v_actor_role NOT IN ('treasurer', 'admin') THEN
    RAISE EXCEPTION 'Forbidden: only treasurers and admins may flag transactions'
      USING ERRCODE = '42501';
  END IF;

  -- Lock actor row FOR SHARE and re-verify live committed role
  SELECT u.role
  INTO v_actor_role
  FROM public.users u
  WHERE u.id = v_actor_id
  FOR SHARE;

  IF v_actor_role IS NULL OR v_actor_role NOT IN ('treasurer', 'admin') THEN
    RAISE EXCEPTION 'Forbidden: only treasurers and admins may flag transactions'
      USING ERRCODE = '42501';
  END IF;

  IF p_transaction_id IS NULL THEN
    RAISE EXCEPTION 'p_transaction_id is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_expected_version IS NULL OR p_expected_version < 1 THEN
    RAISE EXCEPTION 'p_expected_version must be a positive integer'
      USING ERRCODE = '22023';
  END IF;

  v_flag_note := NULLIF(pg_catalog.btrim(p_flag_note, E' \t\n\r\f\v'), '');
  IF v_flag_note IS NULL THEN
    RAISE EXCEPTION 'A non-empty flag note is required'
      USING ERRCODE = '22023';
  END IF;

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
    RAISE EXCEPTION 'Cannot flag a soft-deleted transaction (%)' , p_transaction_id
      USING ERRCODE = '22023';
  END IF;

  IF v_before.is_flagged THEN
    RAISE EXCEPTION 'Transaction (%) is already flagged', p_transaction_id
      USING ERRCODE = '22023';
  END IF;

  IF v_before.version IS DISTINCT FROM p_expected_version THEN
    RAISE EXCEPTION 'Version mismatch for transaction (%): expected %, current %',
      p_transaction_id, p_expected_version, v_before.version
      USING ERRCODE = '40001';
  END IF;

  UPDATE public.transactions t
  SET
    is_flagged = true,
    flag_note = v_flag_note,
    flagged_by = v_actor_id,
    flagged_at = pg_catalog.now(),
    version = t.version + 1,
    updated_at = pg_catalog.now(),
    updated_by = v_actor_id
  WHERE t.id = p_transaction_id
  RETURNING t.* INTO v_after;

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
    'flag',
    v_flag_note,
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
    'flagged_at', v_after.flagged_at
  );
END;
$$;

REVOKE ALL ON FUNCTION public.flag_transaction(UUID, TEXT, INT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.flag_transaction(UUID, TEXT, INT) TO authenticated;

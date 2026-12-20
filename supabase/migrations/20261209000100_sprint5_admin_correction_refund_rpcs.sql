-- Sprint 5 (DATA-13b): Admin Correction, Soft-Delete, Restore & Maintenance Refund RPCs.
-- Strictly aligned with requirements_spec.md (§3.1, §3.3, §3.4, §5.3–§5.5),
-- packages/shared/src/{constants.ts,schemas.ts,types.ts}, and Sprint 1–4 migrations.

-- ============================================================================
-- 1. public.admin_edit_transaction(...)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.admin_edit_transaction(
  p_transaction_id UUID,
  p_fields JSONB,
  p_allocations JSONB,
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
  v_before_category public.categories;
  v_before_allocs JSONB;
  v_after public.transactions;
  v_after_allocs JSONB;

  v_unknown_key TEXT;
  v_type TEXT;
  v_transfer_direction TEXT;
  v_payment_mode TEXT;
  v_amount_num NUMERIC;
  v_amount_paise BIGINT;
  v_category_id_raw TEXT;
  v_category_id UUID;
  v_category public.categories;
  v_target_category_slug TEXT := NULL;
  v_description TEXT;
  v_raw_date TEXT;
  v_transaction_date DATE;

  v_opening_balance_date DATE;
  v_billing_start_month TEXT;
  v_today_ist DATE;
  v_current_month TEXT;
  v_max_advance_month TEXT;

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
  v_locked_flat_ids UUID[] := '{}';
  v_locked_months TEXT[] := '{}';
  v_locked_dues BIGINT[] := '{}';
  v_new_locked_count INTEGER := 0;
  v_idx INTEGER;
  v_net_active BIGINT;
BEGIN
  -- 1. Live admin role check as first executable guard
  IF v_actor_id IS NULL OR v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Forbidden: only admins may edit transactions'
      USING ERRCODE = '42501';
  END IF;

  -- Lock actor row FOR SHARE and re-verify live committed role (prevents TOCTOU escalation)
  SELECT u.role
  INTO v_actor_role
  FROM public.users u
  WHERE u.id = v_actor_id
  FOR SHARE;

  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Forbidden: only admins may edit transactions'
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
    RAISE EXCEPTION 'A non-empty reason is required to edit a transaction'
      USING ERRCODE = '22023';
  END IF;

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
    'transaction_date'
  )
  LIMIT 1;

  IF v_unknown_key IS NOT NULL THEN
    RAISE EXCEPTION 'Unknown or non-editable field in p_fields: %', v_unknown_key
      USING ERRCODE = '22023';
  END IF;

  v_allocations := COALESCE(p_allocations, '[]'::jsonb);
  IF pg_catalog.jsonb_typeof(v_allocations) <> 'array' THEN
    RAISE EXCEPTION 'p_allocations must be a JSON array or null'
      USING ERRCODE = '22023';
  END IF;
  v_alloc_count := pg_catalog.jsonb_array_length(v_allocations);

  -- 3. Lock target transaction row FOR UPDATE and validate state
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
    RAISE EXCEPTION 'Cannot edit a soft-deleted transaction (%)', p_transaction_id
      USING ERRCODE = '22023';
  END IF;

  IF v_before.version IS DISTINCT FROM p_expected_version THEN
    RAISE EXCEPTION 'Version mismatch for transaction (%): expected %, current %',
      p_transaction_id, p_expected_version, v_before.version
      USING ERRCODE = '40001';
  END IF;

  -- 4. Maintenance refund edit lock (existing row)
  IF v_before.category_id IS NOT NULL THEN
    SELECT c.*
    INTO v_before_category
    FROM public.categories c
    WHERE c.id = v_before.category_id;

    IF FOUND AND v_before_category.slug = 'maintenance_refund' THEN
      RAISE EXCEPTION 'Maintenance refund transactions cannot be edited; soft-delete and create a new refund instead'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  -- 5. Apply JSONB key-presence patch semantics (p_fields ? 'key')
  -- 5a. type
  IF p_fields ? 'type' THEN
    IF pg_catalog.jsonb_typeof(p_fields->'type') <> 'string' THEN
      RAISE EXCEPTION 'type must be credit, debit, or transfer'
        USING ERRCODE = '22023';
    END IF;
    v_type := p_fields->>'type';
    IF v_type NOT IN ('credit', 'debit', 'transfer') THEN
      RAISE EXCEPTION 'Invalid type (%): must be credit, debit, or transfer', v_type
        USING ERRCODE = '22023';
    END IF;
  ELSE
    v_type := v_before.type;
  END IF;

  -- 5b. transfer_direction
  IF p_fields ? 'transfer_direction' THEN
    IF pg_catalog.jsonb_typeof(p_fields->'transfer_direction') = 'null' THEN
      v_transfer_direction := NULL;
    ELSIF pg_catalog.jsonb_typeof(p_fields->'transfer_direction') = 'string' THEN
      v_transfer_direction := p_fields->>'transfer_direction';
    ELSE
      RAISE EXCEPTION 'transfer_direction must be a string or null'
        USING ERRCODE = '22023';
    END IF;
  ELSE
    v_transfer_direction := v_before.transfer_direction;
  END IF;

  -- 5c. payment_mode
  IF p_fields ? 'payment_mode' THEN
    IF pg_catalog.jsonb_typeof(p_fields->'payment_mode') = 'null' THEN
      v_payment_mode := NULL;
    ELSIF pg_catalog.jsonb_typeof(p_fields->'payment_mode') = 'string' THEN
      v_payment_mode := p_fields->>'payment_mode';
    ELSE
      RAISE EXCEPTION 'payment_mode must be a string or null'
        USING ERRCODE = '22023';
    END IF;
  ELSE
    v_payment_mode := v_before.payment_mode;
  END IF;

  -- 5d. amount_paise
  IF p_fields ? 'amount_paise' THEN
    IF pg_catalog.jsonb_typeof(p_fields->'amount_paise') <> 'number' THEN
      RAISE EXCEPTION 'amount_paise must be an integer between 1 and 1000000000'
        USING ERRCODE = '22023';
    END IF;
    v_amount_num := (p_fields->>'amount_paise')::numeric;
    IF v_amount_num <> pg_catalog.trunc(v_amount_num) OR v_amount_num < 1 OR v_amount_num > 1000000000 THEN
      RAISE EXCEPTION 'amount_paise must be an integer between 1 and 1000000000'
        USING ERRCODE = '22023';
    END IF;
    v_amount_paise := v_amount_num::bigint;
  ELSE
    v_amount_paise := v_before.amount_paise;
  END IF;

  -- 5e. category_id
  IF p_fields ? 'category_id' THEN
    IF pg_catalog.jsonb_typeof(p_fields->'category_id') = 'null' THEN
      v_category_id := NULL;
    ELSIF pg_catalog.jsonb_typeof(p_fields->'category_id') = 'string' THEN
      v_category_id_raw := p_fields->>'category_id';
      BEGIN
        v_category_id := v_category_id_raw::uuid;
      EXCEPTION
        WHEN invalid_text_representation THEN
          RAISE EXCEPTION 'category_id (%) is not a valid UUID', v_category_id_raw
            USING ERRCODE = '22023';
      END;
    ELSE
      RAISE EXCEPTION 'category_id must be a UUID string or null'
        USING ERRCODE = '22023';
    END IF;
  ELSE
    v_category_id := v_before.category_id;
  END IF;

  -- 5f. description
  IF p_fields ? 'description' THEN
    IF pg_catalog.jsonb_typeof(p_fields->'description') <> 'string' THEN
      RAISE EXCEPTION 'description must be a non-empty string up to 500 characters'
        USING ERRCODE = '22023';
    END IF;
    v_description := NULLIF(pg_catalog.btrim(p_fields->>'description', E' \t\n\r\f\v'), '');
    IF v_description IS NULL OR pg_catalog.length(v_description) > 500 THEN
      RAISE EXCEPTION 'description must be a non-empty string up to 500 characters'
        USING ERRCODE = '22023';
    END IF;
  ELSE
    v_description := v_before.description;
  END IF;

  -- 5g. transaction_date
  IF p_fields ? 'transaction_date' THEN
    IF pg_catalog.jsonb_typeof(p_fields->'transaction_date') <> 'string' THEN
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
  ELSE
    v_transaction_date := v_before.transaction_date;
  END IF;

  -- 6. Read singleton app_settings FOR SHARE & enforce date bounds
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
  v_max_advance_month := pg_catalog.to_char(
    (pg_catalog.to_date(v_current_month || '-01', 'YYYY-MM-DD') + interval '12 months')::date,
    'YYYY-MM'
  );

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

  -- 7. Enforce transfer vs credit/debit shape, category invariants, refund lock & retired retention
  IF v_type = 'transfer' THEN
    IF v_transfer_direction IS NULL OR v_transfer_direction NOT IN ('cash_to_bank', 'bank_to_cash') THEN
      RAISE EXCEPTION 'transfer_direction must be cash_to_bank or bank_to_cash for transfer transactions'
        USING ERRCODE = '22023';
    END IF;

    IF v_payment_mode IS NOT NULL THEN
      RAISE EXCEPTION 'payment_mode must be null for transfer transactions'
        USING ERRCODE = '22023';
    END IF;

    IF v_category_id IS NOT NULL THEN
      RAISE EXCEPTION 'category_id must be null for transfer transactions'
        USING ERRCODE = '22023';
    END IF;
  ELSE
    IF v_transfer_direction IS NOT NULL THEN
      RAISE EXCEPTION 'transfer_direction must be null for credit/debit transactions'
        USING ERRCODE = '22023';
    END IF;

    IF v_payment_mode IS NULL OR v_payment_mode NOT IN ('cash', 'upi_bank') THEN
      RAISE EXCEPTION 'payment_mode must be cash or upi_bank for credit/debit transactions'
        USING ERRCODE = '22023';
    END IF;

    IF v_category_id IS NULL THEN
      RAISE EXCEPTION 'category_id is required for credit/debit transactions'
        USING ERRCODE = '22023';
    END IF;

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

    -- Maintenance refund edit lock (target category)
    IF v_category.slug = 'maintenance_refund' THEN
      RAISE EXCEPTION 'Cannot assign maintenance_refund via admin_edit_transaction; refunds are corrected via soft-delete + new refund'
        USING ERRCODE = '22023';
    END IF;

    -- Retired category retention: permit unchanged inactive category, reject newly assigned inactive category
    IF v_category_id IS DISTINCT FROM v_before.category_id AND NOT v_category.is_active THEN
      RAISE EXCEPTION 'Category (%) is inactive and cannot be newly assigned to a transaction',
        v_category.slug
        USING ERRCODE = '22023';
    END IF;

    v_target_category_slug := v_category.slug;
  END IF;

  -- 8. Validate & materialize new allocations
  IF v_type = 'credit' AND v_target_category_slug = 'monthly_maintenance' THEN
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

    IF NOT EXISTS (SELECT 1 FROM public.flats f WHERE f.id = v_target_flat_id) THEN
      RAISE EXCEPTION 'Flat (%) does not exist', v_target_flat_id
        USING ERRCODE = 'P0002';
    END IF;

    -- Materialize dues for new allocations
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
  ELSE
    IF v_alloc_count > 0 THEN
      RAISE EXCEPTION 'p_allocations must be null or empty for non-maintenance transactions'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  -- 9. Capture before_allocs and lock deduplicated union of OLD + NEW (flat_id, billing_month) in canonical order
  SELECT COALESCE(
    pg_catalog.jsonb_agg(pg_catalog.to_jsonb(ma) ORDER BY ma.billing_month ASC, ma.id ASC),
    '[]'::jsonb
  )
  INTO v_before_allocs
  FROM public.maintenance_allocations ma
  WHERE ma.transaction_id = p_transaction_id;

  FOR v_due_row IN
    SELECT mmd.flat_id, mmd.billing_month, mmd.due_paise
    FROM public.maintenance_monthly_dues mmd
    WHERE (mmd.flat_id, mmd.billing_month) IN (
      SELECT ma.flat_id, ma.billing_month
      FROM public.maintenance_allocations ma
      WHERE ma.transaction_id = p_transaction_id
      UNION
      SELECT v_target_flat_id, m
      FROM pg_catalog.unnest(v_alloc_months) AS m
      WHERE v_target_flat_id IS NOT NULL
    )
    ORDER BY mmd.flat_id ASC, mmd.billing_month ASC
    FOR UPDATE
  LOOP
    v_locked_flat_ids := pg_catalog.array_append(v_locked_flat_ids, v_due_row.flat_id);
    v_locked_months := pg_catalog.array_append(v_locked_months, v_due_row.billing_month);
    v_locked_dues := pg_catalog.array_append(v_locked_dues, v_due_row.due_paise);

    IF v_target_flat_id IS NOT NULL
       AND v_due_row.flat_id = v_target_flat_id
       AND v_due_row.billing_month = ANY(v_alloc_months) THEN
      v_new_locked_count := v_new_locked_count + 1;
    END IF;
  END LOOP;

  IF v_new_locked_count <> v_alloc_count THEN
    RAISE EXCEPTION 'Failed to lock all required maintenance_monthly_dues rows (expected %, locked %)',
      v_alloc_count, v_new_locked_count
      USING ERRCODE = 'P0002';
  END IF;

  -- 10. Atomically replace maintenance_allocations and update transactions (clearing flag columns)
  DELETE FROM public.maintenance_allocations ma
  WHERE ma.transaction_id = p_transaction_id;

  IF v_alloc_count > 0 THEN
    FOR v_idx IN 1..v_alloc_count LOOP
      INSERT INTO public.maintenance_allocations (
        transaction_id,
        flat_id,
        billing_month,
        amount_paise
      )
      VALUES (
        p_transaction_id,
        v_target_flat_id,
        v_alloc_months[v_idx],
        v_alloc_amounts[v_idx]
      );
    END LOOP;
  END IF;

  UPDATE public.transactions t
  SET
    type = v_type,
    transfer_direction = v_transfer_direction,
    payment_mode = v_payment_mode,
    amount_paise = v_amount_paise,
    category_id = v_category_id,
    description = v_description,
    transaction_date = v_transaction_date,
    is_flagged = false,
    flag_note = NULL,
    flagged_by = NULL,
    flagged_at = NULL,
    version = t.version + 1,
    updated_at = pg_catalog.now(),
    updated_by = v_actor_id
  WHERE t.id = p_transaction_id
  RETURNING t.* INTO v_after;

  -- 11. Explicitly verify bilateral invariant 0 <= net_active_allocated <= due_paise across all locked keys
  IF pg_catalog.array_length(v_locked_flat_ids, 1) IS NOT NULL THEN
    FOR v_idx IN 1..pg_catalog.array_length(v_locked_flat_ids, 1) LOOP
      SELECT COALESCE(pg_catalog.sum(ma.amount_paise), 0)::bigint
      INTO v_net_active
      FROM public.maintenance_allocations ma
      JOIN public.transactions tx ON tx.id = ma.transaction_id
      WHERE ma.flat_id = v_locked_flat_ids[v_idx]
        AND ma.billing_month = v_locked_months[v_idx]
        AND tx.deleted_at IS NULL;

      IF v_net_active < 0 OR v_net_active > v_locked_dues[v_idx] THEN
        RAISE EXCEPTION 'Bilateral allocation invariant violated for flat % month %: net active allocated (%) outside [0, %]',
          v_locked_flat_ids[v_idx], v_locked_months[v_idx], v_net_active, v_locked_dues[v_idx]
          USING ERRCODE = '23514';
      END IF;
    END LOOP;
  END IF;

  -- 12. Capture after_allocs, write immutable audit_logs entry, and return
  SELECT COALESCE(
    pg_catalog.jsonb_agg(pg_catalog.to_jsonb(ma) ORDER BY ma.billing_month ASC, ma.id ASC),
    '[]'::jsonb
  )
  INTO v_after_allocs
  FROM public.maintenance_allocations ma
  WHERE ma.transaction_id = p_transaction_id;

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
    'edit',
    v_reason,
    pg_catalog.to_jsonb(v_before) || pg_catalog.jsonb_build_object('allocations', v_before_allocs),
    pg_catalog.to_jsonb(v_after) || pg_catalog.jsonb_build_object('allocations', v_after_allocs),
    v_actor_id
  );

  RETURN pg_catalog.jsonb_build_object(
    'transaction', pg_catalog.to_jsonb(v_after),
    'allocations', v_after_allocs
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_edit_transaction(UUID, JSONB, JSONB, TEXT, INT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_edit_transaction(UUID, JSONB, JSONB, TEXT, INT) TO authenticated;

-- ============================================================================
-- 2. public.admin_soft_delete_transaction(...)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.admin_soft_delete_transaction(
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
  v_allocs JSONB;

  v_due_row RECORD;
  v_locked_flat_ids UUID[] := '{}';
  v_locked_months TEXT[] := '{}';
  v_locked_dues BIGINT[] := '{}';
  v_idx INTEGER;
  v_net_active BIGINT;
BEGIN
  -- 1. Live admin role check as first executable guard
  IF v_actor_id IS NULL OR v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Forbidden: only admins may soft-delete transactions'
      USING ERRCODE = '42501';
  END IF;

  -- Lock actor row FOR SHARE and re-verify live committed role (prevents TOCTOU escalation)
  SELECT u.role
  INTO v_actor_role
  FROM public.users u
  WHERE u.id = v_actor_id
  FOR SHARE;

  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Forbidden: only admins may soft-delete transactions'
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
    RAISE EXCEPTION 'A non-empty reason is required to soft-delete a transaction'
      USING ERRCODE = '22023';
  END IF;

  -- 3. Lock target transaction row FOR UPDATE and validate state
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

  IF v_before.version IS DISTINCT FROM p_expected_version THEN
    RAISE EXCEPTION 'Version mismatch for transaction (%): expected %, current %',
      p_transaction_id, p_expected_version, v_before.version
      USING ERRCODE = '40001';
  END IF;

  -- 4. Snapshot allocations and lock linked maintenance_monthly_dues in canonical order
  SELECT COALESCE(
    pg_catalog.jsonb_agg(pg_catalog.to_jsonb(ma) ORDER BY ma.billing_month ASC, ma.id ASC),
    '[]'::jsonb
  )
  INTO v_allocs
  FROM public.maintenance_allocations ma
  WHERE ma.transaction_id = p_transaction_id;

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
    v_locked_flat_ids := pg_catalog.array_append(v_locked_flat_ids, v_due_row.flat_id);
    v_locked_months := pg_catalog.array_append(v_locked_months, v_due_row.billing_month);
    v_locked_dues := pg_catalog.array_append(v_locked_dues, v_due_row.due_paise);
  END LOOP;

  -- 5. Soft-delete transaction, clear flag columns, increment version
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

  -- 6. Explicitly verify bilateral invariant 0 <= net_active_allocated <= due_paise
  IF pg_catalog.array_length(v_locked_flat_ids, 1) IS NOT NULL THEN
    FOR v_idx IN 1..pg_catalog.array_length(v_locked_flat_ids, 1) LOOP
      SELECT COALESCE(pg_catalog.sum(ma.amount_paise), 0)::bigint
      INTO v_net_active
      FROM public.maintenance_allocations ma
      JOIN public.transactions tx ON tx.id = ma.transaction_id
      WHERE ma.flat_id = v_locked_flat_ids[v_idx]
        AND ma.billing_month = v_locked_months[v_idx]
        AND tx.deleted_at IS NULL;

      IF v_net_active < 0 OR v_net_active > v_locked_dues[v_idx] THEN
        RAISE EXCEPTION 'Cannot soft-delete transaction (%): bilateral allocation invariant violated for flat % month % (resulting net active: %, due: %)',
          p_transaction_id, v_locked_flat_ids[v_idx], v_locked_months[v_idx], v_net_active, v_locked_dues[v_idx]
          USING ERRCODE = '23514';
      END IF;
    END LOOP;
  END IF;

  IF v_after.ai_parse_log_id IS NOT NULL THEN
    PERFORM app_internal.recompute_ai_parse_log_status(v_after.ai_parse_log_id);
  END IF;

  -- 7. Write immutable audit_logs entry with nested allocations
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
    'soft_delete',
    v_reason,
    pg_catalog.to_jsonb(v_before) || pg_catalog.jsonb_build_object('allocations', v_allocs),
    pg_catalog.to_jsonb(v_after) || pg_catalog.jsonb_build_object('allocations', v_allocs),
    v_actor_id
  );

  RETURN pg_catalog.jsonb_build_object(
    'transaction', pg_catalog.to_jsonb(v_after),
    'allocations', v_allocs
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_soft_delete_transaction(UUID, TEXT, INT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_soft_delete_transaction(UUID, TEXT, INT) TO authenticated;

-- ============================================================================
-- 3. public.admin_restore_transaction(...)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.admin_restore_transaction(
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
  v_allocs JSONB;

  v_opening_balance_date DATE;
  v_billing_start_month TEXT;
  v_today_ist DATE;

  v_due_row RECORD;
  v_locked_flat_ids UUID[] := '{}';
  v_locked_months TEXT[] := '{}';
  v_locked_dues BIGINT[] := '{}';
  v_idx INTEGER;
  v_net_active BIGINT;
BEGIN
  -- 1. Live admin role check as first executable guard
  IF v_actor_id IS NULL OR v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Forbidden: only admins may restore transactions'
      USING ERRCODE = '42501';
  END IF;

  -- Lock actor row FOR SHARE and re-verify live committed role (prevents TOCTOU escalation)
  SELECT u.role
  INTO v_actor_role
  FROM public.users u
  WHERE u.id = v_actor_id
  FOR SHARE;

  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Forbidden: only admins may restore transactions'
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
    RAISE EXCEPTION 'A non-empty reason is required to restore a transaction'
      USING ERRCODE = '22023';
  END IF;

  -- 3. Lock target transaction row FOR UPDATE and validate deleted state & version
  SELECT t.*
  INTO v_before
  FROM public.transactions t
  WHERE t.id = p_transaction_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Transaction (%) does not exist', p_transaction_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_before.deleted_at IS NULL THEN
    RAISE EXCEPTION 'Transaction (%) is not soft-deleted and cannot be restored', p_transaction_id
      USING ERRCODE = '22023';
  END IF;

  IF v_before.version IS DISTINCT FROM p_expected_version THEN
    RAISE EXCEPTION 'Version mismatch for transaction (%): expected %, current %',
      p_transaction_id, p_expected_version, v_before.version
      USING ERRCODE = '40001';
  END IF;

  -- 4. Re-verify date & billing_start_month bounds against live app_settings
  --    (Retired categories with is_active = false are explicitly permitted on restore.)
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

  IF v_before.transaction_date < v_opening_balance_date THEN
    RAISE EXCEPTION 'Cannot restore transaction (%): transaction_date (%) precedes opening_balance_date (%)',
      p_transaction_id, v_before.transaction_date, v_opening_balance_date
      USING ERRCODE = '22023';
  END IF;

  IF v_before.transaction_date > v_today_ist THEN
    RAISE EXCEPTION 'Cannot restore transaction (%): transaction_date (%) is in the future (today_ist is %)',
      p_transaction_id, v_before.transaction_date, v_today_ist
      USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.maintenance_allocations ma
    WHERE ma.transaction_id = p_transaction_id
      AND ma.billing_month < v_billing_start_month
  ) THEN
    RAISE EXCEPTION 'Cannot restore transaction (%): one or more allocations precede billing_start_month (%)',
      p_transaction_id, v_billing_start_month
      USING ERRCODE = '22023';
  END IF;

  -- 5. Snapshot allocations and lock linked maintenance_monthly_dues in canonical order
  SELECT COALESCE(
    pg_catalog.jsonb_agg(pg_catalog.to_jsonb(ma) ORDER BY ma.billing_month ASC, ma.id ASC),
    '[]'::jsonb
  )
  INTO v_allocs
  FROM public.maintenance_allocations ma
  WHERE ma.transaction_id = p_transaction_id;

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
    v_locked_flat_ids := pg_catalog.array_append(v_locked_flat_ids, v_due_row.flat_id);
    v_locked_months := pg_catalog.array_append(v_locked_months, v_due_row.billing_month);
    v_locked_dues := pg_catalog.array_append(v_locked_dues, v_due_row.due_paise);
  END LOOP;

  -- 6. Restore transaction, clear deletion and flag columns, increment version
  UPDATE public.transactions t
  SET
    deleted_at = NULL,
    deleted_by = NULL,
    delete_reason = NULL,
    is_flagged = false,
    flag_note = NULL,
    flagged_by = NULL,
    flagged_at = NULL,
    version = t.version + 1,
    updated_at = pg_catalog.now(),
    updated_by = v_actor_id
  WHERE t.id = p_transaction_id
  RETURNING t.* INTO v_after;

  -- 7. Explicitly verify bilateral invariant 0 <= net_active_allocated <= due_paise
  IF pg_catalog.array_length(v_locked_flat_ids, 1) IS NOT NULL THEN
    FOR v_idx IN 1..pg_catalog.array_length(v_locked_flat_ids, 1) LOOP
      SELECT COALESCE(pg_catalog.sum(ma.amount_paise), 0)::bigint
      INTO v_net_active
      FROM public.maintenance_allocations ma
      JOIN public.transactions tx ON tx.id = ma.transaction_id
      WHERE ma.flat_id = v_locked_flat_ids[v_idx]
        AND ma.billing_month = v_locked_months[v_idx]
        AND tx.deleted_at IS NULL;

      IF v_net_active < 0 OR v_net_active > v_locked_dues[v_idx] THEN
        RAISE EXCEPTION 'Cannot restore transaction (%): bilateral allocation invariant violated for flat % month % (resulting net active: %, due: %)',
          p_transaction_id, v_locked_flat_ids[v_idx], v_locked_months[v_idx], v_net_active, v_locked_dues[v_idx]
          USING ERRCODE = '23514';
      END IF;
    END LOOP;
  END IF;

  IF v_after.ai_parse_log_id IS NOT NULL THEN
    PERFORM app_internal.recompute_ai_parse_log_status(v_after.ai_parse_log_id);
  END IF;

  -- 8. Write immutable audit_logs entry with nested allocations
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
    'restore',
    v_reason,
    pg_catalog.to_jsonb(v_before) || pg_catalog.jsonb_build_object('allocations', v_allocs),
    pg_catalog.to_jsonb(v_after) || pg_catalog.jsonb_build_object('allocations', v_allocs),
    v_actor_id
  );

  RETURN pg_catalog.jsonb_build_object(
    'transaction', pg_catalog.to_jsonb(v_after),
    'allocations', v_allocs
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_restore_transaction(UUID, TEXT, INT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_restore_transaction(UUID, TEXT, INT) TO authenticated;

-- ============================================================================
-- 4. public.admin_create_maintenance_refund(...)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.admin_create_maintenance_refund(
  p_client_request_id UUID,
  p_flat_id UUID,
  p_payment_mode TEXT,
  p_transaction_date DATE,
  p_description TEXT,
  p_reversing_allocations JSONB,
  p_reason TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor_id UUID := auth.uid();
  v_actor_role TEXT := public.current_user_role();

  v_existing public.transactions;
  v_existing_allocs JSONB;

  v_description TEXT;
  v_reason TEXT;
  v_refund_category_id UUID;

  v_opening_balance_date DATE;
  v_billing_start_month TEXT;
  v_today_ist DATE;
  v_current_month TEXT;
  v_max_advance_month TEXT;

  v_alloc_count INTEGER := 0;
  v_alloc_elem JSONB;
  v_alloc_unknown_key TEXT;
  v_alloc_month TEXT;
  v_alloc_amount_num NUMERIC;
  v_alloc_amount BIGINT;
  v_alloc_months TEXT[] := '{}';
  v_alloc_amounts BIGINT[] := '{}';
  v_total_refund_paise BIGINT := 0;

  v_due_row RECORD;
  v_locked_flat_ids UUID[] := '{}';
  v_locked_months TEXT[] := '{}';
  v_locked_dues BIGINT[] := '{}';
  v_locked_count INTEGER := 0;
  v_idx INTEGER;
  v_net_active BIGINT;

  v_tx public.transactions;
  v_allocs JSONB;
BEGIN
  -- 1. Live admin role check as first executable guard
  IF v_actor_id IS NULL OR v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Forbidden: only admins may create maintenance refunds'
      USING ERRCODE = '42501';
  END IF;

  -- Lock actor row FOR SHARE and re-verify live committed role (prevents TOCTOU escalation)
  SELECT u.role
  INTO v_actor_role
  FROM public.users u
  WHERE u.id = v_actor_id
  FOR SHARE;

  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Forbidden: only admins may create maintenance refunds'
      USING ERRCODE = '42501';
  END IF;

  -- 2. Require p_client_request_id
  IF p_client_request_id IS NULL THEN
    RAISE EXCEPTION 'p_client_request_id is required'
      USING ERRCODE = '22023';
  END IF;

  -- 3. Idempotency-FIRST check BEFORE date/due/reason/allocation validations
  SELECT t.*
  INTO v_existing
  FROM public.transactions t
  WHERE t.created_by = v_actor_id
    AND t.client_request_id = p_client_request_id;

  IF FOUND THEN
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
      'transaction', pg_catalog.to_jsonb(v_existing),
      'allocations', v_existing_allocs
    );
  END IF;

  -- 4. Validate scalar inputs
  IF p_flat_id IS NULL THEN
    RAISE EXCEPTION 'p_flat_id is required'
      USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.flats f WHERE f.id = p_flat_id) THEN
    RAISE EXCEPTION 'Flat (%) does not exist', p_flat_id
      USING ERRCODE = 'P0002';
  END IF;

  IF p_payment_mode IS NULL OR p_payment_mode NOT IN ('cash', 'upi_bank') THEN
    RAISE EXCEPTION 'payment_mode must be cash or upi_bank'
      USING ERRCODE = '22023';
  END IF;

  IF p_transaction_date IS NULL THEN
    RAISE EXCEPTION 'p_transaction_date is required'
      USING ERRCODE = '22023';
  END IF;

  v_description := NULLIF(pg_catalog.btrim(p_description, E' \t\n\r\f\v'), '');
  IF v_description IS NULL OR pg_catalog.length(v_description) > 500 THEN
    RAISE EXCEPTION 'description must be a non-empty string up to 500 characters'
      USING ERRCODE = '22023';
  END IF;

  v_reason := NULLIF(pg_catalog.btrim(p_reason, E' \t\n\r\f\v'), '');
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'A non-empty reason is required to create a maintenance refund'
      USING ERRCODE = '22023';
  END IF;

  -- Read singleton app_settings FOR SHARE & enforce date bounds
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
  v_max_advance_month := pg_catalog.to_char(
    (pg_catalog.to_date(v_current_month || '-01', 'YYYY-MM-DD') + interval '12 months')::date,
    'YYYY-MM'
  );

  IF p_transaction_date < v_opening_balance_date THEN
    RAISE EXCEPTION 'transaction_date (%) precedes opening_balance_date (%)',
      p_transaction_date, v_opening_balance_date
      USING ERRCODE = '22023';
  END IF;

  IF p_transaction_date > v_today_ist THEN
    RAISE EXCEPTION 'transaction_date (%) cannot be in the future (today_ist is %)',
      p_transaction_date, v_today_ist
      USING ERRCODE = '22023';
  END IF;

  SELECT c.id
  INTO v_refund_category_id
  FROM public.categories c
  WHERE c.slug = 'maintenance_refund'
    AND c.kind = 'debit';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'System category maintenance_refund does not exist'
      USING ERRCODE = 'P0002';
  END IF;

  -- 5. Validate p_reversing_allocations
  IF p_reversing_allocations IS NULL OR pg_catalog.jsonb_typeof(p_reversing_allocations) <> 'array' THEN
    RAISE EXCEPTION 'p_reversing_allocations must be a non-empty JSON array'
      USING ERRCODE = '22023';
  END IF;

  v_alloc_count := pg_catalog.jsonb_array_length(p_reversing_allocations);
  IF v_alloc_count < 1 THEN
    RAISE EXCEPTION 'p_reversing_allocations must contain at least one allocation'
      USING ERRCODE = '22023';
  END IF;

  FOR v_alloc_elem IN
    SELECT elem
    FROM pg_catalog.jsonb_array_elements(p_reversing_allocations) AS elem
  LOOP
    IF pg_catalog.jsonb_typeof(v_alloc_elem) <> 'object' THEN
      RAISE EXCEPTION 'Each reversing allocation entry must be a JSON object'
        USING ERRCODE = '22023';
    END IF;

    SELECT k
    INTO v_alloc_unknown_key
    FROM pg_catalog.jsonb_object_keys(v_alloc_elem) AS k
    WHERE k NOT IN ('billing_month', 'amount_paise')
    LIMIT 1;

    IF v_alloc_unknown_key IS NOT NULL THEN
      RAISE EXCEPTION 'Unknown reversing allocation key: %', v_alloc_unknown_key
        USING ERRCODE = '22023';
    END IF;

    IF NOT (v_alloc_elem ? 'billing_month') OR pg_catalog.jsonb_typeof(v_alloc_elem->'billing_month') <> 'string' THEN
      RAISE EXCEPTION 'Reversing allocation billing_month must be a YYYY-MM string'
        USING ERRCODE = '22023';
    END IF;
    v_alloc_month := pg_catalog.btrim(v_alloc_elem->>'billing_month', E' \t\n\r\f\v');
    IF v_alloc_month !~ '^\d{4}-(0[1-9]|1[0-2])$' THEN
      RAISE EXCEPTION 'Reversing allocation billing_month (%) must match YYYY-MM', v_alloc_month
        USING ERRCODE = '22023';
    END IF;

    IF v_alloc_month < v_billing_start_month THEN
      RAISE EXCEPTION 'Reversing allocation billing_month (%) precedes billing_start_month (%)',
        v_alloc_month, v_billing_start_month
        USING ERRCODE = '22023';
    END IF;

    IF v_alloc_month > v_max_advance_month THEN
      RAISE EXCEPTION 'Reversing allocation billing_month (%) exceeds max advance horizon (%)',
        v_alloc_month, v_max_advance_month
        USING ERRCODE = '22023';
    END IF;

    IF v_alloc_month = ANY(v_alloc_months) THEN
      RAISE EXCEPTION 'Duplicate reversing allocation billing_month (%) within one refund', v_alloc_month
        USING ERRCODE = '22023';
    END IF;

    IF NOT (v_alloc_elem ? 'amount_paise') OR pg_catalog.jsonb_typeof(v_alloc_elem->'amount_paise') <> 'number' THEN
      RAISE EXCEPTION 'Reversing allocation amount_paise must be a strictly negative integer'
        USING ERRCODE = '22023';
    END IF;
    v_alloc_amount_num := (v_alloc_elem->>'amount_paise')::numeric;
    IF v_alloc_amount_num <> pg_catalog.trunc(v_alloc_amount_num)
       OR v_alloc_amount_num >= 0
       OR (-v_alloc_amount_num) > 1000000000 THEN
      RAISE EXCEPTION 'Reversing allocation amount_paise must be a strictly negative integer within [-1000000000, -1]'
        USING ERRCODE = '22023';
    END IF;
    v_alloc_amount := v_alloc_amount_num::bigint;

    v_alloc_months := pg_catalog.array_append(v_alloc_months, v_alloc_month);
    v_alloc_amounts := pg_catalog.array_append(v_alloc_amounts, v_alloc_amount);
    v_total_refund_paise := v_total_refund_paise + (-v_alloc_amount);
  END LOOP;

  IF v_total_refund_paise < 1 OR v_total_refund_paise > 1000000000 THEN
    RAISE EXCEPTION 'Total refund amount (%) must be between 1 and 1000000000 paise', v_total_refund_paise
      USING ERRCODE = '22023';
  END IF;

  -- 6. Lock target (p_flat_id, billing_month) rows in maintenance_monthly_dues in canonical sorted order
  FOR v_due_row IN
    SELECT mmd.flat_id, mmd.billing_month, mmd.due_paise
    FROM public.maintenance_monthly_dues mmd
    WHERE mmd.flat_id = p_flat_id
      AND mmd.billing_month = ANY(v_alloc_months)
    ORDER BY mmd.flat_id ASC, mmd.billing_month ASC
    FOR UPDATE
  LOOP
    v_locked_count := v_locked_count + 1;
    v_locked_flat_ids := pg_catalog.array_append(v_locked_flat_ids, v_due_row.flat_id);
    v_locked_months := pg_catalog.array_append(v_locked_months, v_due_row.billing_month);
    v_locked_dues := pg_catalog.array_append(v_locked_dues, v_due_row.due_paise);
  END LOOP;

  IF v_locked_count <> v_alloc_count THEN
    RAISE EXCEPTION 'One or more target billing months do not exist in maintenance_monthly_dues for flat %',
      p_flat_id
      USING ERRCODE = 'P0002';
  END IF;

  -- 7. Insert maintenance_refund debit transaction and negative allocations
  INSERT INTO public.transactions (
    client_request_id,
    type,
    transfer_direction,
    payment_mode,
    amount_paise,
    category_id,
    description,
    transaction_date,
    created_by,
    updated_by
  )
  VALUES (
    p_client_request_id,
    'debit',
    NULL,
    p_payment_mode,
    v_total_refund_paise,
    v_refund_category_id,
    v_description,
    p_transaction_date,
    v_actor_id,
    v_actor_id
  )
  RETURNING * INTO v_tx;

  FOR v_idx IN 1..v_alloc_count LOOP
    INSERT INTO public.maintenance_allocations (
      transaction_id,
      flat_id,
      billing_month,
      amount_paise
    )
    VALUES (
      v_tx.id,
      p_flat_id,
      v_alloc_months[v_idx],
      v_alloc_amounts[v_idx]
    );
  END LOOP;

  -- 8. Explicitly verify bilateral invariant 0 <= net_active_allocated <= due_paise for all locked keys
  FOR v_idx IN 1..v_locked_count LOOP
    SELECT COALESCE(pg_catalog.sum(ma.amount_paise), 0)::bigint
    INTO v_net_active
    FROM public.maintenance_allocations ma
    JOIN public.transactions tx ON tx.id = ma.transaction_id
    WHERE ma.flat_id = v_locked_flat_ids[v_idx]
      AND ma.billing_month = v_locked_months[v_idx]
      AND tx.deleted_at IS NULL;

    IF v_net_active < 0 OR v_net_active > v_locked_dues[v_idx] THEN
      RAISE EXCEPTION 'Refund exceeds net paid amount for flat % month % (resulting net active: %, due: %)',
        v_locked_flat_ids[v_idx], v_locked_months[v_idx], v_net_active, v_locked_dues[v_idx]
        USING ERRCODE = '23514';
    END IF;
  END LOOP;

  -- 9. Capture allocations, write immutable audit_logs entry, and return
  SELECT COALESCE(
    pg_catalog.jsonb_agg(pg_catalog.to_jsonb(ma) ORDER BY ma.billing_month ASC, ma.id ASC),
    '[]'::jsonb
  )
  INTO v_allocs
  FROM public.maintenance_allocations ma
  WHERE ma.transaction_id = v_tx.id;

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
    v_tx.id::text,
    'maintenance_refund',
    v_reason,
    NULL,
    pg_catalog.to_jsonb(v_tx) || pg_catalog.jsonb_build_object('allocations', v_allocs),
    v_actor_id
  );

  RETURN pg_catalog.jsonb_build_object(
    'id', v_tx.id,
    'version', v_tx.version,
    'is_duplicate', false,
    'is_deleted', false,
    'transaction', pg_catalog.to_jsonb(v_tx),
    'allocations', v_allocs
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_create_maintenance_refund(UUID, UUID, TEXT, DATE, TEXT, JSONB, TEXT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_create_maintenance_refund(UUID, UUID, TEXT, DATE, TEXT, JSONB, TEXT) TO authenticated;

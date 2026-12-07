-- Sprint 3 (DATA-12): Admin Settings, Flat & Monthly Due Governance SECURITY DEFINER RPCs.
-- Strictly aligned with requirements_spec.md (§3.1.5, §3.3.1, §5.3–5.5),
-- packages/shared/src/{constants.ts,schemas.ts,types.ts}, and Sprint 1/2 migrations.

-- ============================================================================
-- 1. public.admin_update_settings(p_settings_patch, p_apply_to_current_month, p_reason)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.admin_update_settings(
  p_settings_patch JSONB,
  p_apply_to_current_month BOOLEAN,
  p_reason TEXT
)
RETURNS public.app_settings
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor_id UUID := auth.uid();
  v_actor_role TEXT := public.current_user_role();
  v_reason TEXT;
  v_unknown_key TEXT;
  v_num NUMERIC;
  v_raw_date TEXT;
  v_parsed_date DATE;
  v_raw_month TEXT;
  v_today_ist DATE;
  v_current_month TEXT;
  v_current_month_date DATE;
  v_previous_month TEXT;
  v_next_month TEXT;
  v_cutoff_month TEXT;
  v_effective_start_month TEXT;

  v_before public.app_settings;
  v_after public.app_settings;

  v_opening_cash_paise BIGINT;
  v_opening_bank_paise BIGINT;
  v_opening_balance_date DATE;
  v_default_monthly_fee_paise BIGINT;
  v_billing_start_month TEXT;
  v_high_amount_warning_paise BIGINT;

  v_min_active_tx_date DATE;
  v_min_active_alloc_month TEXT;
  v_min_manual_due_month TEXT;
  v_default_fee_changed BOOLEAN := false;

  v_due_row RECORD;
  v_new_due_paise BIGINT;
  v_net_active_allocated BIGINT;
BEGIN
  IF v_actor_id IS NULL OR v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Forbidden: only admins may update settings'
      USING ERRCODE = '42501';
  END IF;

  v_reason := NULLIF(pg_catalog.btrim(p_reason, E' \t\n\r\f\v'), '');
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'A non-empty reason is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_apply_to_current_month IS NULL THEN
    RAISE EXCEPTION 'p_apply_to_current_month must be a boolean'
      USING ERRCODE = '22023';
  END IF;

  IF p_settings_patch IS NULL OR pg_catalog.jsonb_typeof(p_settings_patch) <> 'object' THEN
    RAISE EXCEPTION 'p_settings_patch must be a JSON object'
      USING ERRCODE = '22023';
  END IF;

  SELECT k
  INTO v_unknown_key
  FROM pg_catalog.jsonb_object_keys(p_settings_patch) AS k
  WHERE k NOT IN (
    'opening_cash_paise',
    'opening_bank_paise',
    'opening_balance_date',
    'default_monthly_fee_paise',
    'billing_start_month',
    'high_amount_warning_paise'
  )
  LIMIT 1;

  IF v_unknown_key IS NOT NULL THEN
    RAISE EXCEPTION 'Unknown or disallowed settings patch key: %', v_unknown_key
      USING ERRCODE = '22023';
  END IF;

  -- Lock actor row FOR SHARE and re-verify live committed role (prevents TOCTOU escalation)
  SELECT u.role
  INTO v_actor_role
  FROM public.users u
  WHERE u.id = v_actor_id
  FOR SHARE;

  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Admin role required'
      USING ERRCODE = '42501';
  END IF;

  -- Lock singleton app_settings row FOR UPDATE
  SELECT s.*
  INTO v_before
  FROM public.app_settings s
  WHERE s.id = 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'app_settings singleton row (id = 1) does not exist'
      USING ERRCODE = 'P0002';
  END IF;

  v_today_ist := public.today_ist();
  v_current_month := public.current_ist_month();
  v_current_month_date := pg_catalog.to_date(v_current_month || '-01', 'YYYY-MM-DD');
  v_previous_month := pg_catalog.to_char((v_current_month_date - interval '1 month')::date, 'YYYY-MM');
  v_next_month := pg_catalog.to_char((v_current_month_date + interval '1 month')::date, 'YYYY-MM');

  -- Parse & validate each key present in p_settings_patch
  IF p_settings_patch ? 'opening_cash_paise' THEN
    IF pg_catalog.jsonb_typeof(p_settings_patch->'opening_cash_paise') <> 'number' THEN
      RAISE EXCEPTION 'opening_cash_paise must be an integer between 0 and 1000000000'
        USING ERRCODE = '22023';
    END IF;
    v_num := (p_settings_patch->>'opening_cash_paise')::numeric;
    IF v_num <> pg_catalog.trunc(v_num) OR v_num < 0 OR v_num > 1000000000 THEN
      RAISE EXCEPTION 'opening_cash_paise must be an integer between 0 and 1000000000'
        USING ERRCODE = '22023';
    END IF;
    v_opening_cash_paise := v_num::bigint;
  ELSE
    v_opening_cash_paise := v_before.opening_cash_paise;
  END IF;

  IF p_settings_patch ? 'opening_bank_paise' THEN
    IF pg_catalog.jsonb_typeof(p_settings_patch->'opening_bank_paise') <> 'number' THEN
      RAISE EXCEPTION 'opening_bank_paise must be an integer between 0 and 1000000000'
        USING ERRCODE = '22023';
    END IF;
    v_num := (p_settings_patch->>'opening_bank_paise')::numeric;
    IF v_num <> pg_catalog.trunc(v_num) OR v_num < 0 OR v_num > 1000000000 THEN
      RAISE EXCEPTION 'opening_bank_paise must be an integer between 0 and 1000000000'
        USING ERRCODE = '22023';
    END IF;
    v_opening_bank_paise := v_num::bigint;
  ELSE
    v_opening_bank_paise := v_before.opening_bank_paise;
  END IF;

  IF p_settings_patch ? 'opening_balance_date' THEN
    IF pg_catalog.jsonb_typeof(p_settings_patch->'opening_balance_date') <> 'string' THEN
      RAISE EXCEPTION 'opening_balance_date must be a valid YYYY-MM-DD date string'
        USING ERRCODE = '22023';
    END IF;
    v_raw_date := pg_catalog.btrim(p_settings_patch->>'opening_balance_date', E' \t\n\r\f\v');
    IF v_raw_date !~ '^\d{4}-\d{2}-\d{2}$' THEN
      RAISE EXCEPTION 'opening_balance_date (%) must be a valid YYYY-MM-DD date', v_raw_date
        USING ERRCODE = '22023';
    END IF;
    BEGIN
      v_parsed_date := v_raw_date::date;
    EXCEPTION
      WHEN invalid_datetime_format OR datetime_field_overflow THEN
        RAISE EXCEPTION 'opening_balance_date (%) is not a valid calendar date', v_raw_date
          USING ERRCODE = '22023';
    END;
    IF v_parsed_date > v_today_ist THEN
      RAISE EXCEPTION 'opening_balance_date (%) cannot be in the future (today_ist is %)',
        v_parsed_date, v_today_ist
        USING ERRCODE = '23514';
    END IF;
    v_opening_balance_date := v_parsed_date;
  ELSE
    v_opening_balance_date := v_before.opening_balance_date;
  END IF;

  IF p_settings_patch ? 'default_monthly_fee_paise' THEN
    IF pg_catalog.jsonb_typeof(p_settings_patch->'default_monthly_fee_paise') <> 'number' THEN
      RAISE EXCEPTION 'default_monthly_fee_paise must be an integer between 0 and 1000000000'
        USING ERRCODE = '22023';
    END IF;
    v_num := (p_settings_patch->>'default_monthly_fee_paise')::numeric;
    IF v_num <> pg_catalog.trunc(v_num) OR v_num < 0 OR v_num > 1000000000 THEN
      RAISE EXCEPTION 'default_monthly_fee_paise must be an integer between 0 and 1000000000'
        USING ERRCODE = '22023';
    END IF;
    v_default_monthly_fee_paise := v_num::bigint;
  ELSE
    v_default_monthly_fee_paise := v_before.default_monthly_fee_paise;
  END IF;

  IF p_settings_patch ? 'billing_start_month' THEN
    IF pg_catalog.jsonb_typeof(p_settings_patch->'billing_start_month') <> 'string' THEN
      RAISE EXCEPTION 'billing_start_month must be a valid YYYY-MM string'
        USING ERRCODE = '22023';
    END IF;
    v_raw_month := pg_catalog.btrim(p_settings_patch->>'billing_start_month', E' \t\n\r\f\v');
    IF v_raw_month !~ '^\d{4}-(0[1-9]|1[0-2])$' THEN
      RAISE EXCEPTION 'billing_start_month (%) must match YYYY-MM', v_raw_month
        USING ERRCODE = '22023';
    END IF;
    v_billing_start_month := v_raw_month;
  ELSE
    v_billing_start_month := v_before.billing_start_month;
  END IF;

  IF p_settings_patch ? 'high_amount_warning_paise' THEN
    IF pg_catalog.jsonb_typeof(p_settings_patch->'high_amount_warning_paise') <> 'number' THEN
      RAISE EXCEPTION 'high_amount_warning_paise must be an integer between 0 and 1000000000'
        USING ERRCODE = '22023';
    END IF;
    v_num := (p_settings_patch->>'high_amount_warning_paise')::numeric;
    IF v_num <> pg_catalog.trunc(v_num) OR v_num < 0 OR v_num > 1000000000 THEN
      RAISE EXCEPTION 'high_amount_warning_paise must be an integer between 0 and 1000000000'
        USING ERRCODE = '22023';
    END IF;
    v_high_amount_warning_paise := v_num::bigint;
  ELSE
    v_high_amount_warning_paise := v_before.high_amount_warning_paise;
  END IF;

  -- Forward-move guard: opening_balance_date cannot move past earliest active transaction_date
  IF p_settings_patch ? 'opening_balance_date' THEN
    SELECT pg_catalog.min(t.transaction_date)
    INTO v_min_active_tx_date
    FROM public.transactions t
    WHERE t.deleted_at IS NULL;

    IF v_min_active_tx_date IS NOT NULL AND v_opening_balance_date > v_min_active_tx_date THEN
      RAISE EXCEPTION 'Cannot move opening_balance_date (%) past earliest active transaction date (%)',
        v_opening_balance_date, v_min_active_tx_date
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  -- Forward-move guards: billing_start_month cannot move past earliest active allocation or manual override
  IF p_settings_patch ? 'billing_start_month' THEN
    SELECT pg_catalog.min(ma.billing_month)
    INTO v_min_active_alloc_month
    FROM public.maintenance_allocations ma
    JOIN public.transactions t ON t.id = ma.transaction_id
    WHERE t.deleted_at IS NULL;

    IF v_min_active_alloc_month IS NOT NULL AND v_billing_start_month > v_min_active_alloc_month THEN
      RAISE EXCEPTION 'Cannot move billing_start_month (%) past earliest active maintenance allocation month (%)',
        v_billing_start_month, v_min_active_alloc_month
        USING ERRCODE = 'P0001';
    END IF;

    SELECT pg_catalog.min(mmd.billing_month)
    INTO v_min_manual_due_month
    FROM public.maintenance_monthly_dues mmd
    WHERE mmd.override_reason IS NOT NULL;

    IF v_min_manual_due_month IS NOT NULL AND v_billing_start_month > v_min_manual_due_month THEN
      RAISE EXCEPTION 'Cannot move billing_start_month (%) past earliest manual monthly due override month (%)',
        v_billing_start_month, v_min_manual_due_month
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  v_default_fee_changed := (v_default_monthly_fee_paise IS DISTINCT FROM v_before.default_monthly_fee_paise);

  IF v_default_fee_changed THEN
    v_cutoff_month := CASE
      WHEN p_apply_to_current_month THEN v_previous_month
      ELSE v_current_month
    END;
    v_effective_start_month := CASE
      WHEN p_apply_to_current_month THEN v_current_month
      ELSE v_next_month
    END;

    -- If billing_start_month also changed in the same patch, apply it first while
    -- default_monthly_fee_paise is still the historical pre-edit value so pre-edit
    -- contiguous backfill covers the exact target start month at historical fees.
    IF v_billing_start_month IS DISTINCT FROM v_before.billing_start_month THEN
      UPDATE public.app_settings s
      SET billing_start_month = v_billing_start_month
      WHERE s.id = 1;
    END IF;

    -- Pre-edit contiguous backfill freezing prior months at historical fees.
    -- Clean no-op when v_cutoff_month < billing_start_month (e.g. billing_start_month = current_ist_month).
    PERFORM app_internal.ensure_monthly_dues_through(v_cutoff_month);
  END IF;

  -- Persist updated settings
  UPDATE public.app_settings s
  SET
    opening_cash_paise = v_opening_cash_paise,
    opening_bank_paise = v_opening_bank_paise,
    opening_balance_date = v_opening_balance_date,
    default_monthly_fee_paise = v_default_monthly_fee_paise,
    billing_start_month = v_billing_start_month,
    high_amount_warning_paise = v_high_amount_warning_paise,
    updated_at = pg_catalog.now()
  WHERE s.id = 1
  RETURNING s.* INTO v_after;

  -- Uniform forward propagation when default_monthly_fee_paise changed
  IF v_default_fee_changed THEN
    -- Materialize current_ist_month at the new fee when applying to current month
    IF p_apply_to_current_month THEN
      PERFORM app_internal.ensure_monthly_dues_through(v_current_month);
    END IF;

    -- Lock all materialized rows >= effective_start_month in canonical order
    FOR v_due_row IN
      SELECT
        mmd.id,
        mmd.flat_id,
        mmd.billing_month,
        mmd.due_paise,
        mmd.is_exempt,
        mmd.override_reason,
        f.fee_override_paise
      FROM public.maintenance_monthly_dues mmd
      JOIN public.flats f ON f.id = mmd.flat_id
      WHERE mmd.billing_month >= v_effective_start_month
      ORDER BY mmd.flat_id ASC, mmd.billing_month ASC
      FOR UPDATE OF mmd
    LOOP
      -- Preserve manual per-month overrides
      IF v_due_row.override_reason IS NOT NULL THEN
        CONTINUE;
      END IF;

      -- Preserve per-flat fee_override_paise; apply new default only where override is NULL
      v_new_due_paise := COALESCE(v_due_row.fee_override_paise, v_default_monthly_fee_paise);

      IF v_due_row.due_paise IS DISTINCT FROM v_new_due_paise
         OR v_due_row.is_exempt IS DISTINCT FROM (v_new_due_paise = 0) THEN
        SELECT COALESCE(pg_catalog.sum(ma.amount_paise), 0)::bigint
        INTO v_net_active_allocated
        FROM public.maintenance_allocations ma
        JOIN public.transactions tx ON tx.id = ma.transaction_id
        WHERE ma.flat_id = v_due_row.flat_id
          AND ma.billing_month = v_due_row.billing_month
          AND tx.deleted_at IS NULL;

        IF v_new_due_paise < v_net_active_allocated THEN
          RAISE EXCEPTION 'Cannot reduce due for flat % month % to % paise: net active allocated is % paise',
            v_due_row.flat_id, v_due_row.billing_month, v_new_due_paise, v_net_active_allocated
            USING ERRCODE = '23514';
        END IF;

        UPDATE public.maintenance_monthly_dues mmd
        SET
          due_paise = v_new_due_paise,
          is_exempt = (v_new_due_paise = 0),
          updated_by = v_actor_id,
          updated_at = pg_catalog.now()
        WHERE mmd.id = v_due_row.id;
      END IF;
    END LOOP;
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
    'app_settings',
    '1',
    'settings_update',
    v_reason,
    pg_catalog.to_jsonb(v_before),
    pg_catalog.to_jsonb(v_after),
    v_actor_id
  );

  RETURN v_after;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_update_settings(JSONB, BOOLEAN, TEXT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_update_settings(JSONB, BOOLEAN, TEXT) TO authenticated;

-- ============================================================================
-- 2. public.admin_update_flat(p_flat_id, p_patch, p_apply_to_current_month, p_reason)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.admin_update_flat(
  p_flat_id UUID,
  p_patch JSONB,
  p_apply_to_current_month BOOLEAN,
  p_reason TEXT
)
RETURNS public.flats
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor_id UUID := auth.uid();
  v_actor_role TEXT := public.current_user_role();
  v_reason TEXT;
  v_unknown_key TEXT;
  v_num NUMERIC;

  v_default_monthly_fee_paise BIGINT;
  v_billing_start_month TEXT;
  v_current_month TEXT;
  v_current_month_date DATE;
  v_previous_month TEXT;
  v_next_month TEXT;
  v_cutoff_month TEXT;
  v_effective_start_month TEXT;

  v_before public.flats;
  v_after public.flats;

  v_resident_name TEXT;
  v_is_vacant BOOLEAN;
  v_fee_override_paise BIGINT;
  v_sort_order INTEGER;
  v_due_fields_changed BOOLEAN := false;

  v_due_row RECORD;
  v_new_due_paise BIGINT;
  v_net_active_allocated BIGINT;
BEGIN
  IF v_actor_id IS NULL OR v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Forbidden: only admins may update flats'
      USING ERRCODE = '42501';
  END IF;

  IF p_flat_id IS NULL THEN
    RAISE EXCEPTION 'p_flat_id is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_apply_to_current_month IS NULL THEN
    RAISE EXCEPTION 'p_apply_to_current_month must be a boolean'
      USING ERRCODE = '22023';
  END IF;

  v_reason := NULLIF(pg_catalog.btrim(p_reason, E' \t\n\r\f\v'), '');
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'A non-empty reason is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_patch IS NULL OR pg_catalog.jsonb_typeof(p_patch) <> 'object' THEN
    RAISE EXCEPTION 'p_patch must be a JSON object'
      USING ERRCODE = '22023';
  END IF;

  SELECT k
  INTO v_unknown_key
  FROM pg_catalog.jsonb_object_keys(p_patch) AS k
  WHERE k NOT IN (
    'resident_name',
    'is_vacant',
    'fee_override_paise',
    'sort_order'
  )
  LIMIT 1;

  IF v_unknown_key IS NOT NULL THEN
    RAISE EXCEPTION 'Unknown or disallowed flat patch key: %', v_unknown_key
      USING ERRCODE = '22023';
  END IF;

  -- Lock actor row FOR SHARE and re-verify live committed role (prevents TOCTOU escalation)
  SELECT u.role
  INTO v_actor_role
  FROM public.users u
  WHERE u.id = v_actor_id
  FOR SHARE;

  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Admin role required'
      USING ERRCODE = '42501';
  END IF;

  -- Acquire app_settings FOR SHARE before flats FOR UPDATE (canonical lock hierarchy)
  SELECT s.default_monthly_fee_paise, s.billing_start_month
  INTO v_default_monthly_fee_paise, v_billing_start_month
  FROM public.app_settings s
  WHERE s.id = 1
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'app_settings singleton row (id = 1) does not exist'
      USING ERRCODE = 'P0002';
  END IF;

  SELECT f.*
  INTO v_before
  FROM public.flats f
  WHERE f.id = p_flat_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Flat (%) does not exist', p_flat_id
      USING ERRCODE = 'P0002';
  END IF;

  -- Parse & validate each key present in p_patch (using key-presence checks)
  IF p_patch ? 'resident_name' THEN
    IF pg_catalog.jsonb_typeof(p_patch->'resident_name') <> 'string' THEN
      RAISE EXCEPTION 'resident_name must be a non-empty string'
        USING ERRCODE = '22023';
    END IF;
    v_resident_name := NULLIF(pg_catalog.btrim(p_patch->>'resident_name', E' \t\n\r\f\v'), '');
    IF v_resident_name IS NULL OR pg_catalog.length(v_resident_name) > 100 THEN
      RAISE EXCEPTION 'resident_name must be between 1 and 100 characters'
        USING ERRCODE = '22023';
    END IF;
  ELSE
    v_resident_name := v_before.resident_name;
  END IF;

  IF p_patch ? 'is_vacant' THEN
    IF pg_catalog.jsonb_typeof(p_patch->'is_vacant') <> 'boolean' THEN
      RAISE EXCEPTION 'is_vacant must be a boolean'
        USING ERRCODE = '22023';
    END IF;
    v_is_vacant := (p_patch->>'is_vacant')::boolean;
  ELSE
    v_is_vacant := v_before.is_vacant;
  END IF;

  -- Key-presence null clearing: {"fee_override_paise": null} clears to NULL; omitted key preserves existing
  IF p_patch ? 'fee_override_paise' THEN
    IF pg_catalog.jsonb_typeof(p_patch->'fee_override_paise') = 'null' THEN
      v_fee_override_paise := NULL;
    ELSIF pg_catalog.jsonb_typeof(p_patch->'fee_override_paise') = 'number' THEN
      v_num := (p_patch->>'fee_override_paise')::numeric;
      IF v_num <> pg_catalog.trunc(v_num) OR v_num < 0 OR v_num > 1000000000 THEN
        RAISE EXCEPTION 'fee_override_paise must be an integer between 0 and 1000000000'
          USING ERRCODE = '22023';
      END IF;
      v_fee_override_paise := v_num::bigint;
    ELSE
      RAISE EXCEPTION 'fee_override_paise must be an integer between 0 and 1000000000, or null'
        USING ERRCODE = '22023';
    END IF;
  ELSE
    v_fee_override_paise := v_before.fee_override_paise;
  END IF;

  IF p_patch ? 'sort_order' THEN
    IF pg_catalog.jsonb_typeof(p_patch->'sort_order') <> 'number' THEN
      RAISE EXCEPTION 'sort_order must be an integer between 1 and 100'
        USING ERRCODE = '22023';
    END IF;
    v_num := (p_patch->>'sort_order')::numeric;
    IF v_num <> pg_catalog.trunc(v_num) OR v_num < 1 OR v_num > 100 THEN
      RAISE EXCEPTION 'sort_order must be an integer between 1 and 100'
        USING ERRCODE = '22023';
    END IF;
    v_sort_order := v_num::integer;
  ELSE
    v_sort_order := v_before.sort_order;
  END IF;

  v_due_fields_changed := (
    v_resident_name IS DISTINCT FROM v_before.resident_name
    OR v_is_vacant IS DISTINCT FROM v_before.is_vacant
    OR v_fee_override_paise IS DISTINCT FROM v_before.fee_override_paise
  );

  IF v_due_fields_changed THEN
    v_current_month := public.current_ist_month();
    v_current_month_date := pg_catalog.to_date(v_current_month || '-01', 'YYYY-MM-DD');
    v_previous_month := pg_catalog.to_char((v_current_month_date - interval '1 month')::date, 'YYYY-MM');
    v_next_month := pg_catalog.to_char((v_current_month_date + interval '1 month')::date, 'YYYY-MM');
    v_cutoff_month := CASE
      WHEN p_apply_to_current_month THEN v_previous_month
      ELSE v_current_month
    END;
    v_effective_start_month := CASE
      WHEN p_apply_to_current_month THEN v_current_month
      ELSE v_next_month
    END;

    -- Pre-edit contiguous backfill freezing prior months at pre-edit flat values
    PERFORM app_internal.ensure_monthly_dues_through(v_cutoff_month);
  END IF;

  -- Persist updated flat
  UPDATE public.flats f
  SET
    resident_name = v_resident_name,
    is_vacant = v_is_vacant,
    fee_override_paise = v_fee_override_paise,
    sort_order = v_sort_order,
    updated_at = pg_catalog.now()
  WHERE f.id = p_flat_id
  RETURNING f.* INTO v_after;

  -- Uniform forward propagation for this flat across billing_month >= effective_start_month
  IF v_due_fields_changed THEN
    -- Materialize current_ist_month for this flat if opted in and within billing range
    IF p_apply_to_current_month AND v_billing_start_month <= v_current_month THEN
      PERFORM app_internal.ensure_single_flat_due(p_flat_id, v_current_month);
    END IF;

    v_new_due_paise := COALESCE(v_fee_override_paise, v_default_monthly_fee_paise);

    FOR v_due_row IN
      SELECT
        mmd.id,
        mmd.flat_id,
        mmd.billing_month,
        mmd.due_paise,
        mmd.is_vacant,
        mmd.is_exempt,
        mmd.resident_name_snapshot,
        mmd.override_reason
      FROM public.maintenance_monthly_dues mmd
      WHERE mmd.flat_id = p_flat_id
        AND mmd.billing_month >= v_effective_start_month
      ORDER BY mmd.flat_id ASC, mmd.billing_month ASC
      FOR UPDATE
    LOOP
      IF v_due_row.override_reason IS NULL THEN
        IF v_due_row.due_paise IS DISTINCT FROM v_new_due_paise
           OR v_due_row.is_exempt IS DISTINCT FROM (v_new_due_paise = 0)
           OR v_due_row.is_vacant IS DISTINCT FROM v_is_vacant
           OR v_due_row.resident_name_snapshot IS DISTINCT FROM v_resident_name THEN
          IF v_due_row.due_paise IS DISTINCT FROM v_new_due_paise THEN
            SELECT COALESCE(pg_catalog.sum(ma.amount_paise), 0)::bigint
            INTO v_net_active_allocated
            FROM public.maintenance_allocations ma
            JOIN public.transactions tx ON tx.id = ma.transaction_id
            WHERE ma.flat_id = v_due_row.flat_id
              AND ma.billing_month = v_due_row.billing_month
              AND tx.deleted_at IS NULL;

            IF v_new_due_paise < v_net_active_allocated THEN
              RAISE EXCEPTION 'Cannot reduce due for flat % month % to % paise: net active allocated is % paise',
                v_due_row.flat_id, v_due_row.billing_month, v_new_due_paise, v_net_active_allocated
                USING ERRCODE = '23514';
            END IF;
          END IF;

          UPDATE public.maintenance_monthly_dues mmd
          SET
            due_paise = v_new_due_paise,
            is_exempt = (v_new_due_paise = 0),
            is_vacant = v_is_vacant,
            resident_name_snapshot = v_resident_name,
            updated_by = v_actor_id,
            updated_at = pg_catalog.now()
          WHERE mmd.id = v_due_row.id;
        END IF;
      ELSE
        -- Manual override row: preserve due_paise & is_exempt, refresh occupancy & resident snapshot
        IF v_due_row.is_vacant IS DISTINCT FROM v_is_vacant
           OR v_due_row.resident_name_snapshot IS DISTINCT FROM v_resident_name THEN
          UPDATE public.maintenance_monthly_dues mmd
          SET
            is_vacant = v_is_vacant,
            resident_name_snapshot = v_resident_name,
            updated_by = v_actor_id,
            updated_at = pg_catalog.now()
          WHERE mmd.id = v_due_row.id;
        END IF;
      END IF;
    END LOOP;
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
    'flat',
    p_flat_id::text,
    'flat_update',
    v_reason,
    pg_catalog.to_jsonb(v_before),
    pg_catalog.to_jsonb(v_after),
    v_actor_id
  );

  RETURN v_after;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_update_flat(UUID, JSONB, BOOLEAN, TEXT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_update_flat(UUID, JSONB, BOOLEAN, TEXT) TO authenticated;

-- ============================================================================
-- 3. public.admin_update_monthly_due(p_flat_id, p_billing_month, p_due_paise, p_is_vacant, p_is_exempt, p_reason)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.admin_update_monthly_due(
  p_flat_id UUID,
  p_billing_month TEXT,
  p_due_paise BIGINT,
  p_is_vacant BOOLEAN,
  p_is_exempt BOOLEAN,
  p_reason TEXT
)
RETURNS public.maintenance_monthly_dues
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor_id UUID := auth.uid();
  v_actor_role TEXT := public.current_user_role();
  v_reason TEXT;
  v_billing_month TEXT;
  v_billing_start_month TEXT;
  v_current_month TEXT;
  v_max_advance_month TEXT;

  v_before public.maintenance_monthly_dues;
  v_after public.maintenance_monthly_dues;
  v_net_active_allocated BIGINT;
BEGIN
  IF v_actor_id IS NULL OR v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Forbidden: only admins may override monthly dues'
      USING ERRCODE = '42501';
  END IF;

  IF p_flat_id IS NULL THEN
    RAISE EXCEPTION 'p_flat_id is required'
      USING ERRCODE = '22023';
  END IF;

  v_billing_month := pg_catalog.btrim(COALESCE(p_billing_month, ''), E' \t\n\r\f\v');
  IF v_billing_month !~ '^\d{4}-(0[1-9]|1[0-2])$' THEN
    RAISE EXCEPTION 'p_billing_month (%) must match YYYY-MM', COALESCE(p_billing_month, '<null>')
      USING ERRCODE = '22023';
  END IF;

  IF p_due_paise IS NULL OR p_due_paise < 0 OR p_due_paise > 1000000000 THEN
    RAISE EXCEPTION 'p_due_paise must be an integer between 0 and 1000000000'
      USING ERRCODE = '22023';
  END IF;

  IF p_is_exempt IS NOT NULL AND p_is_exempt IS DISTINCT FROM (p_due_paise = 0) THEN
    RAISE EXCEPTION 'p_is_exempt (%) must match (p_due_paise = 0)', p_is_exempt
      USING ERRCODE = '22023';
  END IF;

  v_reason := NULLIF(pg_catalog.btrim(p_reason, E' \t\n\r\f\v'), '');
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'A non-empty override reason is required'
      USING ERRCODE = '22023';
  END IF;

  -- Lock actor row FOR SHARE and re-verify live committed role (prevents TOCTOU escalation)
  SELECT u.role
  INTO v_actor_role
  FROM public.users u
  WHERE u.id = v_actor_id
  FOR SHARE;

  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Admin role required'
      USING ERRCODE = '42501';
  END IF;

  -- Acquire app_settings FOR SHARE before flats / maintenance_monthly_dues
  SELECT s.billing_start_month
  INTO v_billing_start_month
  FROM public.app_settings s
  WHERE s.id = 1
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'app_settings singleton row (id = 1) does not exist'
      USING ERRCODE = 'P0002';
  END IF;

  v_current_month := public.current_ist_month();
  v_max_advance_month := pg_catalog.to_char(
    (pg_catalog.to_date(v_current_month || '-01', 'YYYY-MM-DD') + interval '12 months')::date,
    'YYYY-MM'
  );

  IF v_billing_month < v_billing_start_month THEN
    RAISE EXCEPTION 'p_billing_month (%) precedes billing_start_month (%)',
      v_billing_month, v_billing_start_month
      USING ERRCODE = '22023';
  END IF;

  IF v_billing_month > v_max_advance_month THEN
    RAISE EXCEPTION 'p_billing_month (%) exceeds max advance horizon (%)',
      v_billing_month, v_max_advance_month
      USING ERRCODE = '22023';
  END IF;

  -- Verify flat exists
  PERFORM 1
  FROM public.flats f
  WHERE f.id = p_flat_id
  FOR KEY SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Flat (%) does not exist', p_flat_id
      USING ERRCODE = 'P0002';
  END IF;

  -- Materialize target row per §3.3.1:
  --   * M <= current_ist_month: contiguous backfill [billing_start_month .. current_ist_month]
  --   * M > current_ist_month: single-flat materialization only (leaving other 19 flats unmaterialized)
  IF v_billing_month <= v_current_month THEN
    PERFORM app_internal.ensure_monthly_dues_through(v_current_month);
  ELSE
    PERFORM app_internal.ensure_single_flat_due(p_flat_id, v_billing_month);
  END IF;

  -- Lock target row in canonical order
  SELECT mmd.*
  INTO v_before
  FROM public.maintenance_monthly_dues mmd
  WHERE mmd.flat_id = p_flat_id
    AND mmd.billing_month = v_billing_month
  ORDER BY mmd.flat_id ASC, mmd.billing_month ASC
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Monthly due row for flat % month % could not be materialized',
      p_flat_id, v_billing_month
      USING ERRCODE = 'P0002';
  END IF;

  -- Verify bilateral bound: p_due_paise >= net_active_allocated
  SELECT COALESCE(pg_catalog.sum(ma.amount_paise), 0)::bigint
  INTO v_net_active_allocated
  FROM public.maintenance_allocations ma
  JOIN public.transactions tx ON tx.id = ma.transaction_id
  WHERE ma.flat_id = p_flat_id
    AND ma.billing_month = v_billing_month
    AND tx.deleted_at IS NULL;

  IF p_due_paise < v_net_active_allocated THEN
    RAISE EXCEPTION 'Cannot set monthly due for flat % month % to % paise: net active allocated is % paise',
      p_flat_id, v_billing_month, p_due_paise, v_net_active_allocated
      USING ERRCODE = '23514';
  END IF;

  UPDATE public.maintenance_monthly_dues mmd
  SET
    due_paise = p_due_paise,
    is_vacant = COALESCE(p_is_vacant, v_before.is_vacant),
    is_exempt = (p_due_paise = 0),
    override_reason = v_reason,
    updated_by = v_actor_id,
    updated_at = pg_catalog.now()
  WHERE mmd.id = v_before.id
  RETURNING mmd.* INTO v_after;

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
    'monthly_due',
    v_after.id::text,
    'monthly_due_override',
    v_reason,
    pg_catalog.to_jsonb(v_before),
    pg_catalog.to_jsonb(v_after),
    v_actor_id
  );

  RETURN v_after;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_update_monthly_due(UUID, TEXT, BIGINT, BOOLEAN, BOOLEAN, TEXT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_update_monthly_due(UUID, TEXT, BIGINT, BOOLEAN, BOOLEAN, TEXT) TO authenticated;

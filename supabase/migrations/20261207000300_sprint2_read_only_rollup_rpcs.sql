-- Sprint 2 (DATA-09): All 5 Pure Read-Only Rollup RPCs (SECURITY INVOKER)
-- Strictly aligned with requirements_spec.md (§3.1, §3.3, §3.5.4, §5.3)
-- and packages/shared/src/{types.ts,calculators.ts,dates.ts}.

-- ============================================================================
-- 1. public.get_live_balances()
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_live_balances()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_role TEXT;
  v_settings public.app_settings;
  v_today_ist DATE;
  v_cash_delta BIGINT := 0;
  v_bank_delta BIGINT := 0;
  v_cash_paise BIGINT;
  v_bank_paise BIGINT;
  v_total_paise BIGINT;
BEGIN
  v_role := public.current_user_role();
  IF v_role IS NULL OR v_role NOT IN ('member', 'treasurer', 'admin') THEN
    RAISE EXCEPTION 'Forbidden: active role required'
      USING ERRCODE = '42501';
  END IF;

  SELECT s.*
  INTO v_settings
  FROM public.app_settings s
  WHERE s.id = 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'app_settings singleton row (id = 1) does not exist'
      USING ERRCODE = 'P0002';
  END IF;

  v_today_ist := public.today_ist();

  SELECT
    COALESCE(SUM(
      CASE
        WHEN t.type = 'credit' AND t.payment_mode = 'cash' THEN t.amount_paise
        WHEN t.type = 'debit' AND t.payment_mode = 'cash' THEN -t.amount_paise
        WHEN t.type = 'transfer' AND t.transfer_direction = 'bank_to_cash' THEN t.amount_paise
        WHEN t.type = 'transfer' AND t.transfer_direction = 'cash_to_bank' THEN -t.amount_paise
        ELSE 0
      END
    ), 0)::bigint,
    COALESCE(SUM(
      CASE
        WHEN t.type = 'credit' AND t.payment_mode = 'upi_bank' THEN t.amount_paise
        WHEN t.type = 'debit' AND t.payment_mode = 'upi_bank' THEN -t.amount_paise
        WHEN t.type = 'transfer' AND t.transfer_direction = 'cash_to_bank' THEN t.amount_paise
        WHEN t.type = 'transfer' AND t.transfer_direction = 'bank_to_cash' THEN -t.amount_paise
        ELSE 0
      END
    ), 0)::bigint
  INTO v_cash_delta, v_bank_delta
  FROM public.transactions t
  WHERE t.deleted_at IS NULL
    AND t.transaction_date >= v_settings.opening_balance_date
    AND t.transaction_date <= v_today_ist;

  v_cash_paise := v_settings.opening_cash_paise + v_cash_delta;
  v_bank_paise := v_settings.opening_bank_paise + v_bank_delta;
  v_total_paise := v_cash_paise + v_bank_paise;

  RETURN jsonb_build_object(
    'cash_paise', v_cash_paise,
    'bank_paise', v_bank_paise,
    'total_paise', v_total_paise,
    'has_negative_cash', (v_cash_paise < 0),
    'has_negative_bank', (v_bank_paise < 0),
    'as_of_date', to_char(v_today_ist, 'YYYY-MM-DD')
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_live_balances() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_live_balances() TO authenticated;

-- ============================================================================
-- 2. public.get_monthly_summary(p_month TEXT)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_monthly_summary(p_month TEXT)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_role TEXT;
  v_settings public.app_settings;
  v_start_m DATE;
  v_end_m DATE;
  v_is_partial_inception BOOLEAN;
  v_period_start DATE;
  v_period_end DATE;

  v_opening_cash BIGINT := 0;
  v_opening_bank BIGINT := 0;
  v_prior_cash_delta BIGINT := 0;
  v_prior_bank_delta BIGINT := 0;

  v_credits_cash BIGINT := 0;
  v_credits_bank BIGINT := 0;
  v_debits_cash BIGINT := 0;
  v_debits_bank BIGINT := 0;
  v_transfers_c2b BIGINT := 0;
  v_transfers_b2c BIGINT := 0;

  v_closing_cash BIGINT;
  v_closing_bank BIGINT;

  v_category_totals JSONB := '[]'::jsonb;

  v_cash_maint_credits BIGINT := 0;
  v_cash_maint_refunds BIGINT := 0;
  v_in_month_for_month BIGINT := 0;
  v_in_month_for_prior BIGINT := 0;
  v_in_month_for_future BIGINT := 0;
  v_prior_months_for_month BIGINT := 0;
  v_future_months_for_month BIGINT := 0;

  v_cutoff_ts TIMESTAMPTZ;
  v_post_month_adj BOOLEAN := NULL;
BEGIN
  v_role := public.current_user_role();
  IF v_role IS NULL OR v_role NOT IN ('member', 'treasurer', 'admin') THEN
    RAISE EXCEPTION 'Forbidden: active role required'
      USING ERRCODE = '42501';
  END IF;

  IF p_month IS NULL OR p_month !~ '^\d{4}-(0[1-9]|1[0-2])$' THEN
    RAISE EXCEPTION 'Invalid month (%): expected YYYY-MM', COALESCE(p_month, '<null>')
      USING ERRCODE = '22023';
  END IF;

  SELECT s.*
  INTO v_settings
  FROM public.app_settings s
  WHERE s.id = 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'app_settings singleton row (id = 1) does not exist'
      USING ERRCODE = 'P0002';
  END IF;

  v_start_m := to_date(p_month || '-01', 'YYYY-MM-DD');
  v_end_m := (v_start_m + interval '1 month' - interval '1 day')::date;

  IF v_end_m < v_settings.opening_balance_date THEN
    RAISE EXCEPTION 'Month is before opening_balance_date'
      USING ERRCODE = '22023';
  END IF;

  v_is_partial_inception := (v_start_m < v_settings.opening_balance_date AND v_settings.opening_balance_date <= v_end_m);
  v_period_start := GREATEST(v_start_m, v_settings.opening_balance_date);
  v_period_end := v_end_m;

  IF v_start_m <= v_settings.opening_balance_date THEN
    v_opening_cash := v_settings.opening_cash_paise;
    v_opening_bank := v_settings.opening_bank_paise;
  ELSE
    SELECT
      COALESCE(SUM(
        CASE
          WHEN t.type = 'credit' AND t.payment_mode = 'cash' THEN t.amount_paise
          WHEN t.type = 'debit' AND t.payment_mode = 'cash' THEN -t.amount_paise
          WHEN t.type = 'transfer' AND t.transfer_direction = 'bank_to_cash' THEN t.amount_paise
          WHEN t.type = 'transfer' AND t.transfer_direction = 'cash_to_bank' THEN -t.amount_paise
          ELSE 0
        END
      ), 0)::bigint,
      COALESCE(SUM(
        CASE
          WHEN t.type = 'credit' AND t.payment_mode = 'upi_bank' THEN t.amount_paise
          WHEN t.type = 'debit' AND t.payment_mode = 'upi_bank' THEN -t.amount_paise
          WHEN t.type = 'transfer' AND t.transfer_direction = 'cash_to_bank' THEN t.amount_paise
          WHEN t.type = 'transfer' AND t.transfer_direction = 'bank_to_cash' THEN -t.amount_paise
          ELSE 0
        END
      ), 0)::bigint
    INTO v_prior_cash_delta, v_prior_bank_delta
    FROM public.transactions t
    WHERE t.deleted_at IS NULL
      AND t.transaction_date >= v_settings.opening_balance_date
      AND t.transaction_date < v_start_m;

    v_opening_cash := v_settings.opening_cash_paise + v_prior_cash_delta;
    v_opening_bank := v_settings.opening_bank_paise + v_prior_bank_delta;
  END IF;

  SELECT
    COALESCE(SUM(t.amount_paise) FILTER (WHERE t.type = 'credit' AND t.payment_mode = 'cash'), 0)::bigint,
    COALESCE(SUM(t.amount_paise) FILTER (WHERE t.type = 'credit' AND t.payment_mode = 'upi_bank'), 0)::bigint,
    COALESCE(SUM(t.amount_paise) FILTER (WHERE t.type = 'debit' AND t.payment_mode = 'cash'), 0)::bigint,
    COALESCE(SUM(t.amount_paise) FILTER (WHERE t.type = 'debit' AND t.payment_mode = 'upi_bank'), 0)::bigint,
    COALESCE(SUM(t.amount_paise) FILTER (WHERE t.type = 'transfer' AND t.transfer_direction = 'cash_to_bank'), 0)::bigint,
    COALESCE(SUM(t.amount_paise) FILTER (WHERE t.type = 'transfer' AND t.transfer_direction = 'bank_to_cash'), 0)::bigint
  INTO
    v_credits_cash,
    v_credits_bank,
    v_debits_cash,
    v_debits_bank,
    v_transfers_c2b,
    v_transfers_b2c
  FROM public.transactions t
  WHERE t.deleted_at IS NULL
    AND t.transaction_date >= v_period_start
    AND t.transaction_date <= v_period_end;

  v_closing_cash := v_opening_cash + v_credits_cash - v_debits_cash + v_transfers_b2c - v_transfers_c2b;
  v_closing_bank := v_opening_bank + v_credits_bank - v_debits_bank + v_transfers_c2b - v_transfers_b2c;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'category_id', sub.category_id,
        'slug', sub.slug,
        'name', sub.name,
        'kind', sub.kind,
        'total_paise', sub.total_paise
      )
      ORDER BY sub.sort_order ASC, sub.slug ASC
    ),
    '[]'::jsonb
  )
  INTO v_category_totals
  FROM (
    SELECT
      c.id AS category_id,
      c.slug,
      c.name,
      c.kind,
      c.sort_order,
      SUM(t.amount_paise)::bigint AS total_paise
    FROM public.transactions t
    JOIN public.categories c ON c.id = t.category_id
    WHERE t.deleted_at IS NULL
      AND t.category_id IS NOT NULL
      AND t.transaction_date >= v_period_start
      AND t.transaction_date <= v_period_end
    GROUP BY c.id, c.slug, c.name, c.kind, c.sort_order
  ) sub;

  SELECT
    COALESCE(SUM(t.amount_paise) FILTER (WHERE t.type = 'credit' AND c.slug = 'monthly_maintenance'), 0)::bigint,
    COALESCE(SUM(t.amount_paise) FILTER (WHERE t.type = 'debit' AND c.slug = 'maintenance_refund'), 0)::bigint
  INTO v_cash_maint_credits, v_cash_maint_refunds
  FROM public.transactions t
  JOIN public.categories c ON c.id = t.category_id
  WHERE t.deleted_at IS NULL
    AND t.transaction_date >= v_period_start
    AND t.transaction_date <= v_period_end;

  SELECT
    COALESCE(SUM(ma.amount_paise) FILTER (
      WHERE t.transaction_date >= v_period_start AND t.transaction_date <= v_period_end
        AND ma.billing_month = p_month
    ), 0)::bigint,
    COALESCE(SUM(ma.amount_paise) FILTER (
      WHERE t.transaction_date >= v_period_start AND t.transaction_date <= v_period_end
        AND ma.billing_month < p_month
    ), 0)::bigint,
    COALESCE(SUM(ma.amount_paise) FILTER (
      WHERE t.transaction_date >= v_period_start AND t.transaction_date <= v_period_end
        AND ma.billing_month > p_month
    ), 0)::bigint,
    COALESCE(SUM(ma.amount_paise) FILTER (
      WHERE t.transaction_date < v_period_start
        AND ma.billing_month = p_month
    ), 0)::bigint,
    COALESCE(SUM(ma.amount_paise) FILTER (
      WHERE t.transaction_date > v_period_end
        AND ma.billing_month = p_month
    ), 0)::bigint
  INTO
    v_in_month_for_month,
    v_in_month_for_prior,
    v_in_month_for_future,
    v_prior_months_for_month,
    v_future_months_for_month
  FROM public.maintenance_allocations ma
  JOIN public.transactions t ON t.id = ma.transaction_id
  WHERE t.deleted_at IS NULL
    AND t.transaction_date >= v_settings.opening_balance_date;

  IF v_role = 'admin' THEN
    -- Strictly after (end_of_month(M) + 7 days) 23:59:59.999999 IST == >= day 8 00:00:00 IST
    v_cutoff_ts := ((v_end_m + 8)::timestamp AT TIME ZONE 'Asia/Kolkata');

    v_post_month_adj := (
      EXISTS (
        SELECT 1
        FROM public.transactions t
        WHERE t.created_at >= v_cutoff_ts
          AND t.transaction_date <= v_end_m
      )
      OR EXISTS (
        SELECT 1
        FROM public.audit_logs a
        WHERE a.created_at >= v_cutoff_ts
          AND a.entity_type = 'transaction'
          AND a.action IN ('edit', 'soft_delete', 'treasurer_undo', 'restore', 'maintenance_refund')
          AND (
            (
              (a.before_json->>'transaction_date') ~ '^\d{4}-\d{2}-\d{2}$'
              AND (a.before_json->>'transaction_date')::date <= v_end_m
            )
            OR (
              (a.after_json->>'transaction_date') ~ '^\d{4}-\d{2}-\d{2}$'
              AND (a.after_json->>'transaction_date')::date <= v_end_m
            )
          )
      )
      OR EXISTS (
        SELECT 1
        FROM public.audit_logs a
        WHERE a.created_at >= v_cutoff_ts
          AND a.action = 'settings_update'
          AND (
            (a.before_json->>'opening_cash_paise' IS DISTINCT FROM a.after_json->>'opening_cash_paise')
            OR (a.before_json->>'opening_bank_paise' IS DISTINCT FROM a.after_json->>'opening_bank_paise')
            OR (a.before_json->>'opening_balance_date' IS DISTINCT FROM a.after_json->>'opening_balance_date')
          )
      )
      OR EXISTS (
        SELECT 1
        FROM public.audit_logs a
        WHERE a.created_at >= v_cutoff_ts
          AND a.action = 'monthly_due_override'
          AND COALESCE(a.after_json->>'billing_month', a.before_json->>'billing_month') = p_month
      )
    );
  ELSE
    v_post_month_adj := NULL;
  END IF;

  RETURN jsonb_build_object(
    'month', p_month,
    'is_partial_inception', v_is_partial_inception,
    'period_start_date', to_char(v_period_start, 'YYYY-MM-DD'),
    'period_end_date', to_char(v_period_end, 'YYYY-MM-DD'),
    'opening_cash_paise', v_opening_cash,
    'opening_bank_paise', v_opening_bank,
    'opening_total_paise', v_opening_cash + v_opening_bank,
    'credits_cash_paise', v_credits_cash,
    'credits_bank_paise', v_credits_bank,
    'total_credits_paise', v_credits_cash + v_credits_bank,
    'debits_cash_paise', v_debits_cash,
    'debits_bank_paise', v_debits_bank,
    'total_debits_paise', v_debits_cash + v_debits_bank,
    'transfers_cash_to_bank_paise', v_transfers_c2b,
    'transfers_bank_to_cash_paise', v_transfers_b2c,
    'closing_cash_paise', v_closing_cash,
    'closing_bank_paise', v_closing_bank,
    'closing_total_paise', v_closing_cash + v_closing_bank,
    'category_totals', v_category_totals,
    'reconciliation', jsonb_build_object(
      'cash_maintenance_credits_paise', v_cash_maint_credits,
      'cash_maintenance_refunds_paise', v_cash_maint_refunds,
      'net_cash_maintenance_paise', v_cash_maint_credits - v_cash_maint_refunds,
      'in_month_for_month_net_paise', v_in_month_for_month,
      'in_month_for_other_months_net_paise', v_in_month_for_prior + v_in_month_for_future,
      'in_month_for_prior_months_net_paise', v_in_month_for_prior,
      'in_month_for_future_months_net_paise', v_in_month_for_future,
      'other_months_for_month_net_paise', v_prior_months_for_month + v_future_months_for_month,
      'prior_months_for_month_net_paise', v_prior_months_for_month,
      'future_months_for_month_net_paise', v_future_months_for_month,
      'table_net_collected_paise', v_in_month_for_month + v_prior_months_for_month + v_future_months_for_month
    ),
    'post_month_adjustments_detected', v_post_month_adj
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_monthly_summary(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_monthly_summary(TEXT) TO authenticated;

-- ============================================================================
-- 3. public.get_flat_maintenance_grid(p_month TEXT)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_flat_maintenance_grid(p_month TEXT)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_role TEXT;
  v_settings public.app_settings;
  v_current_month TEXT;
  v_max_month TEXT;
  v_rows JSONB := '[]'::jsonb;
  v_total_due BIGINT := 0;
  v_total_collected BIGINT := 0;
  v_total_pending BIGINT := 0;
  v_total_arrears BIGINT := 0;
  v_collection_rate DOUBLE PRECISION := NULL;
BEGIN
  v_role := public.current_user_role();
  IF v_role IS NULL OR v_role NOT IN ('member', 'treasurer', 'admin') THEN
    RAISE EXCEPTION 'Forbidden: active role required'
      USING ERRCODE = '42501';
  END IF;

  IF p_month IS NULL OR p_month !~ '^\d{4}-(0[1-9]|1[0-2])$' THEN
    RAISE EXCEPTION 'Invalid month (%): expected YYYY-MM', COALESCE(p_month, '<null>')
      USING ERRCODE = '22023';
  END IF;

  SELECT s.*
  INTO v_settings
  FROM public.app_settings s
  WHERE s.id = 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'app_settings singleton row (id = 1) does not exist'
      USING ERRCODE = 'P0002';
  END IF;

  v_current_month := public.current_ist_month();
  v_max_month := to_char(
    (to_date(v_current_month || '-01', 'YYYY-MM-DD') + interval '12 months')::date,
    'YYYY-MM'
  );

  IF p_month < v_settings.billing_start_month OR p_month > v_max_month THEN
    RAISE EXCEPTION 'Month (%) is outside allowed range [% .. %]',
      p_month, v_settings.billing_start_month, v_max_month
      USING ERRCODE = '22023';
  END IF;

  WITH
  arrears_months AS (
    SELECT to_char(gs.month_date, 'YYYY-MM') AS billing_month
    FROM generate_series(
      to_date(v_settings.billing_start_month || '-01', 'YYYY-MM-DD')::timestamp,
      to_date(v_current_month || '-01', 'YYYY-MM-DD')::timestamp,
      interval '1 month'
    ) AS gs(month_date)
  ),
  active_alloc AS (
    SELECT
      ma.flat_id,
      ma.billing_month,
      SUM(ma.amount_paise)::bigint AS net_paid_paise
    FROM public.maintenance_allocations ma
    JOIN public.transactions t ON t.id = ma.transaction_id
    WHERE t.deleted_at IS NULL
      AND (
        ma.billing_month = p_month
        OR (
          ma.billing_month >= v_settings.billing_start_month
          AND ma.billing_month <= v_current_month
        )
      )
    GROUP BY ma.flat_id, ma.billing_month
  ),
  arrears_by_flat AS (
    SELECT
      f.id AS flat_id,
      COALESCE(SUM(
        GREATEST(
          0::bigint,
          COALESCE(mmd.due_paise, COALESCE(f.fee_override_paise, v_settings.default_monthly_fee_paise))
            - GREATEST(0::bigint, COALESCE(aa.net_paid_paise, 0::bigint))
        )
      ), 0)::bigint AS cumulative_arrears_paise
    FROM public.flats f
    LEFT JOIN arrears_months am ON true
    LEFT JOIN public.maintenance_monthly_dues mmd
      ON mmd.flat_id = f.id AND mmd.billing_month = am.billing_month
    LEFT JOIN active_alloc aa
      ON aa.flat_id = f.id AND aa.billing_month = am.billing_month
    WHERE am.billing_month IS NOT NULL
    GROUP BY f.id
  ),
  flat_rows AS (
    SELECT
      f.id AS flat_id,
      f.flat_number,
      f.sort_order,
      COALESCE(mmd.resident_name_snapshot, f.resident_name) AS resident_name_snapshot,
      COALESCE(mmd.is_vacant, f.is_vacant) AS is_vacant,
      COALESCE(mmd.due_paise, COALESCE(f.fee_override_paise, v_settings.default_monthly_fee_paise))::bigint AS due_paise,
      COALESCE(aa.net_paid_paise, 0::bigint)::bigint AS net_paid_paise,
      COALESCE(abf.cumulative_arrears_paise, 0::bigint)::bigint AS cumulative_arrears_paise
    FROM public.flats f
    LEFT JOIN public.maintenance_monthly_dues mmd
      ON mmd.flat_id = f.id AND mmd.billing_month = p_month
    LEFT JOIN active_alloc aa
      ON aa.flat_id = f.id AND aa.billing_month = p_month
    LEFT JOIN arrears_by_flat abf
      ON abf.flat_id = f.id
  ),
  computed_rows AS (
    SELECT
      fr.flat_id,
      fr.flat_number,
      fr.sort_order,
      fr.resident_name_snapshot,
      fr.is_vacant,
      fr.due_paise,
      fr.net_paid_paise,
      LEAST(fr.due_paise, GREATEST(0::bigint, fr.net_paid_paise))::bigint AS flat_collected_paise,
      GREATEST(0::bigint, fr.due_paise - GREATEST(0::bigint, fr.net_paid_paise))::bigint AS flat_pending_paise,
      (fr.due_paise = 0) AS is_exempt,
      CASE
        WHEN fr.due_paise = 0 THEN 'Exempt'
        WHEN fr.net_paid_paise >= fr.due_paise THEN 'Paid'
        WHEN fr.net_paid_paise > 0 THEN 'Partial'
        ELSE 'Pending'
      END AS status,
      fr.cumulative_arrears_paise
    FROM flat_rows fr
  )
  SELECT
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'flat_id', cr.flat_id,
          'flat_number', cr.flat_number,
          'sort_order', cr.sort_order,
          'resident_name_snapshot', cr.resident_name_snapshot,
          'is_vacant', cr.is_vacant,
          'due_paise', cr.due_paise,
          'net_paid_paise', cr.net_paid_paise,
          'flat_collected_paise', cr.flat_collected_paise,
          'flat_pending_paise', cr.flat_pending_paise,
          'is_exempt', cr.is_exempt,
          'status', cr.status,
          'cumulative_arrears_paise', cr.cumulative_arrears_paise
        )
        ORDER BY cr.sort_order ASC, cr.flat_number ASC
      ),
      '[]'::jsonb
    ),
    COALESCE(SUM(cr.due_paise), 0)::bigint,
    COALESCE(SUM(cr.flat_collected_paise), 0)::bigint,
    COALESCE(SUM(cr.flat_pending_paise), 0)::bigint,
    COALESCE(SUM(cr.cumulative_arrears_paise), 0)::bigint
  INTO
    v_rows,
    v_total_due,
    v_total_collected,
    v_total_pending,
    v_total_arrears
  FROM computed_rows cr;

  IF v_total_due > 0 THEN
    v_collection_rate := round((v_total_collected::numeric * 100.0) / v_total_due::numeric, 1)::double precision;
  ELSE
    v_collection_rate := NULL;
  END IF;

  RETURN jsonb_build_object(
    'billing_month', p_month,
    'rows', v_rows,
    'total_due_paise', v_total_due,
    'total_collected_paise', v_total_collected,
    'total_pending_dues_paise', v_total_pending,
    'collection_rate_percent', v_collection_rate,
    'total_cumulative_arrears_paise', v_total_arrears
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_flat_maintenance_grid(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_flat_maintenance_grid(TEXT) TO authenticated;

-- ============================================================================
-- 4. public.get_flat_open_dues(p_flat_id UUID)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_flat_open_dues(p_flat_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_role TEXT;
  v_settings public.app_settings;
  v_flat public.flats;
  v_current_month TEXT;
  v_max_month TEXT;
  v_result JSONB := '[]'::jsonb;
BEGIN
  v_role := public.current_user_role();
  IF v_role IS NULL OR v_role NOT IN ('member', 'treasurer', 'admin') THEN
    RAISE EXCEPTION 'Forbidden: active role required'
      USING ERRCODE = '42501';
  END IF;

  IF p_flat_id IS NULL THEN
    RAISE EXCEPTION 'p_flat_id is required'
      USING ERRCODE = '22023';
  END IF;

  SELECT s.*
  INTO v_settings
  FROM public.app_settings s
  WHERE s.id = 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'app_settings singleton row (id = 1) does not exist'
      USING ERRCODE = 'P0002';
  END IF;

  SELECT f.*
  INTO v_flat
  FROM public.flats f
  WHERE f.id = p_flat_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Flat (%) does not exist', p_flat_id
      USING ERRCODE = 'P0002';
  END IF;

  v_current_month := public.current_ist_month();
  v_max_month := to_char(
    (to_date(v_current_month || '-01', 'YYYY-MM-DD') + interval '12 months')::date,
    'YYYY-MM'
  );

  WITH
  months AS (
    SELECT to_char(gs.month_date, 'YYYY-MM') AS billing_month
    FROM generate_series(
      to_date(v_settings.billing_start_month || '-01', 'YYYY-MM-DD')::timestamp,
      to_date(v_max_month || '-01', 'YYYY-MM-DD')::timestamp,
      interval '1 month'
    ) AS gs(month_date)
  ),
  active_alloc AS (
    SELECT
      ma.billing_month,
      SUM(ma.amount_paise)::bigint AS net_paid_paise
    FROM public.maintenance_allocations ma
    JOIN public.transactions t ON t.id = ma.transaction_id
    WHERE t.deleted_at IS NULL
      AND ma.flat_id = p_flat_id
      AND ma.billing_month >= v_settings.billing_start_month
      AND ma.billing_month <= v_max_month
    GROUP BY ma.billing_month
  ),
  projected AS (
    SELECT
      p_flat_id AS flat_id,
      m.billing_month,
      COALESCE(mmd.due_paise, COALESCE(v_flat.fee_override_paise, v_settings.default_monthly_fee_paise))::bigint AS due_paise,
      COALESCE(aa.net_paid_paise, 0::bigint)::bigint AS net_paid_paise,
      COALESCE(mmd.is_vacant, v_flat.is_vacant) AS is_vacant
    FROM months m
    LEFT JOIN public.maintenance_monthly_dues mmd
      ON mmd.flat_id = p_flat_id AND mmd.billing_month = m.billing_month
    LEFT JOIN active_alloc aa
      ON aa.billing_month = m.billing_month
  )
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'flat_id', p.flat_id,
        'billing_month', p.billing_month,
        'due_paise', p.due_paise,
        'net_paid_paise', p.net_paid_paise,
        'pending_paise', GREATEST(0::bigint, p.due_paise - GREATEST(0::bigint, p.net_paid_paise)),
        'is_vacant', p.is_vacant,
        'is_exempt', (p.due_paise = 0)
      )
      ORDER BY p.billing_month ASC
    ),
    '[]'::jsonb
  )
  INTO v_result
  FROM projected p;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.get_flat_open_dues(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_flat_open_dues(UUID) TO authenticated;

-- ============================================================================
-- 5. public.get_ledger_page(p_filters JSONB, p_cursor JSONB, p_limit INT)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_ledger_page(
  p_filters JSONB DEFAULT '{}'::jsonb,
  p_cursor JSONB DEFAULT NULL,
  p_limit INT DEFAULT 25
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_role TEXT;
  v_is_admin BOOLEAN;
  v_filters JSONB;
  v_limit INT;
  v_include_deleted BOOLEAN := false;

  v_date_from DATE := NULL;
  v_date_to DATE := NULL;
  v_month TEXT := NULL;
  v_month_start DATE := NULL;
  v_month_end DATE := NULL;
  v_type TEXT := NULL;
  v_payment_mode TEXT := NULL;
  v_category_id UUID := NULL;
  v_flat_id UUID := NULL;
  v_search TEXT := NULL;
  v_search_pattern TEXT := NULL;
  v_is_flagged BOOLEAN := NULL;

  v_cursor_date DATE := NULL;
  v_cursor_created_at TIMESTAMPTZ := NULL;
  v_cursor_id UUID := NULL;

  v_where_parts TEXT[] := ARRAY[]::TEXT[];
  v_where_sql TEXT := 'TRUE';
  v_projection_sql TEXT;
  v_query TEXT;

  v_items JSONB := '[]'::jsonb;
  v_has_more BOOLEAN := false;
  v_next_cursor JSONB := NULL;
BEGIN
  v_role := public.current_user_role();
  IF v_role IS NULL OR v_role NOT IN ('member', 'treasurer', 'admin') THEN
    RAISE EXCEPTION 'Forbidden: active role required'
      USING ERRCODE = '42501';
  END IF;

  v_is_admin := (v_role = 'admin');
  v_limit := LEAST(100, GREATEST(1, COALESCE(p_limit, 25)));
  v_filters := COALESCE(p_filters, '{}'::jsonb);

  IF jsonb_typeof(v_filters) <> 'object' THEN
    RAISE EXCEPTION 'p_filters must be a JSON object'
      USING ERRCODE = '22023';
  END IF;

  IF p_cursor IS NOT NULL THEN
    IF jsonb_typeof(p_cursor) <> 'object' THEN
      RAISE EXCEPTION 'p_cursor must be a JSON object'
        USING ERRCODE = '22023';
    END IF;
    BEGIN
      v_cursor_date := NULLIF(btrim(p_cursor->>'transaction_date'), '')::date;
      v_cursor_created_at := NULLIF(btrim(p_cursor->>'created_at'), '')::timestamptz;
      v_cursor_id := NULLIF(btrim(p_cursor->>'id'), '')::uuid;
    EXCEPTION
      WHEN invalid_text_representation OR invalid_datetime_format OR datetime_field_overflow THEN
        RAISE EXCEPTION 'Invalid p_cursor fields'
          USING ERRCODE = '22023';
    END;
    IF v_cursor_date IS NULL OR v_cursor_created_at IS NULL OR v_cursor_id IS NULL THEN
      RAISE EXCEPTION 'p_cursor requires transaction_date, created_at, and id'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  BEGIN
    IF NULLIF(btrim(v_filters->>'date_from'), '') IS NOT NULL THEN
      v_date_from := (v_filters->>'date_from')::date;
    END IF;
    IF NULLIF(btrim(v_filters->>'date_to'), '') IS NOT NULL THEN
      v_date_to := (v_filters->>'date_to')::date;
    END IF;
    IF v_date_from IS NOT NULL AND v_date_to IS NOT NULL AND v_date_from > v_date_to THEN
      RAISE EXCEPTION 'date_to must be on or after date_from'
        USING ERRCODE = '22023';
    END IF;

    IF NULLIF(btrim(v_filters->>'month'), '') IS NOT NULL THEN
      v_month := btrim(v_filters->>'month');
      IF v_month !~ '^\d{4}-(0[1-9]|1[0-2])$' THEN
        RAISE EXCEPTION 'Invalid month filter (%): expected YYYY-MM', v_month
          USING ERRCODE = '22023';
      END IF;
      v_month_start := to_date(v_month || '-01', 'YYYY-MM-DD');
      v_month_end := (v_month_start + interval '1 month' - interval '1 day')::date;
    END IF;

    IF NULLIF(btrim(v_filters->>'type'), '') IS NOT NULL THEN
      v_type := btrim(v_filters->>'type');
      IF v_type NOT IN ('credit', 'debit', 'transfer') THEN
        RAISE EXCEPTION 'Invalid type filter (%)' , v_type
          USING ERRCODE = '22023';
      END IF;
    END IF;

    IF NULLIF(btrim(v_filters->>'payment_mode'), '') IS NOT NULL THEN
      v_payment_mode := btrim(v_filters->>'payment_mode');
      IF v_payment_mode NOT IN ('cash', 'upi_bank') THEN
        RAISE EXCEPTION 'Invalid payment_mode filter (%)' , v_payment_mode
          USING ERRCODE = '22023';
      END IF;
    END IF;

    IF NULLIF(btrim(v_filters->>'category_id'), '') IS NOT NULL THEN
      v_category_id := (v_filters->>'category_id')::uuid;
    END IF;

    IF NULLIF(btrim(v_filters->>'flat_id'), '') IS NOT NULL THEN
      v_flat_id := (v_filters->>'flat_id')::uuid;
    END IF;

    IF NULLIF(btrim(v_filters->>'search'), '') IS NOT NULL THEN
      v_search := btrim(v_filters->>'search');
      v_search_pattern := '%' || replace(replace(replace(v_search, '\', '\\'), '%', '\%'), '_', '\_') || '%';
    END IF;

    IF (v_filters ? 'is_flagged') AND jsonb_typeof(v_filters->'is_flagged') <> 'null' THEN
      v_is_flagged := (v_filters->>'is_flagged')::boolean;
    END IF;

    IF v_is_admin AND (v_filters ? 'include_deleted') AND jsonb_typeof(v_filters->'include_deleted') <> 'null' THEN
      v_include_deleted := COALESCE((v_filters->>'include_deleted')::boolean, false);
    END IF;
  EXCEPTION
    WHEN invalid_text_representation OR invalid_datetime_format OR datetime_field_overflow THEN
      RAISE EXCEPTION 'Invalid filter parameter format'
        USING ERRCODE = '22023';
  END;

  -- Static deleted_at IS NULL predicate whenever include_deleted is false so PostgreSQL
  -- uses partial index transactions_active_ledger_idx (transaction_date DESC, created_at DESC, id DESC) WHERE deleted_at IS NULL.
  IF NOT v_include_deleted THEN
    v_where_parts := array_append(v_where_parts, 't.deleted_at IS NULL');
  END IF;

  IF v_date_from IS NOT NULL THEN
    v_where_parts := array_append(v_where_parts, 't.transaction_date >= $1');
  END IF;
  IF v_date_to IS NOT NULL THEN
    v_where_parts := array_append(v_where_parts, 't.transaction_date <= $2');
  END IF;
  IF v_month_start IS NOT NULL THEN
    v_where_parts := array_append(v_where_parts, 't.transaction_date >= $3 AND t.transaction_date <= $4');
  END IF;
  IF v_type IS NOT NULL THEN
    v_where_parts := array_append(v_where_parts, 't.type = $5');
  END IF;
  IF v_payment_mode IS NOT NULL THEN
    v_where_parts := array_append(v_where_parts, 't.payment_mode = $6');
  END IF;
  IF v_category_id IS NOT NULL THEN
    v_where_parts := array_append(v_where_parts, 't.category_id = $7');
  END IF;
  IF v_flat_id IS NOT NULL THEN
    v_where_parts := array_append(
      v_where_parts,
      'EXISTS (SELECT 1 FROM public.maintenance_allocations ma WHERE ma.transaction_id = t.id AND ma.flat_id = $8)'
    );
  END IF;
  IF v_search_pattern IS NOT NULL THEN
    v_where_parts := array_append(v_where_parts, 't.description ILIKE $9 ESCAPE ''\''');
  END IF;
  IF v_is_flagged IS NOT NULL THEN
    v_where_parts := array_append(v_where_parts, 't.is_flagged = $10');
  END IF;
  IF p_cursor IS NOT NULL THEN
    v_where_parts := array_append(v_where_parts, '(t.transaction_date, t.created_at, t.id) < ($11, $12, $13)');
  END IF;

  IF array_length(v_where_parts, 1) IS NOT NULL THEN
    v_where_sql := array_to_string(v_where_parts, ' AND ');
  END IF;

  IF v_is_admin THEN
    v_projection_sql := $proj$
      jsonb_build_object(
        'id', p.id,
        'client_request_id', p.client_request_id,
        'type', p.type,
        'transfer_direction', p.transfer_direction,
        'payment_mode', p.payment_mode,
        'amount_paise', p.amount_paise,
        'category_id', p.category_id,
        'category_slug', p.category_slug,
        'category_name', p.category_name,
        'category_kind', p.category_kind,
        'description', p.description,
        'transaction_date', to_char(p.transaction_date, 'YYYY-MM-DD'),
        'receipt_storage_path', p.receipt_storage_path,
        'ai_parse_log_id', p.ai_parse_log_id,
        'ai_parse_entry_index', p.ai_parse_entry_index,
        'is_flagged', p.is_flagged,
        'flag_note', p.flag_note,
        'flagged_by', p.flagged_by,
        'flagged_at', p.flagged_at,
        'deleted_at', p.deleted_at,
        'deleted_by', p.deleted_by,
        'delete_reason', p.delete_reason,
        'version', p.version,
        'created_by', p.created_by,
        'created_at', p.created_at,
        'updated_by', p.updated_by,
        'updated_at', p.updated_at,
        'allocations', p.allocations
      )
    $proj$;
  ELSE
    -- Non-Admins: strictly omit deleted_at, deleted_by, and delete_reason keys
    v_projection_sql := $proj$
      jsonb_build_object(
        'id', p.id,
        'client_request_id', p.client_request_id,
        'type', p.type,
        'transfer_direction', p.transfer_direction,
        'payment_mode', p.payment_mode,
        'amount_paise', p.amount_paise,
        'category_id', p.category_id,
        'category_slug', p.category_slug,
        'category_name', p.category_name,
        'category_kind', p.category_kind,
        'description', p.description,
        'transaction_date', to_char(p.transaction_date, 'YYYY-MM-DD'),
        'receipt_storage_path', p.receipt_storage_path,
        'ai_parse_log_id', p.ai_parse_log_id,
        'ai_parse_entry_index', p.ai_parse_entry_index,
        'is_flagged', p.is_flagged,
        'flag_note', p.flag_note,
        'flagged_by', p.flagged_by,
        'flagged_at', p.flagged_at,
        'version', p.version,
        'created_by', p.created_by,
        'created_at', p.created_at,
        'updated_by', p.updated_by,
        'updated_at', p.updated_at,
        'allocations', p.allocations
      )
    $proj$;
  END IF;

  v_query := format($sql$
    WITH fetched AS (
      SELECT
        t.id,
        t.client_request_id,
        t.type,
        t.transfer_direction,
        t.payment_mode,
        t.amount_paise,
        t.category_id,
        c.slug AS category_slug,
        c.name AS category_name,
        c.kind AS category_kind,
        t.description,
        t.transaction_date,
        t.receipt_storage_path,
        t.ai_parse_log_id,
        t.ai_parse_entry_index,
        t.is_flagged,
        t.flag_note,
        t.flagged_by,
        t.flagged_at,
        t.deleted_at,
        t.deleted_by,
        t.delete_reason,
        t.version,
        t.created_by,
        t.created_at,
        t.updated_by,
        t.updated_at,
        row_number() OVER (ORDER BY t.transaction_date DESC, t.created_at DESC, t.id DESC) AS rn
      FROM public.transactions t
      LEFT JOIN public.categories c ON c.id = t.category_id
      WHERE %s
      ORDER BY t.transaction_date DESC, t.created_at DESC, t.id DESC
      LIMIT $14 + 1
    ),
    page AS (
      SELECT
        f.*,
        COALESCE(alloc.allocations, '[]'::jsonb) AS allocations
      FROM fetched f
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', ma.id,
            'flat_id', ma.flat_id,
            'flat_number', fl.flat_number,
            'billing_month', ma.billing_month,
            'amount_paise', ma.amount_paise
          )
          ORDER BY ma.billing_month ASC, fl.sort_order ASC
        ) AS allocations
        FROM public.maintenance_allocations ma
        JOIN public.flats fl ON fl.id = ma.flat_id
        WHERE ma.transaction_id = f.id
      ) alloc ON true
      WHERE f.rn <= $14
    ),
    meta AS (
      SELECT (COUNT(*) > $14) AS has_more
      FROM fetched
    ),
    last_row AS (
      SELECT p.transaction_date, p.created_at, p.id
      FROM page p
      ORDER BY p.rn DESC
      LIMIT 1
    )
    SELECT
      COALESCE(
        (SELECT jsonb_agg(%s ORDER BY p.rn ASC) FROM page p),
        '[]'::jsonb
      ) AS items,
      m.has_more,
      CASE
        WHEN m.has_more AND lr.id IS NOT NULL THEN jsonb_build_object(
          'transaction_date', to_char(lr.transaction_date, 'YYYY-MM-DD'),
          'created_at', lr.created_at,
          'id', lr.id
        )
        ELSE NULL
      END AS next_cursor
    FROM meta m
    LEFT JOIN last_row lr ON true
  $sql$, v_where_sql, v_projection_sql);

  EXECUTE v_query
  INTO v_items, v_has_more, v_next_cursor
  USING
    v_date_from,
    v_date_to,
    v_month_start,
    v_month_end,
    v_type,
    v_payment_mode,
    v_category_id,
    v_flat_id,
    v_search_pattern,
    v_is_flagged,
    v_cursor_date,
    v_cursor_created_at,
    v_cursor_id,
    v_limit;

  RETURN jsonb_build_object(
    'items', COALESCE(v_items, '[]'::jsonb),
    'next_cursor', v_next_cursor,
    'has_more', COALESCE(v_has_more, false)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_ledger_page(JSONB, JSONB, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_ledger_page(JSONB, JSONB, INT) TO authenticated;

-- ============================================================================
-- 6. RLS InitPlan Optimization for Active Ledger Scans
-- ============================================================================
-- Wrapping current_user_role() in a scalar subselect lets PostgreSQL evaluate
-- the role once per statement via InitPlan instead of per-row on large ledgers.
ALTER POLICY transactions_select_active_or_admin
  ON public.transactions
  USING (
    (SELECT public.current_user_role()) = 'admin'
    OR (
      (SELECT public.current_user_role()) IN ('member', 'treasurer')
      AND deleted_at IS NULL
    )
  );

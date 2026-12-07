-- Sprint 2 (DATA-07): Financial & AI Tables DDL, Private app_internal Helpers,
-- RLS & Dual-Table Bilateral DEFERRABLE Constraint Triggers.
-- Strictly aligned with requirements_spec.md (§2.2, §3.1, §3.3, §5.3–5.5)
-- and packages/shared/src/types.ts.

-- Ensure private app_internal schema remains locked down
CREATE SCHEMA IF NOT EXISTS app_internal;
REVOKE ALL ON SCHEMA app_internal FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- 1. public.ai_parse_logs
-- ============================================================================
CREATE TABLE public.ai_parse_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_request_id UUID NOT NULL,
  input_mode TEXT NOT NULL,
  status TEXT NOT NULL,
  parsed_entry_count INTEGER NOT NULL DEFAULT 0,
  audio_storage_path TEXT NULL,
  audio_purged_at TIMESTAMPTZ NULL,
  raw_text_input TEXT NULL,
  transcript TEXT NULL,
  raw_ai_response JSONB NULL,
  final_confirmed_diff JSONB NULL,
  skipped_entry_indices INTEGER[] NOT NULL DEFAULT '{}',
  model_name TEXT NULL,
  latency_ms INTEGER NULL,
  error_message TEXT NULL,
  created_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT ai_parse_logs_created_by_request_uniq UNIQUE (created_by, client_request_id),
  CONSTRAINT ai_parse_logs_input_mode_chk CHECK (
    input_mode IN ('voice', 'text')
  ),
  CONSTRAINT ai_parse_logs_status_chk CHECK (
    status IN ('parsed', 'failed', 'partially_confirmed', 'confirmed', 'discarded')
  ),
  CONSTRAINT ai_parse_logs_parsed_entry_count_chk CHECK (
    parsed_entry_count BETWEEN 0 AND 10
  ),
  CONSTRAINT ai_parse_logs_latency_ms_nonneg_chk CHECK (
    latency_ms IS NULL OR latency_ms >= 0
  ),
  CONSTRAINT ai_parse_logs_input_mode_payload_chk CHECK (
    (input_mode = 'voice' AND (audio_storage_path IS NOT NULL OR audio_purged_at IS NOT NULL))
    OR (input_mode = 'text' AND raw_text_input IS NOT NULL AND audio_storage_path IS NULL AND audio_purged_at IS NULL)
  )
);

CREATE INDEX ai_parse_logs_created_by_created_idx
  ON public.ai_parse_logs (created_by, created_at DESC);

CREATE UNIQUE INDEX ai_parse_logs_audio_path_active_uidx
  ON public.ai_parse_logs (audio_storage_path)
  WHERE audio_storage_path IS NOT NULL AND status <> 'failed';

-- ============================================================================
-- 2. public.transactions
-- ============================================================================
CREATE TABLE public.transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_request_id UUID NOT NULL,
  type TEXT NOT NULL,
  transfer_direction TEXT NULL,
  payment_mode TEXT NULL,
  amount_paise BIGINT NOT NULL,
  category_id UUID NULL,
  description TEXT NOT NULL,
  transaction_date DATE NOT NULL,
  receipt_storage_path TEXT NULL,
  ai_parse_log_id UUID NULL REFERENCES public.ai_parse_logs(id) ON DELETE RESTRICT,
  ai_parse_entry_index INTEGER NULL,
  is_flagged BOOLEAN NOT NULL DEFAULT false,
  flag_note TEXT NULL,
  flagged_by UUID NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  flagged_at TIMESTAMPTZ NULL,
  deleted_at TIMESTAMPTZ NULL,
  deleted_by UUID NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  delete_reason TEXT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT transactions_created_by_request_uniq UNIQUE (created_by, client_request_id),
  CONSTRAINT transactions_type_chk CHECK (
    type IN ('credit', 'debit', 'transfer')
  ),
  CONSTRAINT transactions_transfer_direction_chk CHECK (
    transfer_direction IS NULL OR transfer_direction IN ('cash_to_bank', 'bank_to_cash')
  ),
  CONSTRAINT transactions_payment_mode_chk CHECK (
    payment_mode IS NULL OR payment_mode IN ('cash', 'upi_bank')
  ),
  CONSTRAINT transactions_amount_bounds_chk CHECK (
    amount_paise > 0 AND amount_paise <= 1000000000
  ),
  CONSTRAINT transactions_description_nonempty_chk CHECK (
    pg_catalog.length(pg_catalog.btrim(description)) > 0
  ),
  CONSTRAINT transactions_version_pos_chk CHECK (
    version >= 1
  ),
  CONSTRAINT transactions_type_mode_category_chk CHECK (
    (type = 'transfer'
      AND transfer_direction IN ('cash_to_bank', 'bank_to_cash')
      AND payment_mode IS NULL
      AND category_id IS NULL)
    OR (type IN ('credit', 'debit')
      AND transfer_direction IS NULL
      AND payment_mode IN ('cash', 'upi_bank')
      AND category_id IS NOT NULL)
  ),
  CONSTRAINT transactions_category_kind_fk
    FOREIGN KEY (category_id, type)
    REFERENCES public.categories(id, kind)
    ON DELETE RESTRICT,
  CONSTRAINT transactions_deleted_state_chk CHECK (
    (deleted_at IS NULL AND deleted_by IS NULL AND delete_reason IS NULL)
    OR (deleted_at IS NOT NULL
      AND deleted_by IS NOT NULL
      AND pg_catalog.length(pg_catalog.btrim(delete_reason)) > 0
      AND is_flagged = false)
  ),
  CONSTRAINT transactions_flagged_state_chk CHECK (
    (is_flagged = false AND flag_note IS NULL AND flagged_by IS NULL AND flagged_at IS NULL)
    OR (is_flagged = true
      AND flagged_by IS NOT NULL
      AND flagged_at IS NOT NULL
      AND pg_catalog.length(pg_catalog.btrim(flag_note)) > 0)
  ),
  CONSTRAINT transactions_ai_parse_link_chk CHECK (
    (ai_parse_log_id IS NULL AND ai_parse_entry_index IS NULL)
    OR (ai_parse_log_id IS NOT NULL AND ai_parse_entry_index >= 0)
  )
);

CREATE INDEX transactions_active_ledger_idx
  ON public.transactions (transaction_date DESC, created_at DESC, id DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX transactions_active_flagged_idx
  ON public.transactions (flagged_at DESC)
  WHERE deleted_at IS NULL AND is_flagged = true;

CREATE UNIQUE INDEX transactions_ai_parse_entry_active_uidx
  ON public.transactions (ai_parse_log_id, ai_parse_entry_index)
  WHERE ai_parse_log_id IS NOT NULL AND deleted_at IS NULL;

CREATE UNIQUE INDEX transactions_receipt_storage_path_uidx
  ON public.transactions (receipt_storage_path)
  WHERE receipt_storage_path IS NOT NULL;

-- ============================================================================
-- 3. public.maintenance_monthly_dues
-- ============================================================================
CREATE TABLE public.maintenance_monthly_dues (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  flat_id UUID NOT NULL REFERENCES public.flats(id) ON DELETE RESTRICT,
  billing_month TEXT NOT NULL,
  due_paise BIGINT NOT NULL,
  is_vacant BOOLEAN NOT NULL DEFAULT false,
  is_exempt BOOLEAN NOT NULL DEFAULT false,
  resident_name_snapshot TEXT NOT NULL,
  override_reason TEXT NULL,
  updated_by UUID NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT maintenance_monthly_dues_flat_month_uniq UNIQUE (flat_id, billing_month),
  CONSTRAINT maintenance_monthly_dues_billing_month_chk CHECK (
    billing_month ~ '^\d{4}-(0[1-9]|1[0-2])$'
  ),
  CONSTRAINT maintenance_monthly_dues_due_nonneg_chk CHECK (
    due_paise >= 0
  ),
  CONSTRAINT maintenance_monthly_dues_exempt_biconditional_chk CHECK (
    is_exempt = (due_paise = 0)
  )
);

CREATE INDEX maintenance_monthly_dues_month_flat_idx
  ON public.maintenance_monthly_dues (billing_month, flat_id);

-- ============================================================================
-- 4. public.maintenance_allocations
-- ============================================================================
CREATE TABLE public.maintenance_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id UUID NOT NULL REFERENCES public.transactions(id) ON DELETE RESTRICT,
  flat_id UUID NOT NULL REFERENCES public.flats(id) ON DELETE RESTRICT,
  billing_month TEXT NOT NULL,
  amount_paise BIGINT NOT NULL,
  CONSTRAINT maintenance_allocations_tx_flat_month_uniq UNIQUE (transaction_id, flat_id, billing_month),
  CONSTRAINT maintenance_allocations_billing_month_chk CHECK (
    billing_month ~ '^\d{4}-(0[1-9]|1[0-2])$'
  ),
  CONSTRAINT maintenance_allocations_amount_nonzero_chk CHECK (
    amount_paise <> 0
  ),
  CONSTRAINT maintenance_allocations_due_fk
    FOREIGN KEY (flat_id, billing_month)
    REFERENCES public.maintenance_monthly_dues(flat_id, billing_month)
    ON DELETE RESTRICT
);

CREATE INDEX maintenance_allocations_month_flat_idx
  ON public.maintenance_allocations (billing_month, flat_id);

CREATE INDEX maintenance_allocations_tx_idx
  ON public.maintenance_allocations (transaction_id);

-- ============================================================================
-- 5. Private app_internal Monthly Dues Materialization Helpers
-- ============================================================================
CREATE OR REPLACE FUNCTION app_internal.ensure_single_flat_due(
  p_flat_id UUID,
  p_billing_month TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_default_fee_paise BIGINT;
  v_flat public.flats;
  v_due_paise BIGINT;
BEGIN
  IF p_flat_id IS NULL THEN
    RAISE EXCEPTION 'p_flat_id is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_billing_month IS NULL OR p_billing_month !~ '^\d{4}-(0[1-9]|1[0-2])$' THEN
    RAISE EXCEPTION 'Invalid billing_month (%): expected YYYY-MM', COALESCE(p_billing_month, '<null>')
      USING ERRCODE = '22023';
  END IF;

  SELECT s.default_monthly_fee_paise
  INTO v_default_fee_paise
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

  v_due_paise := COALESCE(v_flat.fee_override_paise, v_default_fee_paise);

  INSERT INTO public.maintenance_monthly_dues (
    flat_id,
    billing_month,
    due_paise,
    is_vacant,
    is_exempt,
    resident_name_snapshot,
    override_reason,
    updated_by
  )
  VALUES (
    v_flat.id,
    p_billing_month,
    v_due_paise,
    v_flat.is_vacant,
    (v_due_paise = 0),
    v_flat.resident_name,
    NULL,
    NULL
  )
  ON CONFLICT (flat_id, billing_month) DO NOTHING;
END;
$$;

REVOKE ALL ON FUNCTION app_internal.ensure_single_flat_due(UUID, TEXT) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION app_internal.ensure_monthly_dues_through(
  p_cutoff_month TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_billing_start_month TEXT;
  v_default_fee_paise BIGINT;
BEGIN
  IF p_cutoff_month IS NULL OR p_cutoff_month !~ '^\d{4}-(0[1-9]|1[0-2])$' THEN
    RAISE EXCEPTION 'Invalid cutoff_month (%): expected YYYY-MM', COALESCE(p_cutoff_month, '<null>')
      USING ERRCODE = '22023';
  END IF;

  SELECT s.billing_start_month, s.default_monthly_fee_paise
  INTO v_billing_start_month, v_default_fee_paise
  FROM public.app_settings s
  WHERE s.id = 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'app_settings singleton row (id = 1) does not exist'
      USING ERRCODE = 'P0002';
  END IF;

  -- Clean no-op when cutoff precedes billing_start_month
  -- (e.g., billing_start_month = current_ist_month and caller passes previous_ist_month)
  IF p_cutoff_month < v_billing_start_month THEN
    RETURN;
  END IF;

  INSERT INTO public.maintenance_monthly_dues (
    flat_id,
    billing_month,
    due_paise,
    is_vacant,
    is_exempt,
    resident_name_snapshot,
    override_reason,
    updated_by
  )
  SELECT
    f.id,
    pg_catalog.to_char(m.month_date, 'YYYY-MM'),
    COALESCE(f.fee_override_paise, v_default_fee_paise),
    f.is_vacant,
    (COALESCE(f.fee_override_paise, v_default_fee_paise) = 0),
    f.resident_name,
    NULL,
    NULL
  FROM public.flats f
  CROSS JOIN pg_catalog.generate_series(
    pg_catalog.to_date(v_billing_start_month || '-01', 'YYYY-MM-DD')::timestamp,
    pg_catalog.to_date(p_cutoff_month || '-01', 'YYYY-MM-DD')::timestamp,
    interval '1 month'
  ) AS m(month_date)
  ORDER BY f.id ASC, m.month_date ASC
  ON CONFLICT (flat_id, billing_month) DO NOTHING;
END;
$$;

REVOKE ALL ON FUNCTION app_internal.ensure_monthly_dues_through(TEXT) FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- 6. Dual-Table Bilateral DEFERRABLE INITIALLY DEFERRED Constraint Triggers
-- ============================================================================
CREATE OR REPLACE FUNCTION app_internal.validate_transaction_allocation_consistency(
  p_transaction_id UUID
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_tx RECORD;
  v_agg RECORD;
BEGIN
  SELECT
    t.id,
    t.type,
    t.category_id,
    t.amount_paise,
    t.deleted_at,
    c.slug AS category_slug
  INTO v_tx
  FROM public.transactions t
  LEFT JOIN public.categories c ON c.id = t.category_id
  WHERE t.id = p_transaction_id;

  IF NOT FOUND OR v_tx.deleted_at IS NOT NULL THEN
    RETURN;
  END IF;

  SELECT
    pg_catalog.count(*)::bigint AS alloc_count,
    pg_catalog.count(DISTINCT ma.flat_id)::bigint AS distinct_flat_count,
    COALESCE(pg_catalog.sum(ma.amount_paise), 0)::bigint AS sum_paise,
    COALESCE(pg_catalog.min(ma.amount_paise), 0)::bigint AS min_paise,
    COALESCE(pg_catalog.max(ma.amount_paise), 0)::bigint AS max_paise
  INTO v_agg
  FROM public.maintenance_allocations ma
  WHERE ma.transaction_id = p_transaction_id;

  IF v_tx.type = 'credit' AND v_tx.category_slug = 'monthly_maintenance' THEN
    IF v_agg.alloc_count < 1 THEN
      RAISE EXCEPTION 'Active monthly_maintenance credit (%) must have at least one maintenance allocation',
        p_transaction_id
        USING ERRCODE = '23514';
    END IF;
    IF v_agg.min_paise <= 0 THEN
      RAISE EXCEPTION 'Active monthly_maintenance credit (%) allocations must all be positive',
        p_transaction_id
        USING ERRCODE = '23514';
    END IF;
    IF v_agg.distinct_flat_count <> 1 THEN
      RAISE EXCEPTION 'Active monthly_maintenance credit (%) must allocate to exactly one flat (found %)',
        p_transaction_id, v_agg.distinct_flat_count
        USING ERRCODE = '23514';
    END IF;
    IF v_agg.sum_paise <> v_tx.amount_paise THEN
      RAISE EXCEPTION 'Active monthly_maintenance credit (%) allocation sum (%) must equal transaction amount (%)',
        p_transaction_id, v_agg.sum_paise, v_tx.amount_paise
        USING ERRCODE = '23514';
    END IF;
  ELSIF v_tx.type = 'debit' AND v_tx.category_slug = 'maintenance_refund' THEN
    IF v_agg.alloc_count < 1 THEN
      RAISE EXCEPTION 'Active maintenance_refund debit (%) must have at least one reversing allocation',
        p_transaction_id
        USING ERRCODE = '23514';
    END IF;
    IF v_agg.max_paise >= 0 THEN
      RAISE EXCEPTION 'Active maintenance_refund debit (%) allocations must all be negative',
        p_transaction_id
        USING ERRCODE = '23514';
    END IF;
    IF v_agg.distinct_flat_count <> 1 THEN
      RAISE EXCEPTION 'Active maintenance_refund debit (%) must allocate to exactly one flat (found %)',
        p_transaction_id, v_agg.distinct_flat_count
        USING ERRCODE = '23514';
    END IF;
    IF v_agg.sum_paise <> -v_tx.amount_paise THEN
      RAISE EXCEPTION 'Active maintenance_refund debit (%) allocation sum (%) must equal negated transaction amount (%)',
        p_transaction_id, v_agg.sum_paise, -v_tx.amount_paise
        USING ERRCODE = '23514';
    END IF;
  ELSE
    IF v_agg.alloc_count > 0 THEN
      RAISE EXCEPTION 'Active non-maintenance transaction (%) cannot have maintenance allocations (found %)',
        p_transaction_id, v_agg.alloc_count
        USING ERRCODE = '23514';
    END IF;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION app_internal.validate_transaction_allocation_consistency(UUID) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION app_internal.validate_flat_month_bilateral_bounds(
  p_flat_id UUID,
  p_billing_month TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_due_paise BIGINT;
  v_net_active BIGINT;
BEGIN
  SELECT mmd.due_paise
  INTO v_due_paise
  FROM public.maintenance_monthly_dues mmd
  WHERE mmd.flat_id = p_flat_id
    AND mmd.billing_month = p_billing_month;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT COALESCE(pg_catalog.sum(ma.amount_paise), 0)::bigint
  INTO v_net_active
  FROM public.maintenance_allocations ma
  JOIN public.transactions tx ON tx.id = ma.transaction_id
  WHERE ma.flat_id = p_flat_id
    AND ma.billing_month = p_billing_month
    AND tx.deleted_at IS NULL;

  IF v_net_active < 0 THEN
    RAISE EXCEPTION 'Bilateral allocation underflow for flat % month %: net active allocated (%) cannot be negative',
      p_flat_id, p_billing_month, v_net_active
      USING ERRCODE = '23514';
  END IF;

  IF v_net_active > v_due_paise THEN
    RAISE EXCEPTION 'Bilateral allocation overflow for flat % month %: net active allocated (%) exceeds due (%)',
      p_flat_id, p_billing_month, v_net_active, v_due_paise
      USING ERRCODE = '23514';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION app_internal.validate_flat_month_bilateral_bounds(UUID, TEXT) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION app_internal.trg_transactions_validate_allocations()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_pair RECORD;
BEGIN
  PERFORM app_internal.validate_transaction_allocation_consistency(NEW.id);

  FOR v_pair IN
    SELECT DISTINCT ma.flat_id, ma.billing_month
    FROM public.maintenance_allocations ma
    WHERE ma.transaction_id = NEW.id
    ORDER BY ma.flat_id ASC, ma.billing_month ASC
  LOOP
    PERFORM app_internal.validate_flat_month_bilateral_bounds(v_pair.flat_id, v_pair.billing_month);
  END LOOP;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION app_internal.trg_transactions_validate_allocations() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION app_internal.trg_maintenance_allocations_validate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM app_internal.validate_transaction_allocation_consistency(NEW.transaction_id);
    PERFORM app_internal.validate_flat_month_bilateral_bounds(NEW.flat_id, NEW.billing_month);
  ELSIF TG_OP = 'UPDATE' THEN
    PERFORM app_internal.validate_transaction_allocation_consistency(NEW.transaction_id);
    IF OLD.transaction_id IS DISTINCT FROM NEW.transaction_id THEN
      PERFORM app_internal.validate_transaction_allocation_consistency(OLD.transaction_id);
    END IF;

    PERFORM app_internal.validate_flat_month_bilateral_bounds(NEW.flat_id, NEW.billing_month);
    IF OLD.flat_id IS DISTINCT FROM NEW.flat_id OR OLD.billing_month IS DISTINCT FROM NEW.billing_month THEN
      PERFORM app_internal.validate_flat_month_bilateral_bounds(OLD.flat_id, OLD.billing_month);
    END IF;
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM app_internal.validate_transaction_allocation_consistency(OLD.transaction_id);
    PERFORM app_internal.validate_flat_month_bilateral_bounds(OLD.flat_id, OLD.billing_month);
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION app_internal.trg_maintenance_allocations_validate() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION app_internal.trg_maintenance_monthly_dues_validate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM app_internal.validate_flat_month_bilateral_bounds(NEW.flat_id, NEW.billing_month);
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION app_internal.trg_maintenance_monthly_dues_validate() FROM PUBLIC, anon, authenticated;

CREATE CONSTRAINT TRIGGER trg_transactions_validate_allocations
  AFTER INSERT OR UPDATE OF deleted_at, type, category_id, amount_paise
  ON public.transactions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_internal.trg_transactions_validate_allocations();

CREATE CONSTRAINT TRIGGER trg_maintenance_allocations_validate
  AFTER INSERT OR UPDATE OR DELETE
  ON public.maintenance_allocations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_internal.trg_maintenance_allocations_validate();

CREATE CONSTRAINT TRIGGER trg_maintenance_monthly_dues_validate
  AFTER UPDATE OF due_paise
  ON public.maintenance_monthly_dues
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app_internal.trg_maintenance_monthly_dues_validate();

-- ============================================================================
-- 7. Strict Privilege Revokes & Row-Level Security (RLS)
-- ============================================================================
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE
  public.ai_parse_logs,
  public.transactions,
  public.maintenance_monthly_dues,
  public.maintenance_allocations
FROM PUBLIC, anon, authenticated;

REVOKE SELECT ON TABLE
  public.ai_parse_logs,
  public.transactions,
  public.maintenance_monthly_dues,
  public.maintenance_allocations
FROM PUBLIC, anon;

GRANT SELECT ON TABLE
  public.ai_parse_logs,
  public.transactions,
  public.maintenance_monthly_dues,
  public.maintenance_allocations
TO authenticated;

ALTER TABLE public.ai_parse_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.maintenance_monthly_dues ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.maintenance_allocations ENABLE ROW LEVEL SECURITY;

-- transactions: active rows for member/treasurer, all rows (including soft-deleted) for admin
CREATE POLICY transactions_select_active_or_admin
  ON public.transactions
  FOR SELECT
  TO authenticated
  USING (
    public.current_user_role() = 'admin'
    OR (
      public.current_user_role() IN ('member', 'treasurer')
      AND deleted_at IS NULL
    )
  );

-- maintenance_monthly_dues: active resident/officer roles only
CREATE POLICY maintenance_monthly_dues_select_active_roles
  ON public.maintenance_monthly_dues
  FOR SELECT
  TO authenticated
  USING (public.current_user_role() IN ('member', 'treasurer', 'admin'));

-- maintenance_allocations: active parent transaction only for member/treasurer, all for admin
CREATE POLICY maintenance_allocations_select_active_tx_or_admin
  ON public.maintenance_allocations
  FOR SELECT
  TO authenticated
  USING (
    public.current_user_role() = 'admin'
    OR (
      public.current_user_role() IN ('member', 'treasurer')
      AND EXISTS (
        SELECT 1
        FROM public.transactions t
        WHERE t.id = transaction_id
          AND t.deleted_at IS NULL
      )
    )
  );

-- ai_parse_logs: own rows for treasurer, all rows for admin
CREATE POLICY ai_parse_logs_select_own_treasurer_or_admin
  ON public.ai_parse_logs
  FOR SELECT
  TO authenticated
  USING (
    public.current_user_role() = 'admin'
    OR (
      public.current_user_role() = 'treasurer'
      AND created_by = auth.uid()
    )
  );

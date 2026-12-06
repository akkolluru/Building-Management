-- Sprint 1 (DATA-05): Master tables, audit_logs, handle_new_auth_user bootstrap trigger, and baseline RLS.
-- Strictly aligned with requirements_spec.md (§2.1, §2.2, §3.1, §3.4, §5.3–5.5) and packages/shared/src/types.ts.

-- 1. Private internal schema (never exposed via PostgREST or directly callable by clients)
CREATE SCHEMA IF NOT EXISTS app_internal;
REVOKE ALL ON SCHEMA app_internal FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA app_internal REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA app_internal REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA app_internal REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated;

-- 2. Canonical Asia/Kolkata (IST) date/month helpers
CREATE OR REPLACE FUNCTION public.today_ist()
RETURNS DATE
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT (pg_catalog.now() AT TIME ZONE 'Asia/Kolkata')::date;
$$;

REVOKE ALL ON FUNCTION public.today_ist() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.today_ist() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.current_ist_month()
RETURNS TEXT
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT pg_catalog.to_char(public.today_ist(), 'YYYY-MM');
$$;

REVOKE ALL ON FUNCTION public.current_ist_month() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.current_ist_month() TO authenticated, service_role;

-- 3. Singleton private first-admin bootstrap configuration (zero client RLS policies)
CREATE TABLE public.internal_bootstrap_config (
  id INTEGER PRIMARY KEY DEFAULT 1,
  initial_admin_email TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT internal_bootstrap_config_singleton_chk CHECK (id = 1),
  CONSTRAINT internal_bootstrap_config_email_canonical_chk CHECK (
    initial_admin_email = pg_catalog.lower(pg_catalog.btrim(initial_admin_email))
    AND pg_catalog.length(initial_admin_email) > 0
  )
);

-- 4. Singleton apartment financial settings + future-date guard trigger
CREATE TABLE public.app_settings (
  id INTEGER PRIMARY KEY DEFAULT 1,
  opening_cash_paise BIGINT NOT NULL DEFAULT 0,
  opening_bank_paise BIGINT NOT NULL DEFAULT 0,
  opening_balance_date DATE NOT NULL DEFAULT public.today_ist(),
  default_monthly_fee_paise BIGINT NOT NULL DEFAULT 250000,
  billing_start_month TEXT NOT NULL DEFAULT public.current_ist_month(),
  high_amount_warning_paise BIGINT NOT NULL DEFAULT 2500000,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT app_settings_singleton_chk CHECK (id = 1),
  CONSTRAINT app_settings_opening_cash_nonneg_chk CHECK (opening_cash_paise >= 0),
  CONSTRAINT app_settings_opening_bank_nonneg_chk CHECK (opening_bank_paise >= 0),
  CONSTRAINT app_settings_default_fee_nonneg_chk CHECK (default_monthly_fee_paise >= 0),
  CONSTRAINT app_settings_high_warning_nonneg_chk CHECK (high_amount_warning_paise >= 0),
  CONSTRAINT app_settings_billing_start_month_chk CHECK (
    billing_start_month ~ '^\d{4}-(0[1-9]|1[0-2])$'
  )
);

CREATE OR REPLACE FUNCTION app_internal.enforce_app_settings_invariants()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.opening_balance_date > public.today_ist() THEN
    RAISE EXCEPTION 'opening_balance_date (%) cannot be in the future (today_ist is %)',
      NEW.opening_balance_date, public.today_ist()
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_internal.enforce_app_settings_invariants() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER app_settings_enforce_invariants_trg
  BEFORE INSERT OR UPDATE ON public.app_settings
  FOR EACH ROW
  EXECUTE FUNCTION app_internal.enforce_app_settings_invariants();

-- 5. Apartment flat master table (20 flats)
CREATE TABLE public.flats (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  flat_number TEXT NOT NULL,
  resident_name TEXT NOT NULL,
  is_vacant BOOLEAN NOT NULL DEFAULT false,
  fee_override_paise BIGINT NULL,
  sort_order INTEGER NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT flats_flat_number_uniq UNIQUE (flat_number),
  CONSTRAINT flats_sort_order_uniq UNIQUE (sort_order),
  CONSTRAINT flats_flat_number_chk CHECK (
    flat_number = pg_catalog.btrim(flat_number)
    AND pg_catalog.length(flat_number) BETWEEN 1 AND 20
  ),
  CONSTRAINT flats_resident_name_chk CHECK (
    resident_name = pg_catalog.btrim(resident_name)
    AND pg_catalog.length(resident_name) BETWEEN 1 AND 100
  ),
  CONSTRAINT flats_fee_override_nonneg_chk CHECK (
    fee_override_paise IS NULL OR fee_override_paise >= 0
  ),
  CONSTRAINT flats_sort_order_pos_chk CHECK (sort_order >= 1)
);

-- 6. Application users mirroring auth.users
CREATE TABLE public.users (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE RESTRICT,
  email TEXT NOT NULL,
  full_name TEXT NOT NULL DEFAULT '',
  requested_name TEXT NULL,
  requested_flat_number TEXT NULL,
  role TEXT NOT NULL DEFAULT 'pending',
  flat_id UUID NULL REFERENCES public.flats(id) ON DELETE RESTRICT,
  revoked_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT users_email_canonical_chk CHECK (
    email = pg_catalog.lower(pg_catalog.btrim(email))
    AND pg_catalog.length(email) > 0
  ),
  CONSTRAINT users_requested_name_len_chk CHECK (
    requested_name IS NULL OR pg_catalog.length(pg_catalog.btrim(requested_name)) <= 100
  ),
  CONSTRAINT users_requested_flat_len_chk CHECK (
    requested_flat_number IS NULL OR pg_catalog.length(pg_catalog.btrim(requested_flat_number)) <= 20
  ),
  CONSTRAINT users_role_chk CHECK (
    role IN ('pending', 'member', 'treasurer', 'admin', 'revoked')
  ),
  CONSTRAINT users_revoked_at_biconditional_chk CHECK (
    (role = 'revoked' AND revoked_at IS NOT NULL)
    OR (role <> 'revoked' AND revoked_at IS NULL)
  )
);

CREATE UNIQUE INDEX users_lower_email_uidx ON public.users (pg_catalog.lower(email));
CREATE INDEX users_role_idx ON public.users (role);

-- 7. Singleton public APK release configuration
CREATE TABLE public.app_release_config (
  id INTEGER PRIMARY KEY DEFAULT 1,
  latest_apk_version_code INTEGER NOT NULL,
  latest_apk_version_name TEXT NOT NULL,
  latest_apk_url TEXT NOT NULL,
  latest_apk_sha256 TEXT NOT NULL,
  release_notes TEXT NOT NULL DEFAULT '',
  updated_by UUID NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT app_release_config_singleton_chk CHECK (id = 1),
  CONSTRAINT app_release_config_version_code_chk CHECK (latest_apk_version_code >= 1),
  CONSTRAINT app_release_config_version_name_chk CHECK (
    latest_apk_version_name = pg_catalog.btrim(latest_apk_version_name)
    AND pg_catalog.length(latest_apk_version_name) BETWEEN 1 AND 40
  ),
  CONSTRAINT app_release_config_apk_url_chk CHECK (
    latest_apk_url ~ '^https://github\.com/akkolluru/Building-Management/releases/download/[^\s?#]+\.apk$'
    AND pg_catalog.strpos(latest_apk_url, '..') = 0
    AND pg_catalog.strpos(latest_apk_url, '@') = 0
  ),
  CONSTRAINT app_release_config_sha256_chk CHECK (
    latest_apk_sha256 ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT app_release_config_release_notes_len_chk CHECK (
    pg_catalog.length(release_notes) <= 2000
  )
);

-- 8. Income & expense categories
CREATE TABLE public.categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  is_system BOOLEAN NOT NULL DEFAULT false,
  is_active BOOLEAN NOT NULL DEFAULT true,
  sort_order INTEGER NOT NULL,
  CONSTRAINT categories_slug_uniq UNIQUE (slug),
  CONSTRAINT categories_id_kind_uniq UNIQUE (id, kind),
  CONSTRAINT categories_slug_chk CHECK (slug ~ '^[a-z0-9_]{1,64}$'),
  CONSTRAINT categories_name_chk CHECK (
    name = pg_catalog.btrim(name)
    AND pg_catalog.length(name) BETWEEN 1 AND 100
  ),
  CONSTRAINT categories_kind_chk CHECK (kind IN ('credit', 'debit')),
  CONSTRAINT categories_sort_order_pos_chk CHECK (sort_order >= 1)
);

-- 9. Immutable append-only audit log
CREATE TABLE public.audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL,
  reason TEXT NOT NULL,
  before_json JSONB NULL,
  after_json JSONB NULL,
  actor_id UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT audit_logs_entity_type_chk CHECK (
    entity_type IN (
      'transaction',
      'app_settings',
      'app_release_config',
      'flat',
      'category',
      'user',
      'monthly_due'
    )
  ),
  CONSTRAINT audit_logs_entity_id_nonempty_chk CHECK (
    pg_catalog.length(pg_catalog.btrim(entity_id)) > 0
  ),
  CONSTRAINT audit_logs_action_chk CHECK (
    action IN (
      'flag',
      'dismiss_flag',
      'attach_receipt',
      'treasurer_undo',
      'edit',
      'soft_delete',
      'restore',
      'maintenance_refund',
      'settings_update',
      'release_config_update',
      'flat_update',
      'category_create',
      'category_update',
      'monthly_due_override',
      'user_approve',
      'user_update',
      'role_change',
      'user_revoke'
    )
  ),
  CONSTRAINT audit_logs_reason_nonempty_chk CHECK (
    pg_catalog.length(pg_catalog.btrim(reason)) > 0
  )
);

CREATE INDEX audit_logs_entity_created_idx
  ON public.audit_logs (entity_type, entity_id, created_at DESC);
CREATE INDEX audit_logs_created_idx
  ON public.audit_logs (created_at DESC);

-- 10. Live DB role resolver (never trusts stale JWT claims)
CREATE OR REPLACE FUNCTION public.current_user_role()
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT u.role
  FROM public.users u
  WHERE auth.uid() IS NOT NULL
    AND u.id = auth.uid();
$$;

REVOKE ALL ON FUNCTION public.current_user_role() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.current_user_role() TO authenticated, service_role;

-- 11. Fail-closed Auth bootstrap trigger (Google OAuth + verified email + serialized first-Admin check)
-- Note: Supabase GoTrue (both external OAuth/id_token and admin.createUser) executes
-- INSERT INTO auth.users with email_confirmed_at = NULL first, then calls user.Confirm(tx)
-- (UPDATE auth.users SET email_confirmed_at = now()) in the same transaction.
-- Therefore, rows with email_confirmed_at IS NULL never receive a public.users record,
-- and full fail-closed verification executes as soon as email_confirmed_at is set on INSERT or UPDATE.
CREATE OR REPLACE FUNCTION public.handle_new_auth_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_email TEXT;
  v_email_verified BOOLEAN := false;
  v_bootstrap_email TEXT;
  v_admin_exists BOOLEAN := false;
  v_assigned_role TEXT := 'pending';
  v_full_name TEXT;
BEGIN
  IF NEW.email_confirmed_at IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.email_confirmed_at IS NOT NULL THEN
      RETURN NEW;
    END IF;
    IF EXISTS (SELECT 1 FROM public.users u WHERE u.id = NEW.id) THEN
      RETURN NEW;
    END IF;
  END IF;

  v_email := pg_catalog.lower(pg_catalog.btrim(COALESCE(NEW.email, '')));
  IF v_email = '' THEN
    RAISE EXCEPTION 'Authenticated user email is required'
      USING ERRCODE = '42501';
  END IF;

  IF COALESCE(NEW.raw_app_meta_data->>'provider', '') <> 'google' THEN
    RAISE EXCEPTION 'Only Google OAuth sign-in is allowed'
      USING ERRCODE = '42501';
  END IF;

  BEGIN
    v_email_verified := COALESCE((NEW.raw_user_meta_data->>'email_verified')::boolean, false);
  EXCEPTION
    WHEN invalid_text_representation THEN
      v_email_verified := false;
  END;

  IF v_email_verified IS NOT TRUE THEN
    RAISE EXCEPTION 'Google account email_verified must be true'
      USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('bootstrap_first_admin'));

  SELECT ibc.initial_admin_email
  INTO v_bootstrap_email
  FROM public.internal_bootstrap_config ibc
  WHERE ibc.id = 1;

  SELECT EXISTS (
    SELECT 1
    FROM public.users u
    WHERE u.role = 'admin'
  )
  INTO v_admin_exists;

  IF v_bootstrap_email IS NOT NULL
     AND v_email = v_bootstrap_email
     AND NOT v_admin_exists THEN
    v_assigned_role := 'admin';
  ELSE
    v_assigned_role := 'pending';
  END IF;

  v_full_name := COALESCE(
    NULLIF(pg_catalog.btrim(NEW.raw_user_meta_data->>'full_name'), ''),
    NULLIF(pg_catalog.btrim(NEW.raw_user_meta_data->>'name'), ''),
    pg_catalog.split_part(v_email, '@', 1)
  );

  INSERT INTO public.users (id, email, full_name, role)
  VALUES (NEW.id, v_email, v_full_name, v_assigned_role);

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_new_auth_user() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT OR UPDATE OF email_confirmed_at ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_auth_user();

-- 12. Strict privilege revokes & Row-Level Security (RLS)
REVOKE ALL ON TABLE public.internal_bootstrap_config FROM PUBLIC, anon, authenticated;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE
  public.app_settings,
  public.app_release_config,
  public.flats,
  public.users,
  public.categories,
  public.audit_logs
FROM PUBLIC, anon, authenticated;

ALTER TABLE public.internal_bootstrap_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_release_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.flats ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;

-- internal_bootstrap_config: ZERO client policies (100% denied to anon & authenticated)

-- app_release_config: public APK version check readable by anon & authenticated
CREATE POLICY app_release_config_select_public
  ON public.app_release_config
  FOR SELECT
  TO anon, authenticated
  USING (true);

-- app_settings, flats, categories: active resident/officer roles only
CREATE POLICY app_settings_select_active_roles
  ON public.app_settings
  FOR SELECT
  TO authenticated
  USING (public.current_user_role() IN ('member', 'treasurer', 'admin'));

CREATE POLICY flats_select_active_roles
  ON public.flats
  FOR SELECT
  TO authenticated
  USING (public.current_user_role() IN ('member', 'treasurer', 'admin'));

CREATE POLICY categories_select_active_roles
  ON public.categories
  FOR SELECT
  TO authenticated
  USING (public.current_user_role() IN ('member', 'treasurer', 'admin'));

-- users: self read (for pending/revoked/member/treasurer status checks) or admin read-all
CREATE POLICY users_select_self_or_admin
  ON public.users
  FOR SELECT
  TO authenticated
  USING (id = auth.uid() OR public.current_user_role() = 'admin');

-- audit_logs: admin only
CREATE POLICY audit_logs_select_admin
  ON public.audit_logs
  FOR SELECT
  TO authenticated
  USING (public.current_user_role() = 'admin');

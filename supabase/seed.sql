-- Sprint 1 (DATA-05) Idempotent Seed Data
-- IMPORTANT: Never commit real personal Gmail addresses in git.
-- For live local browser bootstrap testing, update internal_bootstrap_config locally via psql.

INSERT INTO public.internal_bootstrap_config (id, initial_admin_email)
VALUES (1, 'admin.local@example.com')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.app_settings (
  id,
  opening_cash_paise,
  opening_bank_paise,
  opening_balance_date,
  default_monthly_fee_paise,
  billing_start_month,
  high_amount_warning_paise
)
VALUES (
  1,
  0,
  0,
  public.today_ist(),
  250000,
  public.current_ist_month(),
  2500000
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.app_release_config (
  id,
  latest_apk_version_code,
  latest_apk_version_name,
  latest_apk_url,
  latest_apk_sha256,
  release_notes
)
VALUES (
  1,
  1,
  '1.0.0',
  'https://github.com/akkolluru/Building-Management/releases/download/v1.0.0/treasurer-v1.0.0.apk',
  repeat('0', 64),
  'Initial placeholder release config'
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.flats (flat_number, resident_name, is_vacant, fee_override_paise, sort_order)
VALUES
  ('101', 'Resident 101', false, NULL, 1),
  ('102', 'Resident 102', false, NULL, 2),
  ('103', 'Resident 103', false, NULL, 3),
  ('104', 'Resident 104', false, NULL, 4),
  ('201', 'Resident 201', false, NULL, 5),
  ('202', 'Resident 202', false, NULL, 6),
  ('203', 'Resident 203', false, NULL, 7),
  ('204', 'Resident 204', false, NULL, 8),
  ('301', 'Resident 301', false, NULL, 9),
  ('302', 'Resident 302', false, NULL, 10),
  ('303', 'Resident 303', false, NULL, 11),
  ('304', 'Resident 304', false, NULL, 12),
  ('401', 'Resident 401', false, NULL, 13),
  ('402', 'Resident 402', false, NULL, 14),
  ('403', 'Resident 403', false, NULL, 15),
  ('404', 'Resident 404', false, NULL, 16),
  ('501', 'Resident 501', false, NULL, 17),
  ('502', 'Resident 502', false, NULL, 18),
  ('503', 'Resident 503', false, NULL, 19),
  ('504', 'Resident 504', false, NULL, 20)
ON CONFLICT DO NOTHING;

INSERT INTO public.categories (slug, name, kind, is_system, is_active, sort_order)
VALUES
  ('water_tanker', 'Water Tanker', 'debit', false, true, 1),
  ('electricity', 'Electricity', 'debit', false, true, 2),
  ('watchman_security', 'Watchman / Security', 'debit', false, true, 3),
  ('housekeeping_cleaning', 'Housekeeping / Cleaning', 'debit', false, true, 4),
  ('lift_maintenance', 'Lift Maintenance', 'debit', false, true, 5),
  ('repairs_plumbing', 'Repairs & Plumbing', 'debit', false, true, 6),
  ('generator_diesel', 'Generator / Diesel', 'debit', false, true, 7),
  ('misc_expense', 'Miscellaneous Expense', 'debit', false, true, 8),
  ('maintenance_refund', 'Maintenance Refund', 'debit', true, true, 9),
  ('monthly_maintenance', 'Monthly Maintenance', 'credit', true, true, 10),
  ('parking_misc_income', 'Parking / Misc Income', 'credit', false, true, 11),
  ('deposit_corpus', 'Deposit / Corpus', 'credit', false, true, 12)
ON CONFLICT (slug) DO NOTHING;

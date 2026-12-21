# REL-01: Production Cutover Runbook (Mumbai `ap-south-1` / `bom1`)

This runbook documents the end-to-end production cutover for **Apartment Maintenance Ledger** across Supabase (Mumbai `ap-south-1`), Google Cloud OAuth, and Vercel (Mumbai `bom1`), plus automated verification via [verify-prod-cutover.mjs](../../scripts/release/verify-prod-cutover.mjs).

---

## Prerequisites

- Supabase CLI (`supabase >= 2.x`), Node.js (`>= 20`), and `pnpm` installed locally.
- Access to:
  - **Supabase Organization** (for creating the production project in `ap-south-1`)
  - **Google Cloud Project** (for OAuth Consent Screen and Web/Android OAuth clients)
  - **Vercel Project** (Hobby or Pro plan, connected to the repository)
  - **Gemini API Key** (Google AI Studio / Gemini Developer API)
  - **Android Release Keystore** produced in `MOB-14` (for extracting Release SHA-1 and SHA-256 fingerprints)
- Target production domain (e.g., `https://<prod-domain>`).

> **Security Rule:** Never commit production secrets, personal Gmail addresses, or keystore passwords to git. Only inject secrets in Supabase Dashboard, Vercel Environment Variables, or ephemeral local shell sessions.

---

## Step 1: Supabase Mumbai (`ap-south-1`) Project & SQL Migrations

### 1.1 Create the Production Project

1. In the Supabase Dashboard, create a new project:
   - **Region:** `South Asia (Mumbai)` (`ap-south-1`)
   - **Database Password:** Generate a strong password and store it in your password manager.
2. Wait for provisioning to complete, then note from **Project Settings → API**:
   - **Project Reference ID** (`<project-ref>`)
   - **Project URL** (`https://<project-ref>.supabase.co`) → `NEXT_PUBLIC_SUPABASE_URL`
   - **anon / public key** → `NEXT_PUBLIC_SUPABASE_ANON_KEY`
   - **service_role / secret key** → `SUPABASE_SERVICE_ROLE_KEY`

### 1.2 Apply All SQL Migrations (`supabase/migrations/`)

Link the local repository to the production project and push all 10 migrations in `supabase/migrations/`:

```bash
supabase login
supabase link --project-ref <project-ref>
supabase db push --linked
```

Confirm all migrations applied cleanly (`supabase migration list --linked`) across:

- `20261206000100_sprint1_master_tables_and_bootstrap.sql` through `20261210000100_sprint7_ai_parse_log_rpcs.sql`.

Confirm storage buckets (`receipts` and `voice-notes`) were created by `20261207000200_sprint2_storage_buckets_and_rls.sql`.

### 1.3 One-Time Admin Bootstrap & Initial Building Setup SQL

Do **not** blindly run `supabase/seed.sql` as-is in production without replacing the local placeholder email (`admin.local@example.com`). Instead, run the following idempotent SQL in the **Supabase SQL Editor** (or via `psql`) as a one-time cutover step, substituting the real initial Admin's lowercase Google email and initial building settings:

```sql
BEGIN;

-- 1. One-time first-Admin bootstrap email (used by public.handle_new_auth_user()
--    under the pg_advisory_xact_lock(hashtext('bootstrap_first_admin')) guard).
INSERT INTO public.internal_bootstrap_config (id, initial_admin_email)
VALUES (1, lower(trim('<REAL_ADMIN_GMAIL_ADDRESS>')))
ON CONFLICT (id) DO UPDATE
  SET initial_admin_email = EXCLUDED.initial_admin_email;

-- 2. Initial building settings singleton (opening balances in paise, IST dates)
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

-- 3. Singleton APK release config (required so GET /api/app-version returns HTTP 200;
--    update later via Admin UI /admin/config/release once MOB-14 APK is published)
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
  'https://github.com/akkolluru/Building-Management/releases/download/v1.0.0/apartment-ledger-v1.0.0.apk',
  repeat('0', 64),
  'Initial release configuration'
)
ON CONFLICT (id) DO NOTHING;

-- 4. Seed the 20 apartment flats (101-504); resident names/vacancies/overrides
--    can be updated in the Admin UI (/admin/config/flats) after first login.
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

-- 5. Seed canonical categories (including system slugs monthly_maintenance & maintenance_refund)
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

COMMIT;
```

Verify the bootstrap state:

```sql
SELECT id, initial_admin_email FROM public.internal_bootstrap_config;
SELECT count(*) AS flat_count FROM public.flats;
SELECT count(*) AS category_count FROM public.categories;
SELECT id, latest_apk_version_code, latest_apk_version_name FROM public.app_release_config;
```

---

## Step 2: Google Cloud OAuth Consent Screen & Clients

### 2.1 Publish OAuth Consent Screen to Production

1. Open **Google Cloud Console → Google Auth Platform (APIs & Services → OAuth consent screen)**.
2. Set **User Type** to **External** and fill in App Name (`Apartment Maintenance Ledger`), Support Email, and Developer Contact Email.
3. Under **Scopes**, configure **only** the minimal non-sensitive scopes:
   - `openid`
   - `email` (`.../auth/userinfo.email`)
   - `profile` (`.../auth/userinfo.profile`)
4. Click **Publish App** to move the Publishing Status from **Testing** to **In production** (required so all residents and officers can sign in without a 100-test-user cap or 7-day token expiry).

### 2.2 Create the Web OAuth Client (for Supabase Auth & Mobile `webClientId`)

1. Go to **Credentials → Create Credentials → OAuth client ID**.
2. Application type: **Web application**.
3. **Authorized JavaScript origins:**
   - `https://<prod-domain>`
   - `https://<project-ref>.supabase.co`
4. **Authorized redirect URIs:**
   - `https://<project-ref>.supabase.co/auth/v1/callback`
5. Record the **Client ID** and **Client Secret**.

### 2.3 Create the Android OAuth Client (for Treasurer APK from `MOB-14`)

1. Extract the **SHA-1** and **SHA-256** certificate fingerprints from the `MOB-14` Android Release Keystore:

   ```bash
   keytool -list -v -keystore <path-to-release.keystore> -alias <release-key-alias>
   ```

2. In Google Cloud Console, go to **Credentials → Create Credentials → OAuth client ID**.
3. Application type: **Android**.
4. Configure:
   - **Package name:** `com.apartment.maintenanceledger` (must match `apps/mobile/app.config.ts`)
   - **SHA-1 certificate fingerprint:** `<MOB-14 Release SHA-1>`
   - (If your Google Cloud Console UI supports multiple fingerprints or App Signing SHA-256 verification, also record/verify the **Release SHA-256** fingerprint from `keytool`.)
5. Note for Android builds (`apps/mobile/src/auth/google-signin.ts`):
   - Native Google Sign-In (`GoogleSignin.configure({ webClientId })`) requires `EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID` to be set to the **Web OAuth Client ID** from Step 2.2 so Supabase `signInWithIdToken` receives an ID token with the expected audience.

### 2.4 Configure Google Provider & Redirect URLs in Supabase

1. In **Supabase Dashboard → Authentication → Providers → Google**:
   - Enable Google Sign-In.
   - Paste the **Web OAuth Client ID** and **Web OAuth Client Secret** from Step 2.2.
   - (If using native Android `signInWithIdToken` with Google One Tap/Sign-In, add the Web Client ID in **Authorized Client IDs** as needed by Supabase Auth.)
2. In **Supabase Dashboard → Authentication → URL Configuration**:
   - **Site URL:** `https://<prod-domain>`
   - **Additional Redirect URLs:**
     - `https://<prod-domain>/auth/callback`

---

## Step 3: Vercel Mumbai (`bom1`) Deployment & Environment Variables

### 3.1 Verify `vercel.json` Configuration

Confirm repository root [vercel.json](../../vercel.json) pins Mumbai (`bom1`) and registers both Hobby Cron jobs:

- `regions`: `["bom1"]`
- `crons`:
  - `/api/health` (`0 4 */3 * *`)
  - `/api/cron/cleanup-orphans` (`0 3 */3 * *`)

### 3.2 Configure Vercel Project & Production Environment Variables

1. Connect the repository in Vercel (Root Directory: `apps/web` or monorepo root per Vercel Next.js monorepo settings; build command `pnpm --filter @repo/shared build && pnpm --filter @repo/web build` if deploying from monorepo).
2. Generate a cryptographically random `CRON_SECRET` (`openssl rand -hex 32`).
3. Set the following **Production** environment variables in **Vercel Project → Settings → Environment Variables**:

| Variable                        | Scope               | Notes / Value Source                                                                          |
| ------------------------------- | ------------------- | --------------------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_SUPABASE_URL`      | Production          | `https://<project-ref>.supabase.co` from Step 1.1                                             |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Production          | Supabase anon public key from Step 1.1                                                        |
| `SUPABASE_SERVICE_ROLE_KEY`     | Production (Secret) | Supabase service_role key from Step 1.1 (**server-only**)                                     |
| `GEMINI_API_KEY`                | Production (Secret) | Gemini API key (**server-only**)                                                              |
| `GEMINI_MODEL`                  | Production          | `gemini-3.5-flash-lite`                                                                       |
| `GEMINI_FALLBACK_MODEL`         | Production          | `gemini-flash-lite-latest`                                                                    |
| `CRON_SECRET`                   | Production (Secret) | Random 32+ byte hex secret; Vercel sends `Authorization: Bearer <CRON_SECRET>` to cron routes |

4. Trigger a Production deployment (`vercel --prod` or merge to `main`) and verify in Vercel Deployment → Functions that serverless/edge routes execute in **`bom1` (Mumbai)**.

---

## Step 4: Automated Cutover Verification

Run the production cutover verification script from your terminal with the Production environment values exported in your current shell (none of the secret values are printed or returned by the script):

```bash
export NEXT_PUBLIC_SUPABASE_URL="https://<project-ref>.supabase.co"
export NEXT_PUBLIC_SUPABASE_ANON_KEY="<anon-key>"
export SUPABASE_SERVICE_ROLE_KEY="<service-role-key>"
export GEMINI_API_KEY="<gemini-api-key>"
export GEMINI_MODEL="gemini-3.5-flash-lite"
export GEMINI_FALLBACK_MODEL="gemini-flash-lite-latest"
export CRON_SECRET="<cron-secret>"

node scripts/release/verify-prod-cutover.mjs --base-url https://<prod-domain>
```

### Expected Passing Checks

The script exits `0` only when all checks pass:

1. **`vercel.json` validation:** `regions` contains `"bom1"` and `crons` includes `/api/health` and `/api/cron/cleanup-orphans`.
2. **Required env checklist:** All 7 production env keys are non-empty (zero secret values printed).
3. **`GET /api/health`:**
   - Unauthenticated request returns HTTP `401`
   - `Authorization: Bearer <CRON_SECRET>` returns HTTP `200` with `{ "ok": true }` (confirming live Postgres connectivity from Vercel `bom1` to Supabase `ap-south-1`).
4. **`GET /api/cron/cleanup-orphans`:**
   - Unauthenticated request returns HTTP `401`
   - `Authorization: Bearer <CRON_SECRET>` returns HTTP `200` with `{ "ok": true, ... }`.
5. **`GET /api/app-version`:**
   - Returns HTTP `200` with `Cache-Control` header present and valid release metadata JSON (`latest_apk_version_code`, `latest_apk_version_name`, `latest_apk_url`, `latest_apk_sha256`, `release_notes`).

---

## Step 5: Post-Cutover Smoke Checks

1. **First Admin Sign-In:**
   - Open `https://<prod-domain>/login` and sign in with the Google account configured in `public.internal_bootstrap_config`.
   - Confirm redirect lands on `/admin` and `SELECT email, role FROM public.users;` shows `role = 'admin'`.
2. **Configure Apartment Master Data:**
   - In `/admin/config/settings`, set real `opening_cash_paise`, `opening_bank_paise`, `opening_balance_date`, `default_monthly_fee_paise`, and `billing_start_month`.
   - In `/admin/config/flats`, update the 20 resident names and vacancy flags.
3. **Publish Real APK Release Metadata (`MOB-14` & `REL-02`):**
   - Once the signed Release APK (`apartment-ledger-v1.0.0.apk`) is uploaded to GitHub Releases (`https://github.com/akkolluru/Building-Management/releases/download/v1.0.0/apartment-ledger-v1.0.0.apk`), register the real release metadata following `docs/release/REL-02-github-releases-and-update-loop.md`.
   - **Important (`versionCode` strict monotonicity):** Because `admin_update_release_config` rejects modifying URL/SHA-256 at the same `latest_apk_version_code`, either replace the initial `versionCode = 1` placeholder row via a one-time SQL `UPDATE public.app_release_config ... WHERE id = 1;` in the Supabase SQL Editor, or publish via `/admin/config/release` with a strictly higher `latest_apk_version_code` (`>= 2`).
   - Re-run `node scripts/release/verify-prod-cutover.mjs --base-url https://<prod-domain>` to confirm `/api/app-version` serves the updated release metadata.
4. **Vercel Cron Verification:**
   - In **Vercel Dashboard → Project → Cron Jobs**, optionally trigger both `/api/health` and `/api/cron/cleanup-orphans` manually via **Run** and confirm HTTP `200` logs in `bom1`.

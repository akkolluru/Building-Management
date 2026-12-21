# REL-03: Phase 4 Physical-Device Exit Gate & Senior Treasurer Usability Dry-Run

> **Release Target:** `v1.0.0` (`com.apartment.maintenanceledger`, `versionCode: 1`)  
> **Scope:** Mandatory pre-production physical Android device verification, cross-browser `.m4a` audio replay verification, and live Senior Treasurer end-to-end usability dry-run prior to general rollout.  
> **Zero-Defect Gate:** All 8 scenarios below must **Pass** with **P0 = 0** and **P1 = 0** before signing off in the Exit Gate Sign-Off Table.

---

## 0. Device & Environment Preflight

Before starting Scenario 1:

1. Connect the budget Android test device via USB with **USB Debugging** enabled.
2. Run the non-destructive preflight helper (optionally installing the signed `v1.0.0` APK):

   ```bash
   ./scripts/release/device-preflight.sh --apk /path/to/apartment-ledger-v1.0.0.apk
   ```

3. Confirm the script outputs:
   - Device Model, Android Version, API Level, and Total RAM (`/proc/meminfo`) for recording in the sign-off table.
   - `[PASS] ALLOW_BACKUP is NOT enabled.`
   - `[PASS] android.permission.REQUEST_INSTALL_PACKAGES is NOT requested/granted.`
4. Verify the Admin Web Portal (`/admin`) and Member Web PWA (`/m`) are deployed, `/api/health` returns `200 OK`, and the test Google account has `treasurer` role assigned (with a separate `admin` account ready on the web portal for Scenarios 5, 7, and 8).

---

## 1. Mandatory Verification Matrix (8 Scenarios)

### Scenario 1 — Airplane-Mode Capture Across Force-Kills & Token Expiry

**Goal:** Verify offline voice and text capture persists in SQLite (`pending_drafts`) + `Paths.document` across process kills and JWT expiry, retains offline access without wiping drafts, refreshes cleanly on reconnect, and runs sequential on-demand sync (`concurrency === 1`) with zero silent auto-posting.

**Preconditions:**

- Signed-in Treasurer session on the Android device (`AuthController` has cached `CachedUserProfile` in SecureStore and an active Supabase session).
- Device has already synced initial master data (categories, flats) and is on the Treasurer Capture Home screen.

**Step-by-Step Instructions:**

1. Enable **Airplane Mode** on the Android device (Wi-Fi and mobile data off).
2. Record **1 Voice draft** (e.g., `"Paid 450 rupees cash for building stair cleaning today"`) and tap Stop. Confirm it saves locally (`status = 'captured_offline'`, `.m4a` stored under `Paths.document`).
3. Capture **1 Text draft** (e.g., `"Flat 202 paid 1500 UPI for December maintenance"`). Confirm both drafts appear in the Pending Drafts Queue (`Saved Offline` badge) with total pending badge count = `2`.
4. **Force-stop** the app via Android Settings (`App info -> Force stop`) or `adb shell am force-stop com.apartment.maintenanceledger`.
5. Wait past the Supabase access token TTL (or set device clock forward > 1 hour while still in Airplane Mode; restore accurate clock before step 7 if needed for TLS, or wait for natural JWT expiry).
6. Reopen the app while **still in Airplane Mode**.
7. Disable **Airplane Mode** (reconnect to Wi-Fi/cellular). Tap **Sync Pending Drafts** (or refresh profile / re-authenticate if prompted).
8. Observe the sequential sync progress (`1 of 2`, then `2 of 2`) and inspect the Ledger screen + Pending Drafts Queue once sync completes.

**Expected Observed Outcome:**

- On step 6 (offline cold start with expired JWT): `AuthController` retains the offline session (`isOfflineSession: true`), shows the Offline banner, and displays **both** drafts intact in `PendingDraftsQueueScreen` (`Saved Offline`).
- On step 7–8 (reconnect + manual sync): Session refreshes cleanly (or completes sign-in if refresh token expired); `runSequentialDraftSync` processes the 2 drafts strictly sequentially (`concurrency === 1`, chronological `created_at_iso ASC` order).
- **Zero silent auto-posting:** Both drafts transition to `parsed_ready` (`Ready to Review`) in the queue. Neither transaction appears in `public.transactions` or the Ledger until the Treasurer explicitly taps Review and confirms each entry.

**Result:** `[ ] Pass` &nbsp;&nbsp; `[ ] Fail` &nbsp;&nbsp; **Tester / Notes:** \_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_

---

### Scenario 2 — Mid-Multi-Entry Crash & Resume

**Goal:** Verify multi-entry AI parsing persists per-entry rows (`pending_draft_entries`) with stable `client_request_id`s, resumes at Entry #2 after a force-kill without duplicating Entry #1, and cleanly skips/discards remaining entries via `skip_ai_parse_entry` RPC.

**Preconditions:**

- Online Treasurer session on the Android device.
- Prepare a single voice note (or text note) containing **2–3 distinct entries**, e.g.:
  `"Paid 500 cash for plumber repair, paid 300 cash for garbage collection, and collected 2000 UPI from Flat 101 for this month's maintenance."`

**Step-by-Step Instructions:**

1. Record and submit the multi-entry voice note. Wait for `/api/parse-entry` to finish and open `MultiEntryPreviewScreen`.
2. Confirm the header shows **Entry 1 of 3** (or **1 of 2**). Review Entry #1 and tap **Confirm & Save**. Wait for confirmation / post-save banner.
3. With **Entry #2** now displayed on screen, immediately **force-kill** the app (`adb shell am force-stop com.apartment.maintenanceledger` or swipe away + force-stop).
4. Reopen the app, navigate to the Pending Drafts Queue, and tap **Resume Review** on the partial draft.
5. Verify which entry is displayed first. (Optional duplicate-safety check: verify in Admin Ledger or DB that Entry #1 exists **once** and Entry #1's `entry.client_request_id` was not re-posted.)
6. On Entry #2, tap **Skip This Entry** (confirming the prompt if shown). If a 3rd entry exists, tap **Skip This Entry** on Entry #3 as well.
7. Verify the draft completes and cleans up its local `.m4a` file.

**Expected Observed Outcome:**

- Reopening the draft via `loadDraftPreviewSession` resumes directly at **Entry #2** (`Entry #1` has `status = 'confirmed'` and is skipped over by the stepper).
- Entry #1 is **never** re-posted (`entry.client_request_id` idempotency guard + `status === 'confirmed'`).
- Tapping **Discard Draft** is blocked once >= 1 entry is confirmed; tapping **Skip This Entry** invokes `skip_ai_parse_entry(p_parse_log_id, p_entry_index)` cleanly.
- Once all entries are terminal (`confirmed` or `skipped`), the draft transitions to `confirmed` and disappears from the active Pending Drafts Queue. In Admin AI Debug Inspector (`/admin/ai-inspector`), the log shows the linked transaction for index `0` and `skipped_entry_indices` containing `[1]` (or `[1, 2]`).

**Result:** `[ ] Pass` &nbsp;&nbsp; `[ ] Fail` &nbsp;&nbsp; **Tester / Notes:** \_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_

---

### Scenario 3 — Dropped-Response Upload Retry Without 409/403

**Goal:** Verify storage-first uploads (`voice-notes` and `receipts`) decouple `<upload_uuid>` from `client_request_id`, use `upsert: false`, persist `audio_storage_path` / receipt path cleanly, and retry after a mid-upload / post-upload dropped response without HTTP `409 Conflict` or `403 Forbidden`.

**Preconditions:**

- Online Treasurer session on Android.
- Ability to drop connectivity or throttle/interrupt network right after upload begins (e.g., toggle Wi-Fi off 1–2 seconds after tapping Stop/Upload, or use Charles/mitmproxy/DevTools network drop rule on response).

**Step-by-Step Instructions:**

1. **Voice Draft Test:** Record a short voice note and tap Stop to start upload + parse. Immediately drop the network right as the voice upload completes / before `/api/parse-entry` returns (creating either a dropped upload response or `parse_failed` after upload).
2. Observe the draft moves to `parse_failed` (`Needs Attention`) while preserving `local_audio_uri` (and `audio_storage_path` if the upload persisted).
3. Restore connectivity and tap **Retry** on the draft.
4. **Receipt Photo Test:** Attach a compressed receipt photo on an entry, drop network right as the receipt upload finishes / before response returns, then restore network and retry saving.

**Expected Observed Outcome:**

- Retry mints a fresh `client_request_id` (for `parse_failed` retry) and either reuses the persisted `audio_storage_path` without re-uploading or uploads with a **fresh** UUIDv4 `<userId>/<upload_uuid>.m4a` / `<userId>/<upload_uuid>.jpg` (`upsert: false`).
- **Zero HTTP `409` or `403` errors** from Supabase Storage (`voice-notes` / `receipts`) or `/api/parse-entry`.
- Both the voice parse and receipt attachment succeed cleanly on retry.

**Result:** `[ ] Pass` &nbsp;&nbsp; `[ ] Fail` &nbsp;&nbsp; **Tester / Notes:** \_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_

---

### Scenario 4 — >72h Orphan-Sweep Transparent Re-Upload

**Goal:** Verify that if a pending voice draft's unlinked audio object in `voice-notes` is deleted by the >72h orphan cleanup job (`GET /api/cron/cleanup-orphans`), the mobile client detects HTTP `422` `STORAGE_OBJECT_NOT_FOUND` and performs a single transparent self-heal re-upload using preserved `local_audio_uri`.

**Preconditions:**

- A voice draft exists on the Android device in `captured_offline` or `parse_failed` state with a valid `local_audio_uri` AND a persisted `audio_storage_path` pointing to an object in the `voice-notes` bucket.
- Admin/operator has access to Supabase Storage (or SQL + `/api/cron/cleanup-orphans` with `CRON_SECRET`) to simulate an object >72h old being swept: either run cleanup after aging the object's `created_at` > 72h, or delete that single unlinked object in `voice-notes` directly to simulate the sweep result.

**Step-by-Step Instructions:**

1. Confirm the draft's `audio_storage_path` object exists in `voice-notes` and is not referenced by any `ai_parse_logs` row (or is unlinked), then delete that object (or backdate `created_at` > 72h and invoke `GET /api/cron/cleanup-orphans` with `Authorization: Bearer <CRON_SECRET>` to confirm it is swept).
2. On the Android device (online), trigger **Sync** / **Retry** on that pending voice draft.
3. Monitor the progress overlay (`Uploading audio...` -> `Understanding note...` -> `Preparing preview...`).

**Expected Observed Outcome:**

- First `POST /api/parse-entry` call returns HTTP `422` with `code: 'STORAGE_OBJECT_NOT_FOUND'`.
- `runParseDraftPipeline` clears the stale `audio_storage_path`, performs a **single** transparent self-heal re-upload from `local_audio_uri` with a new `<upload_uuid>.m4a`, updates SQLite `audio_storage_path`, and retries `/api/parse-entry` once.
- The draft transitions to `parsed_ready` (`Ready to Review`) with **no manual user intervention or error modal**, and does **not** enter an infinite retry loop.

**Result:** `[ ] Pass` &nbsp;&nbsp; `[ ] Fail` &nbsp;&nbsp; **Tester / Notes:** \_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_

---

### Scenario 5 — Forced Revocation Wipe

**Goal:** Verify that when an Admin revokes a Treasurer's access on the web portal, the Android app detects revocation on the next foreground/API/auth refresh check and immediately wipes SecureStore tokens, SQLite cache/drafts, and local audio/receipt files.

**Preconditions:**

- Test user is signed in as `treasurer` on the Android device with:
  - Cached profile + tokens in SecureStore,
  - Cached Ledger/Balances/Maintenance data in SQLite,
  - At least **1 pending offline voice draft** (with `.m4a` file in `Paths.document`) and **1 local receipt photo** in `Paths.document`.
- Separate `admin` user is signed into the Admin Web Portal (`/admin/users`).

**Step-by-Step Instructions:**

1. In Admin Web Portal (`/admin/users`), locate the test Treasurer account, click **Revoke Access**, enter a reason (e.g., `"REL-03 revocation wipe test"`), and submit (`POST /api/admin/revoke-user` -> `admin_manage_user(..., 'revoked', ...)` + `adminRevokeGlobalSignOut`).
2. On the Android device (online), background and foreground the app, or trigger a profile/sync/API call (e.g., tap **Sync Pending Drafts** or **Refresh**).
3. Observe the UI transition on the Android device.
4. Reopen or inspect the app state (and optionally verify via `adb` debug/logcat or re-sign-in attempt) to confirm no cached ledger data or local drafts/audio/receipts remain.

**Expected Observed Outcome:**

- On the next foreground/API/refresh check, `AuthController` detects revocation (`invalid_grant` / `session_revoked` / live `role === 'revoked'`) and executes `performRevocationWipe`:
  - `storage.wipeUserData(userId)` clears SQLite read cache, `pending_drafts`, `pending_draft_entries`, and deletes local `.m4a` / receipt `.jpg` files under `Paths.document`.
  - `secretStore.clearAllAuthSecrets()` clears SecureStore tokens and cached user profile.
  - `googleSignIn.signOut()` resets Google account selection.
- App immediately displays the **Revoked / Access Removed** screen (`status: 'revoked'`) with message: `"Your access has been revoked. Local app data on this device has been cleared."`
- Attempting to view Ledger/Balances/Pending Drafts is impossible; offline fallback cannot resurrect the wiped session.
- _(Post-test cleanup: Admin reactivates the test account via `/admin/users` if needed for subsequent scenarios.)_

**Result:** `[ ] Pass` &nbsp;&nbsp; `[ ] Fail` &nbsp;&nbsp; **Tester / Notes:** \_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_

---

### Scenario 6 — 5-Photo Camera OOM Stress Test on Budget Android

**Goal:** Verify consecutive camera receipt captures, client-side JPEG compression (`<= 500 KB`, `base64: false`), and uploads do not trigger `OutOfMemoryError`, native bitmap crashes, or lost picker results on a budget Android device.

**Preconditions:**

- Budget Android device connected to workstation via USB (`adb` authorized).
- Treasurer account signed in and online on the Android device.
- Start `adb logcat` monitoring in a terminal using the exact command printed by `./scripts/release/device-preflight.sh`:

  ```bash
  adb logcat -c && adb logcat -v time ReactNative:V ReactNativeJS:V AndroidRuntime:E libc:F DEBUG:F "*:S" | grep -iE "OutOfMemoryError|FATAL|ReactNative|receipt|ImagePicker|ImageManipulator"
  ```

**Step-by-Step Instructions:**

1. Open the Treasurer Entry / Receipt Picker flow and capture **Receipt Photo #1** using the device **Camera** (`ExpoImagePickerPort.launchCamera()`). Verify thumbnail preview renders and save/attach the transaction.
2. Immediately repeat camera capture + compression + upload + save for **Photos #2, #3, #4, and #5** back-to-back without restarting the app.
3. For each photo, confirm the receipt opens cleanly in `ReceiptViewerModal` after upload.
4. Inspect the `adb logcat` terminal output for any `OutOfMemoryError`, `FATAL EXCEPTION`, native `SIGABRT`/`SIGSEGV`, or unhandled JS promise rejection.

**Expected Observed Outcome:**

- All 5 camera captures complete without crashing or losing the camera result (if the OEM kills the RN activity while camera is open, `recoverPendingCameraResult` / `getPendingResultAsync()` recovers cleanly).
- `compressReceiptImage` compresses each photo using `base64: false` to `<= 512,000` bytes (`500 KB` cap) and uploads `<userId>/<upload_uuid>.jpg` cleanly to the `receipts` bucket.
- **Zero** `OutOfMemoryError`, **zero** native crashes (`libc:F` / `DEBUG:F`), and **zero** `FATAL EXCEPTION` lines in `adb logcat`.

**Result:** `[ ] Pass` &nbsp;&nbsp; `[ ] Fail` &nbsp;&nbsp; **Tester / Notes:** \_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_

---

### Scenario 7 — Cross-Browser `.m4a` Replay (Safari & Chrome)

**Goal:** Verify voice notes recorded on the Android device using `CANONICAL_M4A_RECORDING_OPTIONS` (`mpeg4` container, `aac` codec, `.m4a`, `22.05 kHz`, `48 kbps`, mono) contain a valid `moov` atom and play back cleanly in both Safari and Google Chrome inside the Admin AI Debug Inspector.

**Preconditions:**

- At least 2 voice notes recorded on the physical Android device during Scenarios 1–3 have been uploaded to `voice-notes` and logged in `ai_parse_logs`.
- Admin account signed into the Admin Web Portal at `/admin/ai-inspector` on:
  - **Chrome** (macOS/Android/Windows), and
  - **Safari** (macOS and/or iOS).

**Step-by-Step Instructions:**

1. Open `/admin/ai-inspector` in **Google Chrome**, filter by `Input Mode: Voice`, and open a voice log detail drawer.
2. Trigger lazy audio loading / click Play on the inline audio player (`createVoiceNoteSignedUrl` with 300s TTL) and play the full recording; test scrubbing/seeking.
3. Repeat steps 1–2 for the **same** voice log in **Apple Safari** (macOS or iOS).
4. Verify in browser DevTools Network/Media tab that the `.m4a` response has `Content-Type: audio/mp4` (or valid MP4/AAC stream), seeks cleanly, and has zero media decode errors.

**Expected Observed Outcome:**

- Both **Safari** and **Chrome** load the signed `.m4a` URL cleanly on demand and play back audible, undistorted speech from start to finish.
- Seeking/scrubbing works immediately without stalled buffering (confirming valid MP4 `moov` atom and `mpeg4`/`aac` encoding; no `.opus`/`.ogg`/`.3gp`/`.amr`).
- Verbatim transcript and raw AI response JSON render accurately alongside the player.

**Result:** `[ ] Pass` &nbsp;&nbsp; `[ ] Fail` &nbsp;&nbsp; **Tester / Notes:** \_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_

---

### Scenario 8 — Live Senior Treasurer Usability Dry-Run

**Goal:** Validate real-world usability with the target primary user (Father / Senior Treasurer) performing an unassisted opening-week workflow from APK sideload through Member Web PWA verification and Admin WhatsApp-ready Monthly PDF sharing.

**Preconditions:**

- Signed `v1.0.0` release APK published on GitHub Releases (`akkolluru/Building-Management`, tag `v1.0.0`) with SHA-256 checksum verified against `app_release_config`.
- Clean test ledger (or designated opening-week dry-run environment) with opening cash/bank balances, active flats, and categories configured.
- Senior Treasurer's personal/test Android phone ready (no developer tools required).

**Step-by-Step Instructions:**

1. **APK Sideload & Sign-In:** Senior Treasurer downloads the signed `v1.0.0` APK from `akkolluru/Building-Management` GitHub Releases, installs it on Android, and signs in with Google (Admin approves/assigns `treasurer` role if onboarding fresh).
2. **Opening-Week Voice + Receipt Entries:** Using only minimal spoken onboarding (and large-tap UI labels), Senior Treasurer logs at least:
   - **1 Cash Expense** via Voice + Receipt Photo (e.g., `"Paid 600 cash for watchman torch and batteries"` + camera receipt),
   - **1 UPI Expense** via Voice or Text (e.g., `"Paid 1200 UPI for motor repair"`),
   - **1 Flat Monthly Maintenance Collection** via Voice or Collect shortcut (e.g., `"Flat 101 paid 2000 UPI for current month maintenance"`).
3. **Review & Confirm:** Senior Treasurer reviews the AI-parsed previews, edits any field if needed, confirms each entry, and verifies the 30-second Undo banner / Ledger list updates.
4. **Member Web PWA Visibility:** Open the Member Web PWA (`/m`, `/m/ledger`, `/m/maintenance`) on a member account/browser and confirm the new cash/UPI/maintenance entries, updated live balances, and flat maintenance grid reflect the exact amounts in `₹`.
5. **Monthly PDF Export & WhatsApp Share:** Admin opens `/admin`, selects the current month, clicks **Download Monthly Statement PDF** (`GET /api/exports/monthly-pdf?month=YYYY-MM`), verifies the PDF mathematical tie-out (Opening + Credits - Debits = Closing across Cash & Bank) and readability, and shares the PDF into the building WhatsApp test/group chat.

**Expected Observed Outcome:**

- Senior Treasurer completes sideload, Google Sign-In, voice capture, camera receipt attachment, and confirmation without encountering confusing jargon, blocked taps, or unreadable text.
- All opening-week entries appear accurately on the Member Web PWA (`/m`, `/m/ledger`, `/m/maintenance`) with matching Cash and Bank balances.
- Admin exports a clean, legible `statement-YYYY-MM.pdf` (`200 OK`) that passes tie-out verification and renders properly when shared in WhatsApp.
- Any usability friction observed is logged and triaged (must have **0 P0** and **0 P1** defects).

**Result:** `[ ] Pass` &nbsp;&nbsp; `[ ] Fail` &nbsp;&nbsp; **Tester / Notes:** \_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_

---

## 2. Exit Gate Sign-Off Table

> **Release Decision Rule:** Production release `v1.0.0` is **APPROVED** only when all 8 scenarios above are marked **Pass**, `P0 Defect Count = 0`, and `P1 Defect Count = 0`.

| Field                        | Value / Verification Evidence                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------------ |
| **Device Model**             | `_e.g., Samsung Galaxy M14 5G / Redmi 12C_`                                                            |
| **Android Version**          | `_e.g., Android 14 (API 34)_`                                                                          |
| **Total RAM**                | `_e.g., 4096 MiB (4.00 GiB)_`                                                                          |
| **APK Version / SHA-256**    | `v1.0.0 (versionCode 1)` — SHA-256: `________________________________________________________________` |
| **Preflight Security Check** | `[ ] ALLOW_BACKUP disabled` &nbsp; `[ ] REQUEST_INSTALL_PACKAGES absent`                               |
| **P0 Defect Count**          | `0` _(Required: 0)_                                                                                    |
| **P1 Defect Count**          | `0` _(Required: 0)_                                                                                    |
| **Release Decision**         | `[ ] APPROVED FOR PRODUCTION` &nbsp;&nbsp; `[ ] BLOCKED`                                               |
| **Reviewer Name & Role**     | `________________________________________`                                                             |
| **Sign-Off Date (IST)**      | `____-__-__`                                                                                           |

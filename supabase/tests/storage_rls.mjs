import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const requireFromWeb = createRequire(path.join(repoRoot, 'apps', 'web', 'package.json'));
const { createClient } = requireFromWeb('@supabase/supabase-js');

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
const SUPABASE_URL = process.env.SUPABASE_URL ?? 'http://127.0.0.1:54321';
const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ??
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';
const SUPABASE_SERVICE_ROLE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ??
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';
const SUPABASE_JWT_SECRET =
  process.env.SUPABASE_JWT_SECRET ?? 'super-secret-jwt-token-with-at-least-32-characters-long';

const USERS = {
  admin: { id: '99990001-0000-0000-0000-000000000001', role: 'admin' },
  treasurerA: { id: '99990002-0000-0000-0000-000000000002', role: 'treasurer' },
  treasurerB: { id: '99990003-0000-0000-0000-000000000003', role: 'treasurer' },
  member: { id: '99990004-0000-0000-0000-000000000004', role: 'member' },
  pending: { id: '99990005-0000-0000-0000-000000000005', role: 'pending' },
  revoked: { id: '99990006-0000-0000-0000-000000000006', role: 'revoked' },
};

const ALL_USER_IDS = Object.values(USERS).map((u) => u.id);

// Minimal valid JPEG header + EOI bytes
const VALID_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);
// Minimal valid ftyp M4A bytes
const VALID_M4A = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 0x00, 0x00, 0x00, 0x00,
  0x4d, 0x34, 0x41, 0x20, 0x69, 0x73, 0x6f, 0x6d,
]);

function runPsql(sql) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'psql',
      [DATABASE_URL, '--no-psqlrc', '--tuples-only', '--no-align', '-v', 'ON_ERROR_STOP=1'],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) =>
      resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() }),
    );
    child.stdin.write(sql);
    child.stdin.end();
  });
}

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function mintUserJwt(userId, email) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64Url(
    JSON.stringify({
      iss: 'supabase-demo',
      aud: 'authenticated',
      role: 'authenticated',
      sub: userId,
      email,
      iat: now,
      exp: now + 3600,
    }),
  );
  const sig = crypto
    .createHmac('sha256', SUPABASE_JWT_SECRET)
    .update(`${header}.${payload}`)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  return `${header}.${payload}.${sig}`;
}

function createAuthedClient(userId, email) {
  const jwt = mintUserJwt(userId, email);
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${jwt}` } },
  });
}

const serviceClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const anonClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const uploadedObjects = {
  receipts: [],
  'voice-notes': [],
};

async function cleanupFixtures() {
  if (uploadedObjects.receipts.length > 0) {
    await serviceClient.storage.from('receipts').remove(uploadedObjects.receipts);
  }
  if (uploadedObjects['voice-notes'].length > 0) {
    await serviceClient.storage.from('voice-notes').remove(uploadedObjects['voice-notes']);
  }

  const idList = ALL_USER_IDS.map((id) => `'${id}'`).join(', ');
  const sql = `
    DELETE FROM public.transactions WHERE created_by IN (${idList});
    DELETE FROM public.users WHERE id IN (${idList});
    DELETE FROM auth.users WHERE id IN (${idList});
  `;
  const res = await runPsql(sql);
  if (res.code !== 0) {
    throw new Error(`Cleanup failed: ${res.stderr}`);
  }
}

async function setupFixtures() {
  const bootstrapRes = await runPsql(
    `SELECT initial_admin_email FROM public.internal_bootstrap_config WHERE id = 1;`,
  );
  assert.equal(bootstrapRes.code, 0, bootstrapRes.stderr);
  const adminEmail = bootstrapRes.stdout.trim();
  assert.ok(adminEmail.length > 0, 'initial_admin_email must exist');

  const sql = `
    BEGIN;
    INSERT INTO auth.users (
      id, instance_id, aud, role, email, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at
    )
    VALUES
      ('${USERS.admin.id}', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
       '${adminEmail.replace(/'/g, "''")}', now(), '{"provider":"google"}'::jsonb,
       '{"email_verified":true,"full_name":"E2E Admin"}'::jsonb, now(), now()),
      ('${USERS.treasurerA.id}', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
       'e2e.treasurer.a@example.com', now(), '{"provider":"google"}'::jsonb,
       '{"email_verified":true,"full_name":"E2E Treasurer A"}'::jsonb, now(), now()),
      ('${USERS.treasurerB.id}', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
       'e2e.treasurer.b@example.com', now(), '{"provider":"google"}'::jsonb,
       '{"email_verified":true,"full_name":"E2E Treasurer B"}'::jsonb, now(), now()),
      ('${USERS.member.id}', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
       'e2e.member@example.com', now(), '{"provider":"google"}'::jsonb,
       '{"email_verified":true,"full_name":"E2E Member"}'::jsonb, now(), now()),
      ('${USERS.pending.id}', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
       'e2e.pending@example.com', now(), '{"provider":"google"}'::jsonb,
       '{"email_verified":true,"full_name":"E2E Pending"}'::jsonb, now(), now()),
      ('${USERS.revoked.id}', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
       'e2e.revoked@example.com', now(), '{"provider":"google"}'::jsonb,
       '{"email_verified":true,"full_name":"E2E Revoked"}'::jsonb, now(), now());

    UPDATE public.users SET role = 'treasurer' WHERE id IN ('${USERS.treasurerA.id}', '${USERS.treasurerB.id}');
    UPDATE public.users SET role = 'member' WHERE id = '${USERS.member.id}';
    UPDATE public.users SET role = 'revoked', revoked_at = now() WHERE id = '${USERS.revoked.id}';
    COMMIT;
  `;
  const res = await runPsql(sql);
  assert.equal(res.code, 0, `Fixture setup failed: ${res.stderr}`);

  return { adminEmail };
}

async function runTests() {
  await cleanupFixtures();
  const { adminEmail } = await setupFixtures();

  const clients = {
    admin: createAuthedClient(USERS.admin.id, adminEmail),
    treasurerA: createAuthedClient(USERS.treasurerA.id, 'e2e.treasurer.a@example.com'),
    treasurerB: createAuthedClient(USERS.treasurerB.id, 'e2e.treasurer.b@example.com'),
    member: createAuthedClient(USERS.member.id, 'e2e.member@example.com'),
    pending: createAuthedClient(USERS.pending.id, 'e2e.pending@example.com'),
    revoked: createAuthedClient(USERS.revoked.id, 'e2e.revoked@example.com'),
    anon: anonClient,
  };

  const results = [];
  const check = (name) => results.push({ name, ok: true });

  // 1. Treasurer A uploads valid JPEG to receipts (active, soft-deleted, unlinked) & .m4a to voice-notes
  const activeReceiptPath = `${USERS.treasurerA.id}/${crypto.randomUUID()}.jpg`;
  const deletedReceiptPath = `${USERS.treasurerA.id}/${crypto.randomUUID()}.jpg`;
  const unlinkedReceiptPath = `${USERS.treasurerA.id}/${crypto.randomUUID()}.png`;
  const voiceNoteAPath = `${USERS.treasurerA.id}/${crypto.randomUUID()}.m4a`;

  for (const [p, mime] of [
    [activeReceiptPath, 'image/jpeg'],
    [deletedReceiptPath, 'image/jpeg'],
    [unlinkedReceiptPath, 'image/png'],
  ]) {
    const { data, error } = await clients.treasurerA.storage
      .from('receipts')
      .upload(p, VALID_JPEG, { contentType: mime, upsert: false });
    assert.equal(
      error,
      null,
      `Expected Treasurer A upload to receipts (${p}) to succeed, got: ${error?.message}`,
    );
    assert.equal(data.path, p);
    uploadedObjects.receipts.push(p);
  }
  check('treasurer_uploads_valid_receipts');

  {
    const { data, error } = await clients.treasurerA.storage
      .from('voice-notes')
      .upload(voiceNoteAPath, VALID_M4A, { contentType: 'audio/mp4', upsert: false });
    assert.equal(
      error,
      null,
      `Expected Treasurer A upload to voice-notes to succeed, got: ${error?.message}`,
    );
    assert.equal(data.path, voiceNoteAPath);
    uploadedObjects['voice-notes'].push(voiceNoteAPath);
    check('treasurer_uploads_valid_voice_note');
  }

  // Link activeReceiptPath to an active transaction and deletedReceiptPath to a soft-deleted transaction
  {
    const linkSql = `
      DO $$
      DECLARE
        v_cat_water UUID;
      BEGIN
        SELECT id INTO v_cat_water FROM public.categories WHERE slug = 'water_tanker';
        INSERT INTO public.transactions (
          client_request_id, type, payment_mode, amount_paise, category_id,
          description, transaction_date, receipt_storage_path, created_by, updated_by
        )
        VALUES (
          gen_random_uuid(), 'debit', 'cash', 100000, v_cat_water,
          'E2E active receipt tx', public.today_ist(), '${activeReceiptPath}',
          '${USERS.treasurerA.id}', '${USERS.treasurerA.id}'
        );
        INSERT INTO public.transactions (
          client_request_id, type, payment_mode, amount_paise, category_id,
          description, transaction_date, receipt_storage_path,
          deleted_at, deleted_by, delete_reason, created_by, updated_by
        )
        VALUES (
          gen_random_uuid(), 'debit', 'cash', 100000, v_cat_water,
          'E2E soft-deleted receipt tx', public.today_ist(), '${deletedReceiptPath}',
          now(), '${USERS.admin.id}', 'Soft deleted for test',
          '${USERS.treasurerA.id}', '${USERS.admin.id}'
        );
      END $$;
    `;
    const linkRes = await runPsql(linkSql);
    assert.equal(linkRes.code, 0, linkRes.stderr);
  }

  // 2. Bucket size limits & MIME type rejections
  {
    const oversizedReceipt = Buffer.alloc(1048576 + 1024, 0xaa);
    const { error } = await clients.treasurerA.storage
      .from('receipts')
      .upload(`${USERS.treasurerA.id}/${crypto.randomUUID()}.jpg`, oversizedReceipt, {
        contentType: 'image/jpeg',
        upsert: false,
      });
    assert.ok(error, 'Expected >1 MB receipt upload to be rejected');
    check('reject_oversized_receipt_over_1mb');
  }

  {
    const oversizedAudio = Buffer.alloc(2097152 + 1024, 0xbb);
    const { error } = await clients.treasurerA.storage
      .from('voice-notes')
      .upload(`${USERS.treasurerA.id}/${crypto.randomUUID()}.m4a`, oversizedAudio, {
        contentType: 'audio/mp4',
        upsert: false,
      });
    assert.ok(error, 'Expected >2 MB voice-note upload to be rejected');
    check('reject_oversized_voice_note_over_2mb');
  }

  {
    const { error } = await clients.treasurerA.storage
      .from('receipts')
      .upload(`${USERS.treasurerA.id}/${crypto.randomUUID()}.jpg`, Buffer.from('<svg/>'), {
        contentType: 'image/svg+xml',
        upsert: false,
      });
    assert.ok(error, 'Expected image/svg+xml in receipts to be rejected');
    check('reject_disallowed_mime_receipts_svg');
  }

  {
    const { error } = await clients.treasurerA.storage
      .from('voice-notes')
      .upload(`${USERS.treasurerA.id}/${crypto.randomUUID()}.m4a`, Buffer.from('OggS'), {
        contentType: 'audio/ogg',
        upsert: false,
      });
    assert.ok(error, 'Expected audio/ogg in voice-notes to be rejected');
    check('reject_disallowed_mime_voice_notes_ogg');
  }

  // 3. Path validation & upsert overwrite rejections for Treasurer A
  {
    const badReceiptPaths = [
      `${USERS.treasurerB.id}/${crypto.randomUUID()}.jpg`, // wrong UID prefix
      `${USERS.treasurerA.id}/not-a-uuid.jpg`, // non-UUID filename
      `${USERS.treasurerA.id}/../${crypto.randomUUID()}.jpg`, // .. traversal
    ];
    for (const badPath of badReceiptPaths) {
      const { error } = await clients.treasurerA.storage
        .from('receipts')
        .upload(badPath, VALID_JPEG, { contentType: 'image/jpeg', upsert: false });
      assert.ok(error, `Expected bad receipt path (${badPath}) to be rejected`);
    }
    check('reject_invalid_receipt_paths_and_traversal');
  }

  {
    const badVoicePaths = [
      `${USERS.treasurerB.id}/${crypto.randomUUID()}.m4a`, // wrong UID prefix
      `${USERS.treasurerA.id}/not-a-uuid.m4a`, // non-UUID filename
      `${USERS.treasurerA.id}/../${crypto.randomUUID()}.m4a`, // .. traversal
    ];
    for (const badPath of badVoicePaths) {
      const { error } = await clients.treasurerA.storage
        .from('voice-notes')
        .upload(badPath, VALID_M4A, { contentType: 'audio/mp4', upsert: false });
      assert.ok(error, `Expected bad voice-note path (${badPath}) to be rejected`);
    }
    check('reject_invalid_voice_note_paths_and_traversal');
  }

  {
    // upsert: true overwrite by Treasurer must fail (UPDATE policy is Admin-only)
    const { error: errReceipt } = await clients.treasurerA.storage
      .from('receipts')
      .upload(activeReceiptPath, VALID_JPEG, { contentType: 'image/jpeg', upsert: true });
    assert.ok(errReceipt, 'Expected Treasurer upsert: true overwrite on receipts to be rejected');

    const { error: errVoice } = await clients.treasurerA.storage
      .from('voice-notes')
      .upload(voiceNoteAPath, VALID_M4A, { contentType: 'audio/mp4', upsert: true });
    assert.ok(errVoice, 'Expected Treasurer upsert: true overwrite on voice-notes to be rejected');
    check('reject_treasurer_upsert_overwrite');
  }

  // 4. Member / Pending / Revoked / Anon cannot upload to either bucket
  for (const roleKey of ['member', 'pending', 'revoked', 'anon']) {
    const uid = USERS[roleKey]?.id ?? USERS.treasurerA.id;
    const { error: errR } = await clients[roleKey].storage
      .from('receipts')
      .upload(`${uid}/${crypto.randomUUID()}.jpg`, VALID_JPEG, {
        contentType: 'image/jpeg',
        upsert: false,
      });
    assert.ok(errR, `Expected ${roleKey} upload to receipts to be rejected`);

    const { error: errV } = await clients[roleKey].storage
      .from('voice-notes')
      .upload(`${uid}/${crypto.randomUUID()}.m4a`, VALID_M4A, {
        contentType: 'audio/mp4',
        upsert: false,
      });
    assert.ok(errV, `Expected ${roleKey} upload to voice-notes to be rejected`);
  }
  check('reject_non_officer_uploads_both_buckets');

  // 5. Member receipts SELECT: active succeeds, unlinked & soft-deleted fail, list() denied/empty
  {
    const { data: signed, error: signErr } = await clients.member.storage
      .from('receipts')
      .createSignedUrl(activeReceiptPath, 300);
    assert.equal(
      signErr,
      null,
      `Expected Member createSignedUrl on active receipt to succeed: ${signErr?.message}`,
    );
    assert.ok(signed?.signedUrl, 'Expected signedUrl string');

    const resp = await fetch(signed.signedUrl);
    assert.equal(
      resp.status,
      200,
      `Expected HTTP 200 fetching signed active receipt, got ${resp.status}`,
    );
    const body = Buffer.from(await resp.arrayBuffer());
    assert.equal(
      Buffer.compare(body, VALID_JPEG),
      0,
      'Downloaded receipt bytes must match uploaded JPEG',
    );
    check('member_signed_url_and_fetch_active_receipt');
  }

  {
    const { error: unlinkedErr } = await clients.member.storage
      .from('receipts')
      .createSignedUrl(unlinkedReceiptPath, 300);
    assert.ok(unlinkedErr, 'Expected Member createSignedUrl on unlinked receipt to fail');

    const { error: deletedErr } = await clients.member.storage
      .from('receipts')
      .createSignedUrl(deletedReceiptPath, 300);
    assert.ok(deletedErr, 'Expected Member createSignedUrl on soft-deleted tx receipt to fail');
    check('member_denied_unlinked_and_soft_deleted_receipts');
  }

  {
    const { data: listRoot, error: listRootErr } = await clients.member.storage
      .from('receipts')
      .list('');
    assert.ok(
      listRootErr !== null || (Array.isArray(listRoot) && listRoot.length === 0),
      `Expected Member list('') on receipts to be denied or empty, got data=${JSON.stringify(listRoot)}`,
    );

    const { data: listFolder, error: listFolderErr } = await clients.member.storage
      .from('receipts')
      .list(USERS.treasurerA.id);
    assert.ok(
      listFolderErr !== null || (Array.isArray(listFolder) && listFolder.length === 0),
      `Expected Member list(uid) on receipts to be denied or empty, got data=${JSON.stringify(listFolder)}`,
    );

    const { data: listFolderT, error: listFolderTErr } = await clients.treasurerA.storage
      .from('receipts')
      .list(USERS.treasurerA.id);
    assert.ok(
      listFolderTErr !== null || (Array.isArray(listFolderT) && listFolderT.length === 0),
      `Expected Treasurer list(uid) on receipts to be denied or empty, got data=${JSON.stringify(listFolderT)}`,
    );

    const { data: listFolderAdmin, error: listFolderAdminErr } = await clients.admin.storage
      .from('receipts')
      .list(USERS.treasurerA.id);
    assert.equal(
      listFolderAdminErr,
      null,
      `Expected Admin list(uid) on receipts to succeed: ${listFolderAdminErr?.message}`,
    );
    assert.equal(
      listFolderAdmin?.length,
      3,
      `Expected Admin list(uid) on receipts to return 3 objects, got ${JSON.stringify(listFolderAdmin)}`,
    );
    check('member_and_treasurer_denied_receipts_listing_admin_allowed');

    // Direct HTTP POST /storage/v1/object/list-v2/receipts check (storage.object.list_v2)
    const callListV2 = async (userId, email, prefix) => {
      const jwt = mintUserJwt(userId, email);
      const res = await fetch(`${SUPABASE_URL}/storage/v1/object/list-v2/receipts`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ prefix, limit: 100 }),
      });
      const json = await res.json().catch(() => ({}));
      return { status: res.status, json };
    };

    for (const [label, uid, email] of [
      ['member', USERS.member.id, 'e2e.member@example.com'],
      ['treasurerA', USERS.treasurerA.id, 'e2e.treasurer.a@example.com'],
    ]) {
      const { status, json } = await callListV2(uid, email, `${USERS.treasurerA.id}/`);
      const objectsCount = Array.isArray(json?.objects) ? json.objects.length : 0;
      const foldersCount = Array.isArray(json?.folders) ? json.folders.length : 0;
      assert.ok(
        status >= 400 || (objectsCount === 0 && foldersCount === 0),
        `Expected ${label} POST /object/list-v2/receipts to be denied or empty, got status=${status} body=${JSON.stringify(json)}`,
      );
    }

    const adminListV2 = await callListV2(USERS.admin.id, adminEmail, `${USERS.treasurerA.id}/`);
    assert.equal(
      adminListV2.status,
      200,
      `Expected Admin POST /object/list-v2/receipts to return 200, got ${adminListV2.status}: ${JSON.stringify(adminListV2.json)}`,
    );
    assert.equal(
      adminListV2.json?.objects?.length,
      3,
      `Expected Admin list-v2 on receipts to return 3 objects, got ${JSON.stringify(adminListV2.json)}`,
    );
    check('member_and_treasurer_denied_receipts_list_v2_admin_allowed');
  }

  // 5b. Pending / Revoked / Anon denied createSignedUrl on active receipt & voice-note
  for (const roleKey of ['pending', 'revoked', 'anon']) {
    const { error: errR } = await clients[roleKey].storage
      .from('receipts')
      .createSignedUrl(activeReceiptPath, 300);
    assert.ok(errR, `Expected ${roleKey} to be denied active receipt signed URL`);

    const { error: errV } = await clients[roleKey].storage
      .from('voice-notes')
      .createSignedUrl(voiceNoteAPath, 300);
    assert.ok(errV, `Expected ${roleKey} to be denied voice-note signed URL`);
  }
  check('pending_revoked_anon_denied_signed_urls');

  // 6. Voice-notes isolation: Treasurer A succeeds on own, Treasurer B & Member denied
  {
    const { data: signedA, error: errA } = await clients.treasurerA.storage
      .from('voice-notes')
      .createSignedUrl(voiceNoteAPath, 300);
    assert.equal(
      errA,
      null,
      `Expected Treasurer A createSignedUrl on own voice-note to succeed: ${errA?.message}`,
    );
    const resp = await fetch(signedA.signedUrl);
    assert.equal(resp.status, 200, `Expected HTTP 200 fetching own voice-note, got ${resp.status}`);
    const body = Buffer.from(await resp.arrayBuffer());
    assert.equal(
      Buffer.compare(body, VALID_M4A),
      0,
      'Downloaded voice-note bytes must match uploaded M4A',
    );
    check('treasurer_a_signed_url_and_fetch_own_voice_note');

    const { error: errB } = await clients.treasurerB.storage
      .from('voice-notes')
      .createSignedUrl(voiceNoteAPath, 300);
    assert.ok(errB, 'Expected Treasurer B to be denied Treasurer A voice-note');

    const { error: errM } = await clients.member.storage
      .from('voice-notes')
      .createSignedUrl(voiceNoteAPath, 300);
    assert.ok(errM, 'Expected Member to be denied voice-note');
    check('cross_treasurer_and_member_denied_voice_notes');
  }

  // 7. Admin can access ALL receipts (active, soft-deleted, unlinked) and ALL voice-notes
  {
    for (const p of [activeReceiptPath, deletedReceiptPath, unlinkedReceiptPath]) {
      const { data, error } = await clients.admin.storage.from('receipts').createSignedUrl(p, 300);
      assert.equal(
        error,
        null,
        `Expected Admin createSignedUrl on receipt (${p}) to succeed: ${error?.message}`,
      );
      assert.ok(data?.signedUrl);
    }
    const { data: vnSigned, error: vnErr } = await clients.admin.storage
      .from('voice-notes')
      .createSignedUrl(voiceNoteAPath, 300);
    assert.equal(
      vnErr,
      null,
      `Expected Admin createSignedUrl on voice-note to succeed: ${vnErr?.message}`,
    );
    assert.ok(vnSigned?.signedUrl);
    check('admin_accesses_all_receipts_and_voice_notes');
  }

  // 8. Non-Admin remove()/update() denied; Admin remove() succeeds
  {
    // Treasurer A remove() on own unlinked receipt & own voice-note must NOT delete
    const { data: rmT1 } = await clients.treasurerA.storage
      .from('receipts')
      .remove([unlinkedReceiptPath]);
    assert.equal(rmT1?.length ?? 0, 0, 'Treasurer A remove() on receipts must delete 0 objects');

    const { data: rmT2 } = await clients.treasurerA.storage
      .from('voice-notes')
      .remove([voiceNoteAPath]);
    assert.equal(rmT2?.length ?? 0, 0, 'Treasurer A remove() on voice-notes must delete 0 objects');

    const { error: updT } = await clients.treasurerA.storage
      .from('receipts')
      .update(unlinkedReceiptPath, VALID_JPEG, { contentType: 'image/png' });
    assert.ok(updT, 'Treasurer A update() on receipts must be rejected');

    const { data: rmM } = await clients.member.storage.from('receipts').remove([activeReceiptPath]);
    assert.equal(rmM?.length ?? 0, 0, 'Member remove() on receipts must delete 0 objects');
    check('non_admin_remove_and_update_denied');

    // Verify objects still exist, then Admin remove() succeeds
    const { data: rmAdminR, error: rmAdminRErr } = await clients.admin.storage
      .from('receipts')
      .remove([unlinkedReceiptPath]);
    assert.equal(
      rmAdminRErr,
      null,
      `Expected Admin remove() on receipt to succeed: ${rmAdminRErr?.message}`,
    );
    assert.equal(rmAdminR?.length, 1, 'Admin remove() on receipt must delete 1 object');

    const { data: rmAdminV, error: rmAdminVErr } = await clients.admin.storage
      .from('voice-notes')
      .remove([voiceNoteAPath]);
    assert.equal(
      rmAdminVErr,
      null,
      `Expected Admin remove() on voice-note to succeed: ${rmAdminVErr?.message}`,
    );
    assert.equal(rmAdminV?.length, 1, 'Admin remove() on voice-note must delete 1 object');
    check('admin_remove_succeeds');
  }

  console.log(JSON.stringify({ ok: true, passed: results.length, results }, null, 2));
}

try {
  await runTests();
} finally {
  await cleanupFixtures();
}

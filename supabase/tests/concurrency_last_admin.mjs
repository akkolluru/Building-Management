import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

const ADMIN_A_ID = 'aaaa0001-0000-0000-0000-000000000001';
const ADMIN_B_ID = 'aaaa0002-0000-0000-0000-000000000002';
const PENDING_C_ID = 'aaaa0003-0000-0000-0000-000000000003';
const TOCTOU_CATEGORY_SLUG = 'toctou_race_cat';

/**
 * Runs a SQL script via `psql` and captures stdout, stderr, exit code, and duration.
 * Optionally invokes `onStdoutChunk` while the child process is still running.
 */
function runPsql(sql, { onStdoutChunk } = {}) {
  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    const child = spawn(
      'psql',
      [DATABASE_URL, '--no-psqlrc', '--tuples-only', '--no-align', '-v', 'ON_ERROR_STOP=1'],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout += text;
      if (onStdoutChunk) {
        onStdoutChunk(text, stdout);
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code: code ?? 1,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        durationMs: Date.now() - startedAt,
      });
    });

    child.stdin.write(sql);
    child.stdin.end();
  });
}

function buildJwtSetupSql(actorId) {
  return `
    SELECT set_config('request.jwt.claim.sub', '${actorId}', true);
    SELECT set_config(
      'request.jwt.claims',
      json_build_object('sub', '${actorId}', 'role', 'authenticated')::text,
      true
    );
    SET LOCAL ROLE authenticated;
  `;
}

async function cleanupFixtures() {
  const sql = `
    DELETE FROM public.audit_logs
    WHERE entity_id IN ('${ADMIN_A_ID}', '${ADMIN_B_ID}', '${PENDING_C_ID}')
       OR actor_id IN ('${ADMIN_A_ID}', '${ADMIN_B_ID}', '${PENDING_C_ID}')
       OR (entity_type = 'category' AND after_json->>'slug' = '${TOCTOU_CATEGORY_SLUG}');
    DELETE FROM public.categories WHERE slug = '${TOCTOU_CATEGORY_SLUG}';
    DELETE FROM public.users WHERE id IN ('${ADMIN_A_ID}', '${ADMIN_B_ID}', '${PENDING_C_ID}');
    DELETE FROM auth.users WHERE id IN ('${ADMIN_A_ID}', '${ADMIN_B_ID}', '${PENDING_C_ID}');
  `;
  const res = await runPsql(sql);
  if (res.code !== 0) {
    throw new Error(`Fixture cleanup failed: ${res.stderr}`);
  }
}

async function setupFixtures({ includePendingC }) {
  const existingAdmins = await runPsql(
    `SELECT count(*)::int FROM public.users WHERE role = 'admin' AND id NOT IN ('${ADMIN_A_ID}', '${ADMIN_B_ID}');`,
  );
  assert.equal(existingAdmins.code, 0, existingAdmins.stderr);
  assert.equal(
    Number(existingAdmins.stdout),
    0,
    'Expected 0 non-test admin rows before concurrency test (run against reset local DB).',
  );

  const bootstrapRes = await runPsql(
    `SELECT initial_admin_email FROM public.internal_bootstrap_config WHERE id = 1;`,
  );
  assert.equal(bootstrapRes.code, 0, bootstrapRes.stderr);
  const bootstrapEmail = bootstrapRes.stdout.trim();
  assert.ok(bootstrapEmail.length > 0, 'internal_bootstrap_config.initial_admin_email must exist');

  const pendingRowSql = includePendingC
    ? `,
      (
        '${PENDING_C_ID}', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'pending.c@example.com', now(),
        '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Pending User C"}'::jsonb,
        now(), now()
      )`
    : '';

  const sql = `
    BEGIN;
    INSERT INTO auth.users (
      id, instance_id, aud, role, email, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at
    )
    VALUES
      (
        '${ADMIN_A_ID}', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', '${bootstrapEmail.replace(/'/g, "''")}', now(),
        '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Concurrent Admin A"}'::jsonb,
        now(), now()
      ),
      (
        '${ADMIN_B_ID}', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'concurrent.admin.b@example.com', now(),
        '{"provider":"google"}'::jsonb, '{"email_verified":true,"full_name":"Concurrent Admin B"}'::jsonb,
        now(), now()
      )${pendingRowSql};

    ${buildJwtSetupSql(ADMIN_A_ID)}

    SELECT role
    FROM public.admin_manage_user(
      '${ADMIN_B_ID}',
      'admin',
      NULL,
      NULL,
      'Promote second admin for concurrency test'
    );
    RESET ROLE;
    COMMIT;
  `;

  const setupRes = await runPsql(sql);
  assert.equal(setupRes.code, 0, `Fixture setup failed: ${setupRes.stderr}`);

  const adminCount = await runPsql(
    `SELECT count(*)::int FROM public.users WHERE role = 'admin' AND id IN ('${ADMIN_A_ID}', '${ADMIN_B_ID}');`,
  );
  assert.equal(adminCount.code, 0, adminCount.stderr);
  assert.equal(Number(adminCount.stdout), 2, 'Expected exactly 2 admins before concurrent race');
}

async function runSynchronizedRace(session1Sql, session2Sql) {
  let resolveSession1Locked;
  const session1LockedPromise = new Promise((resolve) => {
    resolveSession1Locked = resolve;
  });
  let signaled = false;

  const session1Promise = runPsql(session1Sql, {
    onStdoutChunk: (_chunk, accumulated) => {
      if (!signaled && accumulated.includes('SESSION_1_LOCKED')) {
        signaled = true;
        resolveSession1Locked();
      }
    },
  });

  await Promise.race([
    session1LockedPromise,
    session1Promise.then((res) => {
      throw new Error(
        `Session 1 exited before locking (${res.code}): stdout=${res.stdout} stderr=${res.stderr}`,
      );
    }),
  ]);

  const session2Result = await runPsql(session2Sql);
  const session1Result = await session1Promise;

  return { session1Result, session2Result };
}

async function runLastAdminRace() {
  await cleanupFixtures();
  await setupFixtures({ includePendingC: false });

  const session1Sql = `
    \\set VERBOSITY verbose
    BEGIN;
    ${buildJwtSetupSql(ADMIN_A_ID)}
    SELECT role
    FROM public.admin_manage_user(
      '${ADMIN_A_ID}',
      'member',
      NULL,
      NULL,
      'Concurrent session 1 demotes Admin A'
    );
    RESET ROLE;
    \\echo SESSION_1_LOCKED
    SELECT pg_catalog.pg_sleep(1.5);
    COMMIT;
  `;

  const session2Sql = `
    \\set VERBOSITY verbose
    BEGIN;
    ${buildJwtSetupSql(ADMIN_B_ID)}
    SELECT role
    FROM public.admin_manage_user(
      '${ADMIN_B_ID}',
      'member',
      NULL,
      NULL,
      'Concurrent session 2 demotes Admin B'
    );
    RESET ROLE;
    COMMIT;
  `;

  const { session1Result, session2Result } = await runSynchronizedRace(session1Sql, session2Sql);

  assert.equal(
    session1Result.code,
    0,
    `Session 1 should succeed demoting Admin A while Admin B remains: ${session1Result.stderr}`,
  );
  assert.ok(
    session1Result.stdout.includes('member'),
    `Expected Session 1 output to return member, got: ${session1Result.stdout}`,
  );

  assert.notEqual(
    session2Result.code,
    0,
    'Session 2 must fail with LAST_ADMIN_PROTECTED instead of creating a zero-admin state',
  );
  assert.ok(
    session2Result.stderr.includes('P0001') &&
      session2Result.stderr.includes('LAST_ADMIN_PROTECTED'),
    `Expected Session 2 stderr to contain P0001 and LAST_ADMIN_PROTECTED, got: ${session2Result.stderr}`,
  );
  assert.ok(
    session2Result.durationMs >= 1000,
    `Expected Session 2 (${session2Result.durationMs}ms) to block behind Session 1 lock`,
  );

  const finalState = await runPsql(`
    SELECT id::text || ':' || role
    FROM public.users
    WHERE id IN ('${ADMIN_A_ID}', '${ADMIN_B_ID}')
    ORDER BY id ASC;
  `);
  assert.equal(finalState.code, 0, finalState.stderr);
  assert.deepEqual(finalState.stdout.split('\n'), [`${ADMIN_A_ID}:member`, `${ADMIN_B_ID}:admin`]);

  return {
    name: 'last_admin_race',
    session1DurationMs: session1Result.durationMs,
    session2DurationMs: session2Result.durationMs,
    session2Error: 'P0001: LAST_ADMIN_PROTECTED',
    remainingAdmin: ADMIN_B_ID,
  };
}

async function runToctouUserManageRace() {
  await cleanupFixtures();
  await setupFixtures({ includePendingC: true });

  const session1Sql = `
    \\set VERBOSITY verbose
    BEGIN;
    ${buildJwtSetupSql(ADMIN_A_ID)}
    SELECT role
    FROM public.admin_manage_user(
      '${ADMIN_B_ID}',
      'revoked',
      NULL,
      NULL,
      'Session 1 revokes Admin B'
    );
    RESET ROLE;
    \\echo SESSION_1_LOCKED
    SELECT pg_catalog.pg_sleep(1.5);
    COMMIT;
  `;

  const session2Sql = `
    \\set VERBOSITY verbose
    BEGIN;
    ${buildJwtSetupSql(ADMIN_B_ID)}
    SELECT role
    FROM public.admin_manage_user(
      '${PENDING_C_ID}',
      'admin',
      NULL,
      NULL,
      'TOCTOU attempt by Admin B to promote Pending User C'
    );
    RESET ROLE;
    COMMIT;
  `;

  const { session1Result, session2Result } = await runSynchronizedRace(session1Sql, session2Sql);

  assert.equal(
    session1Result.code,
    0,
    `Session 1 should succeed revoking Admin B: ${session1Result.stderr}`,
  );
  assert.ok(
    session1Result.stdout.includes('revoked'),
    `Expected Session 1 output to return revoked, got: ${session1Result.stdout}`,
  );

  assert.notEqual(
    session2Result.code,
    0,
    'Session 2 must be rejected with 42501 after Admin B is revoked by Session 1',
  );
  assert.ok(
    session2Result.stderr.includes('42501'),
    `Expected Session 2 stderr to contain SQLSTATE 42501, got: ${session2Result.stderr}`,
  );
  assert.ok(
    session2Result.durationMs >= 1000,
    `Expected Session 2 (${session2Result.durationMs}ms) to block behind Session 1 lock`,
  );

  const finalState = await runPsql(`
    SELECT id::text || ':' || role
    FROM public.users
    WHERE id IN ('${ADMIN_A_ID}', '${ADMIN_B_ID}', '${PENDING_C_ID}')
    ORDER BY id ASC;
  `);
  assert.equal(finalState.code, 0, finalState.stderr);
  assert.deepEqual(finalState.stdout.split('\n'), [
    `${ADMIN_A_ID}:admin`,
    `${ADMIN_B_ID}:revoked`,
    `${PENDING_C_ID}:pending`,
  ]);

  return {
    name: 'toctou_admin_manage_user_race',
    session1DurationMs: session1Result.durationMs,
    session2DurationMs: session2Result.durationMs,
    session2Error: '42501',
    pendingUserCRole: 'pending',
  };
}

async function runToctouCategoryRace() {
  await cleanupFixtures();
  await setupFixtures({ includePendingC: false });

  const session1Sql = `
    \\set VERBOSITY verbose
    BEGIN;
    ${buildJwtSetupSql(ADMIN_A_ID)}
    SELECT role
    FROM public.admin_manage_user(
      '${ADMIN_B_ID}',
      'revoked',
      NULL,
      NULL,
      'Session 1 revokes Admin B before category create'
    );
    RESET ROLE;
    \\echo SESSION_1_LOCKED
    SELECT pg_catalog.pg_sleep(1.5);
    COMMIT;
  `;

  const session2Sql = `
    \\set VERBOSITY verbose
    BEGIN;
    ${buildJwtSetupSql(ADMIN_B_ID)}
    SELECT slug
    FROM public.admin_manage_category(
      '{"slug":"${TOCTOU_CATEGORY_SLUG}","name":"TOCTOU Cat","kind":"debit"}'::jsonb,
      'TOCTOU attempt by Admin B to create category'
    );
    RESET ROLE;
    COMMIT;
  `;

  const { session1Result, session2Result } = await runSynchronizedRace(session1Sql, session2Sql);

  assert.equal(
    session1Result.code,
    0,
    `Session 1 should succeed revoking Admin B: ${session1Result.stderr}`,
  );
  assert.notEqual(
    session2Result.code,
    0,
    'Session 2 admin_manage_category must fail with 42501 after Admin B is revoked',
  );
  assert.ok(
    session2Result.stderr.includes('42501'),
    `Expected Session 2 stderr to contain SQLSTATE 42501, got: ${session2Result.stderr}`,
  );
  assert.ok(
    session2Result.durationMs >= 1000,
    `Expected Session 2 (${session2Result.durationMs}ms) to block on FOR SHARE behind Session 1`,
  );

  const catCount = await runPsql(
    `SELECT count(*)::int FROM public.categories WHERE slug = '${TOCTOU_CATEGORY_SLUG}';`,
  );
  assert.equal(catCount.code, 0, catCount.stderr);
  assert.equal(Number(catCount.stdout), 0, 'TOCTOU category must not be created');

  return {
    name: 'toctou_admin_manage_category_race',
    session1DurationMs: session1Result.durationMs,
    session2DurationMs: session2Result.durationMs,
    session2Error: '42501',
    createdCategoryCount: 0,
  };
}

async function main() {
  try {
    const results = [
      await runLastAdminRace(),
      await runToctouUserManageRace(),
      await runToctouCategoryRace(),
    ];
    console.log(JSON.stringify({ ok: true, results }));
  } finally {
    await cleanupFixtures();
  }
}

await main();

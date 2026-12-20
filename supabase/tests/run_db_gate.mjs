import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

function runCommand(command, args, { capture = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: repoRoot,
      env: process.env,
      stdio: capture ? ['inherit', 'pipe', 'pipe'] : 'inherit',
    });

    let stdout = '';
    let stderr = '';

    if (capture) {
      child.stdout.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        stdout += text;
        process.stdout.write(text);
      });
      child.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        stderr += text;
        process.stderr.write(text);
      });
    }

    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function printBanner(title) {
  const line = '='.repeat(72);
  console.log(`\n${line}\n${title}\n${line}`);
}

const SUITES = [
  {
    name: '1/5 pgTAP Database Test Suite (01..11)',
    command: 'supabase',
    args: ['test', 'db'],
    checkPgTapZeroSkipped: true,
  },
  {
    name: '2/5 Last-Admin Concurrency Test',
    command: 'node',
    args: ['supabase/tests/concurrency_last_admin.mjs'],
  },
  {
    name: '3/5 Storage Buckets & RLS Integration Test',
    command: 'node',
    args: ['supabase/tests/storage_rls.mjs'],
  },
  {
    name: '4/5 Read RPC Parity & EXPLAIN ANALYZE Benchmark',
    command: 'node',
    args: ['supabase/tests/parity_read_rpcs.mjs'],
  },
  {
    name: '5/5 DATA-14 Live 6-Role Matrix & Multi-Month Golden-Fixture Parity',
    command: 'node',
    args: ['supabase/tests/data14_parity_and_matrix.mjs'],
  },
];

async function main() {
  const gateStart = performance.now();

  printBanner('PREP: Building @repo/shared');
  const buildRes = await runCommand('pnpm', ['--filter', '@repo/shared', 'build']);
  if (buildRes.code !== 0) {
    console.error(`\n[DB GATE FAIL] @repo/shared build exited with code ${buildRes.code}`);
    process.exit(buildRes.code);
  }

  let passedCount = 0;

  for (const suite of SUITES) {
    printBanner(`RUN: ${suite.name}`);
    const t0 = performance.now();
    const res = await runCommand(suite.command, suite.args, {
      capture: Boolean(suite.checkPgTapZeroSkipped),
    });

    if (res.code !== 0) {
      console.error(`\n[DB GATE FAIL] ${suite.name} exited with code ${res.code}`);
      process.exit(res.code);
    }

    if (suite.checkPgTapZeroSkipped) {
      const combined = `${res.stdout}\n${res.stderr}`;
      if (/\bskipped\b|#\s*SKIP\b/i.test(combined)) {
        console.error(`\n[DB GATE FAIL] ${suite.name} reported skipped tests (0 skipped required)`);
        process.exit(1);
      }
      if (!/Result:\s*PASS/.test(combined)) {
        console.error(`\n[DB GATE FAIL] ${suite.name} did not report "Result: PASS"`);
        process.exit(1);
      }
    }

    const elapsedSec = ((performance.now() - t0) / 1000).toFixed(2);
    passedCount += 1;
    console.log(`[PASS] ${suite.name} (${elapsedSec}s)`);
  }

  const totalSec = ((performance.now() - gateStart) / 1000).toFixed(2);
  printBanner(`DB GATE PASS: ${passedCount}/${SUITES.length} suites passed (${totalSec}s)`);
}

main().catch((err) => {
  console.error('\n[DB GATE ERROR]', err);
  process.exit(1);
});

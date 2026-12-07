import { execFileSync } from 'node:child_process';
import { defineConfig, devices } from '@playwright/test';

interface SupabaseEnv {
  url: string;
  anonKey: string;
  serviceRoleKey: string;
}

function resolveSupabaseEnv(): SupabaseEnv {
  const envUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const envAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  const envServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

  if (envUrl && envAnon && envServiceRole) {
    return {
      url: envUrl,
      anonKey: envAnon,
      serviceRoleKey: envServiceRole,
    };
  }

  const raw = execFileSync('supabase', ['status', '-o', 'json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const parsed = JSON.parse(raw) as {
    API_URL?: string;
    ANON_KEY?: string;
    SERVICE_ROLE_KEY?: string;
  };

  if (!parsed.API_URL || !parsed.ANON_KEY || !parsed.SERVICE_ROLE_KEY) {
    throw new Error('Local Supabase env missing from `supabase status -o json`.');
  }

  process.env.NEXT_PUBLIC_SUPABASE_URL = parsed.API_URL;
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = parsed.ANON_KEY;
  process.env.SUPABASE_SERVICE_ROLE_KEY = parsed.SERVICE_ROLE_KEY;

  return {
    url: parsed.API_URL,
    anonKey: parsed.ANON_KEY,
    serviceRoleKey: parsed.SERVICE_ROLE_KEY,
  };
}

const supabaseEnv = resolveSupabaseEnv();
const serverPort = Number(process.env.PLAYWRIGHT_PORT ?? process.env.PORT ?? '3000');
const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? `http://127.0.0.1:${serverPort}`;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  outputDir: '.playwright-results',
  timeout: 45_000,
  expect: {
    timeout: 10_000,
  },
  use: {
    baseURL,
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command: `pnpm exec next build && pnpm exec next start -H 127.0.0.1 -p ${serverPort}`,
    url: `${baseURL}/login`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      NEXT_PUBLIC_SUPABASE_URL: supabaseEnv.url,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: supabaseEnv.anonKey,
      SUPABASE_SERVICE_ROLE_KEY: supabaseEnv.serviceRoleKey,
    },
  },
});

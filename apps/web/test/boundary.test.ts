import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(TEST_DIR, '..');
const REPO_ROOT = resolve(WEB_ROOT, '../..');
const WEB_SRC_DIR = join(WEB_ROOT, 'src');

function collectSourceFiles(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
    } else if (entry.isFile() && /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
      files.push(fullPath);
    }
  }
  return files;
}

describe('security boundaries and vercel config', () => {
  it('ensures no client-side or non-server-only file imports service-role or SUPABASE_SERVICE_ROLE_KEY', () => {
    const files = collectSourceFiles(WEB_SRC_DIR);

    for (const filePath of files) {
      const content = readFileSync(filePath, 'utf8');
      const relative = filePath.replace(`${WEB_SRC_DIR}/`, '');
      const isUseClient = /^\s*['"]use client['"]/.test(content);

      if (isUseClient) {
        expect(content).not.toContain('service-role');
        expect(content).not.toContain('server-env');
        expect(content).not.toContain('SUPABASE_SERVICE_ROLE_KEY');
        expect(content).not.toContain('CRON_SECRET');
      }

      if (relative !== 'lib/server-env.ts') {
        expect(content).not.toMatch(/process\.env\.SUPABASE_SERVICE_ROLE_KEY/);
        expect(content).not.toMatch(/process\.env\.CRON_SECRET/);
        expect(content).not.toMatch(/process\.env\.GEMINI_API_KEY/);
      }

      if (relative !== 'lib/supabase/service-role.ts' && relative !== 'lib/server-env.ts') {
        expect(content).not.toContain('getServiceRoleKey');
      }
    }
  });

  it('keeps createServiceRoleClient strictly private inside service-role.ts', async () => {
    const serviceRoleModule = await import('@/lib/supabase/service-role');
    expect(Object.keys(serviceRoleModule).sort()).toEqual([
      'adminRevokeGlobalSignOut',
      'cleanupOrphanedStorageObjects',
      'createAiParseLogViaServiceRole',
      'probeDatabaseHealth',
    ]);

    const source = readFileSync(join(WEB_SRC_DIR, 'lib/supabase/service-role.ts'), 'utf8');
    expect(source).toContain("import 'server-only'");
    expect(source).not.toMatch(/export\s+(async\s+)?function\s+createServiceRoleClient/);
  });

  it('enforces server-only marker on server-env.ts, clients.ts, and api-auth.ts', () => {
    for (const relPath of [
      'lib/server-env.ts',
      'lib/supabase/clients.ts',
      'lib/supabase/service-role.ts',
      'lib/api-auth.ts',
    ]) {
      const source = readFileSync(join(WEB_SRC_DIR, relPath), 'utf8');
      expect(source).toContain("import 'server-only'");
    }
  });

  it('pins vercel.json to bom1 and the two expected Hobby cron jobs', () => {
    const vercelConfig = JSON.parse(readFileSync(join(REPO_ROOT, 'vercel.json'), 'utf8')) as {
      regions: string[];
      crons: Array<{ path: string; schedule: string }>;
    };

    expect(vercelConfig.regions).toEqual(['bom1']);
    expect(vercelConfig.crons).toEqual([
      { path: '/api/health', schedule: '0 4 */3 * *' },
      { path: '/api/cron/cleanup-orphans', schedule: '0 3 */3 * *' },
    ]);
  });
});

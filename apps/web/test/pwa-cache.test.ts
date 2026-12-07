import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { clearPwaCaches, PWA_CLEAR_CACHES_MESSAGE } from '@/lib/pwa/cache';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = resolve(TEST_DIR, '../public');

describe('PWA cache clearing & static-shell-only service worker invariants', () => {
  it('posts CLEAR_CACHES to active SW controller, unregisters SWs, and deletes every Cache Storage key', async () => {
    const postMessage = vi.fn();
    const unregister = vi.fn().mockResolvedValue(true);
    const deletedKeys: string[] = [];
    const cacheStorage = {
      keys: vi.fn().mockResolvedValue(['apt-ledger-static-v1', 'legacy-cache-v0']),
      delete: vi.fn().mockImplementation(async (key: string) => {
        deletedKeys.push(key);
        return true;
      }),
    };

    const deletedCount = await clearPwaCaches({
      swContainer: {
        controller: { postMessage },
        getRegistrations: vi.fn().mockResolvedValue([{ unregister }]),
      },
      cacheStorage,
    });

    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith(PWA_CLEAR_CACHES_MESSAGE);
    expect(unregister).toHaveBeenCalledTimes(1);
    expect(deletedKeys).toEqual(['apt-ledger-static-v1', 'legacy-cache-v0']);
    expect(deletedCount).toBe(2);
  });

  it('never throws when SW postMessage fails or Cache Storage is unavailable', async () => {
    const postMessage = vi.fn(() => {
      throw new Error('SW detached');
    });
    const cacheStorage = {
      keys: vi.fn().mockResolvedValue(['apt-ledger-static-v1']),
      delete: vi.fn().mockResolvedValue(true),
    };

    const deletedCount = await clearPwaCaches({
      swController: { postMessage },
      cacheStorage,
    });
    expect(deletedCount).toBe(1);

    const noCacheResult = await clearPwaCaches({
      swController: null,
      cacheStorage: null,
    });
    expect(noCacheResult).toBe(0);
  });

  it('audits public/sw.js to ensure strict static-shell-only caching and CLEAR_CACHES support', () => {
    const swSource = readFileSync(join(PUBLIC_DIR, 'sw.js'), 'utf8');

    expect(swSource).toContain("const STATIC_CACHE = 'apt-ledger-static-v1'");
    expect(swSource).toContain('/manifest.webmanifest');
    expect(swSource).toContain('/icons/icon-192.png');
    expect(swSource).toContain('/icons/icon-512.png');
    expect(swSource).toContain('/icons/icon-maskable-512.png');
    expect(swSource).toContain('/_next/static/');
    expect(swSource).toContain("request.mode === 'navigate'");
    expect(swSource).toContain("request.destination === 'document'");
    expect(swSource).toContain("acceptHeader.includes('text/html')");
    expect(swSource).toContain("acceptHeader.includes('text/x-component')");
    expect(swSource).toContain("request.headers.get('rsc') === '1'");
    expect(swSource).toContain("url.searchParams.has('_rsc')");
    expect(swSource).toContain("url.search === ''");
    expect(swSource).toContain('url.origin !== self.location.origin');
    expect(swSource).toContain("'/api/'");
    expect(swSource).toContain("'/auth/'");
    expect(swSource).toContain("'/rest/'");
    expect(swSource).toContain("'/storage/'");
    expect(swSource).toContain('networkResponse.status === 200');
    expect(swSource).toContain("networkResponse.type === 'basic'");
    expect(swSource).toContain("!cacheControl.includes('no-store')");
    expect(swSource).toContain("event.data.type === 'CLEAR_CACHES'");
  });

  it('audits public/manifest.webmanifest required installability fields', () => {
    const raw = readFileSync(join(PUBLIC_DIR, 'manifest.webmanifest'), 'utf8');
    const manifest = JSON.parse(raw) as {
      id: string;
      name: string;
      short_name: string;
      start_url: string;
      scope: string;
      display: string;
      icons: Array<{ src: string; sizes: string; type: string; purpose: string }>;
    };

    expect(manifest.id).toBe('/m');
    expect(manifest.name).toBe('Apartment Maintenance Ledger');
    expect(manifest.short_name).toBe('Apt Ledger');
    expect(manifest.start_url).toBe('/m');
    expect(manifest.scope).toBe('/');
    expect(manifest.display).toBe('standalone');
    expect(manifest.icons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ src: '/icons/icon-192.png', sizes: '192x192', purpose: 'any' }),
        expect.objectContaining({ src: '/icons/icon-512.png', sizes: '512x512', purpose: 'any' }),
        expect.objectContaining({
          src: '/icons/icon-maskable-512.png',
          sizes: '512x512',
          purpose: 'maskable',
        }),
      ]),
    );
  });
});

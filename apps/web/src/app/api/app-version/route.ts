import { isIP } from 'node:net';
import { type AppVersionResponseDto, AppVersionResponseSchema } from '@repo/shared';
import { NextResponse } from 'next/server';
import { createSlidingWindowRateLimiter, jsonNoStore } from '@/lib/api-auth';
import { createAnonClient } from '@/lib/supabase/clients';

export const dynamic = 'force-dynamic';

const APP_RELEASE_CONFIG_COLUMNS =
  'latest_apk_version_code, latest_apk_version_name, latest_apk_url, latest_apk_sha256, release_notes';
const APP_VERSION_CACHE_TTL_MS = 60_000;

const appVersionRateLimiter = createSlidingWindowRateLimiter({
  maxRequests: 60,
  windowMs: 60_000,
  maxKeys: 10_000,
});

let cachedReleaseConfig: { data: AppVersionResponseDto; expiresAt: number } | null = null;
let enableCacheInTest = false;

/** Resets the in-memory response cache and rate limiter between unit tests. */
export function resetAppVersionGuardForTest(options?: { enableCacheInTest?: boolean }): void {
  cachedReleaseConfig = null;
  appVersionRateLimiter.reset();
  enableCacheInTest = options?.enableCacheInTest ?? false;
}

function normalizeValidIp(raw: string | null | undefined): string | null {
  const candidate = raw?.trim();
  if (!candidate) {
    return null;
  }
  return isIP(candidate) !== 0 ? candidate.toLowerCase() : null;
}

function extractRightmostValidIp(headerValue: string | null): string | null {
  if (!headerValue) {
    return null;
  }
  const parts = headerValue.split(',');
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const valid = normalizeValidIp(parts[i]);
    if (valid) {
      return valid;
    }
  }
  return null;
}

function extractClientIp(request?: Request): string {
  if (!request) {
    return 'unknown';
  }
  const vercelForwarded = extractRightmostValidIp(request.headers.get('x-vercel-forwarded-for'));
  if (vercelForwarded) {
    return vercelForwarded;
  }
  const realIp = normalizeValidIp(request.headers.get('x-real-ip'));
  if (realIp) {
    return realIp;
  }
  const forwardedFor = extractRightmostValidIp(request.headers.get('x-forwarded-for'));
  if (forwardedFor) {
    return forwardedFor;
  }
  return 'unknown';
}

export async function GET(request?: Request): Promise<NextResponse> {
  const clientIp = extractClientIp(request);
  const rateLimit = appVersionRateLimiter.check(clientIp);
  if (!rateLimit.allowed) {
    return jsonNoStore(
      { error: 'Too many requests. Please retry later.' },
      { status: 429, headers: { 'Retry-After': String(rateLimit.retryAfterSec) } },
    );
  }

  const cacheEnabled = process.env.NODE_ENV !== 'test' || enableCacheInTest;
  if (cacheEnabled && cachedReleaseConfig && cachedReleaseConfig.expiresAt > Date.now()) {
    return NextResponse.json(cachedReleaseConfig.data, {
      status: 200,
      headers: {
        'Cache-Control': 'public, max-age=300',
      },
    });
  }

  let rawRow: unknown;

  try {
    const supabase = createAnonClient();
    const { data, error } = await supabase
      .from('app_release_config')
      .select(APP_RELEASE_CONFIG_COLUMNS)
      .eq('id', 1)
      .maybeSingle();

    if (error) {
      console.error('GET /api/app-version database query failed:', error.code ?? 'UNKNOWN');
      return jsonNoStore({ error: 'Unable to load app release metadata.' }, { status: 500 });
    }

    if (!data) {
      console.error('GET /api/app-version singleton row missing in app_release_config.');
      return jsonNoStore({ error: 'Unable to load app release metadata.' }, { status: 500 });
    }

    rawRow = data;
  } catch {
    console.error('GET /api/app-version encountered an unexpected error.');
    return jsonNoStore({ error: 'Unable to load app release metadata.' }, { status: 500 });
  }

  const parsed = AppVersionResponseSchema.safeParse(rawRow);
  if (!parsed.success) {
    console.error('GET /api/app-version payload failed schema validation.');
    return jsonNoStore({ error: 'Invalid app release metadata.' }, { status: 500 });
  }

  if (cacheEnabled) {
    cachedReleaseConfig = {
      data: parsed.data,
      expiresAt: Date.now() + APP_VERSION_CACHE_TTL_MS,
    };
  }

  return NextResponse.json(parsed.data, {
    status: 200,
    headers: {
      'Cache-Control': 'public, max-age=300',
    },
  });
}

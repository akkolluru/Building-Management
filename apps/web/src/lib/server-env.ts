import 'server-only';

/**
 * Reads and validates SUPABASE_SERVICE_ROLE_KEY at runtime.
 * Fails closed if missing or whitespace-only.
 */
export function getServiceRoleKey(): string {
  const value = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!value) {
    throw new Error('Missing or empty SUPABASE_SERVICE_ROLE_KEY environment variable.');
  }
  return value;
}

/**
 * Reads and validates CRON_SECRET at runtime.
 * Fails closed if missing or whitespace-only.
 */
export function getCronSecret(): string {
  const value = process.env.CRON_SECRET?.trim();
  if (!value) {
    throw new Error('Missing or empty CRON_SECRET environment variable.');
  }
  return value;
}

export interface GeminiEnvConfig {
  apiKey: string;
  primaryModel: string;
  fallbackModel: string;
}

const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_GEMINI_FALLBACK_MODEL = 'gemini-flash-lite-latest';

/**
 * Reads and validates Gemini API server configuration at runtime.
 * Fails closed if GEMINI_API_KEY is missing or whitespace-only.
 */
export function getGeminiConfig(): GeminiEnvConfig {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('Missing or empty GEMINI_API_KEY environment variable.');
  }
  const primaryModel = process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
  const fallbackModel = process.env.GEMINI_FALLBACK_MODEL?.trim() || DEFAULT_GEMINI_FALLBACK_MODEL;
  return {
    apiKey,
    primaryModel,
    fallbackModel,
  };
}

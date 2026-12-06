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

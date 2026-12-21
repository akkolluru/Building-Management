import { UserRoleSchema } from '@repo/shared';
import type { SupportedStorage } from '@supabase/supabase-js';
import type * as ExpoSecureStore from 'expo-secure-store';
import type { CachedUserProfile } from '../contracts/index.js';

export const CACHED_USER_PROFILE_KEY = 'bm.auth.cached_user_profile.v1' as const;
export const SUPABASE_KEYS_INDEX_KEY = 'bm.auth.supabase_keys_index.v1' as const;

export interface SecureStoreDriver {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

const VALID_SECURE_STORE_KEY_CHAR = /[^A-Za-z0-9._-]/g;

/**
 * Sanitizes a key so it satisfies expo-secure-store's [A-Za-z0-9._-]+ constraint.
 */
export function sanitizeSecureStoreKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.length === 0) {
    throw new Error('SecureStore key must not be empty.');
  }
  return trimmed.replace(VALID_SECURE_STORE_KEY_CHAR, '_');
}

/**
 * Creates a lazy driver backed by expo-secure-store so importing this module
 * in Node/Vitest does not evaluate native React Native bindings.
 */
export function createExpoSecureStoreDriver(): SecureStoreDriver {
  let modulePromise: Promise<typeof ExpoSecureStore> | null = null;

  const loadModule = (): Promise<typeof ExpoSecureStore> => {
    if (modulePromise === null) {
      modulePromise = import('expo-secure-store');
    }
    return modulePromise;
  };

  return {
    async getItemAsync(key: string): Promise<string | null> {
      const secureStore = await loadModule();
      return secureStore.getItemAsync(key);
    },
    async setItemAsync(key: string, value: string): Promise<void> {
      const secureStore = await loadModule();
      await secureStore.setItemAsync(key, value);
    },
    async deleteItemAsync(key: string): Promise<void> {
      const secureStore = await loadModule();
      await secureStore.deleteItemAsync(key);
    },
  };
}

/**
 * Deterministic in-memory SecureStoreDriver for unit tests.
 */
export function createInMemorySecureStoreDriver(
  initialEntries?: Readonly<Record<string, string>>,
): SecureStoreDriver & { dump(): Record<string, string> } {
  const store = new Map<string, string>(
    initialEntries !== undefined ? Object.entries(initialEntries) : [],
  );

  return {
    async getItemAsync(key: string): Promise<string | null> {
      return store.get(key) ?? null;
    },
    async setItemAsync(key: string, value: string): Promise<void> {
      store.set(key, value);
    },
    async deleteItemAsync(key: string): Promise<void> {
      store.delete(key);
    },
    dump(): Record<string, string> {
      return Object.fromEntries(store.entries());
    },
  };
}

function isValidCachedUserProfile(value: unknown): value is CachedUserProfile {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate['user_id'] !== 'string' ||
    candidate['user_id'].length === 0 ||
    typeof candidate['email'] !== 'string' ||
    typeof candidate['full_name'] !== 'string' ||
    typeof candidate['cached_at_iso'] !== 'string'
  ) {
    return false;
  }
  if (candidate['flat_id'] !== null && typeof candidate['flat_id'] !== 'string') {
    return false;
  }
  return UserRoleSchema.safeParse(candidate['role']).success;
}

export interface AuthSecretStore extends SupportedStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getCachedUserProfile(): Promise<CachedUserProfile | null>;
  setCachedUserProfile(profile: CachedUserProfile): Promise<void>;
  clearCachedUserProfile(): Promise<void>;
  clearAllAuthSecrets(): Promise<void>;
}

/**
 * SecureStore-backed adapter implementing Supabase's `auth.storage` interface
 * alongside a dedicated `CachedUserProfile` store for offline-resilient sessions.
 */
export class SecureStoreAdapter implements AuthSecretStore {
  private readonly driver: SecureStoreDriver;

  constructor(driver: SecureStoreDriver = createExpoSecureStoreDriver()) {
    this.driver = driver;
  }

  async getItem(key: string): Promise<string | null> {
    const safeKey = sanitizeSecureStoreKey(key);
    return this.driver.getItemAsync(safeKey);
  }

  async setItem(key: string, value: string): Promise<void> {
    const safeKey = sanitizeSecureStoreKey(key);
    await this.driver.setItemAsync(safeKey, value);
    await this.trackSupabaseKey(safeKey);
  }

  async removeItem(key: string): Promise<void> {
    const safeKey = sanitizeSecureStoreKey(key);
    await this.driver.deleteItemAsync(safeKey);
    await this.untrackSupabaseKey(safeKey);
  }

  async getCachedUserProfile(): Promise<CachedUserProfile | null> {
    const raw = await this.driver.getItemAsync(CACHED_USER_PROFILE_KEY);
    if (raw === null || raw.trim().length === 0) {
      return null;
    }

    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isValidCachedUserProfile(parsed)) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  async setCachedUserProfile(profile: CachedUserProfile): Promise<void> {
    if (!isValidCachedUserProfile(profile)) {
      throw new Error('Cannot cache invalid CachedUserProfile payload.');
    }
    await this.driver.setItemAsync(CACHED_USER_PROFILE_KEY, JSON.stringify(profile));
  }

  async clearCachedUserProfile(): Promise<void> {
    await this.driver.deleteItemAsync(CACHED_USER_PROFILE_KEY);
  }

  async clearAllAuthSecrets(): Promise<void> {
    const trackedKeys = await this.readTrackedSupabaseKeys();
    for (const key of trackedKeys) {
      await this.driver.deleteItemAsync(key);
    }
    await this.driver.deleteItemAsync(SUPABASE_KEYS_INDEX_KEY);
    await this.driver.deleteItemAsync(CACHED_USER_PROFILE_KEY);
  }

  private async readTrackedSupabaseKeys(): Promise<string[]> {
    const raw = await this.driver.getItemAsync(SUPABASE_KEYS_INDEX_KEY);
    if (raw === null || raw.trim().length === 0) {
      return [];
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return [];
      }
      return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
    } catch {
      return [];
    }
  }

  private async trackSupabaseKey(safeKey: string): Promise<void> {
    const existing = await this.readTrackedSupabaseKeys();
    if (existing.includes(safeKey)) {
      return;
    }
    const next = [...existing, safeKey];
    await this.driver.setItemAsync(SUPABASE_KEYS_INDEX_KEY, JSON.stringify(next));
  }

  private async untrackSupabaseKey(safeKey: string): Promise<void> {
    const existing = await this.readTrackedSupabaseKeys();
    if (!existing.includes(safeKey)) {
      return;
    }
    const next = existing.filter((k) => k !== safeKey);
    if (next.length === 0) {
      await this.driver.deleteItemAsync(SUPABASE_KEYS_INDEX_KEY);
      return;
    }
    await this.driver.setItemAsync(SUPABASE_KEYS_INDEX_KEY, JSON.stringify(next));
  }
}

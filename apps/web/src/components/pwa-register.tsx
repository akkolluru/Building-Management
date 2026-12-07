'use client';

import { useEffect } from 'react';

export function PwaRegister() {
  useEffect(() => {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
      return;
    }

    let cancelled = false;

    const register = async () => {
      try {
        if (cancelled) {
          return;
        }
        await navigator.serviceWorker.register('/sw.js', {
          scope: '/',
          updateViaCache: 'none',
        });
      } catch {
        // Non-fatal: app works identically without Service Worker registration.
      }
    };

    void register();

    return () => {
      cancelled = true;
    };
  }, []);

  return null;
}

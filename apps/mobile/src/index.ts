import { SHARED_PACKAGE_READY } from '@repo/shared';

export function getMobileBootstrapStatus(): { workspace: 'mobile'; sharedReady: boolean } {
  return {
    workspace: 'mobile',
    sharedReady: SHARED_PACKAGE_READY,
  };
}

export * from './contracts/index.js';
export * from './ui/index.js';
export * from './storage/index.js';
export * from './auth/index.js';
export * from './data/index.js';
export * from './navigation/index.js';
export * from './screens/index.js';
export * from './update/index.js';

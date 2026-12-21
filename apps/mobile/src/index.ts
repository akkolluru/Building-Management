import { SHARED_PACKAGE_READY } from '@repo/shared';

export function getMobileBootstrapStatus(): { workspace: 'mobile'; sharedReady: boolean } {
  return {
    workspace: 'mobile',
    sharedReady: SHARED_PACKAGE_READY,
  };
}

export * from './contracts/index.js';
export * from './ui/index.js';

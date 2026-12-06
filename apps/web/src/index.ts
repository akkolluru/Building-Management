import { SHARED_PACKAGE_READY } from '@repo/shared';

export function getWebBootstrapStatus(): { workspace: 'web'; sharedReady: boolean } {
  return {
    workspace: 'web',
    sharedReady: SHARED_PACKAGE_READY,
  };
}

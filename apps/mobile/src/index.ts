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
export * from './transactions/index.js';
export * from './receipts/index.js';
export * from './undo/index.js';
export * from './voice/index.js';
export type { UuidGenerator } from './receipts/index.js';
export * from './ai-parse/index.js';
export * from './ai-preview/index.js';
export * from './draft-queue/index.js';
export {
  canShowCollectShortcut,
  COLLECT_BUTTON_LABEL,
  CollectShortcutButton,
  getCollectButtonState,
  loadMaintenanceCollectPrefill,
  OFFLINE_COLLECT_CUE,
  type CollectButtonState,
  type CollectShortcutButtonProps,
  type CollectShortcutRow,
  type LoadMaintenanceCollectPrefillParams,
  type MaintenanceCollectPrefill,
  type MaintenanceCollectRpcClient,
} from './maintenance-collect/index.js';

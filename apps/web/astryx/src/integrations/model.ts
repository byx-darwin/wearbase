import { loadSmsState } from './smsModel';
import type { SmsState } from './smsModel';
import { loadStorageState } from './storageModel';
import type { StorageState } from './storageModel';

export interface IntegrationSettings {
  storage: StorageState;
  sms: SmsState;
}

interface StoredIntegrationSettings {
  storage?: unknown;
  sms?: unknown;
  objects?: unknown;
}

export function loadIntegrationSettings(stored?: StoredIntegrationSettings): IntegrationSettings {
  return {
    storage: loadStorageState(stored?.storage, stored?.objects),
    sms: loadSmsState(stored?.sms),
  };
}

export function emptyIntegrationSettings(): IntegrationSettings {
  return loadIntegrationSettings();
}

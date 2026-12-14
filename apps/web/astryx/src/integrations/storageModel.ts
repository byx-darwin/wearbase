const storageProviders = ['OSS', 'COS'] as const;
export type StorageProvider = typeof storageProviders[number];

export interface StorageProviderOption {
  provider: StorageProvider;
  name: string;
  defaultRegion: string;
}

export interface StorageBucket {
  id: string;
  provider: StorageProvider;
  name: string;
  region: string;
}

export interface StorageLocation {
  id: string;
  name: string;
  bucketId: string;
  prefix?: string;
}

export type StorageLocationOption = Pick<StorageLocation, 'id' | 'name'>;

export interface StorageState {
  schemaVersion: 1;
  revision: number;
  buckets: StorageBucket[];
  locations: StorageLocation[];
  // Retain old local records after retiring the test feature.
  objects: unknown[];
}

export type StorageConfigView = Omit<StorageState, 'schemaVersion' | 'objects'> & {
  providers: readonly StorageProviderOption[];
  locationOptions: StorageLocationOption[];
};

export type StorageChange =
  | ({ kind: 'bucket'; id?: string } & Omit<StorageBucket, 'id'>)
  | ({ kind: 'location'; id?: string } & Omit<StorageLocation, 'id'>)
  | { kind: 'deleteBucket' | 'deleteLocation'; id: string };

export const maxLocationPrefixLength = 512;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function isStorageState(value: unknown): value is StorageState {
  const state = asRecord(value);
  return state?.schemaVersion === 1 && Number.isSafeInteger(state.revision) &&
    Array.isArray(state.buckets) && Array.isArray(state.locations);
}

export function loadStorageState(stored?: unknown, legacyObjects?: unknown): StorageState {
  const archive = Array.isArray(legacyObjects) ? legacyObjects : [];
  if (isStorageState(stored)) {
    const { schemaVersion, revision, buckets, locations, objects } = stored;
    return { schemaVersion, revision, buckets, locations, objects: Array.isArray(objects) ? objects : archive };
  }

  const state: StorageState = { schemaVersion: 1, revision: 0, buckets: [], locations: [], objects: archive };
  const legacy = asRecord(stored);
  for (const provider of storageProviders) {
    const value = legacy?.[provider];
    const entries = Array.isArray(value) ? value : [value];
    entries.forEach((entry, index) => {
      const fields = asRecord(entry);
      if (typeof fields?.bucket !== 'string' || typeof fields.region !== 'string') return;
      const fallbackId = Array.isArray(value) ? `legacy-${provider}-${index}` : `legacy-${provider}`;
      let id = typeof fields.id === 'string' && /^[A-Za-z0-9_-]{1,90}$/.test(fields.id) ? fields.id : fallbackId;
      for (let suffix = 1; state.buckets.some(bucket => bucket.id === id); suffix += 1) id = `${fallbackId}-${suffix}`;
      state.buckets.push({ id, provider, name: fields.bucket, region: fields.region });
      state.locations.push({ id: `location-${provider}-${id}`, name: fields.bucket, bucketId: id,
        prefix: typeof fields.objectPrefix === 'string' ? fields.objectPrefix : undefined });
    });
  }
  for (const location of state.locations) {
    if (state.buckets.filter(bucket => bucket.name === location.name).length > 1) {
      const provider = state.buckets.find(bucket => bucket.id === location.bucketId)?.provider;
      location.name += ` (${provider})`;
    }
  }

  return state;
}

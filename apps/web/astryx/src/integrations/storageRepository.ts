import { integrationAction } from './integrationAccess';
import { maxLocationPrefixLength } from './storageModel';
import type { StorageChange, StorageConfigView, StorageProviderOption, StorageState } from './storageModel';

const providerOptions: readonly StorageProviderOption[] = [
  { provider: 'OSS', name: '阿里云 OSS', defaultRegion: 'cn-shenzhen' },
  { provider: 'COS', name: '腾讯云 COS', defaultRegion: 'ap-guangzhou' },
];

function configView({ revision, buckets, locations }: StorageState): StorageConfigView {
  return { revision, providers: providerOptions, buckets, locations, locationOptions: locations.map(({ id, name }) => ({ id, name })) };
}

export function readStorageConfig(actor: string) {
  return integrationAction('storage', 'read', actor, data => configView(data.integrations.storage));
}

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function dnsLabel(value: string, min: number, max: number) {
  return value.length >= min && value.length <= max && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(value);
}

function relativeKey(value: string) {
  return value.split('/').every(segment => segment !== '.' && segment !== '..' && /^[a-zA-Z0-9._-]+$/.test(segment));
}

function ensureRevision(storage: StorageState, expected: number) {
  if (storage.revision !== expected) throw new Error('存储配置已变更，请重新读取。');
}

function updateById<T extends { id: string }>(records: T[], next: T, existingId?: string) {
  if (existingId === undefined) {
    records.push(next);
    return;
  }
  const index = records.findIndex(item => item.id === existingId);
  if (index === -1) throw new Error('记录已变更，请重新读取。');
  records[index] = next;
}

function applyChange(storage: StorageState, change: StorageChange, newId: string) {
  switch (change.kind) {
    case 'bucket': {
      const { provider, id } = change;
      if (!providerOptions.some(item => item.provider === provider)) throw new Error('请选择有效的云存储供应商。');
      const name = text(change.name);
      const region = text(change.region);
      if (!dnsLabel(region, 3, 32)) throw new Error('请输入有效的存储桶地域标识。');
      if (provider === 'COS') {
        const split = name.lastIndexOf('-');
        if (split < 1 || !dnsLabel(name.slice(0, split), 1, 51) || !/^\d{1,12}$/.test(name.slice(split + 1))) {
          throw new Error('腾讯云 COS 的存储桶名称须包含 APPID。');
        }
      } else if (!dnsLabel(name, 3, 63)) throw new Error('请输入有效的阿里云 OSS 存储桶名称。');
      if (storage.buckets.some(item => item.id !== id && item.provider === provider && item.name === name)) {
        throw new Error('此供应商下已配置同名存储桶。');
      }
      updateById(storage.buckets, { id: id ?? newId, provider, name, region }, id);
      break;
    }
    case 'location': {
      const { bucketId, id } = change;
      if (!storage.buckets.some(item => item.id === bucketId)) throw new Error('请选择有效的存储桶。');
      const name = text(change.name);
      if (!name || name.length > 100 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error('请输入有效的位置名称。');
      if (storage.locations.some(item => item.id !== id && item.name.toLowerCase() === name.toLowerCase())) {
        throw new Error('已配置同名存储位置。');
      }
      const input = text(change.prefix);
      const prefix = input.replace(/\/$/, '');
      if (input && (prefix.length > maxLocationPrefixLength || !relativeKey(prefix))) throw new Error('请输入有效的相对对象前缀。');
      updateById(storage.locations, { id: id ?? newId, name, bucketId, prefix: prefix ? prefix + '/' : undefined }, id);
      break;
    }
    case 'deleteBucket': {
      if (!storage.buckets.some(item => item.id === change.id)) throw new Error('存储桶已变更，请重新读取。');
      if (storage.locations.some(item => item.bucketId === change.id)) {
        throw new Error('存储桶仍被存储位置引用。');
      }
      storage.buckets = storage.buckets.filter(item => item.id !== change.id);
      break;
    }
    case 'deleteLocation': {
      if (!storage.locations.some(item => item.id === change.id)) throw new Error('存储位置已变更，请重新读取。');
      storage.locations = storage.locations.filter(item => item.id !== change.id);
      break;
    }
    default:
      throw new Error('存储配置操作无效。');
  }
}

export function saveStorageConfig(actor: string, expected: number, change: StorageChange) {
  const newId = crypto.randomUUID();
  const knownId = change && typeof change === 'object' && 'id' in change ? change.id : undefined;
  return integrationAction('storage', 'save', actor, data => {
    const storage = data.integrations.storage;
    ensureRevision(storage, expected);
    if (!change || typeof change !== 'object') throw new Error('存储配置操作无效。');
    applyChange(storage, change, newId);
    storage.revision += 1;
    return configView(storage);
  }, knownId ?? newId);
}

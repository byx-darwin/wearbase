import type { Page } from '@playwright/test';
import { createDemoDirectory } from '../src/data/model';
import { routes } from '../src/mock/routes';
import { expect, test } from './workspace';

type StorageConfigReply = {
  revision: number;
  providers: Array<{ provider: string; name: string; defaultRegion: string }>;
  buckets: Array<{ id: string; provider: string; name: string; region: string }>;
  locations: Array<{ id: string; name: string; bucketId: string; prefix?: string }>;
  locationOptions: Array<{ id: string; name: string }>;
};

async function request<T>(page: Page, method: 'GET' | 'PUT', ...args: unknown[]) {
  return page.evaluate(async ({ method, args }) => {
    const payload = JSON.stringify(['1', ...args].map(value => ({ value })));
    const url = '/api/mock/storage/config' + (method === 'GET' ? '?' + new URLSearchParams({ args: payload }) : '');
    const response = await fetch(url, method === 'GET' ? undefined : {
      method, headers: { 'Content-Type': 'application/json' }, body: payload,
    });
    const body = await response.json() as { result: T; error?: string };
    return { result: body.result, error: body.error, status: response.status };
  }, { method, args });
}

async function openStorage(page: Page) {
  await page.goto('/storage-config/locations');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('region', { name: '存储位置', exact: true })).toBeVisible();
}

async function save(page: Page, revision: number, change: Record<string, unknown>) {
  const reply = await request<StorageConfigReply>(page, 'PUT', revision, change);
  expect(reply.error).toBeUndefined();
  expect(reply.status).toBe(200);
  return reply.result;
}

async function configureLocations(page: Page) {
  const initial = await request<StorageConfigReply>(page, 'GET');
  expect(initial.status).toBe(200);
  let config = await save(page, initial.result.revision, { kind: 'bucket', provider: 'OSS', name: 'example-primary', region: 'cn-shenzhen' });
  config = await save(page, config.revision, { kind: 'bucket', provider: 'OSS', name: 'example-next', region: 'cn-shanghai' });
  const [primary, next] = config.buckets;
  config = await save(page, config.revision, { kind: 'location', name: '用户头像', bucketId: primary.id, prefix: '' });
  config = await save(page, config.revision, { kind: 'location', name: '申请附件', bucketId: next.id, prefix: 'attachments/' });
  return { config, next, location: config.locations[0] };
}

test('an empty workspace exposes the backend supplier choices in reads and bucket saves', async ({ page }) => {
  await page.goto('/login');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page).not.toHaveURL(/\/login/);
  const before = await request<StorageConfigReply>(page, 'GET');
  expect(before.status).toBe(200);
  expect(before.result.buckets).toEqual([]);
  expect(before.result.providers).toEqual([
    { provider: 'OSS', name: '阿里云 OSS', defaultRegion: 'cn-shenzhen' },
    { provider: 'COS', name: '腾讯云 COS', defaultRegion: 'ap-guangzhou' },
  ]);

  const saved = await save(page, before.result.revision, {
    kind: 'bucket', provider: 'OSS', name: 'new-bucket', region: 'cn-shenzhen',
  });
  expect(saved.providers).toEqual(before.result.providers);
});

test('legacy supplier writes and deletes leave storage config unchanged for an admin', async ({ page }) => {
  const directory = createDemoDirectory();
  const storage = { ...directory.integrations.storage, providers: [
    { provider: 'OSS', defaultRegion: 'cn-beijing', credentialRef: 'oss-test' },
    { provider: 'COS', defaultRegion: 'ap-shanghai', credentialRef: 'cos-test' },
  ] };
  const legacy = { ...directory, integrations: { ...directory.integrations, storage } };
  await page.goto('/login');
  await page.evaluate(snapshot => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(snapshot)), legacy);
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page).not.toHaveURL(/\/login/);
  const before = await request<StorageConfigReply>(page, 'GET');
  expect(before.status).toBe(200);
  expect(before.result.providers[0]).toEqual({ provider: 'OSS', name: '阿里云 OSS', defaultRegion: 'cn-shenzhen' });
  expect(before.result.providers[1]).toEqual({ provider: 'COS', name: '腾讯云 COS', defaultRegion: 'ap-guangzhou' });

  const change = { kind: 'provider', provider: 'OSS', defaultRegion: 'cn-shanghai', credentialRef: 'oss-test' };
  const edited = await request(page, 'PUT', before.result.revision, change);
  expect(edited.status).toBe(400);

  const removed = await request(page, 'PUT', before.result.revision, { kind: 'deleteProvider', provider: 'COS' });
  expect(removed.status).toBe(400);

  const after = await request<StorageConfigReply>(page, 'GET');
  expect(after.status).toBe(200);
  expect(after.result).toEqual(before.result);
});

test('the bucket page creates a COS bucket with the backend default region', async ({ page }) => {
  await page.goto('/storage-config/buckets');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('region', { name: '存储桶', exact: true })).toBeVisible();
  const buckets = page.getByRole('region', { name: '存储桶', exact: true });
  await expect(buckets.getByRole('table')).toBeVisible();
  await expect(buckets.getByText('暂无存储桶')).toBeVisible();
  await expect(buckets.getByRole('navigation', { name: '存储桶分页' })).toContainText('共 0 条');
  await buckets.getByRole('button', { name: '新增存储桶' }).click();
  const editor = page.getByRole('dialog', { name: '新增存储桶' });
  await editor.getByLabel('桶所属供应商').selectOption({ label: '腾讯云 COS' });
  await expect(editor.getByLabel('桶地域')).toHaveValue('ap-guangzhou');
  await editor.getByLabel('实际桶名').fill('profile-bucket-1250000000');
  await editor.getByRole('button', { name: '保存存储桶' }).click();
  await expect(editor).toHaveCount(0);
  await expect(buckets.getByRole('status').filter({ hasText: '配置已保存。' })).toBeVisible();
  await page.reload();
  const bucket = buckets.getByRole('row').filter({ hasText: 'profile-bucket-1250000000' });
  await expect(bucket).toContainText('腾讯云 COS');
  await expect(bucket).toContainText('ap-guangzhou');
  await expect(page.getByRole('region', { name: '存储位置', exact: true })).toHaveCount(0);
  await expect(page.getByRole('region', { name: '测试对象读写', exact: true })).toHaveCount(0);
});

test('the location list edits the selected location', async ({ page }) => {
  await openStorage(page);
  await expect(page.getByRole('region', { name: '测试对象读写' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '前往读写测试' })).toHaveCount(0);
  expect(Object.values(routes).map(([, path]) => path)).not.toContain('/storage/objects');
  const { config, next, location } = await configureLocations(page);
  expect(config.locationOptions).toEqual([{ id: location.id, name: '用户头像' }, { id: config.locations[1].id, name: '申请附件' }]);

  await page.reload();
  const locations = page.getByRole('region', { name: '存储位置', exact: true });
  const avatar = locations.getByRole('row').filter({ hasText: '用户头像' });
  await expect(avatar).toContainText('桶根路径');
  await expect(locations.getByRole('row').filter({ hasText: '申请附件' })).toContainText('attachments/');
  await avatar.getByRole('button', { name: '编辑' }).click();
  const editor = page.getByRole('dialog', { name: '编辑存储位置' });
  await editor.getByLabel('目标存储桶').selectOption(next.id);
  await editor.getByLabel('对象前缀（可选）').fill('avatars');
  await editor.getByRole('button', { name: '保存存储位置' }).click();
  await expect(editor).toHaveCount(0);
  await expect(avatar).toContainText('avatars/');
  await expect(avatar).toContainText('example-next');
  const result = await request<StorageConfigReply>(page, 'GET');
  expect(result.result.locations[0]).toMatchObject({ id: location.id, bucketId: next.id, prefix: 'avatars/' });
  expect(result.result).not.toHaveProperty('objects');
});

test('storage buckets and locations paginate independently and recover after deleting the last row on a page', async ({ page }) => {
  const snapshot = createDemoDirectory();
  const { buckets, locations } = snapshot.integrations.storage;
  for (let index = 1; index <= 11; index++) {
    const id = 'bucket-' + index;
    buckets.push({ id, name: 'demo-bucket-' + index, provider: 'OSS', region: 'cn-shenzhen' });
    locations.push({ id: 'location-' + index, name: '存储位置 ' + index, bucketId: id });
  }
  await page.goto('/login');
  await page.evaluate(data => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data)), snapshot);
  await page.goto('/storage-config/buckets');
  await page.getByRole('button', { name: '进入工作空间' }).click();

  const bucketList = page.getByRole('region', { name: '存储桶', exact: true });
  const bucketPagination = bucketList.getByRole('navigation', { name: '存储桶分页' });
  const lastBucket = bucketList.getByRole('cell', { name: 'demo-bucket-11', exact: true });
  await expect(bucketList.getByRole('row')).toHaveCount(11);
  await expect(lastBucket).toHaveCount(0);
  await expect(bucketPagination).toContainText('共 11 条');
  await bucketPagination.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(bucketList.getByRole('row')).toHaveCount(2);
  await expect(lastBucket).toBeVisible();

  await page.getByRole('navigation', { name: '存储配置切换' }).getByRole('link', { name: '存储位置', exact: true }).click();
  const locationList = page.getByRole('region', { name: '存储位置', exact: true });
  const locationPagination = locationList.getByRole('navigation', { name: '存储位置分页' });
  await expect(locationList.getByRole('row')).toHaveCount(11);
  await locationPagination.getByRole('button', { name: '下一页', exact: true }).click();
  const location = locationList.getByRole('row').filter({ has: page.getByRole('cell', { name: '存储位置 11', exact: true }) });
  const remove = location.getByRole('button', { name: '删除', exact: true });
  await expect(remove).toHaveText('');
  await remove.click();
  await page.getByRole('dialog', { name: '删除存储位置' }).getByRole('button', { name: '确认删除' }).click();
  await expect(location).toHaveCount(0);
  await expect(locationList.getByRole('row')).toHaveCount(11);
  await expect(locationPagination).toContainText('共 10 条');
});

test('old test records are retained without blocking the deletion of storage configuration', async ({ page }) => {
  const snapshot = createDemoDirectory();
  snapshot.catalog.schemaVersion = 10;
  const storage = snapshot.integrations.storage;
  storage.buckets.push({ id: 'archive-bucket', name: 'example-bucket', provider: 'OSS', region: 'cn-shenzhen' });
  storage.locations.push({ id: 'archive-place', name: '历史配置', bucketId: 'archive-bucket', prefix: 'avatars/' });
  const historicalObject = {
    id: 'example-probe', provider: 'OSS', bucketName: 'example-bucket', region: 'cn-shenzhen',
    bucketId: 'archive-bucket', locationId: 'archive-place', key: '__astryx-test/archive-place/probe.txt', content: '旧记录',
  };
  storage.objects.push(historicalObject);

  await page.goto('/login');
  await page.evaluate(data => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data)), snapshot);
  await page.goto('/storage-config/locations');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const locations = page.getByRole('region', { name: '存储位置', exact: true });
  const record = locations.getByRole('row').filter({ hasText: '历史配置' });
  await expect(record).toContainText('avatars/');

  const blockedBucket = await request(page, 'PUT', 0, { kind: 'deleteBucket', id: 'archive-bucket' });
  expect(blockedBucket.status).toBe(400);
  expect(blockedBucket.error).toContain('存储位置');
  await record.getByRole('button', { name: '删除' }).click();
  await page.getByRole('dialog', { name: '删除存储位置' }).getByRole('button', { name: '确认删除' }).click();
  await expect(record).toHaveCount(0);
  await expect(locations.getByText('暂无存储位置')).toBeVisible();
  const deletedBucket = await save(page, 1, { kind: 'deleteBucket', id: 'archive-bucket' });
  expect(deletedBucket.buckets).toEqual([]);
  expect(deletedBucket).not.toHaveProperty('objects');

  const archived = await page.evaluate(() => JSON.parse(localStorage.getItem(window.workspaceTestKeys.directory)!).integrations.storage.objects);
  expect(archived).toEqual([historicalObject]);
});

test('the original provider settings still migrate into a bucket and location', async ({ page }) => {
  const snapshot = createDemoDirectory();
  const oldObject = { target: 'example-bucket.oss-cn-shenzhen.aliyuncs.com/photos/old.txt', content: '旧记录' };
  const legacy = { ...snapshot, integrations: {
    ...snapshot.integrations,
    storage: { OSS: { bucket: 'example-bucket', region: 'cn-shenzhen', objectPrefix: 'photos/' } },
    objects: [oldObject],
  } };

  await page.goto('/login');
  await page.evaluate(data => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data)), legacy);
  await page.goto('/storage-config/locations');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const row = page.getByRole('region', { name: '存储位置', exact: true }).getByRole('row').filter({ hasText: 'example-bucket' });
  await expect(row).toContainText('photos/');
  await row.getByRole('button', { name: '编辑' }).click();
  const editor = page.getByRole('dialog', { name: '编辑存储位置' });
  await expect(editor.getByLabel('位置名称')).toHaveValue('example-bucket');
  await expect(editor.getByLabel('目标存储桶')).toHaveValue('legacy-OSS');

  const archived = await page.evaluate(() => JSON.parse(localStorage.getItem(window.workspaceTestKeys.directory)!).integrations.storage.objects);
  expect(archived).toEqual([oldObject]);
});

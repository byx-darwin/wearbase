import { expect, test } from './workspace';
import { createDemoDirectory } from '../src/data/model';

for (const version of [8, 10]) {
  test(`catalog v${version} removes storage testing and preserves existing custom API grants`, async ({ page }) => {
    const directory = createDemoDirectory();
    const { catalog } = directory;
    catalog.schemaVersion = version;
    catalog.rules.push({ id: 'storage.test', type: 'button', title: '测试对象读写', parentId: 'storage.read',
      order: 20, enabled: true, hidden: false, isDefault: false });
    catalog.apis.push(
      { id: 'storage.test.write', path: '/api/storage/objects', method: 'POST', description: '写入测试对象',
        group: '对象存储', enabled: true, isDefault: false },
      { id: 'storage.test.remove', path: '/api/custom/archive', method: 'DELETE', description: '旧归档接口',
        group: '自定义', enabled: true, isDefault: false },
    );
    if (version === 8) {
      catalog.apis = catalog.apis.filter(api => api.id !== 'sms.test.verify');
    } else {
      catalog.integrationIds = { 'storage.test.remove': 'template.storage.test.remove' };
      catalog.apis.push({ id: 'template.storage.test.remove', path: '/api/storage/objects-template', method: 'DELETE',
        description: '删除测试对象', group: '对象存储', enabled: true, isDefault: false });
    }
    const role = directory.roles.find(item => item.id === 'operator')!;
    role.apiIds = ['storage.config.read', 'storage.test.write', 'storage.test.remove', 'sms.config.read', 'sms.test.send'];
    if (version === 10) role.apiIds.push('template.storage.test.remove');
    role.permissions = ['storage.read', 'storage.buckets.read', 'storage.test', 'sms.read', 'sms.test'];

    await page.goto('/login');
    await page.evaluate(snapshot => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(snapshot)), directory);
    await page.goto('/storage-config');
    await page.getByRole('radio', { name: /周宁/ }).check();
    await page.getByRole('button', { name: '进入工作空间' }).click();
    await expect(page.getByRole('region', { name: '存储桶', exact: true })).toBeVisible();

    const result = await page.evaluate(async () => {
      const state = (await (await fetch('/api/mock/workspace')).json()).state;
      const verifyId = state.catalog.integrationIds['sms.test.verify'] ?? 'sms.test.verify';
      const response = await fetch('/api/mock/sms/verify', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([{ value: '2' }]),
      });
      return {
        verifyRegistered: state.catalog.apis.some((api: { id: string }) => api.id === verifyId),
        grants: state.account.role.apiIds,
        permissions: state.account.role.permissions,
        registeredStorageTest: state.catalog.apis.some((api: { path: string }) => api.path.startsWith('/api/storage/objects')),
        existing: state.catalog.apis.find((api: { id: string }) => api.id === 'storage.test.remove').path,
        verifyStatus: response.status,
      };
    });
    expect(result.existing).toBe('/api/custom/archive');
    expect(result.grants).toEqual(['storage.config.read', 'storage.test.remove', 'sms.config.read', 'sms.test.send']);
    expect(result.permissions).not.toContain('storage.test');
    expect(result.registeredStorageTest).toBe(false);
    expect(result.verifyRegistered).toBe(true);
    expect(result.verifyStatus).toBe(403);
  });
}
test('switching a verification scene to another provider preserves already issued codes', async ({ page }) => {
  await page.goto('/sms-config');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('region', { name: '短信模板', exact: true })).toBeVisible();
  const call = (path: string, method: 'POST' | 'PUT', ...args: unknown[]) => page.evaluate(async ({ path, method, args }) => {
    const response = await fetch('/api/mock' + path, {
      method, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([{ value: '1' }, ...args.map(value => ({ value }))]),
    });
    return { status: response.status, ...await response.json() };
  }, { path, method, args });

  let revision = 0;
  async function save(change: object) {
    const reply = await call('/sms/config', 'PUT', change, revision);
    expect(reply.status, reply.error).toBe(200);
    revision++;
    return reply.result.id as string;
  }
  const originalTemplate = await save({ kind: 'template', fields: {
    channelId: 'ALIYUN_SMS', name: '阿里验证码', signName: '阿里示例', templateId: 'SMS_123456', templateText: '旧模板 {{code}}',
  } });
  const replacementTemplate = await save({ kind: 'template', fields: {
    channelId: 'TENCENT_SMS', name: '腾讯验证码', signName: '腾讯示例', templateId: '123456', templateText: '新模板 {{code}}',
  } });
  const firstPolicy = { name: '绑定手机', templateId: originalTemplate, ttlSeconds: 300, resendSeconds: 30, maxAttempts: 5 };
  const scenario = await save({ kind: 'scenario', fields: firstPolicy });
  const time = Date.now();
  await page.clock.setFixedTime(time);

  const original = await call('/sms/test', 'POST', scenario, '13800138000');
  expect(original.status).toBe(200);
  expect(original.result.expiresAt).toBe(time + 300_000);
  expect(original.result.content).toBe(`【阿里示例】旧模板 ${original.result.demoCode}`);
  expect(await save({ kind: 'scenario', id: scenario,
    fields: { ...firstPolicy, templateId: replacementTemplate, ttlSeconds: 30 } })).toBe(scenario);
  const replacement = await call('/sms/test', 'POST', scenario, '13900139000');
  expect(replacement.status).toBe(200);
  expect(replacement.result.expiresAt).toBe(time + 30_000);
  expect(replacement.result.content).toBe(`【腾讯示例】新模板 ${replacement.result.demoCode}`);

  await page.clock.setFixedTime(time + 31_000);
  const verified = await call('/sms/verify', 'POST', scenario, '13800138000', original.result.challengeId, original.result.demoCode);
  expect(verified.result).toEqual({ verified: true });
  const expired = await call('/sms/verify', 'POST', scenario, '13900139000', replacement.result.challengeId, replacement.result.demoCode);
  expect(expired.status).toBe(400);
  expect(expired.error).toContain('失效');
});

test('Tencent buckets still require an APPID suffix when providers come from the API', async ({ page }) => {
  await page.goto('/storage-config');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('region', { name: '存储桶', exact: true })).toBeVisible();
  const put = (revision: number, change: object) => page.evaluate(async ({ revision, change }) => {
    const response = await fetch('/api/mock/storage/config', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([{ value: '1' }, { value: revision }, { value: change }]),
    });
    return { status: response.status, ...await response.json() };
  }, { revision, change });

  const bucket = { kind: 'bucket', provider: 'COS', region: 'ap-guangzhou', name: 'profile-bucket' };
  const invalid = await put(0, bucket);
  expect(invalid.status).toBe(400);
  expect(invalid.error).toContain('APPID');
  const valid = await put(0, { ...bucket, name: 'profile-bucket-1250000000' });
  expect(valid.status).toBe(200);
  expect(valid.result.buckets[0]).toMatchObject({ name: 'profile-bucket-1250000000', region: 'ap-guangzhou', provider: 'COS' });
});

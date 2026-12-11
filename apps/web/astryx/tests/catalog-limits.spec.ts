import { expect, test } from './workspace';
import { createDemoDirectory } from '../src/data/model';
import { demoRepository as repo, transaction } from '../src/data/repository';
import { saveApi, removeApi } from '../src/rbac/catalogRepository';
import { requestApi } from '../src/rbac/http';
import { getRule, RateLimitError, setRule } from '../src/operations/model';

const api = { id: 'orders.summary', group: '订单', description: '每日订单', method: 'GET', path: '/api/orders/summary', enabled: true, isDefault: false };
const quota = { windowSeconds: 60, maxRequests: 1 };

test('rate-limit rows reflect the live API catalog alongside local public operations', async ({ page, context }) => {
  const directory = createDemoDirectory();
  directory.catalog.apis.push(api);
  await page.goto('/login');
  await page.evaluate(data => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data)), directory);
  await page.goto('/rate-limits');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const table = page.getByRole('region', { name: '接口限流规则' });
  const search = table.getByRole('searchbox', { name: '搜索接口' });
  const limit = page.getByRole('dialog');
  await search.fill('access.apply');
  await expect(table.getByRole('row', { name: /access\.apply/ })).toHaveCount(1);
  await search.fill(api.id);
  const entry = table.getByRole('row', { name: /orders\.summary/ });
  await expect(entry).toContainText('每日订单');
  await entry.getByRole('button', { name: '编辑', exact: true }).click();
  await limit.getByLabel('最大请求数').fill('1');
  await limit.getByRole('button', { name: '保存接口额度' }).click();
  await expect(table.getByRole('status').filter({ hasText: '已保存' })).toBeVisible();
  const editor = await context.newPage();
  await editor.goto('/apis');
  await editor.getByRole('searchbox', { name: '搜索 API' }).fill(api.id);
  const row = editor.getByRole('row', { name: /orders.summary/ });
  const dialog = editor.getByRole('dialog');
  await row.getByRole('button', { name: '编辑' }).click();
  await dialog.getByLabel('说明').fill('订单概览');
  await dialog.getByRole('button', { name: '保存 API' }).click();
  await expect(entry).toContainText('订单概览');
  await entry.getByRole('button', { name: '编辑', exact: true }).click();
  await row.getByRole('button', { name: '删除' }).click();
  await dialog.getByRole('button', { name: '确认删除' }).click();
  await expect(entry).toHaveCount(0);
  await expect(limit).toHaveCount(0);
  await editor.getByRole('button', { name: '新增 API' }).click();
  await dialog.getByLabel('API 标识').fill(api.id);
  await dialog.getByLabel('分组').fill(api.group);
  await dialog.getByLabel('说明').fill('新订单接口');
  await dialog.getByLabel('接口路径').fill('/api/orders/new');
  await dialog.getByRole('button', { name: '保存 API' }).click();
  await expect(entry).toContainText('新订单接口');
  await expect(entry).toContainText('默认额度');
  await entry.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(limit.getByLabel('最大请求数')).toHaveValue('100');
});

test('custom HTTP requests enforce the caller quota and API ID reuse starts with fresh capacity', async () => {
  const original = globalThis.fetch;
  let sends = 0;
  globalThis.fetch = async () => new Response(String(++sends));
  const before = structuredClone(repo.currentDirectory());
  const revision = () => repo.currentDirectory().catalog.revision;
  await repo.login('1');
  try {
    await saveApi('1', api, revision(), null);
    await transaction('limits.set', '1', data => {
      setRule(data.ops, api.id, quota, 0, data.catalog.apis);
    });
    expect(await (await requestApi(api.id)).text()).toBe('1');
    await expect(requestApi(api.id)).rejects.toBeInstanceOf(RateLimitError);
    await expect(requestApi(api.id, { params: { ak: 'atlas' } })).rejects.toBeInstanceOf(RateLimitError);
    expect(sends).toBe(1);
    await removeApi('1', api.id, revision());
    expect(getRule(repo.currentDirectory().ops, api.id).custom).toBe(false);
    expect(repo.currentDirectory().ops.windows.some(window => window.id === api.id)).toBe(false);
    await saveApi('1', api, revision(), null);
    expect(await (await requestApi(api.id)).text()).toBe('2');
    expect(await (await requestApi(api.id)).text()).toBe('3');
  } finally {
    globalThis.fetch = original;
    await transaction('catalog.apis.save', '1', data => Object.assign(data, before));
    repo.logout();
  }
});

test('a quota draft cannot attach to a deleted or recreated API and local public IDs remain reserved', async () => {
  const before = structuredClone(repo.currentDirectory());
  const revision = () => repo.currentDirectory().catalog.revision;
  const saveFromInitialDraft = () => transaction('limits.set', '1', data =>
    setRule(data.ops, api.id, quota, 0, data.catalog.apis));
  await repo.login('1');
  try {
    await saveApi('1', api, revision(), null);
    // The request starts while the API exists but its quota check runs after removal.
    await Promise.all([
      removeApi('1', api.id, revision()),
      expect(requestApi(api.id)).rejects.toThrow(/无权|变更/),
    ]);
    await expect(saveFromInitialDraft()).rejects.toThrow(/有效|不存在/);
    await saveApi('1', api, revision(), null);
    expect(repo.currentDirectory().ops.windows.some(window => window.id === api.id)).toBe(false);
    await expect(saveFromInitialDraft()).rejects.toThrow(/已更新/);
    await expect(saveApi('1', { ...api, id: 'access.apply', path: '/api/conflict' }, revision(), null)).rejects.toThrow(/内置|保留/);
  } finally {
    await transaction('catalog.apis.save', '1', data => Object.assign(data, before));
    repo.logout();
  }
});

test('the HTTP client reserves a separate quota for each authorized application', async () => {
  const original = globalThis.fetch;
  const before = structuredClone(repo.currentDirectory());
  const sent: string[] = [];
  globalThis.fetch = async input => {
    sent.push(String(input));
    return new Response('OK');
  };
  await repo.login('1');
  try {
    await transaction('limits.set', '1', data => {
      setRule(data.ops, 'messages.read', quota, 0, data.catalog.apis);
    });
    await requestApi('messages.read', { params: { ak: 'atlas' } });
    await expect(requestApi('messages.read', { params: { ak: 'atlas' } })).rejects.toBeInstanceOf(RateLimitError);
    await requestApi('messages.read', { params: { ak: 'spark' } });
    expect(sent).toEqual(['/api/apps/atlas/messages', '/api/apps/spark/messages']);
  } finally {
    globalThis.fetch = original;
    await transaction('catalog.apis.save', '1', data => Object.assign(data, before));
    repo.logout();
  }
});

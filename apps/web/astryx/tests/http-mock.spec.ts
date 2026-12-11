import { test, expect } from './workspace';

test('the workspace authenticates, reads roles and saves a role through HTTP', async ({ page }) => {
  const bootstrap = page.waitForResponse(response => new URL(response.url()).pathname === '/api/mock/workspace', { timeout: 5000 });
  // Observe the native fetch boundary even when Chromium serves the response from a worker.
  await page.goto('/roles');
  const response = await bootstrap;
  expect(response.ok()).toBe(true);
  expect(response.fromServiceWorker()).toBe(true);
  const login = page.waitForResponse(response => response.url().endsWith('/api/mock/session') && response.request().method() === 'POST');
  const roles = page.waitForResponse(response => new URL(response.url()).pathname === '/api/mock/roles' && response.request().method() === 'GET');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  expect((await login).ok()).toBe(true);
  expect((await roles).ok()).toBe(true);
  await expect(page.getByRole('heading', { name: '角色权限' })).toBeVisible();
  await page.getByRole('button', { name: '新建角色' }).click();
  await page.getByLabel('角色名称').fill('HTTP 测试角色');
  const save = page.waitForResponse(response => response.url().endsWith('/api/mock/roles') && response.request().method() === 'POST');
  await page.getByRole('button', { name: '创建角色' }).click();
  expect((await save).ok()).toBe(true);
  await page.reload();
  await expect(page.getByRole('button', { name: /HTTP 测试角色/ })).toBeVisible();
});

test('limited roles receive a denied HTTP response for protected data', async ({ page }) => {
  await page.goto('/login');
  await page.getByRole('radio', { name: /周宁/ }).check();
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible();
  const result = await page.evaluate(async () => {
    const args = JSON.stringify([
      { value: '2' },
      { value: { requestId: '', actor: '', operation: '', outcome: '', from: '', to: '' } },
      { value: 1 },
    ]);
    const response = await fetch('/api/mock/audit?' + new URLSearchParams({ args }));
    return { status: response.status, body: await response.json() };
  });
  expect(result.status).toBe(403);
  expect(result.body.result).toBeUndefined();
  expect(result.body.state.ops.events).toEqual([]);
});

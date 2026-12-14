import { expect, test } from './workspace';
import { createDemoDirectory } from '../src/data/model';

test('the signed-in member can open their own profile from the avatar', async ({ page }) => {
  const snapshot = createDemoDirectory();
  snapshot.enterpriseMode = 'wecom';
  const member = snapshot.users.find(user => user.id === '2')!;
  member.enterprise = { provider: 'wecom', organizationId: 'demo-wecom', subject: 'staff-02' };
  member.department = '平台运营部';
  Object.assign(member, { email: 'legacy@example.com' });
  const role = snapshot.roles.find(item => item.id === 'operator')!;
  role.permissions = [];
  role.apiIds = [];
  await page.goto('/login');
  await page.evaluate(data => {
    localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data));
    localStorage.setItem(window.workspaceTestKeys.session, '2');
  }, snapshot);
  await page.goto('/');
  const read = page.waitForResponse(response => new URL(response.url()).pathname === '/api/mock/profile', { timeout: 6000 });
  await page.getByRole('link', { name: '个人详情' }).click({ timeout: 5000 });
  const response = await read;
  expect(response.fromServiceWorker()).toBe(true);
  expect(response.status()).toBe(200);
  const body = await response.json();
  expect(body.result.user).not.toHaveProperty('email');
  expect(body.state.account.user).not.toHaveProperty('email');
  expect(body.state.users).toEqual([]);
  await expect(page.getByRole('heading', { name: '个人详情' })).toBeVisible();
  await expect(page.getByText('平台运营部', { exact: true })).toBeVisible();
  await expect(page.getByText('staff-02', { exact: true })).toBeVisible();
  await expect(page.getByText('demo-wecom', { exact: true })).toBeVisible();
  await expect(page.getByText('企业微信', { exact: true })).toBeVisible();
  await expect(page.getByText('legacy@example.com')).toHaveCount(0);

  await page.getByRole('button', { name: '退出登录' }).click();
  await page.goto('/account/profile');
  await expect(page.getByRole('img', { name: '企业微信登录二维码' })).toBeVisible();
  const anonymous = await page.evaluate(async () => (await fetch('/api/mock/profile')).status);
  expect(anonymous).toBe(401);
});

test('binding and changing email require a code before the new address is saved', async ({ page }) => {
  await page.goto('/account/profile');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const binding = page.getByRole('region', { name: '邮箱绑定' });
  await expect(binding).toContainText('未绑定');
  await binding.getByRole('button', { name: '绑定邮箱', exact: true }).click();
  await binding.getByRole('textbox', { name: '新邮箱地址' }).fill('contact@example.com');
  const delivery = page.waitForResponse(response =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/mock/profile/email/code');
  await binding.getByRole('button', { name: '发送验证码', exact: true }).click();
  const sent = await delivery;
  expect(sent.fromServiceWorker()).toBe(true);
  expect(sent.status()).toBe(200);
  await expect(binding.getByText('未绑定', { exact: true })).toBeVisible();
  const firstCode = (await binding.getByLabel('演示验证码').textContent())!.trim();
  const invalidCode = firstCode === '000000' ? '000001' : '000000';
  await binding.getByRole('textbox', { name: '邮箱验证码' }).fill(invalidCode);
  await binding.getByRole('button', { name: '确认绑定' }).click();
  await expect(page.getByRole('alert')).toContainText('验证码不正确');
  await expect(binding.getByText('未绑定', { exact: true })).toBeVisible();
  await binding.getByRole('textbox', { name: '邮箱验证码' }).fill(firstCode);
  await binding.getByRole('button', { name: '确认绑定' }).click();
  await expect(binding.getByText('contact@example.com', { exact: true })).toBeVisible();

  await binding.getByRole('button', { name: '更改邮箱', exact: true }).click();
  await binding.getByRole('textbox', { name: '新邮箱地址' }).fill('new-contact@example.com');
  await binding.getByRole('button', { name: '发送验证码', exact: true }).click();
  await expect(binding.getByText('contact@example.com', { exact: true })).toBeVisible();
  const changeCode = (await binding.getByLabel('演示验证码').textContent())!.trim();
  await binding.getByRole('textbox', { name: '邮箱验证码' }).fill(changeCode);
  await binding.getByRole('button', { name: '确认更改' }).click();
  await expect(binding.getByText('new-contact@example.com', { exact: true })).toBeVisible();
  await page.reload();
  await expect(binding.getByText('new-contact@example.com', { exact: true })).toBeVisible();
  const workspace = await page.evaluate(async () => (await fetch('/api/mock/workspace')).json());
  expect(workspace.state.users).toHaveLength(128);
  expect(JSON.stringify(workspace)).not.toContain('new-contact@example.com');
});

test('an email code is scoped to its address and session, expires, and can only be used once', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-08-01T07:00:00Z'));
  await page.goto('/account/profile');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('heading', { name: '个人详情' })).toBeVisible();
  async function emailRequest(method: 'POST' | 'PUT', ...args: string[]) {
    return page.evaluate(async ({ method, args }) => {
      const response = await fetch('/api/mock/profile/email' + (method === 'POST' ? '/code' : ''), {
        method, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(args.map(value => ({ value }))),
      });
      return { status: response.status, body: await response.json() };
    }, { method, args });
  }

  const address = 'contact@example.com';
  expect((await emailRequest('POST', 'invalid-email')).status).toBe(400);
  const first = await emailRequest('POST', address);
  expect(first.status).toBe(200);
  expect((await emailRequest('PUT', 'other@example.com', first.body.result.demoCode)).status).toBe(400);
  await page.clock.setFixedTime(new Date('2026-08-01T07:05:01Z'));
  expect((await emailRequest('PUT', address, first.body.result.demoCode)).status).toBe(400);

  const fresh = await emailRequest('POST', address);
  expect(fresh.status).toBe(200);
  expect((await emailRequest('PUT', address, fresh.body.result.demoCode)).status).toBe(200);
  expect((await emailRequest('PUT', address, fresh.body.result.demoCode)).status).toBe(400);

  const pending = await emailRequest('POST', 'next@example.com');
  expect(pending.status).toBe(200);
  await page.getByRole('button', { name: '退出登录' }).click();
  await expect(page.getByRole('heading', { name: '登录管理控制台' })).toBeVisible();
  expect((await emailRequest('POST', address)).status).toBe(401);
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible();
  expect((await emailRequest('PUT', 'next@example.com', pending.body.result.demoCode)).status).toBe(400);
});

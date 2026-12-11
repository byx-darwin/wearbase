import { expect, test } from './workspace';
import { codeFor } from './authenticator';
import { createDemoDirectory } from '../src/data/model';

test('the QR entry refuses an outside organization and sends employees to login or application', async ({ page }) => {
  const directory = createDemoDirectory();
  directory.enterpriseMode = 'wecom';
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  directory.authenticators['company-member'] = secret;
  directory.users.push({ id: 'company-member', name: '季然', enterprise: {
    provider: 'wecom', organizationId: 'demo-wecom', subject: 'employee-1001',
  }, roleId: 'operator', status: 'active', tone: 'mint', lastSeen: '—' });
  await page.goto('/login');
  await page.evaluate(data => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data)), directory);
  await page.goto('/users');
  await expect(page.getByRole('img', { name: '企业微信登录二维码' })).toBeVisible();
  await expect(page.getByRole('radio')).toHaveCount(0);

  await page.getByRole('link', { name: '模拟扫码' }).click();
  await page.getByRole('radio', { name: /非本公司员工/ }).check();
  const refusal = page.waitForResponse(response => response.url().endsWith('/api/mock/enterprise/authorization'));
  await page.getByRole('button', { name: '确认企业身份' }).click();
  expect((await refusal).status()).toBe(403);
  await expect(page.getByRole('alert')).toContainText('非本公司员工');
  expect(await page.evaluate(() => localStorage.getItem(window.workspaceTestKeys.session))).toBeNull();

  await page.getByRole('link', { name: '重新扫码' }).click();
  await page.getByRole('link', { name: '模拟扫码' }).click();
  await page.getByRole('radio', { name: /季然/ }).check();
  await page.getByRole('button', { name: '确认企业身份' }).click();
  await expect(page).toHaveURL(/\/security\/totp\/verify$/, { timeout: 4000 });
  expect(await page.evaluate(() => localStorage.getItem(window.workspaceTestKeys.session))).toBeNull();
  const time = new Date('2026-12-11T04:20:05Z').getTime();
  await page.clock.setFixedTime(time);
  await page.getByLabel('6 位动态码').fill(codeFor(secret, time));
  await page.getByRole('button', { name: '验证并登录' }).click();
  await expect(page).toHaveURL(/\/users$/);
  await expect(page.getByRole('heading', { name: '用户管理' })).toBeVisible();
  await page.getByRole('button', { name: '退出登录' }).click();

  await page.getByRole('link', { name: '模拟扫码' }).click();
  await page.getByRole('radio', { name: /程语/ }).check();
  await page.getByRole('button', { name: '确认企业身份' }).click();
  await expect(page).toHaveURL(/\/access\/apply$/);
  await expect(page.getByLabel('所属部门').locator('option:checked')).toHaveText('研发部');
});

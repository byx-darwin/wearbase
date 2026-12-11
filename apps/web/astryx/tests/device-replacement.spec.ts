import { expect, test } from './workspace';
import { codeFor } from './authenticator';
import { createDemoDirectory } from '../src/data/model';

test('a local demo account can bind, verify login, and rebind with its original authenticator', async ({ page }) => {
  await page.goto('/account/profile');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const device = page.getByRole('region', { name: '登录验证器' });
  const time = Date.now();
  await page.clock.setFixedTime(time);
  await device.getByRole('button', { name: '绑定验证器', exact: true }).click();
  const secret = (await device.getByLabel('新设备密钥').innerText()).trim();
  await device.getByLabel('新设备动态码').fill(codeFor(secret, time));
  await device.getByRole('button', { name: '确认绑定' }).click();
  await expect(device.getByText('登录验证器已绑定。', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: '退出登录' }).click();
  const loginCode = page.getByLabel('登录动态码');
  await expect(loginCode).toBeVisible();
  await expect(page.getByRole('button', { name: '进入工作空间' })).toBeDisabled();
  expect(await page.evaluate(async () => (await fetch('/api/mock/session', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify([{ value: '1' }]),
  })).status)).toBe(400);
  await page.clock.setFixedTime(time + 30_000);
  await loginCode.fill(codeFor(secret, time + 30_000));
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await page.getByRole('link', { name: '个人详情' }).click();
  await device.getByRole('button', { name: '重新绑定', exact: true }).click();
  await expect(device.getByLabel('新设备密钥')).toHaveCount(0);
  await device.getByLabel('原设备动态码').fill(codeFor(secret, time + 30_000));
  await device.getByRole('button', { name: '验证原设备' }).click();
  await expect(device.getByRole('alert')).toContainText('验证码已使用');
  await page.clock.setFixedTime(time + 60_000);
  await device.getByLabel('原设备动态码').fill(codeFor(secret, time + 60_000));
  await device.getByRole('button', { name: '验证原设备' }).click();
  const replacement = (await device.getByLabel('新设备密钥').innerText()).trim();
  expect(replacement).not.toBe(secret);
  await device.getByLabel('新设备动态码').fill(codeFor(replacement, time + 60_000));
  await device.getByRole('button', { name: '确认更换' }).click();
  await expect(device.getByText('登录验证器已更换。', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: '退出登录' }).click();
  let next = time + 90_000;
  while ([-30_000, 0, 30_000].some(offset => codeFor(replacement, next + offset) === codeFor(secret, next))) next += 30_000;
  await page.clock.setFixedTime(next);
  await loginCode.fill(codeFor(secret, next));
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('alert')).toContainText('验证码无效');
  await loginCode.fill(codeFor(replacement, next));
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('link', { name: '个人详情' })).toBeVisible();
});

test('a member can replace the login device after fresh verification', async ({ page }) => {
  const original = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const directory = createDemoDirectory();
  directory.enterpriseMode = 'wecom';
  directory.users[1].enterprise = { provider: 'wecom', organizationId: 'demo-wecom', subject: 'employee-1001' };
  directory.authenticators['2'] = original;

  await page.goto('/login');
  await page.evaluate(data => {
    localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data));
    localStorage.setItem(window.workspaceTestKeys.session, '2');
  }, directory);
  await page.goto('/account/profile');
  const device = page.getByRole('region', { name: '登录验证器' });
  const replace = device.getByRole('link', { name: '更换设备', exact: true });
  await expect(replace).toBeVisible({ timeout: 4000 });
  await expect(replace).toHaveAccessibleDescription('更换时需重新扫码，并使用原设备的动态码验证。');
  async function issueWithoutVerification() {
    return page.evaluate(async () => (await fetch('/api/mock/profile/authenticator/replacement', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '[]',
    })).status);
  }
  expect(await issueWithoutVerification()).toBe(403);

  await replace.click();
  await page.getByRole('link', { name: '模拟扫码' }).click();
  await page.getByRole('radio', { name: /程语/ }).check();
  await page.getByRole('button', { name: '确认企业身份' }).click();
  await expect(page.getByRole('alert')).toContainText('请使用原账号重新扫码');
  await page.getByRole('link', { name: '重新发起企业登录' }).click();
  await page.getByRole('link', { name: '模拟扫码' }).click();
  await page.getByRole('radio', { name: /季然/ }).check();
  await page.getByRole('button', { name: '确认企业身份' }).click();
  const time = Date.now();
  await page.clock.setFixedTime(time);
  await page.getByLabel('6 位动态码').fill(codeFor(original, time));
  await page.getByRole('button', { name: '验证并登录' }).click();
  await expect(page).toHaveURL(/\/account\/profile\?replace-device=1$/);
  await expect(device.getByAltText('新设备绑定二维码')).toBeVisible();
  const replacement = (await device.getByLabel('新设备密钥').innerText()).trim();
  expect(replacement).not.toBe(original);
  const currentCode = codeFor(replacement, time);
  await device.getByLabel('新设备动态码').fill(currentCode === '000000' ? '000001' : '000000');
  await device.getByRole('button', { name: '确认更换' }).click();
  await expect(device.getByRole('alert')).toContainText('验证码无效');
  await device.getByLabel('新设备动态码').fill(currentCode);
  await device.getByRole('button', { name: '确认更换' }).click();
  await expect(device.getByText('登录验证器已更换。', { exact: true })).toBeVisible();
  expect(await issueWithoutVerification()).toBe(403);

  await page.getByRole('button', { name: '退出登录' }).click();
  await page.getByRole('link', { name: '模拟扫码' }).click();
  await page.getByRole('button', { name: '确认企业身份' }).click();
  let next = time + 30_000;
  while ([-30_000, 0, 30_000].some(offset => codeFor(replacement, next + offset) === codeFor(original, next))) next += 30_000;
  await page.clock.setFixedTime(next);
  await page.getByLabel('6 位动态码').fill(codeFor(original, next));
  await page.getByRole('button', { name: '验证并登录' }).click();
  await expect(page.getByRole('alert')).toContainText('验证码无效');
  await page.getByLabel('6 位动态码').fill(codeFor(replacement, next));
  await page.getByRole('button', { name: '验证并登录' }).click();
  await expect(page.getByRole('link', { name: '个人详情' })).toBeVisible();
});

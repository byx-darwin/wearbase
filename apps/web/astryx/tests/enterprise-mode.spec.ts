import { expect, test, useDemoAccount } from './workspace';
import { createDemoDirectory } from '../src/data/model';

test('the administrator initializes a single provider and employees use it without choosing again', async ({ page, context }) => {
  await page.goto('/enterprise');
  await expect(page.getByText('企业登录尚未初始化')).toBeVisible({ timeout: 5000 });
  await expect(page.getByRole('button', { name: '确认企业身份' })).toHaveCount(0);

  await page.goto('/setup/enterprise');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('heading', { name: '初始化企业登录' })).toBeVisible();
  await expect(page.getByRole('button', { name: '确认初始化' })).toBeDisabled();
  await page.getByRole('radio', { name: '钉钉', exact: true }).check();
  const save = page.waitForResponse(response => response.url().endsWith('/api/mock/enterprise/setup'));
  await page.getByRole('button', { name: '确认初始化' }).click();
  const response = await save;
  expect(response.status()).toBe(200);
  expect(response.fromServiceWorker()).toBe(true);
  await page.reload();
  await expect(page.getByText('钉钉', { exact: true })).toBeVisible();
  await expect(page.getByRole('radio')).toHaveCount(0);
  const attemptedChange = await page.evaluate(async () => {
    const response = await fetch('/api/mock/enterprise/setup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([{ value: '1' }, { value: 'feishu' }]),
    });
    return { status: response.status, mode: (await response.json()).state.enterpriseMode };
  });
  expect(attemptedChange).toEqual({ status: 409, mode: 'dingtalk' });


  const employee = await context.newPage();
  await employee.goto('/enterprise');
  await expect(employee.getByRole('heading', { name: '钉钉扫码登录' })).toBeVisible();
  await expect(employee.getByRole('radio', { name: /企业微信|飞书/ })).toHaveCount(0);
  await employee.getByRole('link', { name: '模拟扫码' }).click();
  await employee.getByRole('button', { name: '确认企业身份' }).click();
  await expect(employee.getByLabel('所属部门').locator('option:checked')).toHaveText('产品运营部');
  await employee.getByLabel('申请说明').fill('仅申请钉钉账号');
  await employee.getByRole('button', { name: '提交开通申请' }).click();
  await expect(employee.getByTestId('application-id')).toBeVisible();

  await page.goto('/access/review');
  await page.getByRole('button', { name: '查看 季然 的申请' }).click();
  const detail = page.getByRole('region', { name: '申请详情' });
  await expect(detail.getByText('钉钉', { exact: true })).toBeVisible();
  await expect(detail.getByText('产品运营部', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '退出登录' }).click();
  await page.goto('/setup/enterprise');
  await useDemoAccount(page, '周宁');
  await expect(page.getByRole('heading', { name: '无权访问' })).toBeVisible();
  await expect(page.getByRole('link', { name: '企业登录设置' })).toHaveCount(0);
});


test('mixed historical applications remain readable after a single mode is selected', async ({ page }) => {
  const directory = createDemoDirectory();
  directory.applications = [
    { id: 'AP-HISTORICAL', subject: 'employee-1001', name: '季然', reason: '旧飞书申请', status: 'pending', submittedAt: 1000 },
    { id: 'AP-WECOM', subject: 'employee-1002', name: '程语', reason: '企业微信申请', status: 'pending', submittedAt: 2000,
      identity: { provider: 'wecom', organizationId: 'demo-wecom', subject: 'employee-1002' } },
  ];
  directory.users.push({ id: 'old-provider-member', name: '旧帐号', roleId: 'operator', status: 'active',
    tone: 'mint', lastSeen: '—', enterprise: { provider: 'feishu', organizationId: 'demo-feishu', subject: 'employee-1001' } });
  await page.goto('/login');
  await page.evaluate(data => {
    localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data));
    localStorage.setItem(window.workspaceTestKeys.session, '1');
  }, { ...directory, enterpriseMode: undefined });
  await page.goto('/setup/enterprise');
  await page.getByRole('radio', { name: '企业微信', exact: true }).check();
  await page.getByRole('button', { name: '确认初始化' }).click();
  await expect(page.getByText('企业微信', { exact: true })).toBeVisible();
  await page.goto('/access/review');
  await page.getByRole('button', { name: '查看 季然 的申请' }).click();
  const detail = page.getByRole('region', { name: '申请详情' });
  await expect(detail.getByText('旧飞书申请')).toBeVisible();
  await expect(detail.getByRole('button', { name: '批准申请' })).toHaveCount(0);
  await page.getByRole('button', { name: '查看 程语 的申请' }).click();
  await expect(detail.getByRole('button', { name: '批准申请' })).toBeVisible();
  await page.evaluate(() => localStorage.setItem(window.workspaceTestKeys.session, 'old-provider-member'));
  await page.goto('/access/review');
  await expect(page.getByRole('img', { name: '企业微信登录二维码' })).toBeVisible();
});

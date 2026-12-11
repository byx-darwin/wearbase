import { codeFor } from './authenticator';
import { expect, test, useDemoAccount } from './workspace';
import { createDemoDirectory } from '../src/data/model';

test('status and text filters narrow the queue while the selected application stays open', async ({ page }) => {
  const directory = createDemoDirectory();
  directory.enterpriseMode = 'feishu';
  directory.applications = [
    { id: 'AP-PENDING', subject: 'employee-a', name: '邵宁', email: 'a@example.com',
      reason: '申请只读访问工作台。', status: 'pending', submittedAt: 2000 },
    { id: 'AP-APPROVED', subject: 'employee-b', name: '罗宁', email: 'b@example.com',
      reason: '核查同步任务。', status: 'approved', submittedAt: 1000, reviewedAt: 5000, note: '资料核对完成' },
  ];
  await page.goto('/login');
  await page.evaluate(data => {
    localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data));
    localStorage.setItem(window.workspaceTestKeys.session, '1');
  }, directory);
  await page.goto('/access/review');
  const queue = page.getByRole('region', { name: '开通申请列表' });
  const detail = page.getByRole('region', { name: '申请详情' });
  await queue.getByRole('button', { name: /^已批准/ }).click({ timeout: 5000 });
  await expect(queue.getByRole('button', { name: '查看 邵宁 的申请' })).toHaveCount(0);
  const approved = queue.getByRole('button', { name: '查看 罗宁 的申请' });
  await approved.click();
  const row = queue.getByRole('listitem').filter({ has: page.getByRole('button', { name: '查看 罗宁 的申请' }) });
  await expect(row.getByRole('region', { name: '申请详情' })).toBeVisible({ timeout: 5000 });
  await expect(approved).toHaveAttribute('aria-expanded', 'true');
  await expect(detail.getByText('资料核对完成')).toBeVisible();
  await expect(detail.getByRole('heading', { name: '申请详情' })).toBeFocused();
  await expect(detail.getByRole('button', { name: '批准申请' })).toHaveCount(0);
  await queue.getByLabel('搜索申请').fill('AP-PENDING');
  await expect(queue.getByText('没有符合条件的申请')).toBeVisible();
  await expect(detail.getByTestId('application-id')).toHaveText('AP-APPROVED');
  await expect(row.getByRole('region', { name: '申请详情' })).toBeVisible();
  await detail.getByRole('button', { name: '收起详情' }).click();
  await expect(detail).toHaveCount(0);
  await expect(queue.getByLabel('申请编号')).toBeFocused();
  await queue.getByRole('button', { name: /^待审批/ }).click();
  await queue.getByRole('button', { name: '查看 邵宁 的申请' }).click();
  await expect(detail.getByRole('button', { name: '批准申请' })).toBeVisible();
});

test('applications use the configured provider and department without email', async ({ page, context }) => {
  const directory = createDemoDirectory();
  directory.enterpriseMode = 'wecom';
  await page.goto('/login');
  await page.evaluate(data => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data)), directory);
  await page.goto('/enterprise');
  await page.getByRole('link', { name: '模拟扫码' }).click();
  await expect(page.getByRole('heading', { name: '企业微信模拟扫码授权' })).toBeVisible();
  await page.getByRole('radio', { name: /季然/ }).check();
  await page.getByRole('button', { name: '确认企业身份' }).click();
  await expect(page.getByLabel('邮箱')).toHaveCount(0);
  const department = page.getByRole('combobox', { name: '所属部门' });
  await expect(department.locator('option:checked')).toHaveText('产品运营部');
  await department.selectOption({ label: '研发部' });
  const departmentId = await department.inputValue();
  await page.getByLabel('申请说明').fill('企微申请');
  await page.getByRole('button', { name: '提交开通申请' }).click();
  const wecom = await page.getByTestId('application-id').innerText();


  const admin = await context.newPage();
  await admin.goto('/access/review');
  await useDemoAccount(admin);
  const queue = admin.getByRole('region', { name: '开通申请列表' });
  const detail = admin.getByRole('region', { name: '申请详情' });
  await expect(queue.getByLabel('申请平台')).toHaveCount(0);
  await expect(queue.getByRole('button', { name: '查看 季然 的申请' })).toHaveCount(1);
  await queue.getByRole('button', { name: '查看 季然 的申请' }).click();
  await expect(detail.getByTestId('application-id')).toHaveText(wecom);
  await expect(detail.getByText('企业微信', { exact: true })).toBeVisible();
  await expect(detail.getByText('企业邮箱')).toHaveCount(0);
  await expect(detail.getByText('研发部', { exact: true })).toBeVisible();
  await detail.getByRole('button', { name: '批准申请' }).click();
  await detail.getByRole('button', { name: '确认批准' }).click();
  await expect(detail.getByText('已批准', { exact: true })).toBeVisible();
  const created = await admin.evaluate(() => {
    const data = JSON.parse(localStorage.getItem(window.workspaceTestKeys.directory)!);
    return data.users[0];
  });
  expect(created).not.toHaveProperty('email');
  expect(created).toMatchObject({ department: '研发部', departmentId, enterprise: { provider: 'wecom', subject: 'employee-1001' } });

  await admin.getByRole('button', { name: '退出登录' }).click();
  await page.goto('/enterprise');
  await page.getByRole('link', { name: '模拟扫码' }).click();
  await page.getByRole('radio', { name: /季然/ }).check();
  await page.getByRole('button', { name: '确认企业身份' }).click();
  const secret = (await page.getByTestId('setup-secret').innerText()).trim();
  const time = Date.now();
  await page.clock.setFixedTime(time);
  await page.getByLabel('6 位动态码').fill(codeFor(secret, time));
  await page.getByRole('button', { name: '绑定并登录' }).click();
  await page.getByRole('link', { name: '个人详情' }).click();
  await expect(page.getByRole('region', { name: '账号资料' })).toContainText('研发部');
});

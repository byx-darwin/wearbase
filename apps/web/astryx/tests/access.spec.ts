import { expect, test, useDemoAccount } from './workspace';
import type { Page } from '@playwright/test';
import { codeFor } from './authenticator';
import { createDemoDirectory } from '../src/data/model';

test.beforeEach(async ({ page }) => {
  const directory = createDemoDirectory();
  directory.enterpriseMode = 'feishu';
  await page.goto('/login');
  await page.evaluate(data => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data)), directory);
});

async function identify(page: Page, name = '季然') {
  await page.goto('/enterprise');
  await page.getByRole('link', { name: '模拟扫码' }).click();
  await page.getByRole('radio', { name: new RegExp(name) }).check();
  await page.getByRole('button', { name: '确认企业身份' }).click();
}
async function apply(page: Page, name?: string) {
  await identify(page, name);
  await page.getByLabel('申请说明').fill('需要查看工作台');
  await page.getByRole('button', { name: '提交开通申请' }).click();
  await expect(page.getByText('待审批', { exact: true })).toBeVisible();
  return (await page.getByTestId('application-id').innerText()).trim();
}
async function findApplication(admin: Page, id: string) {
  await admin.goto('/access/review');
  await useDemoAccount(admin);
  await admin.getByLabel('申请编号').fill(id);
  await admin.getByRole('button', { name: '查询申请' }).click();
}

test('approved employee binds from the status page and uses a fresh device code after scanning', async ({ page, context }) => {
  const id = await apply(page);
  const admin = await context.newPage();
  await findApplication(admin, id);
  await admin.getByLabel('初始角色').selectOption('auditor');
  await admin.getByLabel('审批备注').fill('已核实申请');
  await admin.getByRole('button', { name: '批准申请' }).click();
  await admin.getByRole('button', { name: '确认批准' }).click();
  await expect(admin.getByRole('region', { name: '申请详情' }).getByText('已批准', { exact: true })).toBeVisible();
  await admin.getByRole('button', { name: '退出登录' }).click();
  await page.getByRole('button', { name: '刷新进度' }).click();
  await page.getByRole('button', { name: '继续企业登录' }).click();
  await expect(page.getByAltText('验证器绑定二维码')).toBeVisible();
  const secret = await page.getByTestId('setup-secret').innerText();
  const enrollmentTime = Math.floor(Date.now() / 30_000) * 30_000 + 5_000;
  await page.clock.setFixedTime(enrollmentTime);
  const readLastLogin = () => page.evaluate(() => {
    const data = JSON.parse(localStorage.getItem(window.workspaceTestKeys.directory)!);
    return data.users.find((user: { enterprise?: { subject: string } }) => user.enterprise?.subject === 'employee-1001').lastSeen;
  });
  const firstCode = codeFor(secret, enrollmentTime);
  await page.getByLabel('6 位动态码').fill(firstCode);
  await page.getByRole('button', { name: '绑定并登录' }).click();
  await expect(page.getByRole('link', { name: '用户管理', exact: true })).toBeVisible();
  expect(await readLastLogin()).toBe(new Date(enrollmentTime).toISOString());
  await page.getByRole('button', { name: '退出登录' }).click();
  await expect(page.getByRole('radio', { name: /季然/ })).toHaveCount(0);
  await page.goto('/users?status=pending#employee-list');
  await page.getByRole('link', { name: '模拟扫码' }).click();
  await page.getByRole('button', { name: '确认企业身份' }).click();
  await expect(page).toHaveURL(/totp\/verify$/);
  await page.getByLabel('6 位动态码').fill(firstCode);
  await page.getByRole('button', { name: '验证并登录' }).click();
  await expect(page.getByRole('alert')).toContainText('已使用');
  expect(await readLastLogin()).toBe(new Date(enrollmentTime).toISOString());
  await page.clock.setFixedTime(enrollmentTime + 30_000);
  await page.getByLabel('6 位动态码').fill(codeFor(secret, enrollmentTime + 30_000));
  await page.getByRole('button', { name: '验证并登录' }).click();
  await expect(page).toHaveURL(/\/users\?status=pending#employee-list$/);
  expect(await readLastLogin()).toBe(new Date(enrollmentTime + 30_000).toISOString());
  const audit = await page.evaluate(() => {
    const data = JSON.parse(localStorage.getItem(window.workspaceTestKeys.directory)!);
    return data.ops.events.map((e: {operation: string; target: string}) => [e.operation, e.target]);
  });
  expect(audit).toContainEqual(['access.apply', id]);
  expect(audit).toContainEqual(['auth.totp', expect.stringMatching(/^employee-/)]);
});

test('rejected applicant sees their own note and another identity cannot query by URL', async ({ page, context }) => {
  const id = await apply(page);
  const admin = await context.newPage();
  await findApplication(admin, id);
  await admin.getByLabel('审批备注').fill('请先联系部门负责人');
  await admin.getByRole('button', { name: '拒绝申请' }).click();
  await admin.getByRole('button', { name: '确认拒绝' }).click();
  await expect(admin.getByRole('region', { name: '申请详情' }).getByText('已拒绝', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '刷新进度' }).click();
  await expect(page.getByText('请先联系部门负责人')).toBeVisible();
  await expect(page.getByText('可查看审批备注，或联系企业管理员核对申请信息。')).toBeVisible();
  await identify(page, '程语');
  await expect(page).toHaveURL(/access\/apply$/);
  await page.goto('/access/status?id=' + id);
  await expect(page.getByText('未找到匹配的本人申请')).toBeVisible();
  await expect(page.getByText(id)).toHaveCount(0);
});

test('callback accepts only the issued state once', async ({ page }) => {
  let callbackUrl = '';
  page.on('framenavigated', frame => {
    if (frame.url().includes('/login/callback?')) callbackUrl = frame.url();
  });
  await page.goto('/login');
  await page.getByRole('link', { name: '模拟扫码' }).click();
  await page.getByRole('button', { name: '确认企业身份' }).click();
  await expect(page).toHaveURL(/access\/apply$/);
  expect(callbackUrl).toContain('state=');
  await page.goto(callbackUrl);
  await expect(page.getByRole('alert')).toContainText('无效或已使用');
  await page.goto('/login/callback?state=forged');
  await expect(page.getByRole('alert')).toContainText('重新');
  await page.goto('/security/totp/setup');
  await expect(page.getByTestId('setup-secret')).toHaveCount(0);
});

test('an expired enterprise authorization cannot complete the callback', async ({ page }) => {
  await page.clock.install();
  await page.goto('/enterprise');
  await page.getByRole('link', { name: '模拟扫码' }).click();
  // Delay the local gateway's exchange by holding its transaction lock.
  await page.evaluate(async () => {
    await new Promise<void>(acquired => {
      void navigator.locks.request(window.workspaceTestKeys.directory, async () => {
        await new Promise<void>(release => { window.addEventListener('release-callback', () => release(), { once: true }); acquired(); });
      });
    });
  });
  await page.getByRole('button', { name: '确认企业身份' }).click();
  await expect(page).toHaveURL(/login\/callback/);
  await page.clock.fastForward(301_000);
  await page.evaluate(() => window.dispatchEvent(new Event('release-callback')));
  await expect(page.getByRole('alert')).toContainText('无效或已使用');
  await page.goto('/access/apply');
  await expect(page.getByRole('alert')).toContainText('凭据已失效');
});

test('review permission alone opens an account without workspace grants', async ({ page, context }) => {
  const id = await apply(page);
  const reviewer = await context.newPage();
  await reviewer.goto('/login');
  // This fixture represents a reviewer created by the organization.
  await reviewer.evaluate(() => {
    const key = window.workspaceTestKeys.directory;
    const data = JSON.parse(localStorage.getItem(key)!);
    const reviewer = data.roles.find((role: { id: string }) => role.id === 'operator');
    reviewer.permissions = ['group.organization', 'access.read', 'access.review'];
    reviewer.apiIds = ['access.list', 'access.lookup', 'access.review'];
    localStorage.setItem(key, JSON.stringify(data));
  });
  await reviewer.goto('/access/review');
  await useDemoAccount(reviewer, '周宁');
  await reviewer.getByLabel('申请编号').fill(id);
  await reviewer.getByRole('button', { name: '查询申请' }).click();
  await expect(reviewer.getByRole('button', { name: '批准申请' })).toBeVisible();
  await expect(reviewer.getByLabel('初始角色')).toHaveCount(0);
  await reviewer.getByRole('button', { name: '批准申请' }).click();
  await reviewer.getByRole('button', { name: '确认批准' }).click();
  await expect(reviewer.getByRole('region', { name: '申请详情' }).getByText('已批准', { exact: true })).toBeVisible();
  const created = await reviewer.evaluate(() => {
    const data = JSON.parse(localStorage.getItem(window.workspaceTestKeys.directory)!);
    const role = data.roles.find((r: {id: string}) => r.id === data.users[0].roleId);
    return { hasEmail: Object.hasOwn(data.users[0], 'email'), enterprise: data.users[0].enterprise, permissions: role.permissions };
  });
  expect(created).toEqual({ hasEmail: false, enterprise: { provider: 'feishu', organizationId: 'demo-feishu', subject: 'employee-1001' }, permissions: [] });
});

test('stale approval cannot overwrite a rejection or create a user', async ({ page, context }) => {
  const id = await apply(page);
  const admin = await context.newPage();
  await findApplication(admin, id);
  const other = await context.newPage();
  await other.goto('/access/review');
  await other.getByLabel('申请编号').fill(id);
  await other.getByRole('button', { name: '查询申请' }).click();
  await other.getByRole('button', { name: '批准申请' }).click();
  await admin.getByRole('button', { name: '拒绝申请' }).click();
  await admin.getByRole('button', { name: '确认拒绝' }).click();
  await expect(admin.getByRole('region', { name: '申请详情' }).getByText('已拒绝', { exact: true })).toBeVisible();
  await other.getByRole('button', { name: '确认批准' }).click();
  await expect(other.getByRole('alert')).toContainText('请重新查询');
  await other.getByRole('button', { name: '查询申请' }).click();
  await expect(other.getByRole('region', { name: '申请详情' }).getByText('已拒绝', { exact: true })).toBeVisible();
  expect(await other.evaluate(() => {
    const data = JSON.parse(localStorage.getItem(window.workspaceTestKeys.directory)!);
    return data.users.some((u: { enterprise?: { subject: string } }) => u.enterprise?.subject === 'employee-1001');
  })).toBe(false);
});

test('applicant can manually retry a quota-limited status query', async ({ page }) => {
  await page.clock.install();
  await apply(page);
  await page.evaluate(() => {
    const key = window.workspaceTestKeys.directory;
    const data = JSON.parse(localStorage.getItem(key)!);
    data.ops.rules.push({ scope: 'endpoint', id: 'access.status', revision: 1, quota: { windowSeconds: 60, maxRequests: 1 } });
    localStorage.setItem(key, JSON.stringify(data));
  });
  await page.getByRole('button', { name: '刷新进度' }).click();
  await expect(page.getByRole('button', { name: /秒后可重试/ })).toBeDisabled();
  await page.clock.fastForward(61_000);
  await page.getByRole('button', { name: '重新尝试' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByText('待审批', { exact: true })).toBeVisible();
});

test('a reviewer can assign an authorized initial role during approval', async ({ page, context }) => {
  const id = await apply(page);
  const reviewer = await context.newPage();
  await reviewer.goto('/login');
  await reviewer.evaluate(() => {
    const key = window.workspaceTestKeys.directory;
    const data = JSON.parse(localStorage.getItem(key)!);
    const reviewer = data.roles.find((role: { id: string }) => role.id === 'operator');
    reviewer.permissions = ['group.organization', 'access.read', 'access.review', 'roles.read', 'users.assign'];
    reviewer.apiIds = ['access.list', 'access.lookup', 'access.review', 'roles.list', 'users.assign'];
    reviewer.grantableRoleIds = ['auditor'];
    localStorage.setItem(key, JSON.stringify(data));
  });
  await reviewer.goto('/access/review');
  await useDemoAccount(reviewer, '周宁');
  await reviewer.getByLabel('申请编号').fill(id);
  await reviewer.getByRole('button', { name: '查询申请' }).click();
  await reviewer.getByLabel('初始角色').selectOption('auditor');
  await reviewer.getByRole('button', { name: '批准申请' }).click();
  await expect(reviewer.getByLabel('操作验证码')).toHaveCount(0);
  await reviewer.getByRole('button', { name: '确认批准' }).click();
  await expect(reviewer.getByRole('region', { name: '申请详情' }).getByText('已批准', { exact: true })).toBeVisible();
});

test('review readers can inspect the list and details without approval controls', async ({ page, context }) => {
  const id = await apply(page);
  const reader = await context.newPage();
  await reader.goto('/login');
  await reader.evaluate(() => {
    const key = window.workspaceTestKeys.directory;
    const data = JSON.parse(localStorage.getItem(key)!);
    const role = data.roles.find((item: { id: string }) => item.id === 'operator');
    role.permissions = ['group.organization', 'access.read'];
    role.apiIds = ['access.list', 'access.lookup', 'access.review'];
    localStorage.setItem(key, JSON.stringify(data));
  });
  await reader.goto('/access/review');
  await useDemoAccount(reader, '周宁');
  await reader.getByRole('button', { name: '查看 季然 的申请' }).click();
  await expect(reader.getByTestId('application-id')).toHaveText(id);
  await expect(reader.getByText('申请版本 1')).toBeVisible();
  await expect(reader.getByRole('button', { name: '批准申请' })).toHaveCount(0);
  await expect(reader.getByRole('button', { name: '拒绝申请' })).toHaveCount(0);
});

test('a changed pending application must be reloaded before approval', async ({ page, context }) => {
  const id = await apply(page);
  const admin = await context.newPage();
  await findApplication(admin, id);
  await admin.getByRole('button', {name:'批准申请'}).click();
  // The applicant record was revised by a separate system while the reviewer
  // was reading the old detail. Its status has deliberately stayed pending.
  await page.evaluate(id => {
    const key = window.workspaceTestKeys.directory;
    const data = JSON.parse(localStorage.getItem(key)!);
    const app = data.applications.find((item:{id:string}) => item.id === id);
    app.version++;
    app.reason = '补充说明：只需读权限';
    localStorage.setItem(key, JSON.stringify(data));
  }, id);
  await admin.getByRole('button', {name:'确认批准'}).click();
  await expect(admin.getByRole('alert')).toContainText('重新查询');
  await admin.getByRole('button', {name:'查询申请'}).click();
  await expect(admin.getByText('补充说明：只需读权限')).toBeVisible();
  await expect(admin.getByText('申请版本 2')).toBeVisible();
});

for (const fixture of ['旧审批角色', '仅按编号查阅', '仅枚举列表'] as const) {
  test(fixture + '只使用其获准的申请读取接口', async ({ page, context }) => {
    const id = await apply(page);
    const reviewer = await context.newPage();
    await reviewer.goto('/login');
    await reviewer.evaluate(mode => {
      const key = window.workspaceTestKeys.directory;
      const data = JSON.parse(localStorage.getItem(key)!);
      const role = data.roles.find((item: { id: string }) => item.id === 'operator');
      if (mode === '旧审批角色') {
        delete data.catalog;
        delete role.apiIds;
        role.permissions = ['access.review'];
      } else {
        role.permissions = ['access.read'];
        role.apiIds = [mode === '仅枚举列表' ? 'access.list' : 'access.lookup'];
      }
      localStorage.setItem(key, JSON.stringify(data));
    }, fixture);
    await reviewer.goto('/access/review');
    await useDemoAccount(reviewer, '周宁');
    await expect(reviewer.getByRole('heading', { name: '申请审批', exact: true })).toBeVisible();

    const summary = reviewer.getByRole('region', { name: '开通申请列表' });
    if (fixture === '仅枚举列表') {
      await expect(summary.getByText(id)).toBeVisible();
      await expect(summary.getByRole('button', { name: /查看/ })).toHaveCount(0);
      await expect(reviewer.getByRole('button', { name: '查询申请' })).toHaveCount(0);
      await expect(reviewer.getByText('需要查看工作台')).toHaveCount(0);
      await expect(reviewer.getByRole('button', { name: '批准申请' })).toHaveCount(0);
    } else {
      await expect(summary).toHaveCount(0);
      await reviewer.getByLabel('申请编号').fill(id);
      await reviewer.getByRole('button', { name: '查询申请' }).click();
      await expect(reviewer.getByTestId('application-id')).toHaveText(id);
      if (fixture === '旧审批角色') {
        await reviewer.getByRole('button', { name: '拒绝申请' }).click();
        await reviewer.getByRole('button', { name: '确认拒绝' }).click();
        await expect(reviewer.getByRole('region', { name: '申请详情' }).getByText('已拒绝', { exact: true })).toBeVisible();
      } else {
        await expect(reviewer.getByRole('button', { name: '批准申请' })).toHaveCount(0);
        await expect(reviewer.getByRole('button', { name: '拒绝申请' })).toHaveCount(0);
      }
    }
    const endpoints = await reviewer.evaluate(() => {
      const data = JSON.parse(localStorage.getItem(window.workspaceTestKeys.directory)!);
      return data.ops.windows.filter((w: { scope: string }) => w.scope === 'endpoint').map((w: { id: string }) => w.id);
    });
    expect(endpoints).toContain(fixture === '仅枚举列表' ? 'access.list' : 'access.lookup');
    expect(endpoints).not.toContain(fixture === '仅枚举列表' ? 'access.lookup' : 'access.list');
  });
}

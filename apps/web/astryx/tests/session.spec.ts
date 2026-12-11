import { expect, test } from './workspace';

test('read-only login returns to the requested location and restricts writes', async ({ page }) => {
  await page.goto('/users?status=pending');
  await expect(page.getByRole('heading', { name: '登录管理控制台' })).toBeVisible();
  await page.getByRole('radio', { name: /只读审计员/ }).check();
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page).toHaveURL(/\/users\?status=pending$/);
  await expect(page.getByRole('button', { name: '新增用户' })).toHaveCount(0);
  await page.getByRole('button', { name: '详情' }).first().click();
  await expect(page.getByRole('dialog', { name: '用户详情' })).toBeVisible();
  await expect(page.getByRole('button', { name: '保存修改' })).toHaveCount(0);
  await page.goto('/roles');
  await expect(page.getByRole('checkbox', { name: '查看工作台', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: '新建角色' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '权限字典' })).toHaveCount(0);
  await page.goto('/permissions');
  await expect(page.getByRole('heading', { name: '无权访问' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: '无权访问' })).toBeVisible();
});

test('admin can search the permission catalog and sign out across tabs', async ({ page, context }) => {
  await page.goto('/permissions');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await page.getByRole('searchbox', { name: '搜索权限' }).fill('users.assign');
  await expect(page.getByText('分配用户角色', { exact: true })).toBeVisible();
  await expect(page.getByText('查看工作台', { exact: true })).toHaveCount(0);
  const second = await context.newPage();
  await second.goto('/roles');
  await expect(second.getByRole('heading', { name: '角色权限' })).toBeVisible();
  await page.getByRole('button', { name: '退出登录' }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(second).toHaveURL(/\/login$/);
  await second.goBack();
  await expect(second.getByRole('heading', { name: '角色权限' })).toHaveCount(0);
});

test('role assignment is confirmed and immediately affects the member’s access', async ({ page }) => {
  await page.goto('/users');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const row = page.getByRole('row', { name: /唐舟/ });
  await row.getByRole('button', { name: '详情' }).click();
  const drawer = page.getByRole('dialog');
  await drawer.getByRole('combobox', { name: '角色', exact: true }).selectOption('operator');
  await drawer.getByRole('button', { name: '保存修改' }).click();
  await expect(drawer.getByText(/只读审计员 → 运营人员/)).toBeVisible();
  await drawer.getByRole('button', { name: '确认分配' }).click();
  await expect(row).toContainText('运营人员');
  await page.getByRole('button', { name: '退出登录' }).click();
  await page.getByRole('radio', { name: /唐舟/ }).check();
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await page.getByRole('link', { name: '用户管理', exact: true }).click();
  await row.getByRole('button', { name: '详情' }).click();
  await expect(page.getByRole('dialog').getByLabel('姓名')).toBeEditable();
  await expect(page.getByRole('dialog').getByRole('combobox', { name: '角色', exact: true })).toBeDisabled();
});

test('a second administrator tab cannot overwrite a newer permission change', async ({ page, context }) => {
  await page.goto('/roles');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const second = await context.newPage();
  await second.goto('/roles');
  await second.getByRole('checkbox', { name: '导出用户', exact: true }).check();
  await page.getByRole('checkbox', { name: '停用用户', exact: true }).check();
  await page.getByRole('button', { name: '保存权限' }).click();
  await page.getByRole('button', { name: '确认修改权限' }).click();
  await expect(second.getByText('权限已更新，请取消草稿并核对最新设置。')).toBeVisible();
  await expect(second.getByRole('button', { name: '保存权限' })).toBeDisabled();
  await second.getByRole('button', { name: '取消' }).click();
  await expect(second.getByRole('checkbox', { name: '停用用户', exact: true })).toBeChecked();
  await expect(second.getByRole('checkbox', { name: '导出用户', exact: true })).not.toBeChecked();
});

test('an older directory retains custom records and gains the built-in admin grants', async ({ page }) => {
  await page.goto('/login');
  await page.evaluate(() => {
    localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify({
      users: [{ id: '1', name: '自定义管理员', roleId: 'admin', email: 'old@example.com', tone: 'mint', lastSeen: '—', status: 'active' }],
      roles: [{ id: 'admin', system: true, name: '系统管理员', description: '', permissions: ['users.read', 'roles.write'] }],
    }));
  });
  await page.goto('/permissions');
  await expect(page.getByRole('radio', { name: /自定义管理员/ })).toBeVisible();
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('heading', { name: '权限字典' })).toBeVisible();
  await page.getByRole('link', { name: '用户管理', exact: true }).click();
  const member = page.getByRole('row', { name: /自定义管理员/ });
  await expect(member).toBeVisible();
  await expect(member).not.toContainText('old@example.com');
});

test('restoring a suspended page rechecks its saved session and permissions', async ({ page }) => {
  await page.goto('/permissions');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('heading', { name: '权限字典' })).toBeVisible();
  await page.evaluate(() => {
    // A restored page may have missed the original notification from another tab.
    localStorage.removeItem(window.workspaceTestKeys.session);
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  await expect(page.getByRole('heading', { name: '登录管理控制台' })).toBeVisible();
});

test('successful login updates the same timestamp in the member list, details and CSV; reload preserves it', async ({ page }) => {
  const { readFile } = await import('node:fs/promises');
  const instant = '2026-06-15T04:05:06.000Z';
  await page.clock.setFixedTime(new Date(instant));
  await page.goto('/users');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const row = page.getByRole('row', { name: /林悦/ });
  const label = await page.evaluate(() => new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(Date.now()));
  await expect(row).toContainText(label);
  await row.getByRole('button', { name: '详情' }).click();
  await expect(page.getByRole('dialog')).toContainText(label);
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await row.getByRole('checkbox').check();
  const nextDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: /导出.*1/ }).click();
  const csv = await readFile((await (await nextDownload).path())!, 'utf8');
  expect(csv).toContain(label);
  await page.clock.setFixedTime(new Date('2026-06-16T04:05:06.000Z'));
  await page.reload();
  await expect(row).toContainText(label);
});

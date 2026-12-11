import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';

test.beforeEach(async ({ page }) => {
  await page.goto('/login');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('heading', { name: '工作台' })).toBeVisible();
});

test('dashboard, shortcuts and direct links work', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '工作台' })).toBeVisible();
  await expect(page.getByRole('button', { name: '打开导航' })).toBeHidden();
  await page.getByRole('link', { name: /待激活账号/ }).click();
  await expect(page.getByRole('heading', { name: '用户管理' })).toBeVisible();
  await expect(page.getByRole('row', { name: /陈亦/ })).toBeVisible();
  await expect(page.getByRole('row', { name: /林悦/ })).toHaveCount(0);
  await page.goto('/roles');
  await expect(page.getByRole('heading', { name: '角色权限' })).toBeVisible();
});

test('management pages show a single compact heading and keep their actions and content', async ({ page }) => {
  const cases = [
    { path: '/users', title: '用户管理', button: '新增用户', region: '用户列表' },
    { path: '/departments', title: '部门管理', button: '新增部门', region: '部门列表' },
    { path: '/storage-config/buckets', title: '存储配置', button: '重新读取', region: '存储桶' },
  ];

  for (const { path, title, button, region } of cases) {
    await page.goto(path);
    const main = page.getByRole('main');
    await expect(main.getByRole('button', { name: button })).toBeVisible();
    await expect(main.getByRole('region', { name: region, exact: true })).toBeVisible();
    await expect(main.getByRole('heading', { level: 1 })).toHaveCount(0);
    await expect(page.getByRole('banner').getByRole('heading', { name: title, exact: true, level: 1 })).toBeVisible();
  }
});

test('list actions use named icons and stay grouped with their controls', async ({ page }) => {
  const cases = [
    { path: '/users', panel: '用户列表', action: '新增用户' },
    { path: '/departments', panel: '部门列表', action: '新增部门' },
    { path: '/roles', panel: '角色列表', action: '新建角色' },
    { path: '/permissions', panel: '权限清单', action: '新增权限' },
    { path: '/rules', panel: '规则清单', action: '新增规则' },
    { path: '/apis', panel: 'API 清单', action: '新增 API' },
    { path: '/apis', panel: 'API 清单', action: '重新读取' },
    { path: '/apis', panel: 'API 清单', action: '编辑' },
    { path: '/account/profile', panel: '账号资料', action: '刷新资料' },
    { path: '/storage-config/buckets', panel: '存储配置工具栏', action: '重新读取', role: 'group' as const },
    { path: '/sms-config/scenarios', panel: '短信配置工具栏', action: '重新读取', role: 'group' as const },
  ];

  for (const { path, panel, action, role = 'region' } of cases) {
    await page.goto(path);
    const button = page.getByRole(role, { name: panel, exact: true }).getByRole('button', { name: action, exact: true }).first();
    await expect(button).toBeVisible();
    await expect(button).toHaveText('');
    await expect(button.locator('svg')).toHaveCount(1);
  }

  await page.goto('/apis');
  const refresh = page.getByRole('button', { name: '重新读取', exact: true });
  const add = page.getByRole('button', { name: '新增 API', exact: true });
  await expect(add).toBeEnabled();
  await refresh.focus();
  await page.keyboard.press('Tab');
  await expect(add).toBeFocused();
  const tooltip = page.getByRole('tooltip', { includeHidden: true }).filter({ hasText: '新增 API' });
  await expect(tooltip).toBeVisible();
  await expect(page.getByRole('tooltip', { includeHidden: true }).filter({ hasText: '重新读取' })).toBeHidden();
  await page.keyboard.press('Enter');
  const editor = page.getByRole('dialog', { name: '新增 API' });
  await expect(editor).toBeVisible();
  await expect(tooltip).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(editor).toBeHidden();
});

test('user validation, edit, export, and persistence', async ({ page }) => {
  await page.goto('/users');
  await page.getByRole('button', { name: '新增用户' }).click();
  const drawer = page.getByRole('dialog', { name: '新增用户' });
  await expect(drawer).toBeVisible();
  const role = drawer.getByRole('combobox', { name: '角色', exact: true });
  await expect(role).toHaveValue('');
  await role.selectOption('operator');
  await expect(drawer.getByLabel('邮箱')).toHaveCount(0);
  await drawer.getByRole('button', { name: '保存用户' }).click();
  await expect(drawer.getByRole('alert')).toContainText('请输入姓名');
  await drawer.getByLabel('姓名').fill('测试成员');
  await drawer.getByRole('button', { name: '保存用户' }).click();
  await expect(drawer.getByText('确认分配角色')).toBeVisible();
  await drawer.getByRole('button', { name: '确认分配' }).click();
  await expect(drawer).toHaveCount(0);
  await page.getByRole('searchbox', { name: '搜索用户' }).fill('测试成员');
  const row = page.getByRole('row', { name: /测试成员/ });
  await row.getByRole('button', { name: '详情' }).click();
  await page.getByRole('dialog', { name: '编辑用户' }).getByLabel('账号状态').selectOption('disabled');
  await page.getByRole('button', { name: '保存修改' }).click();
  await expect(row).toContainText('已停用');
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出' }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('users.csv');
  const csv = await readFile(await download.path(), 'utf8');
  expect(csv).toContain('"测试成员","","本地账号","运营人员","已停用"');
  expect(csv).not.toContain('邮箱');
  await page.reload();
  await page.getByRole('searchbox', { name: '搜索用户' }).fill('测试成员');
  await expect(row).toContainText('已停用');
  await page.getByRole('searchbox', { name: '搜索用户' }).fill('no matches');
  await expect(page.getByText('没有匹配的用户')).toBeVisible();
});

test('role editing persists and cancels unsaved changes', async ({ page }) => {
  await page.goto('/roles');
  await page.getByRole('button', { name: /运营人员/ }).click();
  const permission = page.getByRole('checkbox', { name: '停用用户', exact: true });
  await expect(permission).not.toBeChecked();
  await permission.check();
  await page.getByRole('button', { name: '取消' }).click();
  await expect(permission).not.toBeChecked();
  await permission.check();
  await page.getByRole('button', { name: '保存权限' }).click();
  await page.getByRole('button', { name: '确认修改权限' }).click();
  await expect(page.getByText('权限已保存', { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: /运营人员/ }).click();
  await expect(permission).toBeChecked();
  await page.getByRole('button', { name: '新建角色' }).click();
  await page.getByRole('dialog', { name: '新建角色' }).getByLabel('角色名称').fill('项目审核');
  await page.getByRole('button', { name: '创建角色' }).click();
  await expect(page.getByRole('button', { name: /项目审核/ })).toBeVisible();
});

test('small screens can navigate and dismiss the drawer with Escape', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('button', { name: '打开导航' }).click();
  await page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '用户管理' }).click();
  await page.getByRole('button', { name: '新增用户' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  const details = page.getByRole('row', { name: /林悦/ }).getByRole('button', { name: '详情' });
  await expect(details).toBeInViewport({ ratio: 1 });
  await details.click();
  await expect(page.getByRole('dialog', { name: '编辑用户' })).toBeVisible();
});

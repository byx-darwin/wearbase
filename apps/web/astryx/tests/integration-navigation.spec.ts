import { createDemoDirectory } from '../src/data/model';
import { withAncestors } from '../src/rbac/roles';
import { expect, test } from './workspace';

test('the sidebar opens each configuration and its tabs switch the page content', async ({ page }) => {
  await page.goto('/storage-config');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page).toHaveURL(/\/storage-config\/buckets$/);
  const navigation = page.getByRole('navigation', { name: '主导航' });
  for (const name of ['存储桶', '存储位置', '短信模板', '验证码场景']) {
    await expect(navigation.getByRole('link', { name, exact: true })).toHaveCount(0);
  }
  const storageTabs = page.getByRole('navigation', { name: '存储配置切换' });
  await expect(page.getByRole('heading', { name: '存储配置', exact: true, level: 1 })).toBeVisible();
  await expect(storageTabs.getByRole('link', { name: '存储桶' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('region', { name: '存储桶', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: '云存储供应商', exact: true })).toHaveCount(0);
  await expect(page.getByRole('region', { name: '存储位置', exact: true })).toHaveCount(0);

  await storageTabs.getByRole('link', { name: '存储位置', exact: true }).press('Enter');
  await expect(page).toHaveURL(/\/storage-config\/locations$/);
  await expect(storageTabs.getByRole('link', { name: '存储位置' })).toHaveAttribute('aria-current', 'page');
  await expect(navigation.getByRole('link', { name: '存储配置', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('region', { name: '存储位置', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: '测试对象读写' })).toHaveCount(0);

  await navigation.getByRole('link', { name: '短信配置', exact: true }).click();
  await expect(page).toHaveURL(/\/sms-config\/templates$/);
  const smsTabs = page.getByRole('navigation', { name: '短信配置切换' });
  await expect(page.getByRole('heading', { name: '短信配置', exact: true, level: 1 })).toBeVisible();
  await expect(smsTabs.getByRole('link', { name: '短信模板' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('region', { name: '短信模板', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: '短信通道', exact: true })).toHaveCount(0);
  await expect(page.getByRole('region', { name: '验证码场景', exact: true })).toHaveCount(0);

  await smsTabs.getByRole('link', { name: '验证码场景', exact: true }).click();
  await expect(page).toHaveURL(/\/sms-config\/scenarios$/);
  await expect(smsTabs.getByRole('link', { name: '验证码场景' })).toHaveAttribute('aria-current', 'page');
  await expect(navigation.getByRole('link', { name: '短信配置', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('region', { name: '验证码场景', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: '暂无验证码场景' })).toBeVisible();
  await expect(page.getByRole('region', { name: '验证码试发与校验' })).toHaveCount(0);
  await page.reload();
  await expect(smsTabs.getByRole('link', { name: '验证码场景' })).toHaveAttribute('aria-current', 'page');
});

test('migration preserves existing configuration access and redirects without granting new APIs', async ({ page }) => {
  const snapshot = createDemoDirectory();
  const { catalog } = snapshot;
  catalog.schemaVersion = 9;
  for (const [id, component] of [['storage.read', 'storageConfig'], ['sms.read', 'smsConfig']]) {
    const scope = catalog.rules.find(rule => rule.id === id)!;
    const children = catalog.rules.filter(rule => rule.parentId === id && rule.type === 'menu');
    const childIds = new Set(children.map(rule => rule.id));
    catalog.rules = catalog.rules.filter(rule => !childIds.has(rule.id));
    for (const rule of catalog.rules) if (rule.parentId && childIds.has(rule.parentId)) rule.parentId = id;
    Object.assign(scope, { type: 'menu', component, redirect: undefined });
  }
  catalog.rules.push(
    { type: 'directory', id: 'custom-storage', parentId: null, path: '/storage-shortcut', redirect: '/storage-config',
      title: '存储快捷入口', order: 95, enabled: true, hidden: false, isDefault: false },
    { type: 'menu', id: 'storage.locations.read', parentId: 'group.organization', path: '/storage-config/locations', component: 'dashboard',
      title: '旧自定义页面', order: 96, enabled: true, hidden: false, isDefault: false },
  );
  const operator = snapshot.roles.find(role => role.id === 'operator')!;
  operator.permissions = ['group.organization', 'storage.read', 'custom-storage'];
  operator.apiIds = ['storage.config.read'];

  await page.goto('/login');
  await page.evaluate(data => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data)), snapshot);
  await page.goto('/storage-shortcut');
  await page.getByRole('radio', { name: /周宁/ }).check();
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page).toHaveURL(/\/storage-config\/buckets$/);
  await expect(page.getByRole('region', { name: '存储桶', exact: true })).toBeVisible();

  await page.getByRole('navigation', { name: '存储配置切换' }).getByRole('link', { name: '存储位置', exact: true }).click();
  await expect(page).toHaveURL(/\/storage-config\/locations-template$/);
  const locations = page.getByRole('region', { name: '存储位置', exact: true });
  await expect(locations.getByRole('table')).toBeVisible();
  await expect(locations.getByRole('button', { name: '新增存储位置' })).toHaveCount(0);

  const apiIds = await page.evaluate(async () => (await (await fetch('/api/mock/workspace')).json()).state.account.role.apiIds);
  expect(apiIds).toEqual(['storage.config.read']);
  await page.goto('/sms-config/scenarios');
  await expect(page.getByRole('heading', { name: '无权访问' })).toBeVisible();
});

test('legacy custom menu bindings respect the new page grants', async ({ page }) => {
  const snapshot = createDemoDirectory();
  snapshot.catalog.rules.push({
    type: 'menu', id: 'legacy-storage-menu', parentId: 'group.organization', path: '/storage-legacy',
    component: 'storageConfig', title: '旧存储菜单', order: 95, enabled: true, hidden: false, isDefault: false,
  });
  const operator = snapshot.roles.find(role => role.id === 'operator')!;
  operator.permissions = ['group.organization', 'storage.read', 'storage.locations.read', 'legacy-storage-menu'];
  operator.apiIds = ['storage.config.read'];

  await page.goto('/login');
  await page.evaluate(data => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data)), snapshot);
  await page.goto('/storage-legacy');
  await page.getByRole('radio', { name: /周宁/ }).check();
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('heading', { name: '无权访问' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '旧存储菜单' })).toHaveCount(0);

  await page.goto('/storage-config');
  await expect(page).toHaveURL(/\/storage-config\/locations$/);
  await expect(page.getByRole('region', { name: '存储位置', exact: true })).toBeVisible();
  const tabs = page.getByRole('navigation', { name: '存储配置切换' });
  await expect(tabs.getByRole('link', { name: '存储桶', exact: true })).toHaveCount(0);
  await expect(tabs.getByRole('link', { name: '存储位置', exact: true })).toHaveAttribute('aria-current', 'page');
});

test('shared configuration actions do not grant a different configuration page', () => {
  const { catalog } = createDemoDirectory();
  const permissions = withAncestors([
    'storage.locations.read', 'storage.configure',
    'sms.scenarios.read', 'sms.configure', 'sms.test',
  ], catalog.rules);
  expect(permissions).toEqual(expect.arrayContaining(['storage.read', 'sms.read']));
  expect(permissions).not.toContain('storage.buckets.read');
  expect(permissions).not.toContain('sms.templates.read');
});

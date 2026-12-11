import { test, expect } from './workspace';

test('application and capability maintenance flows through Mock and role grants', async ({ page }) => {
  await page.goto('/roles');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await page.getByRole('link', { name: '应用能力维护', exact: true }).click({ timeout: 5000 });
  await expect(page.getByRole('heading', { name: '应用能力维护' })).toBeVisible();

  const appTab = page.getByRole('tab', { name: '应用', exact: true });
  const abilityTab = page.getByRole('tab', { name: '能力项', exact: true });
  await abilityTab.click();
  await page.getByRole('button', { name: '新增能力项' }).click();
  await page.getByLabel('能力编码').fill('reports.export');
  await page.getByLabel('能力名称').fill('导出报告');
  await page.getByLabel('所属分组').fill('报告');
  const capability = page.waitForResponse(response => response.url().endsWith('/api/mock/app-catalog/capabilities') && response.request().method() === 'POST');
  await page.getByRole('button', { name: '保存能力项' }).click();
  expect((await capability).fromServiceWorker()).toBe(true);
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await appTab.click();
  await page.getByRole('button', { name: '新增应用', exact: true }).click();
  await page.getByLabel('应用编码').fill('reports');
  await page.getByLabel('应用名称').fill('报告应用');
  await page.getByRole('checkbox', { name: '导出报告', exact: true }).check();
  await page.getByRole('checkbox', { name: '查看消息', exact: true }).check();
  await page.getByRole('button', { name: '保存应用' }).click();
  const apps = page.getByRole('region', { name: '应用清单' });
  await expect(apps.getByText('报告应用', { exact: true })).toBeVisible();

  await apps.getByRole('row').filter({ hasText: '报告应用' }).getByRole('button', { name: '编辑' }).click();
  await page.getByLabel('应用名称').fill('业务报告');
  await page.getByRole('button', { name: '保存应用' }).click();
  await abilityTab.click();
  const abilities = page.getByRole('region', { name: '能力项清单' });
  const capabilityPages = abilities.getByRole('navigation', { name: '能力项清单分页' });
  await capabilityPages.getByRole('button', { name: '下一页' }).click();
  await abilities.getByRole('row').filter({ hasText: '导出报告' }).getByRole('button', { name: '编辑' }).click();
  await page.getByLabel('能力名称').fill('下载报告');
  await page.getByRole('button', { name: '保存能力项' }).click();

  await page.getByRole('link', { name: '角色权限', exact: true }).click();
  await page.getByRole('tab', { name: '应用能力' }).click();
  await page.getByRole('checkbox', { name: '下载报告 · reports/reports.export' }).check();
  await page.getByRole('checkbox', { name: '查看消息 · reports/messages.read' }).check();
  await expect(page.getByRole('checkbox', { name: /进入应用 业务报告/ })).toBeChecked();
  await page.getByRole('button', { name: '保存权限' }).click();
  await page.getByRole('button', { name: '确认修改权限' }).click();
  await expect(page.getByText('权限已保存')).toBeVisible();
  await page.reload();
  await page.getByRole('tab', { name: '应用能力' }).click();
  await expect(page.getByRole('checkbox', { name: '下载报告 · reports/reports.export' })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: '查看消息 · atlas/messages.read' })).not.toBeChecked();
  await page.getByRole('link', { name: '应用工作区', exact: true }).click();
  await page.getByLabel('当前应用').selectOption('reports');
  await expect(page.getByText('草稿内容', { exact: true }).locator('..').getByText('报告应用更新提醒')).toBeVisible();
  await expect(page.getByRole('button', { name: '发布消息' })).toHaveCount(0);

  await page.getByRole('link', { name: '应用能力维护', exact: true }).click();
  await abilityTab.click();
  await capabilityPages.getByRole('button', { name: '下一页' }).click();
  const removeCapability = abilities.getByRole('row').filter({ hasText: '下载报告' }).getByRole('button', { name: '删除' });
  await expect(removeCapability).toHaveText('');
  await removeCapability.click();
  await page.getByRole('button', { name: '确认删除能力项' }).click();
  await expect(abilities.getByText('下载报告', { exact: true })).toHaveCount(0);
  await expect(capabilityPages.getByRole('button', { name: '第 1 页' })).toHaveAttribute('aria-current', 'page');
  await appTab.click();
  await expect(apps.getByRole('row').filter({ hasText: '业务报告' }).getByText('1 项能力')).toBeVisible();
  await expect(apps.getByRole('row').filter({ hasText: '业务报告' })).not.toContainText('下载报告');
  await apps.getByRole('row').filter({ hasText: '业务报告' }).getByRole('button', { name: '删除' }).click();
  await page.getByRole('button', { name: '确认删除应用' }).click();
  await expect(apps.getByText('业务报告', { exact: true })).toHaveCount(0);

  await page.getByRole('link', { name: '角色权限', exact: true }).click();
  await page.getByRole('tab', { name: '应用能力' }).click();
  await expect(page.getByRole('checkbox', { name: /业务报告|下载报告/ })).toHaveCount(0);
  const persisted = await page.evaluate(() => {
    const data = JSON.parse(localStorage.getItem(window.workspaceTestKeys.directory)!);
    return {
      appGrants: data.roles.find((role: { id: string }) => role.id === 'operator').appGrants,
      hasAppData: Object.hasOwn(data.business, 'reports'),
      operations: data.ops.events.map((event: { operation: string }) => event.operation),
    };
  });
  expect(persisted.appGrants).toEqual({});
  expect(persisted.hasAppData).toBe(false);
  expect(persisted.operations).toContain('catalog.apps.remove');
  expect(persisted.operations).toContain('catalog.capabilities.remove');
});

test('older snapshots retain their grants, app data and colliding custom resources', async ({ page }) => {
  const { createDemoDirectory } = await import('../src/data/model');
  const { appCatalogRule, appCatalogOperations } = await import('../src/rbac/seeds');
  const snapshot = createDemoDirectory();
  snapshot.catalog.schemaVersion = 3;
  const historicalCatalog = { ...snapshot.catalog, appCatalog: undefined };
  historicalCatalog.rules = historicalCatalog.rules.filter(rule => !Object.values(appCatalogRule).some(id => id === rule.id));
  historicalCatalog.apis = historicalCatalog.apis.filter(api => !Object.values(appCatalogOperations).some(id => id === api.id));
  const customMenu = { ...historicalCatalog.rules.find(rule => rule.id === 'dashboard.read')!,
    id: appCatalogRule.read, title: '旧应用报表', path: '/application-capabilities' };
  const customApi = { id: appCatalogOperations.read, group: '旧应用', description: '读取旧应用报表',
    method: 'GET', path: '/api/old-reports', enabled: true, isDefault: false };
  historicalCatalog.rules.push(customMenu);
  historicalCatalog.apis.push(customApi);
  const operator = snapshot.roles.find(role => role.id === 'operator')!;
  operator.appGrants = { atlas: ['messages.read'] };
  operator.permissions.push(customMenu.id);
  operator.apiIds!.push(customApi.id);
  snapshot.business.atlas.messages.draft = '旧应用草稿';

  await page.goto('/login');
  await page.evaluate(data => {
    localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data));
    localStorage.setItem(window.workspaceTestKeys.session, '1');
  }, { ...snapshot, catalog: historicalCatalog });
  await page.goto('/applications');
  await expect(page.getByText('草稿内容', { exact: true }).locator('..').getByText('旧应用草稿')).toBeVisible();
  await page.getByRole('link', { name: '应用能力维护', exact: true }).click();
  await expect(page).toHaveURL(/\/application-capabilities-template$/);
  await expect(page.getByRole('region', { name: '应用清单' }).getByText('图集应用', { exact: true })).toBeVisible();
  const migrated = await page.evaluate(() => JSON.parse(localStorage.getItem(window.workspaceTestKeys.directory)!));
  expect(migrated.catalog.schemaVersion).toBe(11);
  expect(migrated.catalog.appCatalogIds[appCatalogOperations.read]).toBe('template.catalog.apps.read');
  expect(migrated.catalog.apis).toContainEqual(customApi);
  expect(migrated.roles.find((role: { id: string }) => role.id === 'operator').appGrants).toEqual({ atlas: ['messages.read'] });
});

test('ordinary roles cannot read the maintenance endpoint by default', async ({ page }) => {
  await page.goto('/login');
  await page.getByRole('radio', { name: /周宁/ }).check();
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible();
  await expect(page.getByRole('link', { name: '应用能力维护', exact: true })).toHaveCount(0);
  const code = await page.evaluate(async () => {
    const query = new URLSearchParams({ args: JSON.stringify([{ value: '2' }]) });
    return (await fetch('/api/mock/app-catalog?' + query)).status;
  });
  expect(code).toBe(403);
});

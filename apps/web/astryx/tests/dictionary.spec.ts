import { expect, test } from './workspace';

test('an administrator can create, grant, edit and delete an action from the dictionary', async ({ page }) => {
  await page.goto('/permissions');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await page.getByRole('button', { name: '新增权限', exact: true }).click();
  const form = page.getByRole('dialog');
  await form.getByLabel('所属菜单').selectOption('users.read');
  await form.getByLabel('权限名称').fill('导入成员');
  await form.getByLabel('权限码').fill('users.import');
  await form.getByLabel('用途说明').fill('从文件导入成员资料');
  await form.getByRole('button', { name: '保存权限' }).click();
  const row = page.getByRole('row').filter({ has: page.getByText('users.import', { exact: true }) });
  await expect(row).toContainText('用户管理');
  await row.getByRole('button', { name: '编辑' }).click();
  await expect(form.getByLabel('权限码')).toBeDisabled();
  await form.getByLabel('权限名称').fill('批量导入成员');
  await form.getByRole('button', { name: '保存权限' }).click();
  await expect(form).toHaveCount(0);
  await page.reload();
  await expect(row).toContainText('批量导入成员');
  await page.getByRole('link', { name: '角色权限', exact: true }).click();
  await page.getByRole('button', { name: '新建角色' }).click();
  await page.getByLabel('角色名称').fill('成员导入员');
  await page.getByLabel('业务编码').fill('member-import');
  await page.getByRole('button', { name: '创建角色' }).click();
  await page.getByRole('checkbox', { name: '批量导入成员', exact: true }).check();
  await page.getByRole('button', { name: '保存权限' }).click();
  await page.getByRole('button', { name: '确认修改权限' }).click();
  await expect(page.getByText('权限已保存', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: '权限字典', exact: true }).click();
  await row.getByRole('button', { name: '删除' }).click();
  await expect(form).toContainText('成员导入员');
  await form.getByRole('button', { name: '取消' }).click();
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: '删除' }).click();
  await form.getByRole('button', { name: '确认删除' }).click();
  await expect(row).toHaveCount(0);
  await page.reload();
  await expect(row).toHaveCount(0);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem(window.workspaceTestKeys.directory)!));
  expect(saved.roles.find((role: { code: string }) => role.code === 'member-import').permissions).not.toContain('users.import');
  await expect(page.getByRole('row').filter({ has: page.getByText('users.write', { exact: true }) })
    .getByRole('button', { name: '删除' })).toBeDisabled();
});

test('dictionary writes require each action and its API, even when called outside the page', async () => {
  const { demoRepository: repo, transaction } = await import('../src/data/repository');
  const { savePermission, deletePermission, saveRule } = await import('../src/rbac/catalogRepository');
  const { saveRoleGrants } = await import('../src/rbac/roles');
  await repo.login('1');
  const initial = structuredClone(repo.currentDirectory());
  const revision = () => repo.currentDirectory().catalog.revision;
  const fields = { id: 'users.import', name: '导入成员', parentId: 'users.read', description: '测试' };
  async function grant(actions: string[], apis: string[]) {
    await repo.login('1');
    const role = repo.currentDirectory().roles.find(item => item.id === 'operator')!;
    await saveRoleGrants('1', role, ['permissions.read', ...actions], ['permissions.list', ...apis]);
    await repo.login('2');
  }
  try {
    const both = ['catalog.rules.save', 'catalog.rules.remove'];
    await grant([], both);
    await expect(savePermission('2', fields, revision(), null)).rejects.toThrow(/权限/);
    await grant(['permissions.create'], []);
    await expect(savePermission('2', fields, revision(), null)).rejects.toThrow(/API/);
    await grant(['permissions.create'], both);
    await savePermission('2', fields, revision(), null);
    await expect(savePermission('2', fields, revision(), fields.id)).rejects.toThrow(/权限/);
    await expect(deletePermission('2', fields.id, revision())).rejects.toThrow(/权限/);
    await expect(savePermission('2', fields, revision(), null)).rejects.toThrow(/已被使用/);
    const menu = repo.currentDirectory().catalog.rules.find(rule => rule.id === 'users.read')!;
    await expect(saveRule('2', menu, revision(), menu.id)).rejects.toThrow(/权限/);
    await grant(['permissions.edit'], both);
    await expect(savePermission('2', fields, revision() - 1, fields.id)).rejects.toThrow(/更新/);
    await savePermission('2', { ...fields, name: '批量导入' }, revision(), fields.id);
    await expect(deletePermission('2', fields.id, revision())).rejects.toThrow(/权限/);
    await expect(savePermission('2', { ...fields, id: 'users.other' }, revision(), null)).rejects.toThrow(/权限/);
    await grant(['permissions.delete'], both);
    await expect(deletePermission('2', menu.id, revision())).rejects.toThrow(/自定义/);
    await expect(deletePermission('2', 'users.write', revision())).rejects.toThrow(/内置/);
    await expect(savePermission('2', fields, revision(), fields.id)).rejects.toThrow(/权限/);
    await deletePermission('2', fields.id, revision());
  } finally {
    await repo.login('1');
    await transaction('roles.add', '1', data => Object.assign(data, initial));
    repo.logout();
  }
});

test('old catalogs gain the dictionary actions without upgrading existing read-only roles', async ({ page }) => {
  const { createDemoDirectory } = await import('../src/data/model');
  const data = createDemoDirectory();
  delete data.catalog.schemaVersion;
  data.catalog.rules.find(rule => rule.id === 'group.organization')!.title = '后台配置';
  data.catalog.rules = data.catalog.rules.filter(rule => !['permissions.create', 'permissions.edit', 'permissions.delete'].includes(rule.id));
  for (const existing of data.roles) existing.permissions = existing.permissions.filter(id => !['permissions.create', 'permissions.edit', 'permissions.delete'].includes(id));
  const role = data.roles.find(item => item.id === 'operator')!;
  role.permissions = ['group.organization', 'permissions.read', 'permissions.edit'];
  role.apiIds = ['permissions.list', 'catalog.rules.save', 'catalog.rules.remove'];
  data.catalog.rules.push({ id: 'permissions.edit', type: 'button', title: '旧权限', parentId: 'users.read',
    order: 10, enabled: true, isDefault: false, hidden: false });
  await page.goto('/login');
  await page.evaluate(snapshot => {
    localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(snapshot));
    localStorage.setItem(window.workspaceTestKeys.session, '2');
  }, data);
  await page.goto('/permissions');
  await expect(page.getByRole('heading', { name: '权限字典' })).toBeVisible();
  await expect(page.getByRole('button', { name: '新增权限' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '编辑', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '删除', exact: true })).toHaveCount(0);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem(window.workspaceTestKeys.directory)!));
  expect(saved.catalog.schemaVersion).toBe(11);
  const search = page.getByRole('searchbox', { name: '搜索权限' });
  await search.fill('permissions.read');
  await expect(page.getByRole('row').filter({ has: page.getByText('permissions.read', { exact: true }) })).toContainText('后台配置');
  expect(saved.roles.find((item: { id: string }) => item.id === 'operator').permissions).toContain('permissions.edit');
  expect(saved.catalog.dictionaryIds['permissions.edit']).toBe('template.permissions.edit');
  await search.fill('permissions.create');
  await expect(page.getByRole('row').filter({ has: page.getByText('permissions.create', { exact: true }) })).toContainText('新增权限');
  await search.fill('旧权限');
  await expect(page.getByRole('row', { name: /旧权限/ })).toContainText('用户管理');
});

test('an existing v2 workspace uses the new system section name in navigation, permissions and role grants', async ({ page }) => {
  const { createDemoDirectory } = await import('../src/data/model');
  const data = createDemoDirectory();
  data.catalog.schemaVersion = 2;
  data.catalog.rules.find(rule => rule.id === 'group.organization')!.title = '组织管理';
  await page.goto('/login');
  await page.evaluate(snapshot => {
    localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(snapshot));
    localStorage.setItem(window.workspaceTestKeys.session, '1');
  }, data);
  await page.goto('/permissions');
  await expect(page.getByRole('navigation').getByText('系统管理', { exact: true })).toBeVisible();
  const usersPage = page.getByRole('row').filter({ has: page.getByText('users.read', { exact: true }) });
  await expect(usersPage).toContainText('系统管理');
  await page.getByRole('link', { name: '角色权限', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: '系统管理', exact: true })).toBeVisible();
});

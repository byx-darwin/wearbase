import { expect, test } from '@playwright/test';

test('role revisions protect profiles and atomic grants, while assigned and built-in roles cannot be deleted', async () => {
  const { demoRepository: repo, transaction } = await import('../src/data/repository');
  const actions = await import('../src/rbac/roles');
  await repo.login('1');
  const snapshot = structuredClone(repo.currentDirectory());
  try {
    const created = await actions.createRole('1', '独立审核', '审核业务', 'review_team', 17);
    await transaction('catalog.rules.save', '1', data => {
      data.catalog.rules.find(rule => rule.id === 'users.export')!.isDefault = true;
      data.catalog.rules.find(rule => rule.id === 'limits.manage')!.isDefault = true;
      data.catalog.rules.find(rule => rule.id === 'group.security')!.enabled = false;
      data.catalog.apis.find(api => api.id === 'roles.list')!.isDefault = true;
      const disabled = data.catalog.apis.find(api => api.id === 'apps.open')!;
      disabled.isDefault = true; disabled.enabled = false;
      data.catalog.revision++;
    });
    const withDefaults = await actions.createRole('1', '新默认权限', '', 'with-defaults');
    expect(withDefaults.permissions).toEqual(expect.arrayContaining(['users.export', 'users.read', 'group.organization']));
    expect(withDefaults.permissions).not.toContain('limits.manage');
    expect(withDefaults.apiIds).toContain('roles.list');
    expect(withDefaults.apiIds).not.toContain('apps.open');
    expect(repo.currentDirectory().roles.find(r => r.id === created.id)?.permissions).not.toContain('users.export');
    const fields = { name: '审批人员', description: '', code: 'review_team', order: 8, enabled: false };
    await expect(actions.createRole('1', '重复编码', '', 'review_team')).rejects.toThrow(/编码/);
    const role = await actions.updateRole('1', created, fields);
    expect(role.enabled).toBe(false);
    await expect(actions.updateRole('1', created, fields)).rejects.toThrow(/更新|变更/);
    const rev = repo.currentDirectory().catalog.revision;
    await expect(actions.saveRoleGrants('1', role, [], ['missing-api'], rev)).rejects.toThrow(/接口/);
    await expect(actions.saveRoleGrants('1', role, [], [], rev + 1)).rejects.toThrow(/更新|变更/);
    const roleAfter = repo.currentDirectory().roles.find(r => r.id === role.id)!;
    expect(roleAfter.revision).toBe(role.revision);
    await actions.deleteRole('1', role);
    expect(repo.currentDirectory().roles.some(r => r.id === role.id)).toBe(false);
    await expect(actions.deleteRole('1', repo.currentDirectory().roles.find(r => r.id === 'operator')!)).rejects.toThrow(/成员/);
    await expect(actions.deleteRole('1', repo.currentDirectory().roles.find(r => r.id === 'admin')!)).rejects.toThrow(/内置|系统/);
  } finally {
    await transaction('roles.add', '1', data => Object.assign(data, snapshot));
    repo.logout();
  }
});

test('role editor saves one reviewed change across rule, API and application tabs', async ({ page }) => {
  await page.goto('/roles');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await page.getByRole('button', { name: '新建角色' }).click();
  await page.getByLabel('角色名称').fill('项目调度');
  await page.getByLabel('业务编码').fill('dispatch');
  await page.getByRole('button', { name: '创建角色' }).click();
  await page.getByRole('checkbox', { name: '停用用户', exact: true }).check();
  await expect(page.getByRole('checkbox', { name: '查看用户', exact: true })).toBeChecked();
  await page.getByRole('tab', { name: '接口授权' }).click();
  await page.getByRole('searchbox', { name: '搜索授权项' }).fill('roles.list');
  const endpoint = page.getByRole('checkbox', { name: /roles\.list/ });
  await endpoint.check();
  await page.getByRole('tab', { name: '应用能力' }).click();
  await page.getByRole('searchbox', { name: '搜索授权项' }).fill('');
  const scope = page.getByRole('checkbox', { name: /进入应用.*atlas/i });
  await scope.check();
  const appEdit = page.getByRole('checkbox', { name: /atlas\/messages\.edit/ });
  await appEdit.check();
  await expect(page.getByRole('checkbox', { name: /atlas\/messages\.read/ })).not.toBeChecked();
  await page.getByRole('button', { name: '保存权限' }).click();
  const preview = page.getByLabel('待确认的权限差异');
  await expect(preview).toContainText('停用用户');
  await expect(preview).toContainText('roles.list');
  await expect(preview).toContainText('atlas');
  await page.getByRole('button', { name: '确认修改权限' }).click();
  await expect(page.getByText('权限已保存', { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: /项目调度/ }).click();
  await expect(page.getByRole('checkbox', { name: '停用用户', exact: true })).toBeChecked();
  await page.getByRole('tab', { name: '接口授权' }).click();
  await expect(endpoint).toBeChecked();
  await page.getByRole('tab', { name: '应用能力' }).click();
  await expect(scope).toBeChecked();
  await expect(appEdit).toBeChecked();
  await page.getByRole('button', { name: '编辑角色' }).click();
  const editor = page.getByRole('dialog', { name: '编辑角色' });
  await editor.getByLabel('角色状态').selectOption('disabled');
  await editor.getByLabel('排序').fill('3');
  await editor.getByRole('button', { name: '保存角色资料' }).click();
  await page.getByLabel('按角色状态筛选').selectOption('disabled');
  await expect(page.getByRole('button', { name: /项目调度 已停用/ })).toBeVisible();
  await page.getByRole('button', { name: '删除角色' }).click();
  await page.getByRole('button', { name: '确认删除角色' }).click();
  await expect(page.getByRole('button', { name: /项目调度/ })).toHaveCount(0);
});

test('invalid updates preserve the previous grants across all resource types', async () => {
  const { demoRepository: repo, transaction } = await import('../src/data/repository');
  const { createRole, saveRoleGrants } = await import('../src/rbac/roles');
  await repo.login('1');
  const snapshot = structuredClone(repo.currentDirectory());
  try {
    const role = await createRole('1', '授权配置', '', 'atomic');
    const revision = repo.currentDirectory().catalog.revision;
    const grants = { atlas: ['messages.edit'] };
    await expect(saveRoleGrants('1', role, [], ['roles.list'], revision, { invalid: ['messages.edit'] }, ['auditor'])).rejects.toThrow();
    await expect(saveRoleGrants('1', role, [], ['roles.list'], revision, grants, ['admin'])).rejects.toThrow(/可授予角色/);
    const previous = repo.currentDirectory().roles.find(item => item.id === role.id);
    expect(previous?.appGrants).toEqual({});
    expect(previous?.grantableRoleIds ?? []).toEqual([]);
    const saved = await saveRoleGrants('1', role, [], ['roles.list'], revision, grants, ['auditor']);
    expect(saved.grantableRoleIds).toEqual(['auditor']);
    expect(saved.appGrants).toEqual(grants);
    expect(saved.apiIds).toEqual(['roles.list']);
  } finally {
    await transaction('roles.add', '1', data => Object.assign(data, snapshot));
    repo.logout();
  }
});

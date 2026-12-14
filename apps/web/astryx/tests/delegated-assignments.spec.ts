import { expect, test, useDemoAccount } from './workspace';
import type { Directory } from '../src/data/model';
import { createDemoDirectory } from '../src/data/model';
import { demoRepository as repo, transaction } from '../src/data/repository';
import { reviewApplication } from '../src/access/model';
import { createRole, saveRoleGrants, updateRole } from '../src/rbac/roles';

function reviewerFixture(data: Directory) {
  data.enterpriseMode = 'feishu';
  const reviewer = data.roles.find(role => role.id === 'operator')!;
  reviewer.permissions.push('users.assign', 'roles.write', 'access.read', 'access.review');
  reviewer.apiIds!.push('users.assign', 'roles.update', 'roles.permissions', 'access.list', 'access.lookup', 'access.review');
  data.applications.push({ id: 'AP-delegation', subject: 'test-person', status: 'pending', name: '申请成员',
    email: 'candidate@example.com', reason: '查看审计', submittedAt: 1 });
}

test('member writes and approval both enforce current delegation and preserve rejected drafts atomically', async () => {
  await repo.login('1');
  const snapshot = structuredClone(repo.currentDirectory());
  const fields = { name: '新成员', roleId: 'auditor', status: 'pending' as const };
  const operator = () => repo.currentDirectory().roles.find(role => role.id === 'operator')!;
  const profile = () => ({ ...operator(), code: 'operator', enabled: true, order: 10 });
  function setScope(actor: string, ids: string[]) {
    const role = operator();
    return saveRoleGrants(actor, role, role.permissions, role.apiIds!, undefined, undefined, ids);
  }
  try {
    await transaction('roles.update', '1', reviewerFixture);
    await repo.login('2');
    await expect(repo.saveUser('2', fields)).rejects.toThrow(/角色/);
    await expect(reviewApplication('2', 'AP-delegation', 1, 'approved', '', 'auditor')).rejects.toThrow(/角色/);
    await expect(setScope('2', ['auditor'])).rejects.toThrow(/授予|范围/);
    await expect(saveRoleGrants('2', operator(), [...operator().permissions, 'limits.manage'], operator().apiIds!)).rejects.toThrow(/权限|授权/);
    expect(operator().permissions).not.toContain('limits.manage');
    await repo.login('1');
    const extra = { ...profile(), grantableRoleIds: ['auditor'] };
    await updateRole('1', operator(), extra);
    expect(operator().grantableRoleIds ?? []).toEqual([]);
    await expect(setScope('1', ['admin'])).rejects.toThrow(/角色/);
    await setScope('1', ['auditor']);
    const auditor = repo.currentDirectory().roles.find(role => role.id === 'auditor')!;
    const off = await updateRole('1', auditor, { ...auditor, code: 'auditor', order: 20, enabled: false });
    const unrelated = await createRole('1', '独立角色', '', 'separate');
    const otherOff = await updateRole('1', unrelated, { ...unrelated, code: 'separate', order: 20, enabled: false });
    await repo.login('2');
    await expect(repo.saveUser('2', fields)).rejects.toThrow(/角色/);
    await expect(updateRole('2', off, { ...off, code: 'auditor', order: 20, enabled: true })).rejects.toThrow(/授予范围/);
    await updateRole('2', otherOff, { ...otherOff, code: 'separate', order: 20, enabled: true });
    await repo.login('1');
    await updateRole('1', off, { ...off, code: 'auditor', order: 20, enabled: true });
    await repo.login('2');
    await expect(repo.saveUser('2', { ...fields, roleId: 'admin' })).rejects.toThrow(/角色/);
    const self = repo.currentDirectory().users.find(u => u.id === '2')!;
    await expect(repo.saveUser('2', { ...self, roleId: 'auditor' }, self)).rejects.toThrow(/角色/);
    const admin = repo.currentDirectory().users.find(u => u.id === '1')!;
    await expect(repo.saveUser('2', { ...admin, roleId: 'auditor' }, admin)).rejects.toThrow(/角色/);
    await expect(reviewApplication('2', 'AP-delegation', 1, 'approved', '', 'admin')).rejects.toThrow(/角色/);
    expect(repo.currentDirectory().applications[0].status).toBe('pending');
    expect(repo.currentDirectory().users).toHaveLength(snapshot.users.length);
    await repo.saveUser('2', fields);
    await reviewApplication('2', 'AP-delegation', 1, 'approved', '', '');
    const approved = repo.currentDirectory().users[0];
    expect(approved.roleId).toBe('enterprise-unassigned');
    await repo.saveUser('2', { ...approved, roleId: 'auditor' }, approved);
    expect(repo.currentDirectory().users[0].roleId).toBe('auditor');
    await repo.login('1');
    await setScope('1', []);
    await repo.login('2');
    await expect(repo.saveUser('2', { ...fields, name: '撤销后尝试创建' })).rejects.toThrow(/角色/);
  } finally {
    await repo.login('1');
    await transaction('roles.update', '1', data => Object.assign(data, snapshot));
    repo.logout();
  }
});

test('admin configures the roles a reviewer can assign in both member and approval forms', async ({ page }) => {
  const data = createDemoDirectory();
  reviewerFixture(data);
  await page.goto('/login');
  await page.evaluate(data => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data)), data);
  await page.goto('/roles');
  await useDemoAccount(page);
  const scope = page.getByRole('group', { name: '可授予角色' });
  await scope.getByLabel('只读审计员').check();
  await expect(scope.getByLabel('系统管理员')).toHaveCount(0);
  await page.getByRole('button', { name: '保存权限' }).click();
  const preview = page.getByLabel('待确认的权限差异').getByRole('group', { name: '可授予角色', exact: true });
  await expect(preview.getByRole('group', { name: '新增', exact: true })).toContainText('只读审计员');
  await page.getByRole('button', { name: '确认修改权限' }).click();
  await expect(page.getByText('权限已保存', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '退出登录' }).click();
  await page.goto('/users');
  await useDemoAccount(page, '周宁');
  await page.getByRole('button', { name: '新增用户' }).click();
  const drawer = page.getByRole('dialog', { name: '新增用户' });
  const roles = drawer.getByRole('combobox', { name: '角色', exact: true });
  await expect(roles).toHaveValue('');
  expect(await roles.locator('option').evaluateAll(options => options.map(o => (o as HTMLOptionElement).value))).toEqual(['', 'auditor']);
  await drawer.getByLabel('姓名').fill('测试成员');
  await drawer.getByRole('button', { name: '保存用户' }).click();
  await expect(drawer.getByRole('alert')).toContainText('角色');
  await roles.selectOption('auditor');
  await drawer.getByRole('button', { name: '保存用户' }).click();
  await expect(drawer.getByText('确认分配角色')).toBeVisible();
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem(window.workspaceTestKeys.directory)!).users);
  expect(stored).not.toContainEqual(expect.objectContaining({ name: '测试成员' }));
  await drawer.getByRole('button', { name: '确认分配' }).click();
  await expect(drawer).toHaveCount(0);
  await page.goto('/access/review');
  await page.getByLabel('申请编号').fill('AP-delegation');
  await page.getByRole('button', { name: '查询申请' }).click();
  const initial = page.getByLabel('初始角色');
  await expect(initial.locator('option')).toHaveText(['暂不分配角色', '只读审计员']);
  await initial.selectOption('auditor');
  await page.getByRole('button', { name: '批准申请' }).click();
  await expect(page.getByText('初始角色为只读审计员。')).toBeVisible();
  await page.getByRole('button', { name: '确认批准' }).click();
  await expect(page.getByRole('region', { name: '申请详情' }).getByText('已批准', { exact: true })).toBeVisible();
});

import { expect, test } from './workspace';
import { createDemoDirectory } from '../src/data/model';
import { createSeedCatalog } from '../src/rbac/seeds';
import { migrateRole, canUseApi } from '../src/rbac/authorization';

test('an existing deployment gains only the endpoints implied by its old grants', () => {
  const catalog = createSeedCatalog();
  const old = { id: 'old-reviewer', name: '审批', description: '', permissions: ['access.review'] };
  const migrated = migrateRole(old, catalog, true);
  expect(migrated.permissions).toContain('access.read');
  expect(migrated.apiIds).toContain('access.lookup');
  expect(migrated.apiIds).not.toContain('access.list');
  expect(canUseApi(catalog, migrated, 'access.review')).toBe(true);
  expect(canUseApi(catalog, migrated, 'roles.permissions')).toBe(false);
  const oldRoleEditor = migrateRole({ ...old, permissions: ['roles.read', 'roles.write'] }, catalog, true);
  expect(oldRoleEditor.apiIds).toEqual(expect.arrayContaining(['roles.list', 'roles.add', 'roles.permissions']));
  expect(oldRoleEditor.apiIds).not.toContain('roles.delete');
  expect(oldRoleEditor.apiIds).not.toContain('roles.update');
  const revoked = migrateRole({ ...migrated, apiIds: [] }, catalog, false);
  expect(canUseApi(catalog, revoked, 'access.review')).toBe(false);
});

test('menu display, direct access and API data rights follow independent live grants', async ({
  page,
  context,
}) => {
  const data = createDemoDirectory();
  const role = data.roles.find((role) => role.id === 'operator')!;
  const base = data.catalog.rules.find((rule) => rule.id === 'users.read')!;
  data.catalog.rules.push({ ...base, id: 'members.alias', title: '值班成员', path: '/on-call', hidden: true });
  role.permissions.push('members.alias');
  role.apiIds = role.apiIds!.filter((id) => id !== 'users.save');
  await page.goto('/login');
  await page.evaluate((d) => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(d)), data);
  await page.goto('/on-call');
  await page.getByRole('radio', { name: /周宁/ }).check();
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('banner').getByRole('heading', { name: '值班成员', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: '用户列表', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: '值班成员' })).toHaveCount(0);
  await page.getByRole('button', { name: '详情' }).first().click();
  await expect(page.getByRole('dialog', { name: '用户详情' })).toBeVisible();
  await page.keyboard.press('Escape');
  const second = await context.newPage();
  await second.goto('/users');
  await second.evaluate(() => {
    const key = window.workspaceTestKeys.directory;
    const state = JSON.parse(localStorage.getItem(key)!);
    const role = state.roles.find((r: { id: string }) => r.id === 'operator');
    role.apiIds = role.apiIds.filter((id: string) => id !== 'users.list');
    localStorage.setItem(key, JSON.stringify(state));
  });
  await expect(page.getByRole('heading', { name: '无权访问' })).toBeVisible();
  await expect(page.getByRole('link', { name: '用户管理' })).toBeVisible();
  await page.goto('/users');
  await expect(page.getByText(/缺少此页面的读取接口权限/)).toBeVisible();
});

test('role deactivation ends an existing session and removes its login choice', async ({ page, context }) => {
  await page.goto('/login');
  await page.getByRole('radio', { name: /周宁/ }).check();
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('heading', { name: '工作台' })).toBeVisible();
  const second = await context.newPage();
  await second.goto('/users');
  await second.evaluate((data) => {
    data.roles.find((r) => r.id === 'operator')!.enabled = false;
    localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data));
  }, createDemoDirectory());
  await expect(page.getByRole('heading', { name: '登录管理控制台' })).toBeVisible();
  await expect(page.getByRole('radio', { name: /周宁/ })).toHaveCount(0);
});

test('a registered HTTP resource uses its method and path and checks the current role before transport', async () => {
  const { demoRepository: repo } = await import('../src/data/repository');
  const { requestApi } = await import('../src/rbac/http');
  const { saveApi } = await import('../src/rbac/catalogRepository');
  const { saveRoleGrants } = await import('../src/rbac/roles');
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async (input, init) => {
    calls.push(String(init?.method) + ' ' + String(input));
    return new Response('ok');
  };
  try {
    await repo.login('1');
    const register = (id: string, path: string) =>
      saveApi(
        '1',
        { id, path, method: 'GET', group: '联调', description: id, enabled: true, isDefault: false },
        repo.currentDirectory().catalog.revision,
        null,
      );
    await register('team.detail', '/api/demo-teams/:id');
    await register('team.archive', '/api/demo-teams/archive');
    const role = repo.currentDirectory().roles.find((r) => r.id === 'operator')!;
    await saveRoleGrants('1', role, role.permissions, [...(role.apiIds ?? []), 'team.detail']);
    await repo.login('2');
    await expect(requestApi('team.detail', { params: { id: 'alpha' } })).resolves.toBeInstanceOf(Response);
    await expect(requestApi('team.archive')).rejects.toThrow('无权');
    await expect(requestApi('team.detail', { params: { id: 'archive' } })).rejects.toThrow('不匹配');
    expect(calls).toEqual(['GET /api/demo-teams/alpha']);
  } finally {
    globalThis.fetch = original;
    repo.logout();
  }
});

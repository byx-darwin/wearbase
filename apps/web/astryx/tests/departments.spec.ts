import { expect, test } from './workspace';
import { createDemoDirectory } from '../src/data/model';

test('department pagination preserves the tree order and returns to the first page after deletion', async ({ page }) => {
  const snapshot = createDemoDirectory();
  snapshot.departments = [{ id: 'division', name: '分页部门', parentId: null, revision: 1 }];
  for (let index = 1; index <= 10; index++) {
    snapshot.departments.push({
      id: 'team-' + index, name: '服务单元 ' + String(index).padStart(2, '0'), parentId: 'division', revision: 1,
    });
  }
  await page.goto('/login');
  await page.evaluate(data => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data)), snapshot);
  await page.goto('/departments');
  await page.getByRole('button', { name: '进入工作空间' }).click();

  const tree = page.getByRole('region', { name: '部门列表' });
  const pagination = tree.getByRole('navigation', { name: '部门分页' });
  const lastTeam = tree.getByRole('row', { name: /服务单元 10/ });
  await expect(tree.getByRole('row')).toHaveCount(11);
  await expect(tree.getByRole('row').nth(1)).toContainText('分页部门');
  await expect(tree.getByRole('row').last()).toContainText('服务单元 09');
  await expect(lastTeam).toHaveCount(0);
  await expect(pagination).toContainText('共 11 条');
  await pagination.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(tree.getByRole('row')).toHaveCount(2);
  await expect(lastTeam.getByRole('cell', { name: '分页部门', exact: true })).toBeVisible();
  const remove = lastTeam.getByRole('button', { name: '删除', exact: true });
  await expect(remove).toHaveText('');
  await remove.click();
  await page.getByRole('dialog', { name: '删除部门' }).getByRole('button', { name: '确认删除' }).click();
  await expect(lastTeam).toHaveCount(0);
  await expect(tree.getByRole('row')).toHaveCount(11);
  await expect(pagination).toContainText('共 10 条');
});

test('department changes carry through to members and their personal profile', async ({ page }) => {
  await page.goto('/login');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await page.getByRole('link', { name: '部门管理', exact: true }).click();

  const tree = page.getByRole('region', { name: '部门列表' });
  await expect(tree.getByRole('row', { name: /平台管理部/ })).toBeVisible();

  async function create(name: string, parent?: string) {
    await page.getByRole('button', { name: '新增部门', exact: true }).click();
    const editor = page.getByRole('dialog', { name: '新增部门' });
    await editor.getByLabel('部门名称').fill(name);
    if (parent) await editor.getByLabel('上级部门').selectOption({ label: parent });
    const save = page.waitForResponse(response =>
      response.request().method() === 'POST' && response.url().endsWith('/api/mock/departments'));
    await editor.getByRole('button', { name: '保存部门' }).click();
    const response = await save;
    expect(response.fromServiceWorker()).toBe(true);
    expect(response.ok()).toBe(true);
    await expect(editor).toHaveCount(0);
  }
  await create('客户中心');
  await create('售后小组', '客户中心');
  const parent = tree.getByRole('row').filter({ has: page.locator('.department-name').getByText('客户中心', { exact: true }) });
  await parent.getByRole('button', { name: '编辑', exact: true }).click();
  const move = page.getByRole('dialog', { name: '编辑部门' });
  await expect(move.getByRole('option', { name: '客户中心 / 售后小组', exact: true })).toHaveCount(0);
  await move.getByRole('button', { name: '取消' }).click();

  await page.getByRole('link', { name: '用户管理', exact: true }).click();
  const administrator = page.getByRole('row', { name: /林悦/ });
  await administrator.getByRole('button', { name: '详情', exact: true }).click();
  const member = page.getByRole('dialog', { name: '编辑用户' });
  await member.getByLabel('所属部门').selectOption({ label: '客户中心 / 售后小组' });
  await member.getByRole('button', { name: '保存修改' }).click();
  await expect(administrator).toContainText('客户中心 / 售后小组');

  await page.getByRole('link', { name: '部门管理', exact: true }).click();
  const child = tree.getByRole('row', { name: /售后小组/ });
  await child.getByRole('button', { name: '编辑', exact: true }).click();
  const editor = page.getByRole('dialog', { name: '编辑部门' });
  await editor.getByLabel('部门名称').fill('售后支持组');
  await editor.getByRole('button', { name: '保存部门' }).click();
  await expect(editor).toHaveCount(0);
  const renamed = tree.getByRole('row', { name: /售后支持组/ });
  await renamed.getByRole('button', { name: '删除', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '删除部门' })).toContainText('仍有成员');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await renamed.getByRole('link', { name: '1 人', exact: true }).click();
  await expect(page.getByLabel('按部门筛选').locator('option:checked')).toHaveText('客户中心 / 售后支持组');
  await expect(page.getByText('共 1 名用户')).toBeVisible();

  await page.getByRole('link', { name: '个人详情', exact: true }).click();
  await expect(page.getByRole('region', { name: '账号资料' })).toContainText('客户中心 / 售后支持组');
  await page.reload();
  await expect(page.getByRole('region', { name: '账号资料' })).toContainText('客户中心 / 售后支持组');

  await page.getByRole('link', { name: '用户管理', exact: true }).click();
  await administrator.getByRole('button', { name: '详情', exact: true }).click();
  await member.getByLabel('所属部门').selectOption({ label: '未分配' });
  await member.getByRole('button', { name: '保存修改' }).click();
  await page.getByRole('link', { name: '部门管理', exact: true }).click();
  await renamed.getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog', { name: '删除部门' }).getByRole('button', { name: '确认删除' }).click();
  await expect(renamed).toHaveCount(0);
});

test('older department labels are registered and read-only department grants cannot create records', async ({ page }) => {
  const snapshot = createDemoDirectory();
  snapshot.users[1].department = '原有部门';
  snapshot.catalog.schemaVersion = 5;
  snapshot.catalog.rules = snapshot.catalog.rules.filter(rule => !rule.id.startsWith('departments.'));
  snapshot.catalog.apis = snapshot.catalog.apis.filter(api => !api.id.startsWith('departments.'));
  await page.goto('/login');
  await page.evaluate(data => {
    delete (data as Partial<typeof data> & { departments?: unknown }).departments;
    delete (data.catalog as typeof data.catalog & { departmentIds?: unknown }).departmentIds;
    for (const user of data.users) delete (user as typeof user & { departmentId?: string }).departmentId;
    localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data));
    localStorage.setItem(window.workspaceTestKeys.session, '1');
  }, snapshot);
  await page.goto('/departments');
  await expect(page.getByRole('row', { name: /原有部门/ })).toContainText('1 人');
  await page.evaluate(() => {
    const key = window.workspaceTestKeys.directory;
    const data = JSON.parse(localStorage.getItem(key)!);
    const role = data.roles.find((item: { id: string }) => item.id === 'operator');
    role.permissions.push(data.catalog.departmentIds['departments.read'] ?? 'departments.read');
    role.apiIds.push(data.catalog.departmentIds['departments.list'] ?? 'departments.list');
    localStorage.setItem(key, JSON.stringify(data));
    localStorage.setItem(window.workspaceTestKeys.session, '2');
  });
  await page.reload();
  await expect(page.getByRole('row', { name: /原有部门/ })).toBeVisible();
  await expect(page.getByRole('button', { name: '新增部门' })).toHaveCount(0);
  const status = await page.evaluate(async () => (await fetch('/api/mock/departments', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify([{ value: '2' }, { value: { name: '不应新增', parentId: null } }]),
  })).status);
  expect(status).toBe(403);
});

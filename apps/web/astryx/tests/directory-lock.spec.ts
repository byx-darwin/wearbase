import { expect, test } from './workspace';

test('without Web Locks concurrent role creation persists both records', async ({ page, context }) => {
  await context.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }));
  await page.goto('/roles');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const second = await context.newPage();
  await second.goto('/roles');
  for (const [tab, role] of [[page, '并发角色一'], [second, '并发角色二']] as const) {
    await tab.getByRole('button', { name: '新建角色' }).click();
    await tab.getByLabel('角色名称').fill(role);
  }
  await Promise.all([page, second].map(tab => tab.getByRole('button', { name: '创建角色' }).click()));
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(second.getByRole('dialog')).toHaveCount(0);
  await second.reload();
  for (const role of ['并发角色一', '并发角色二']) {
    await expect(second.getByRole('button', { name: new RegExp(role) })).toBeVisible();
  }
  const snapshot = await second.evaluate(() => JSON.parse(localStorage.getItem(window.workspaceTestKeys.directory)!));
  expect(snapshot.ops.events.filter((e: { operation: string }) => e.operation === 'roles.add')).toHaveLength(2);
});

test('unavailable persistent locks isolate writes and a signed-out demo stays signed out after refresh', async ({ page, context }) => {
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'locks', { value: undefined });
    IDBFactory.prototype.open = () => { throw new DOMException('Unavailable', 'InvalidStateError'); };
  });
  await page.goto('/roles');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await page.getByRole('button', { name: '新建角色' }).click();
  await page.getByLabel('角色名称').fill('本页临时角色');
  await page.getByRole('button', { name: '创建角色' }).click();
  await expect(page.getByRole('button', { name: /本页临时角色/ })).toBeVisible();
  await expect(page.getByText('浏览器存储不可用，本次修改仅在当前页面有效。')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem(window.workspaceTestKeys.directory))).toBeNull();
  await page.getByRole('button', { name: '退出登录' }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.reload();
  await expect(page.getByRole('button', { name: '进入工作空间' })).toBeVisible();
});

import { expect, test } from './workspace';

test('applications have independent message drafts, purchase prices and diagnostics settings', async ({ page }) => {
  await page.goto('/applications');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const workspace = page.getByRole('region', { name: '应用工作区', exact: true });
  const chooser = workspace.getByLabel('当前应用');
  await expect(chooser).toBeVisible();
  const messages = workspace.getByRole('region', { name: '消息', exact: true });
  const messageActions = messages.getByRole('group', { name: '消息操作' });
  await expect(messageActions.getByRole('button', { name: '保存消息草稿' })).toBeVisible();
  await expect(messageActions.getByRole('button', { name: '发布消息', exact: true })).toBeVisible();
  await chooser.selectOption('atlas');
  await page.getByLabel('消息内容').fill('工作空间新消息');
  await page.getByRole('button', { name: '保存消息草稿' }).click();
  await page.getByRole('button', { name: '发布消息' }).click();
  await page.getByRole('dialog', { name: '确认发布消息' }).getByRole('button', { name: '确认发布消息' }).click();
  await expect(page.getByText('已发布内容', { exact: true }).locator('..').getByText('工作空间新消息')).toBeVisible();
  await page.getByLabel('内购价格（元）').fill('6.99');
  await page.getByRole('button', { name: '保存内购草稿' }).click();
  await page.getByRole('button', { name: '发布内购价格' }).click();
  const purchaseReview = page.getByRole('dialog', { name: '确认发布内购价格' });
  await expect(purchaseReview).toContainText('6.99 元');
  await purchaseReview.getByRole('button', { name: '确认发布内购价格' }).click();
  await expect(page.getByText('已发布价格', { exact: true }).locator('..').getByText('6.99 元')).toBeVisible();
  await page.getByLabel('演示延迟阈值（毫秒）').fill('500');
  await page.getByRole('button', { name: '保存运维配置' }).click();
  await page.getByRole('button', { name: '执行运维测试' }).click();
  await expect(page.getByText('测试通过', {exact:true})).toBeVisible();
  await chooser.selectOption('spark');
  await expect(page.getByLabel('消息内容')).not.toHaveValue('工作空间新消息');
  await expect(page.getByText('已发布价格', { exact: true }).locator('..').getByText('6.99 元')).toHaveCount(0);
  await page.getByRole('button', { name: '重试失败消息' }).click();
  await expect(messages.getByText('已送达', { exact: true })).toBeVisible();
});

test('individual app capabilities clear on switch and allow diagnostics test without reading configurations', async ({ page }) => {
  await page.goto('/login');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible();
  await page.goto('/applications');
  await expect(page.getByLabel('消息内容')).toBeVisible();
  await page.getByRole('button', { name: '退出登录' }).click();
  await page.evaluate(() => {
    const key = window.workspaceTestKeys.directory;
    const data = JSON.parse(localStorage.getItem(key)!);
    const role = data.roles.find((r: { id: string }) => r.id === 'operator');
    role.permissions = ['apps.read', 'group.business'];
    role.apiIds = ['apps.open', 'messages.read', 'messages.edit', 'diagnostics.test'];
    role.appGrants = { atlas: ['messages.read', 'messages.edit'], spark: ['diagnostics.test'] };
    localStorage.setItem(key, JSON.stringify(data));
  });
  await page.goto('/applications');
  await page.getByRole('radio', { name: /周宁/ }).check();
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByLabel('消息内容')).toHaveValue('图集应用更新提醒');
  await expect(page.getByRole('button', { name: '发布消息' })).toHaveCount(0);
  await page.getByLabel('当前应用').selectOption('spark');
  await expect(page.getByRole('button', { name: '执行运维测试' })).toBeVisible();
  await expect(page.getByLabel('消息内容')).toHaveCount(0);
  await expect(page.getByText(/图集应用更新提醒|采样延迟|告警阈值/)).toHaveCount(0);
  await page.getByRole('button', { name: '执行运维测试' }).click();
  await expect(page.getByText('测试通过', { exact: true })).toBeVisible();
});

test('a queued app edit checks the current grant again before persisting', async ({ page }) => {
  await page.goto('/applications');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByLabel('消息内容')).toHaveValue('图集应用更新提醒');
  await page.getByRole('button', { name: '退出登录' }).click();
  await page.evaluate(() => {
    const key = window.workspaceTestKeys.directory;
    const data = JSON.parse(localStorage.getItem(key)!);
    const role = data.roles.find((r: {id: string}) => r.id === 'operator');
    role.permissions = ['group.business','apps.read'];
    role.apiIds = ['apps.open','messages.read','messages.edit'];
    role.appGrants = { atlas: ['messages.read','messages.edit'] };
    localStorage.setItem(key, JSON.stringify(data));
  });
  await page.goto('/applications');
  await page.getByRole('radio', { name: /周宁/ }).check();
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByLabel('消息内容')).toHaveValue('图集应用更新提醒');
  await page.evaluate(async () => {
    await new Promise<void>(acquired => {
      void navigator.locks.request(window.workspaceTestKeys.directory, () =>
        new Promise<void>(release => { window.addEventListener('release-app-write', () => release(), { once:true }); acquired(); }));
    });
  });
  await page.getByLabel('消息内容').fill('已撤回授权的编辑');
  await page.getByRole('button', { name: '保存消息草稿' }).click();
  await page.evaluate(() => {
    const key = window.workspaceTestKeys.directory;
    const data = JSON.parse(localStorage.getItem(key)!);
    data.roles.find((r: {id: string}) => r.id === 'operator').appGrants.atlas = ['messages.read'];
    localStorage.setItem(key, JSON.stringify(data));
    window.dispatchEvent(new Event('release-app-write'));
  });
  await expect(page.getByRole('button', { name: '保存消息草稿' })).toHaveCount(0);
  await expect(page.getByText('草稿内容', { exact: true }).locator('..').getByText('图集应用更新提醒')).toBeVisible();
  const event = await page.evaluate(() => {
    const data = JSON.parse(localStorage.getItem(window.workspaceTestKeys.directory)!);
    return data.ops.events.find((e: {operation: string}) => e.operation === 'messages.edit');
  });
  expect(event).toMatchObject({ actor:'2', target:'atlas', outcome:'rejected' });
});

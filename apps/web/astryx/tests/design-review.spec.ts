import { expect, test } from './workspace';

test('application switching retains unsaved inputs and publishing requires the saved content review', async ({ page }) => {
  await page.goto('/applications');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const content = page.getByLabel('消息内容');
  const publish = page.getByRole('button', { name: '发布消息', exact: true });
  await content.fill('需要核对的新消息');
  await expect(publish).toBeDisabled();
  const app = page.getByLabel('当前应用');
  await app.selectOption('spark');
  await expect(content).not.toHaveValue('需要核对的新消息');
  await app.selectOption('atlas');
  await expect(content).toHaveValue('需要核对的新消息');
  await page.getByRole('button', { name: '保存消息草稿' }).click();
  await publish.click();
  const review = page.getByRole('dialog', { name: '确认发布消息' });
  await expect(review).toContainText('图集应用');
  await expect(review).toContainText('需要核对的新消息');
  await review.getByRole('button', { name: '取消' }).click();
  await expect(page.getByText('已发布内容', { exact: true }).locator('..')).toContainText('图集应用欢迎消息');
  await publish.click();
  await review.getByRole('button', { name: '确认发布消息' }).click();
  await expect(page.getByText('已发布内容', { exact: true }).locator('..')).toContainText('需要核对的新消息');
});

test('role switching retains unsaved grants with save in the viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/roles');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await page.getByRole('button', { name: '新建角色' }).click();
  await page.getByLabel('角色名称').fill('权限草稿检查');
  await page.getByLabel('业务编码').fill('grant-draft');
  await page.getByRole('button', { name: '创建角色' }).click();
  const grant = page.getByRole('checkbox', { name: '停用用户', exact: true });
  await grant.check();
  await expect(page.getByRole('button', { name: '保存权限' })).toBeInViewport({ ratio: 1 });
  await page.getByRole('button', { name: /运营人员/ }).click();
  await page.getByRole('button', { name: /权限草稿检查/ }).click();
  await expect(grant).toBeChecked();
});

test('desktop navigation can collapse a section or hide the entire sidebar', async ({ page }) => {
  await page.goto('/users');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const nav = page.getByRole('navigation', { name: '主导航' });
  const group = nav.getByRole('button', { name: /^(展开|收起)系统管理$/ });
  const sidebar = page.getByRole('button', { name: /^(展开|收起)主导航$/ });
  await expect(group).toHaveAttribute('aria-expanded', 'true');
  await group.click();
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  await expect(nav.getByRole('link', { name: '用户管理', exact: true })).toHaveCount(0);
  await expect(nav.getByRole('link', { name: '应用工作区', exact: true })).toBeVisible();
  await sidebar.click();
  await expect(nav).toBeHidden();
  await expect(sidebar).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('heading', { name: '用户管理' })).toBeVisible();
  await sidebar.click();
  await expect(nav).toBeVisible();
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  await group.press('Enter');
  await nav.getByRole('link', { name: '菜单规则', exact: true }).click();
  await expect(page.getByRole('heading', { name: '菜单规则' })).toBeVisible();
});

test('narrow navigation contains keyboard focus and closing a drawer restores its trigger', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/users');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const menu = page.getByRole('button', { name: '打开导航' });
  await menu.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: '关闭导航', exact: true })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('navigation', { name: '主导航' }).getByRole('link').last()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: '关闭导航', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '收起概览', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toBeFocused();
  const add = page.getByRole('button', { name: '新增用户' });
  await add.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(add).toBeFocused();
});

test('narrow department row actions remain visible with a usable tap target', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/departments');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const edit = page.getByRole('button', { name: '编辑', exact: true }).first();
  await expect(edit).toBeInViewport({ ratio: 1 });
  const bounds = await edit.boundingBox();
  expect(bounds!.width).toBeGreaterThanOrEqual(44);
  expect(bounds!.height).toBeGreaterThanOrEqual(44);
});

test('empty storage and SMS setup link to their prerequisites and login setup names its selected platform', async ({ page }) => {
  await page.goto('/storage-config/locations');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await page.getByRole('link', { name: '前往存储桶' }).click({ timeout: 2500 });
  await expect(page).toHaveURL(/storage-config\/buckets$/);
  const bucket = page.getByRole('dialog', { name: '新增存储桶' });
  await expect(bucket).toBeVisible();
  await bucket.getByRole('button', { name: '取消' }).click();
  await expect(page.getByRole('button', { name: '新增存储桶' })).toBeFocused();
  await page.goBack();
  await expect(page.getByRole('link', { name: '前往存储桶' })).toBeVisible();
  await page.goForward();
  await expect(page.getByRole('heading', { name: '暂无存储桶' })).toBeVisible();
  await expect(bucket).toHaveCount(0);
  await page.goto('/sms-config/scenarios');
  await expect(page.getByRole('region', { name: '验证码试发与校验' })).toHaveCount(0);
  await page.getByRole('link', { name: '前往短信模板' }).click({ timeout: 2500 });
  await expect(page).toHaveURL(/sms-config\/templates$/);
  await expect(page.getByRole('dialog', { name: '新增短信模板' })).toBeVisible();
  await page.goto('/setup/enterprise');
  await page.getByRole('radio', { name: '飞书' }).check();
  await expect(page.getByText('将启用飞书作为本实例唯一的员工登录平台。')).toBeVisible();
});

test('application maintenance links directly to scoped role grants', async ({ page }) => {
  await page.goto('/application-capabilities');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await page.getByRole('link', { name: '前往角色授权' }).click();
  await expect(page.getByRole('tab', { name: '应用能力' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('为角色分配某个应用的操作。该应用需先提供这项能力，角色还需获授对应接口。')).toBeVisible();
});

test('application catalog tabs keep searches separate and expand capability details on demand', async ({ page }) => {
  await page.goto('/application-capabilities');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const appTab = page.getByRole('tab', { name: '应用', exact: true });
  const abilityTab = page.getByRole('tab', { name: '能力项', exact: true });
  await expect(appTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('region', { name: '能力项清单' })).toHaveCount(0);
  const searchApps = page.getByRole('searchbox', { name: '搜索应用' });
  await searchApps.fill('图集');
  const app = page.getByRole('row').filter({ hasText: '图集应用' });
  await expect(app.getByText('查看消息', { exact: true })).toBeHidden();
  await app.getByText(/\d+ 项能力/).click();
  await expect(app.getByText('查看消息', { exact: true })).toBeVisible();
  await appTab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(abilityTab).toBeFocused();
  const searchAbilities = page.getByRole('searchbox', { name: '搜索能力项' });
  await expect(searchAbilities).toHaveValue('');
  await searchAbilities.fill('messages.read');
  await expect(page.getByRole('row').filter({ hasText: 'messages.read' })).toBeVisible();
  await appTab.click();
  await expect(searchApps).toHaveValue('图集');
  await abilityTab.click();
  await expect(searchAbilities).toHaveValue('messages.read');
});

test('mobile audit distinguishes draft filters from applied filters and clears empty results', async ({ page }) => {
  const { createDemoDirectory } = await import('../src/data/model');
  const snapshot = createDemoDirectory();
  snapshot.ops.events = [{ requestId: 'REQ-DESIGN-AUDIT', actor: '1', operation: 'users.save',
    target: '演示用户', outcome: 'success', time: Date.now() }];
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/login');
  await page.evaluate(data => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data)), snapshot);
  await page.goto('/audit');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const row = page.getByRole('row').filter({ hasText: 'REQ-DESIGN-AUDIT' });
  await expect(row).toBeVisible();
  const actor = page.getByLabel('操作者 ID');
  await expect(actor).toBeHidden();
  await page.getByText('高级筛选', { exact: true }).click();
  await actor.fill('99999');
  await expect(page.getByText('筛选条件已修改，请查询以更新结果。')).toBeVisible();
  await expect(row).toBeVisible();
  await page.getByRole('button', { name: '查询记录' }).click();
  const applied = page.getByRole('list', { name: '已应用筛选' });
  await expect(applied).toContainText('99999');
  await expect(page.getByRole('heading', { name: '没有匹配的审计记录' })).toBeVisible();
  await page.getByRole('button', { name: '清除筛选' }).click();
  await expect(applied).toHaveCount(0);
  await expect(actor).toHaveValue('');
  await expect(row).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test('permission dictionary and approval toolbar identify their related menus and lookup modes', async ({ page }) => {
  await page.goto('/permissions');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('columnheader', { name: '所属菜单' })).toBeVisible();
  await page.getByRole('searchbox', { name: '搜索权限' }).fill('users.read');
  await expect(page.getByRole('row').filter({ hasText: 'users.read' }).getByText('用户管理', { exact: true })).toBeVisible();
  await page.getByRole('searchbox', { name: '搜索权限' }).fill('users.export');
  await page.getByRole('row').filter({ hasText: 'users.export' }).getByRole('button', { name: '编辑', exact: true }).click();
  const permissionEditor = page.getByRole('dialog', { name: '编辑权限' });
  await expect(permissionEditor.getByText('内置操作可编辑名称和用途。删除仅适用于自定义操作。')).toBeVisible();
  await permissionEditor.getByRole('button', { name: '取消' }).click();
  await page.getByRole('link', { name: '申请审批', exact: true }).click();
  await expect(page.getByText('筛选申请列表', { exact: true })).toBeVisible();
  const lookup = page.getByRole('search', { name: '按编号精确查询' });
  await expect(lookup.getByLabel('申请编号')).toBeVisible();
  await expect(lookup.getByRole('button', { name: '查询申请' })).toBeDisabled();
});

test('mobile dashboard exposes the example value of a selected chart bar', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const chart = page.getByRole('region', { name: '登录活动' });
  const day = chart.getByRole('button', { name: '12/04 登录 114 人' });
  await day.click();
  await expect(day).toHaveAttribute('aria-pressed', 'true');
  await expect(chart.getByRole('status')).toHaveText('示例数据 · 12/04 登录 114 人');
});

test('narrow administrator tables show field labels and keep the row action by the title', async ({ page }) => {
  const { createDemoDirectory } = await import('../src/data/model');
  const snapshot = createDemoDirectory();
  snapshot.ops.events = [{ requestId: 'REQ-NARROW-TABLE', actor: '1', operation: 'users.save',
    target: '演示用户', outcome: 'success', time: Date.now() }];
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto('/login');
  await page.evaluate(data => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data)), snapshot);
  await page.goto('/permissions');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const cases = [
    ['/permissions', '所属菜单', '编辑'], ['/rules', '类型 / 权重', '编辑'], ['/apis', '分组', '编辑'],
    ['/rate-limits', '额度来源', '编辑'], ['/audit', '操作者', ''],
  ];
  for (const [path, label, action] of cases) {
    await page.goto(path);
    const row = page.getByRole('table').locator('tbody tr').first();
    const field = row.locator(`td[data-label="${label}"]`);
    await expect(field).toBeVisible();
    expect(await field.evaluate(cell => getComputedStyle(cell, '::before').content)).toBe(JSON.stringify(label));
    if (action) {
      const button = row.getByRole('button', { name: action, exact: true });
      await expect(button).toBeInViewport({ ratio: 1 });
      const [bounds, title] = await Promise.all([button.boundingBox(), row.locator('td').first().boundingBox()]);
      expect(bounds!.width).toBeGreaterThanOrEqual(44);
      expect(bounds!.height).toBeGreaterThanOrEqual(44);
      expect(bounds!.y).toBeLessThan(title!.y + title!.height);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.getByRole('columnheader', { name: '操作者' })).toBeVisible();
});

test('grant review names automatic prerequisites and keeps the role draft across pages', async ({ page }) => {
  await page.goto('/roles');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await page.getByRole('button', { name: '新建角色' }).click();
  await page.getByLabel('角色名称').fill('跨页授权复核');
  await page.getByLabel('业务编码').fill('review-navigation');
  await page.getByRole('button', { name: '创建角色' }).click();
  await page.getByRole('checkbox', { name: '停用用户', exact: true }).check();
  await page.getByRole('tab', { name: '应用能力' }).click();
  await page.getByRole('checkbox', { name: /atlas\/messages\.edit/ }).check();
  await page.getByRole('button', { name: '保存权限' }).click();
  const preview = page.getByLabel('待确认的权限差异');
  await expect(preview.getByRole('group', { name: '自动带入上级规则' })).toContainText('查看用户');
  await expect(preview.getByRole('group', { name: '自动带入应用入口' })).toContainText('图集应用');
  await page.getByRole('link', { name: '工作台', exact: true }).click();
  await page.getByRole('link', { name: '角色权限', exact: true }).click();
  await expect(page.getByRole('button', { name: /跨页授权复核/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('checkbox', { name: '停用用户', exact: true })).toBeChecked();
  await page.getByRole('button', { name: '保存权限' }).click();
  await expect(preview.getByRole('group', { name: '自动带入上级规则' })).toContainText('查看用户');
});

test('application drafts survive sidebar navigation and clear on sign out', async ({ page }) => {
  await page.goto('/applications');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const picker = page.getByLabel('当前应用');
  await picker.selectOption('spark');
  const message = page.getByLabel('消息内容');
  await message.fill('跨页未保存的消息');
  await page.getByRole('link', { name: '工作台', exact: true }).click();
  await page.getByRole('link', { name: '应用工作区', exact: true }).click();
  await expect(picker).toHaveValue('spark');
  await expect(message).toHaveValue('跨页未保存的消息');
  await page.getByRole('button', { name: '退出登录' }).click();
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await page.getByRole('link', { name: '应用工作区', exact: true }).click();
  await picker.selectOption('spark');
  await expect(message).not.toHaveValue('跨页未保存的消息');
});

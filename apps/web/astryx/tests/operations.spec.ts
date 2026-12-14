import { expect, test } from './workspace';
import { createDemoDirectory } from '../src/data/model';
import {
  consumeQuota, createOpsState, defaultQuota, getRule, RateLimitError, recentEvents, recordEvent, setDefaultQuota, setRule,
} from '../src/operations/model';

test('each interface has an independent fixed request window', () => {
  const ops = createOpsState();
  setRule(ops, 'users.assign', { windowSeconds: 3, maxRequests: 1 }, 0);
  setRule(ops, 'roles.add', { windowSeconds: 30, maxRequests: 1 }, 0);
  consumeQuota(ops, 'users.assign', 1000);
  try {
    consumeQuota(ops, 'users.assign', 1500);
    throw Error('quota should reject');
  } catch (error) {
    expect(error).toBeInstanceOf(RateLimitError);
    expect((error as RateLimitError).retryAt).toBe(4000);
  }
  consumeQuota(ops, 'roles.add', 2000);
  expect(() => consumeQuota(ops, 'roles.add', 2500)).toThrow(RateLimitError);
  consumeQuota(ops, 'users.assign', 4000);
});

test('reset restores defaults and clears the active window while invalidating stale edits', () => {
  const ops = createOpsState();
  const limit = { windowSeconds: 30, maxRequests: 1 };
  setRule(ops, 'roles.add', limit, 0);
  consumeQuota(ops, 'roles.add', 0);
  expect(() => consumeQuota(ops, 'roles.add', 1)).toThrow(RateLimitError);
  setRule(ops, 'roles.add', null, 1);
  expect(getRule(ops, 'roles.add').quota).toEqual(defaultQuota);
  expect(() => setRule(ops, 'roles.add', limit, 0)).toThrow(/已更新/);
  expect(ops.windows).toEqual([]);
  consumeQuota(ops, 'roles.add', 2);
});

test('changing the default renews inherited windows and preserves explicit overrides', () => {
  const ops = createOpsState();
  const context = { appId: null, userId: 'user-1' };
  const override = { windowSeconds: 60, maxRequests: 1 };
  setRule(ops, 'roles.add', override, 0);
  consumeQuota(ops, 'roles.add', 1000, context);
  consumeQuota(ops, 'users.assign', 1000, context);

  const next = { windowSeconds: 30, maxRequests: 1 };
  setDefaultQuota(ops, next, 0);
  expect(getRule(ops, 'users.assign').quota).toEqual(next);
  expect(getRule(ops, 'roles.add').quota).toEqual(override);
  expect(() => consumeQuota(ops, 'roles.add', 2000, context)).toThrow(RateLimitError);
  consumeQuota(ops, 'users.assign', 2000, context);
  expect(() => consumeQuota(ops, 'users.assign', 3000, context)).toThrow(RateLimitError);
  expect(() => setDefaultQuota(ops, next, 0)).toThrow(/已更新/);
  setDefaultQuota(ops, next, 1);
  expect(() => consumeQuota(ops, 'users.assign', 4000, context)).toThrow(RateLimitError);
});

test('endpoint quotas block actual reads and provide a manual retry; resetting restores defaults', async ({ page }) => {
  await page.goto('/rate-limits');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const rules = page.getByRole('region', { name: '接口限流规则' });
  const rule = rules.getByRole('row', { name: /audit\.list/ });
  const drawer = page.getByRole('dialog');
  await rules.getByRole('searchbox', { name: '搜索接口' }).fill('audit.list');
  await expect(rule).toContainText('默认额度');
  await rule.getByRole('button', { name: '编辑', exact: true }).click();
  await drawer.getByLabel('窗口时长').fill('2');
  await drawer.getByLabel('最大请求数').fill('1');
  await drawer.getByRole('button', { name: '保存接口额度' }).click();
  await expect(rules.getByRole('status').filter({ hasText: '已保存' })).toBeVisible();
  await expect(rule).toContainText('自定义额度');
  await page.goto('/audit');
  await expect(page.getByRole('row', { name: /设置限流规则/ })).toBeVisible();
  const limited = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/mock/audit' && response.status() === 429);
  await page.getByRole('button', { name: '查询记录' }).click();
  expect(Number((await limited).headers()['retry-after'])).toBeGreaterThanOrEqual(0);
  await expect(page.getByRole('alert')).toContainText('额度');
  await page.getByRole('button', { name: '重新尝试' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.goto('/rate-limits');
  await rules.getByRole('searchbox', { name: '搜索接口' }).fill('audit.list');
  await rule.getByRole('button', { name: '恢复默认' }).click();
  await drawer.getByRole('button', { name: '确认恢复默认' }).click();
  await expect(rules.getByRole('status').filter({ hasText: '已恢复' })).toBeVisible();
  await expect(rule.getByRole('cell', { name: String(defaultQuota.maxRequests), exact: true })).toBeVisible();
});

test('the rate-limit page shows one searchable and paginated endpoint table', async ({ page }) => {
  await page.goto('/rate-limits?scope=personal');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const endpoint = page.getByRole('region', { name: '接口限流规则' });
  await expect(endpoint.getByRole('table')).toBeVisible();
  await expect(page.getByRole('region', { name: '个人跨接口额度' })).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: '限流配置切换' })).toHaveCount(0);
  const first = endpoint.getByRole('row').nth(1);
  const firstText = await first.innerText();
  await endpoint.getByRole('button', { name: '下一页' }).click();
  await expect(endpoint.getByRole('button', { name: '第 2 页', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(first).not.toHaveText(firstText);
  await endpoint.getByRole('searchbox', { name: '搜索接口' }).fill('access.apply');
  await expect(endpoint.getByRole('row', { name: /access\.apply/ })).toBeVisible();
  await expect(endpoint.getByRole('button', { name: '第 1 页', exact: true })).toHaveAttribute('aria-current', 'page');
});

test('audit storage caps entries, and idle readers cannot see expired events', () => {
  const ops = createOpsState();
  const time = Date.now();
  const row = { actor: null, target: '', operation: 'auth.totp', outcome: 'success' as const };
  for (let index = 0; index < 1002; index++) {
    recordEvent(ops, { ...row, time: time + index, requestId: String(index) });
  }
  expect(ops.events).toHaveLength(1000);
  expect(ops.events[0].requestId).toBe('1001');
  expect(ops.events[999].requestId).toBe('2');
  expect(recentEvents(ops, time + 91 * 86400000)).toEqual([]);
  recordEvent(ops, { ...row, time: time + 91 * 86400000, requestId: 'new' });
  expect(ops.events).toHaveLength(1);

  for (const [windowSeconds, maxRequests] of [[0, 1], [3601, 1], [1, 1000001], [1, 0], [3.5, 2]]) {
    expect(() => setRule(ops, 'users.assign', { windowSeconds, maxRequests }, 0)).toThrow(/整数/);
  }
});

test('an actual permission change is traceable by its request ID on a narrow screen', async ({ page }) => {
  await page.goto('/roles');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await page.getByRole('button', { name: /运营人员/ }).click();
  await page.getByRole('checkbox', { name: '停用用户', exact: true }).check();
  await page.getByRole('button', { name: '保存权限' }).click();
  await page.getByRole('button', { name: '确认修改权限' }).click();
  await expect(page.getByText('权限已保存', { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/audit');
  const row = page.getByRole('row', { name: /修改角色权限/ });
  await expect(row).toContainText('operator');
  const requestId = await row.locator('code').innerText();
  await page.getByLabel('请求 ID').fill(requestId);
  await page.getByRole('button', { name: '查询记录' }).click();
  await expect(page.getByRole('navigation', { name: '审计记录分页' }).getByText(/共 1 条/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test('legacy personal quotas are retained in the snapshot without restricting endpoint calls', async ({ page }) => {
  const snapshot = createDemoDirectory();
  const quota = { windowSeconds: 60, maxRequests: 1 };
  snapshot.ops.rules.push({ scope: 'personal', id: '1', quota, revision: 2 });
  snapshot.ops.windows.push({ scope: 'personal', id: '1', used: 1, until: Date.now() + 60_000 });
  await page.goto('/login');
  await page.evaluate(data => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data)), snapshot);
  await page.goto('/rate-limits');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('table', { name: '接口限流规则' })).toBeVisible();

  const replies = await page.evaluate(async () => {
    async function call(method: 'GET' | 'PUT', path: string, ...args: unknown[]) {
      const packed = JSON.stringify(args.map(value => ({ value })));
      const response = await fetch('/api/mock' + path + (method === 'GET' ? '?' + new URLSearchParams({ args: packed }) : ''),
        method === 'PUT' ? { method, body: packed, headers: { 'Content-Type': 'application/json' } } : undefined);
      return { status: response.status, body: await response.json() };
    }

    const list = await call('GET', '/limits/rules', '1');
    const personal = await call('GET', '/limits', '1', 'personal', '1');
    const change = await call('PUT', '/limits', '1', 'personal', '1', null, 2);
    const shared = await call('GET', '/limits', '1', 'endpoint', 'audit.list');
    const directory = JSON.parse(localStorage.getItem(window.workspaceTestKeys.directory)!);
    return { list, personal, change, shared, archived: directory.ops.rules };
  });

  expect(replies.list.status).toBe(200);
  expect(replies.list.body.result).not.toHaveProperty('personal');
  expect(replies.personal.status).toBe(400);
  expect(replies.change.status).toBe(400);
  expect(replies.shared.status).toBe(200);
  expect(replies.shared.body.result.rule.quota).toEqual(defaultQuota);
  expect(replies.archived).toEqual([{ scope: 'personal', id: '1', quota, revision: 2 }]);
});

test('the default quota is editable while explicit API overrides keep their values', async ({ page }) => {
  const snapshot = createDemoDirectory();
  setRule(snapshot.ops, 'audit.list', { windowSeconds: 30, maxRequests: 7 }, 0, snapshot.catalog.apis);
  await page.goto('/login');
  await page.evaluate(data => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data)), snapshot);
  await page.goto('/rate-limits');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await page.getByRole('button', { name: '设置默认额度' }).click();
  const editor = page.getByRole('dialog', { name: '设置默认额度' });
  await expect(editor.getByLabel('最大请求数')).toHaveValue('100');
  await expect(editor.getByText(/当前有 \d+ 个接口继承默认额度/)).toBeVisible();
  await expect(editor.getByText('设有自定义额度的接口继续使用自己的额度。')).toBeVisible();
  await editor.getByLabel('窗口时长').fill('40');
  await editor.getByLabel('最大请求数').fill('90');
  await editor.getByRole('button', { name: '保存默认额度' }).click();
  await expect(editor).toHaveCount(0);

  const table = page.getByRole('table', { name: '接口限流规则' });
  const inherited = table.getByRole('row', { name: /dashboard\.read/ });
  await expect(inherited.getByRole('cell', { name: '90', exact: true })).toBeVisible();
  await page.reload();
  await expect(inherited.getByRole('cell', { name: '90', exact: true })).toBeVisible();
  await page.getByRole('searchbox', { name: '搜索接口' }).fill('audit.list');
  const override = table.getByRole('row', { name: /audit\.list/ });
  await expect(override.getByRole('cell', { name: '7', exact: true })).toBeVisible();
  await override.getByRole('button', { name: '恢复默认' }).click();
  const reset = page.getByRole('dialog', { name: '恢复默认额度' });
  await expect(reset.getByText('每位登录用户对该接口单独计数。', { exact: true })).toBeVisible();
  await expect(reset.getByText(/每 40 秒允许 90 次/)).toBeVisible();
  await reset.getByRole('button', { name: '确认恢复默认' }).click();
  await expect(override.getByRole('cell', { name: '90', exact: true })).toBeVisible();
});

test('limit editor explains the actual counter scope for application and public endpoints', async ({ page }) => {
  await page.goto('/rate-limits');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const search = page.getByRole('searchbox', { name: '搜索接口' });
  const drawer = page.getByRole('dialog', { name: '编辑接口额度' });
  await search.fill('messages.publish');
  await page.getByRole('row', { name: /messages\.publish/ }).getByRole('button', { name: '编辑', exact: true }).click();
  await expect(drawer.getByText('同一应用下，每位登录用户对该接口单独计数。')).toBeVisible();
  await drawer.getByRole('button', { name: '取消' }).click();
  await search.fill('auth.totp');
  await page.getByRole('row', { name: /auth\.totp/ }).getByRole('button', { name: '编辑', exact: true }).click();
  await expect(drawer.getByText('按该公开接口的总请求数计数。')).toBeVisible();
});

test('application Mock requests count by application, signed-in user and interface', async ({ page }) => {
  const snapshot = createDemoDirectory();
  const role = snapshot.roles.find(item => item.id === 'operator')!;
  role.permissions = ['group.overview', 'dashboard.read', 'group.business', 'apps.read'];
  role.apiIds = ['dashboard.read', 'apps.open', 'messages.read', 'purchases.read'];
  role.appGrants = { atlas: ['messages.read', 'purchases.read'], spark: ['messages.read'] };
  setRule(snapshot.ops, 'messages.read', { windowSeconds: 60, maxRequests: 1 }, 0, snapshot.catalog.apis);
  await page.goto('/login');
  await page.evaluate(data => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data)), snapshot);
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible();

  const resource = (actor: string, appId: string, group = 'messages') => page.evaluate(async ({ actor, appId, group }) => {
    const args = JSON.stringify([actor, appId, group].map(value => ({ value })));
    return (await fetch('/api/mock/applications/resource?' + new URLSearchParams({ args }))).status;
  }, { actor, appId, group });

  expect(await resource('1', 'atlas')).toBe(200);
  expect(await resource('1', 'atlas')).toBe(429);
  expect(await resource('1', 'spark')).toBe(200);
  expect(await resource('1', 'atlas', 'purchases')).toBe(200);
  await page.getByRole('button', { name: '退出登录' }).click();
  await page.getByRole('radio', { name: /周宁/ }).check();
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('heading', { name: '工作台', exact: true, level: 1 })).toBeVisible();
  expect(await resource('2', 'atlas')).toBe(200);
  expect(await resource('2', 'atlas')).toBe(429);
});

test('changing the default requires read access to the returned limit settings', async ({ page }) => {
  const snapshot = createDemoDirectory();
  const role = snapshot.roles.find(item => item.id === 'operator')!;
  role.permissions = ['limits.manage'];
  role.apiIds = ['limits.set'];
  await page.goto('/login');
  await page.evaluate(data => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data)), snapshot);
  await page.getByRole('radio', { name: /周宁/ }).check();
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page).not.toHaveURL(/\/login/);

  const result = await page.evaluate(async () => {
    const args = ['2', { windowSeconds: 5, maxRequests: 10 }, 0].map(value => ({ value }));
    const response = await fetch('/api/mock/limits/default', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args),
    });
    const body = await response.json();
    const data = JSON.parse(localStorage.getItem(window.workspaceTestKeys.directory)!);
    return { status: response.status, body, rule: data.ops.defaultRule };
  });
  expect(result.status).toBe(403);
  expect(result.body).not.toHaveProperty('result');
  expect(result.rule.quota).toEqual(defaultQuota);
});

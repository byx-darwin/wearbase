import { expect, test } from './workspace';
import { createDemoDirectory } from '../src/data/model';

// RFC 6238 Appendix B, SHA-1 secret and the final six digits at 59 seconds.
const rfcSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

test('validates standards-compatible six-digit TOTP and rejects stale or malformed codes', async () => {
  const { verifyCode, createSecret, enrollmentUri } = await import('../src/security/totp');
  const clock = Date.now;
  Date.now = () => 59_000;
  try {
    expect(await verifyCode(rfcSecret, '287082')).toBe(true);
    expect(await verifyCode(rfcSecret, '28708')).toBe(false);
    Date.now = () => 190_000;
    expect(await verifyCode(rfcSecret, '287082')).toBe(false);
    const secret = createSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    const uri = new URL(enrollmentUri(secret, 'lin@example.com'));
    expect(uri.protocol).toBe('otpauth:');
    expect(uri.searchParams.get('secret')).toBe(secret);
    expect(decodeURIComponent(uri.pathname)).toContain('lin@example.com');
  } finally { Date.now = clock; }
});

test('legacy business policies disappear and role assignment still completes', async ({ page }) => {
  const directory = createDemoDirectory();
  directory.catalog.schemaVersion = 7;
  directory.catalog.rules.push({
    id: 'security.manage', type: 'menu', parentId: 'group.security', title: '二次验证策略', path: '/security/step-up',
    component: 'policies', order: 100, enabled: true, hidden: false, isDefault: false,
  });
  directory.catalog.apis.push({
    id: 'security.policy', group: '安全运营', description: '保存二次验证策略',
    method: 'PUT', path: '/api/security/policies/:id', enabled: true, isDefault: false,
  });
  const ops = { ...directory.ops, policies: {
    'users.assign': { required: true, revision: 1, ttlSeconds: 120 },
    'roles.permissions': { required: true, revision: 1, ttlSeconds: 120 },
  } };
  await page.goto('/login');
  await page.evaluate(data => {
    localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data));
  }, { ...directory, ops });
  await page.goto('/users');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('link', { name: '二次验证策略' })).toHaveCount(0);
  await page.getByRole('button', { name: '新增用户' }).click();
  const drawer = page.getByRole('dialog', { name: '新增用户' });
  await drawer.getByLabel('姓名').fill('策略迁移成员');
  await drawer.getByRole('combobox', { name: '角色', exact: true }).selectOption('operator');
  await drawer.getByRole('button', { name: '保存用户' }).click();
  await expect(drawer.getByLabel('操作验证码')).toHaveCount(0);
  await drawer.getByRole('button', { name: '确认分配' }).click();
  await expect(page.getByRole('row', { name: /策略迁移成员/ })).toBeVisible();
  await page.getByRole('link', { name: '角色权限', exact: true }).click();
  await page.getByRole('button', { name: /运营人员/ }).click();
  await page.getByRole('checkbox', { name: '停用用户', exact: true }).check();
  await page.getByRole('button', { name: '保存权限' }).click();
  await expect(page.getByLabel('操作验证码')).toHaveCount(0);
  await page.getByRole('button', { name: '确认修改权限' }).click();
  await expect(page.getByText('权限已保存', { exact: true })).toBeVisible();
  await page.goto('/security/step-up');
  await expect(page.getByRole('heading', { name: '页面未找到' })).toBeVisible();
  const apiIds = await page.evaluate(async () => {
    const response = await fetch('/api/mock/workspace');
    const { state } = await response.json();
    return state.catalog.apis.map((item: { id: string }) => item.id);
  });
  expect(apiIds).toContain('auth.totp');
  expect(apiIds).not.toContain('security.policy');
});

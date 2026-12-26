import { createHmac } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';

const api = '/api/admin/v1';

async function rpc<T>(request: APIRequestContext, operation: string, data: object): Promise<T> {
  const response = await request.post(`${api}/${operation}`, { data });
  expect(response.status(), operation).toBe(200);
  const envelope = await response.json() as { code: number; data: T };
  expect(envelope.code, operation).toBe(200);
  return envelope.data;
}

function totp(secret: string) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const key = Buffer.from(secret.replace(/=+$/, '').split('').map(character =>
    alphabet.indexOf(character).toString(2).padStart(5, '0'),
  ).join('').match(/.{8}/g)?.map(byte => Number.parseInt(byte, 2)) ?? []);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const hash = createHmac('sha1', key).update(counter).digest();
  const value = (hash.readUInt32BE(hash[hash.length - 1] & 15) & 0x7fffffff) % 1_000_000;
  return value.toString().padStart(6, '0');
}

async function submitApplication(request: APIRequestContext, departmentId: string) {
  const start = await rpc<{ state: string }>(request, 'AuthService/StartLogin', { purpose: 'APPLY' });
  const verified = await rpc<{ applicationProof: string }>(request, 'AuthService/CompleteEnterpriseLogin', {
    state: start.state, code: 'fixture-code',
  });
  return rpc<{ applicationId: string }>(request, 'AccessService/Apply', {
    applicationProof: verified.applicationProof, displayName: '联调员工', departmentId,
  });
}

async function login(request: APIRequestContext, fixtureCode: string) {
  const start = await rpc<{ state: string }>(request, 'AuthService/StartLogin', { purpose: 'LOGIN' });
  const complete = await rpc<{ challenge: string }>(request, 'AuthService/CompleteEnterpriseLogin', {
    state: start.state, code: fixtureCode,
  });
  const binding = await rpc<{ secret: string }>(request, 'AuthService/BeginTotpBinding', {
    challenge: complete.challenge,
  });
  await rpc(request, 'AuthService/VerifyTotp', { challenge: complete.challenge, code: totp(binding.secret) });
}

const width = Number(process.env.WEARBASE_LIVE_WIDTH);
const height = new Map([[1440, 900], [390, 844], [320, 720]]).get(width);
if (!height) throw new Error('Use make test-web-live for isolated 1440, 390 and 320px runs.');
test.use({ viewport: { width, height } });

test(`approve, edit and disable a new applicant at ${width}px`, async ({ page }) => {
  const demoRequests: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname.startsWith('/api/mock/')) demoRequests.push(request.url());
  });
  await login(page.request, 'admin-code');
  await page.goto('/admin/security/step-up');
  await expect(page.getByRole('heading', { name: '找不到此页面' })).toBeVisible();
  await page.goto('/admin/departments');
  await page.getByRole('button', { name: '新增部门' }).click();
  await page.getByRole('textbox', { name: '部门名称' }).fill('联调部门');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText('联调部门', { exact: true })).toBeVisible();
  const departments = await rpc<{ items: { id: string; name: string }[] }>(page.request, 'AccessService/ListDepartments', {});
  const departmentId = departments.items.find(item => item.name === '联调部门')?.id;
  if (!departmentId) throw new Error('Department should be stored by the live API');
  const { applicationId } = await submitApplication(page.request, departmentId);

  await page.goto('/admin');
  await expect(page.getByRole('heading', { name: '工作台', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() =>
    document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )).toBe(0);
  await page.screenshot({ path: test.info().outputPath(`workbench-${width}.png`) });
  const navigate = async (path: string) => {
    const toggle = page.getByRole('button', { name: '打开导航' });
    if (await toggle.isVisible()) await toggle.click();
    await page.locator(`nav a[href="${path}"]:visible`).first().click();
  };
  const count = page.locator('.wb-dashboard__metric').filter({ hasText: '用户总数' }).locator('dd');
  await expect(count).toHaveText(/^\d+$/);
  const before = Number(await count.textContent());
  await navigate('/admin/access/review');
  const application = page.getByRole('button', { name: /联调员工/ });
  await expect(page.getByText(applicationId, { exact: true })).toBeVisible();
  await application.click();
  await expect(page.getByText('联调部门', { exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath(`approval-${width}.png`) });
  expect(page.viewportSize()?.width).toBe(width);
  await page.getByRole('button', { name: '批准', exact: true }).click();
  const confirmed = page.getByText('申请已批准，角色未分配。', { exact: true }).first();
  const confirmation = page.getByRole('button', { name: '确认批准', exact: true });
  await expect(confirmation.or(confirmed)).toBeVisible();
  if (await confirmation.isVisible()) await confirmation.click();
  await expect(confirmed).toBeVisible();
  expect(await rpc(page.request, 'AccessService/GetApplication', { applicationId }))
    .toMatchObject({ status: 'APPROVED', departmentId });
  const listUsers = async () => (await rpc<{ items: { userId: string; displayName: string }[] }>(
    page.request, 'IamService/ListUsers', {},
  )).items;
  const applicant = (await listUsers()).find(user => user.displayName === '联调员工');
  if (!applicant?.userId) throw new Error('Approved user should exist in the live API');
  expect(applicant).toMatchObject({ departmentId, roleIds: [] });
  await navigate('/admin/users');
  await expect(page.getByRole('heading', { name: '用户管理', exact: true }).first()).toBeVisible();
  await expect(page.getByText('联调员工', { exact: true }).filter({ visible: true })).toBeVisible();
  const editRow = page.getByRole('button', { name: '编辑 联调员工', exact: true });
  const editCard = page.locator('.card-rows .card-row').filter({ hasText: '联调员工' })
    .getByRole('button', { name: '编辑资料' });
  await editRow.or(editCard).click();
  await page.getByRole('textbox', { name: '姓名' }).fill('联调员工（已更新）');
  await page.getByLabel('账号状态').selectOption('DISABLED');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText('停用后，该用户的现有会话会失效。')).toBeVisible();
  await page.getByRole('button', { name: '确认变更' }).click();
  await expect(page.getByText('用户资料已保存')).toBeVisible();
  await expect(page.getByText('联调员工（已更新）', { exact: true }).filter({ visible: true })).toBeVisible();
  const saved = (await listUsers()).find(user => user.userId === applicant.userId);
  expect(saved).toMatchObject({ displayName: '联调员工（已更新）', status: 'DISABLED', departmentId, roleIds: [] });
  await page.screenshot({ path: test.info().outputPath(`disabled-${width}.png`) });
  await navigate('/admin');
  await expect(count).toHaveText(String(before + 1));
  await expect(page.getByText('审批开通申请', { exact: true })).toBeVisible();
  await expect(page.getByText('变更用户资料', { exact: true })).toBeVisible();
  expect(demoRequests).toEqual([]);
  await expect.poll(() => page.evaluate(async () =>
    'serviceWorker' in navigator ? (await navigator.serviceWorker.getRegistrations()).length : 0,
  )).toBe(0);
});

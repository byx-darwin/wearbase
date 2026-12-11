import { expect, test } from '@playwright/test';

test('new operations modules enforce route permissions for a read-only session', async ({ page }) => {
  await page.goto('/access/review');
  await page.getByRole('radio', { name: /只读审计员/ }).check();
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('heading', { name: '无权访问' })).toBeVisible();
  await page.goto('/rate-limits');
  await expect(page.getByRole('heading', { name: '无权访问' })).toBeVisible();
  await expect(page.getByRole('link', { name: '限流配置' })).toHaveCount(0);
  await page.goto('/audit');
  await expect(page.getByRole('heading', { name: '审计记录', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '退出登录' }).click();
  await page.getByRole('radio', { name: /周宁/ }).check();
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible();
  await page.goto('/audit');
  await expect(page.getByRole('heading', { name: '无权访问' })).toBeVisible();
});

test('admin can navigate operations from a mobile screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/login');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  for (const label of ['申请审批', '审计记录', '限流配置']) {
    await page.getByRole('button', { name: '打开导航' }).click();
    await page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: label }).click();
    await expect(page.getByRole('heading', { name: label, exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  }
});

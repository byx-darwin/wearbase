import { expect, test } from './workspace';

test('API pagination changes the displayed rows and resets to the first page when filtering', async ({ page }) => {
  await page.goto('/apis');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const panel = page.getByRole('region', { name: 'API 清单', exact: true });
  const rows = panel.getByRole('table').getByRole('row');
  const paginator = panel.getByRole('navigation', { name: 'API 清单分页', exact: true });
  await expect(rows).toHaveCount(11);
  const first = await rows.nth(1).innerText();
  await paginator.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(paginator.getByRole('button', { name: '第 2 页', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(rows.nth(1)).not.toHaveText(first);
  await paginator.getByRole('combobox', { name: '每页条数' }).selectOption('20');
  await expect(rows).toHaveCount(21);
  await paginator.getByRole('button', { name: '下一页', exact: true }).click();
  await panel.getByRole('searchbox', { name: '搜索 API' }).fill('dashboard.read');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1)).toContainText('dashboard.read');
  await expect(paginator.getByRole('button', { name: '第 1 页', exact: true })).toHaveAttribute('aria-current', 'page');
  const reset = panel.getByRole('button', { name: '重置筛选', exact: true });
  await expect(reset).toHaveText('');
  await expect(reset.locator('svg')).toHaveCount(1);
});

test('audit navigation requests the selected page size from the HTTP Mock', async ({ page }) => {
  const { createDemoDirectory } = await import('../src/data/model');
  const snapshot = createDemoDirectory();
  const time = Date.now();
  snapshot.ops.events = Array.from({ length: 24 }, (_, index) => ({
    requestId: 'REQ-PAGING-' + (index + 1), actor: '1', operation: 'users.save',
    target: '演示用户', outcome: 'success' as const, time: time - index * 1000,
  }));
  await page.goto('/login');
  await page.evaluate(data => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data)), snapshot);
  await page.goto('/audit');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  const table = page.getByRole('table', { name: '审计查询结果' });
  const pagination = page.getByRole('navigation', { name: '审计记录分页' });
  await expect(table.getByRole('row')).toHaveCount(11);
  const read = page.waitForResponse(response => new URL(response.url()).pathname === '/api/mock/audit');
  await pagination.getByRole('combobox', { name: '每页条数' }).selectOption('20');
  expect((await read).fromServiceWorker()).toBe(true);
  await expect(table.getByRole('row')).toHaveCount(21);
  await pagination.getByRole('button', { name: '下一页' }).click();
  await expect(table.getByText('REQ-PAGING-24', { exact: true })).toBeVisible();
  await expect(table.getByText('REQ-PAGING-1', { exact: true })).toHaveCount(0);
});

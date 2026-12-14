import { expect, test } from '@playwright/test';

test('filtered grants keep context ancestors and limit bulk edits to the selected result', async ({ page }) => {
  await page.goto('/roles');
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await page.getByRole('button', { name: /只读审计员/ }).click();
  const search = page.getByRole('searchbox', { name: '搜索授权项' });
  const viewUsers = page.getByRole('checkbox', { name: '查看用户', exact: true });
  const exportUsers = page.getByRole('checkbox', { name: '导出用户', exact: true });
  await search.fill('导出用户');
  await expect(viewUsers).toBeChecked();
  await expect(exportUsers).not.toBeChecked();
  await page.getByRole('button', { name: '清除结果' }).click();
  await expect(viewUsers).toBeChecked();
  await expect(page.getByRole('button', { name: '保存权限' })).toBeDisabled();
  await expect(viewUsers).toBeDisabled();
  await page.getByRole('button', { name: '全选结果' }).click();
  await expect(exportUsers).toBeChecked();
  await page.getByRole('button', { name: '保存权限' }).click();
  const preview = page.getByLabel('待确认的权限差异');
  await expect(preview).toContainText('导出用户');
  await expect(preview).not.toContainText('查看用户');
  await page.getByRole('button', { name: '清除结果' }).click();
  await search.fill('安全运营');
  await page.getByRole('button', { name: '清除结果' }).click();
  await search.fill('');
  await expect(page.getByRole('checkbox', { name: '查询审计记录', exact: true })).not.toBeChecked();
  await expect(viewUsers).toBeChecked();
});

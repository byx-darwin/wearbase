import { expect, test } from './workspace';
import { createDemoDirectory } from '../src/data/model';

test('a configured empty instance shows editable approval examples with stable records', async ({ page }) => {
  const directory = createDemoDirectory();
  directory.enterpriseMode = 'dingtalk';
  await page.goto('/login');
  await page.evaluate(data => {
    localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data));
    localStorage.setItem(window.workspaceTestKeys.session, '1');
  }, directory);
  await page.goto('/access/review');
  const queue = page.getByRole('region', { name: '开通申请列表' });
  await expect(queue.getByRole('listitem')).toHaveCount(4, { timeout: 5000 });
  const opening = queue.getByRole('button', { name: '查看 宋晨 的申请' });
  await opening.click();
  const detail = queue.getByRole('region', { name: '申请详情' });
  await expect(detail.getByText('钉钉', { exact: true })).toBeVisible();
  await expect(detail.getByText('平台运营部', { exact: true })).toBeVisible();
  const id = await detail.getByTestId('application-id').innerText();
  await detail.getByRole('button', { name: '拒绝申请' }).click();
  await detail.getByRole('button', { name: '确认拒绝' }).click();
  await expect(detail.getByText('已拒绝', { exact: true })).toBeVisible();
  await page.reload();
  await expect(queue.getByRole('listitem')).toHaveCount(3);
  await queue.getByRole('button', { name: /^已批准/ }).click();
  await expect(queue.getByRole('listitem')).toHaveCount(1);
  await queue.getByRole('button', { name: /^已拒绝/ }).click();
  await expect(queue.getByRole('listitem')).toHaveCount(2);
  await opening.click();
  await expect(detail.getByTestId('application-id')).toHaveText(id);
});

test('existing application history is preserved without adding stock examples', async ({ page }) => {
  const directory = createDemoDirectory();
  directory.enterpriseMode = 'feishu';
  directory.applications.push({
    id: 'AP-EXISTING', subject: 'existing', name: '已有申请人', reason: '原有说明',
    status: 'pending', submittedAt: 1000,
  });
  await page.goto('/login');
  await page.evaluate(data => {
    localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data));
    localStorage.setItem(window.workspaceTestKeys.session, '1');
  }, directory);
  await page.goto('/access/review');
  const queue = page.getByRole('region', { name: '开通申请列表' });
  await expect(queue.getByRole('listitem')).toHaveCount(1);
  await expect(queue.getByRole('button', { name: '查看 已有申请人 的申请' })).toBeVisible();
});

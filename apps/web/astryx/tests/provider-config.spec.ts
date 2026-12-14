import { expect, test } from './workspace';

test('a role without integration grants cannot browse configurations or create templates', async ({ page }) => {
  await page.goto('/storage-config');
  await page.getByRole('radio', { name: /周宁/ }).check();
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('heading', { name: '无权访问' })).toBeVisible();
  await expect(page.getByRole('link', { name: '短信配置', exact: true })).toHaveCount(0);
  const status = await page.evaluate(async () => (await fetch('/api/mock/sms/config', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify([{ value: '2' }, { value: { kind: 'template', fields: {
      channelId: 'ALIYUN_SMS', name: '审批验证码', signName: '审批系统', templateId: 'SMS_123456', templateText: '验证码 {{code}}',
    } } }, { value: 0 }]),
  })).status);
  expect(status).toBe(403);
});

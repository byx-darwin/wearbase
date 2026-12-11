import type { Page } from '@playwright/test';
import { createDemoDirectory } from '../src/data/model';
import { expect, test } from './workspace';

const actor = '1';
const phone = '13800138000';
const alternatePhone = '13900139000';

function api<T = unknown>(page: Page, path: string, method: 'GET' | 'POST' | 'PUT', ...args: unknown[]) {
  return page.evaluate(async ({ path, method, args }) => {
    const values = JSON.stringify(args.map(value => ({ value })));
    const suffix = method === 'GET' ? '?' + new URLSearchParams({ args: values }) : '';
    const response = await fetch('/api/mock' + path + suffix, {
      method,
      ...(method === 'GET' ? {} : { headers: { 'Content-Type': 'application/json' }, body: values }),
    });
    const reply = await response.json() as { result: T; state: { ops: { events: { target: string }[] } }; error?: string };
    return { status: response.status, ...reply };
  }, { path, method, args });
}

interface Config {
  revision: number;
  channels: { id: string; provider: string; name: string }[];
  templates: { id: string; channelId: string; name: string; templateId: string; templateText: string }[];
  scenarios: { id: string; name: string; templateId: string; ttlSeconds: number; resendSeconds: number; maxAttempts: number }[];
}

interface Issued {
  challengeId: string;
  demoCode: string;
}

async function openWorkspace(page: Page, snapshot: object = createDemoDirectory()) {
  await page.goto('/login');
  await page.evaluate(data => localStorage.setItem(window.workspaceTestKeys.directory, JSON.stringify(data)), snapshot);
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible();
}

async function withLegacySms(page: Page) {
  const directory = createDemoDirectory();
  const legacy = {
    ...directory,
    integrations: {
      ...directory.integrations,
      sms: {
        ALIYUN_SMS: { credentialRef: 'aliyun-sms-test', region: 'cn-hangzhou', signName: '示例签名',
          templateId: 'SMS_123456', templateText: '验证码是 {{code}}', revision: 3 },
        TENCENT_SMS: { credentialRef: 'tencent-sms-test', region: 'ap-guangzhou', signName: '示例签名',
          sdkAppId: '1400000000', templateId: '123456', templateText: '欢迎 {{name}}', revision: 4 },
      },
    },
  };
  await openWorkspace(page, legacy);
}

async function config(page: Page) {
  const reply = await api<Config>(page, '/sms/config', 'GET', actor);
  expect(reply.status).toBe(200);
  return reply.result;
}

function issue(page: Page, scenario: string, target = phone) {
  return api<Issued>(page, '/sms/test', 'POST', actor, scenario, target);
}

function verify(page: Page, scenario: string, record: Issued, target = phone, code = record.demoCode) {
  return api(page, '/sms/verify', 'POST', actor, scenario, target, record.challengeId, code);
}

test('old provider settings migrate without losing notification preview', async ({ page }) => {
  await withLegacySms(page);
  const { channels, templates, scenarios } = await config(page);
  const tencent = channels.find(item => item.provider === 'TENCENT_SMS');
  expect(tencent).toEqual({ id: 'TENCENT_SMS', provider: 'TENCENT_SMS', name: '腾讯云短信' });
  const notification = templates.find(template => template.channelId === tencent!.id);
  expect(notification).toMatchObject({ id: 'legacy-TENCENT_SMS', templateId: '123456', templateText: '欢迎 {{name}}' });
  expect(scenarios).toHaveLength(1);
  expect(scenarios[0]).toMatchObject({ id: 'otp-ALIYUN_SMS', ttlSeconds: 300, resendSeconds: 60, maxAttempts: 5 });
  expect(scenarios[0].templateId).toBe(templates.find(template => template.templateId === 'SMS_123456')!.id);
  const preview = await api(page, '/sms/preview', 'POST', actor, notification!.id, { name: '思思' });
  expect(preview.result).toEqual({ content: '【示例签名】欢迎 思思' });
});

test('an empty SMS configuration exposes the backend channels to the template editor', async ({ page }) => {
  await openWorkspace(page);
  const { channels, templates, scenarios } = await config(page);
  expect(templates).toEqual([]);
  expect(scenarios).toEqual([]);
  expect(channels).toEqual([
    { id: 'ALIYUN_SMS', provider: 'ALIYUN_SMS', name: '阿里云短信' },
    { id: 'TENCENT_SMS', provider: 'TENCENT_SMS', name: '腾讯云短信' },
  ]);
  await page.goto('/sms-config/templates');
  const list = page.getByRole('region', { name: '短信模板', exact: true });
  await expect(list.getByRole('table')).toBeVisible();
  await expect(list.getByText('暂无短信模板')).toBeVisible();
  await expect(list.getByRole('navigation', { name: '短信模板分页' })).toContainText('共 0 条');
  await list.getByRole('button', { name: '新增短信模板' }).click();
  const channel = page.getByRole('dialog', { name: '新增短信模板' }).getByLabel('所属短信通道');
  await expect(channel).toBeEnabled();
  await expect(channel.getByRole('option', { name: '阿里云短信' })).toHaveAttribute('value', 'ALIYUN_SMS');
  await expect(channel.getByRole('option', { name: '腾讯云短信' })).toHaveAttribute('value', 'TENCENT_SMS');
});

test('the SMS configuration endpoint rejects channel mutations from an administrator', async ({ page }) => {
  await openWorkspace(page);
  const initial = await config(page);
  const denied = await api(page, '/sms/config', 'PUT', actor, {
    kind: 'channel', provider: 'TENCENT_SMS',
    fields: { region: 'ap-beijing', credentialRef: 'tencent-sms-test', sdkAppId: '1400000000' },
  }, initial.revision);
  expect(denied.status).toBe(400);
  expect(await config(page)).toEqual(initial);
});

test('OTP verification is one-use and scoped to the phone, scenario and session', async ({ page }) => {
  await withLegacySms(page);
  const { scenarios: [scene], revision } = await config(page);
  const other = await api<{ id: string }>(page, '/sms/config', 'PUT', actor,
    { kind: 'scenario', fields: { name: '第二业务场景', templateId: scene.templateId, ttlSeconds: 300, resendSeconds: 60, maxAttempts: 5 } }, revision);
  expect(other.status).toBe(200);

  const sent = await issue(page, scene.id);
  expect(sent.status).toBe(200);
  expect(sent.result.demoCode).toMatch(/^\d{6}$/);
  expect(sent.state.ops.events.some(event => event.target.includes(phone) || event.target.includes(sent.result.demoCode))).toBe(false);
  expect(await config(page)).not.toHaveProperty('challenges');
  expect((await verify(page, scene.id, sent.result, alternatePhone)).status).toBe(400);
  expect((await verify(page, other.result.id, sent.result)).status).toBe(400);
  expect((await verify(page, scene.id, sent.result, '+86' + phone)).status).toBe(200);
  expect((await verify(page, scene.id, sent.result)).status).toBe(400);

  const sessionSpecific = await issue(page, scene.id, alternatePhone);
  expect(sessionSpecific.status).toBe(200);
  expect((await api(page, '/session', 'POST', actor)).status).toBe(200);
  expect((await verify(page, scene.id, sessionSpecific.result, alternatePhone)).status).toBe(400);
});

test('cooldown, expiry and failed verifications survive across calls', async ({ page }) => {
  await withLegacySms(page);
  const { scenarios: [scene], revision } = await config(page);
  const edited = await api(page, '/sms/config', 'PUT', actor, {
    kind: 'scenario', id: scene.id,
    fields: { name: scene.name, templateId: scene.templateId, ttlSeconds: 120, resendSeconds: 30, maxAttempts: 2 },
  }, revision);
  expect(edited.status).toBe(200);
  const now = new Date('2026-12-11T08:00:00.000Z').valueOf();
  await page.clock.setFixedTime(now);
  const first = await issue(page, scene.id);
  expect(first.status).toBe(200);
  expect((await issue(page, scene.id)).status).toBe(400);
  const wrongCode = first.result.demoCode === '123456' ? '654321' : '123456';
  expect((await verify(page, scene.id, first.result, phone, wrongCode)).status).toBe(400);
  expect((await verify(page, scene.id, first.result, phone, wrongCode)).status).toBe(400);
  expect((await verify(page, scene.id, first.result)).status).toBe(400);

  await page.clock.setFixedTime(now + 30_000);
  const second = await issue(page, scene.id);
  expect(second.status).toBe(200);
  expect(second.result.demoCode).not.toBe(first.result.demoCode);
  expect((await verify(page, scene.id, first.result)).status).toBe(400);
  await page.clock.setFixedTime(now + 150_000);
  expect((await verify(page, scene.id, second.result)).status).toBe(400);
});

test('issued challenges keep their original policy across template and scene edits', async ({ page }) => {
  await withLegacySms(page);
  const { scenarios: [scene], revision } = await config(page);
  const first = await issue(page, scene.id);
  expect(first.status).toBe(200);
  expect(first.result).toHaveProperty('content', '【示例签名】验证码是 ' + first.result.demoCode);
  const template = await api<{ id: string }>(page, '/sms/config', 'PUT', actor, { kind: 'template', fields: {
    channelId: 'TENCENT_SMS', name: '新验证码模板', signName: '新签名', templateId: '654321', templateText: '新验证码 {{code}}',
  } }, revision);
  expect(template.status).toBe(200);
  const edited = await api(page, '/sms/config', 'PUT', actor, { kind: 'scenario', id: scene.id, fields: {
    name: scene.name, templateId: template.result.id, ttlSeconds: 30, resendSeconds: 15, maxAttempts: 1,
  } }, revision + 1);
  expect(edited.status).toBe(200);
  const wrongCode = first.result.demoCode === '123456' ? '654321' : '123456';
  expect((await verify(page, scene.id, first.result, phone, wrongCode)).status).toBe(400);
  expect((await verify(page, scene.id, first.result)).status).toBe(200);
  const current = await issue(page, scene.id, alternatePhone);
  expect(current.status).toBe(200);
  expect(current.result).toHaveProperty('content', '【新签名】新验证码 ' + current.result.demoCode);
});

test('resending invalidates the old challenge while its original lifetime is still open', async ({ page }) => {
  await withLegacySms(page);
  const { scenarios: [scene] } = await config(page);
  const now = new Date('2026-12-11T08:00:00.000Z').valueOf();
  await page.clock.setFixedTime(now);
  const previous = await issue(page, scene.id);
  expect(previous.status).toBe(200);
  await page.clock.setFixedTime(now + 60_000);
  const next = await issue(page, scene.id);
  expect(next.status).toBe(200);
  expect((await verify(page, scene.id, previous.result)).status).toBe(400);
  const races = await Promise.all([verify(page, scene.id, next.result), verify(page, scene.id, next.result)]);
  expect(races.map(result => result.status).sort()).toEqual([200, 400]);
});

test('SMS tables paginate while the simulator keeps every OTP scenario available', async ({ page }) => {
  const snapshot = createDemoDirectory();
  const { templates, scenarios } = snapshot.integrations.sms;
  for (let index = 1; index <= 11; index++) {
    const id = 'template-' + index;
    templates.push({
      id, name: '验证码模板 ' + index, channelId: 'TENCENT_SMS',
      signName: '演示签名', templateId: String(10000 + index), templateText: '验证码是 {{code}}',
    });
    scenarios.push({
      id: 'scenario-' + index, name: '验证码场景 ' + index, templateId: id,
      ttlSeconds: 300, resendSeconds: 60, maxAttempts: 5,
    });
  }
  await openWorkspace(page, snapshot);
  await page.goto('/sms-config/templates');
  const templateList = page.getByRole('region', { name: '短信模板', exact: true });
  const templatePagination = templateList.getByRole('navigation', { name: '短信模板分页' });
  const lastTemplate = templateList.getByRole('cell', { name: '验证码模板 11', exact: true });
  await expect(templateList.getByRole('row')).toHaveCount(11);
  await expect(lastTemplate).toHaveCount(0);
  await expect(templatePagination).toContainText('共 11 条');
  await templatePagination.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(templateList.getByRole('row')).toHaveCount(2);
  await expect(lastTemplate).toBeVisible();

  await page.getByRole('navigation', { name: '短信配置切换' }).getByRole('link', { name: '验证码场景', exact: true }).click();
  const scenarioList = page.getByRole('region', { name: '验证码场景', exact: true });
  const scenarioPagination = scenarioList.getByRole('navigation', { name: '验证码场景分页' });
  const lastScenario = scenarioList.getByRole('cell', { name: '验证码场景 11', exact: true });
  await expect(scenarioList.getByRole('row')).toHaveCount(11);
  await expect(lastScenario).toHaveCount(0);
  const simulator = page.getByRole('region', { name: '验证码试发与校验', exact: true });
  await simulator.getByLabel('选择验证码场景').selectOption({ label: '验证码场景 11' });
  await scenarioPagination.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(scenarioList.getByRole('row')).toHaveCount(2);
  await expect(lastScenario).toBeVisible();
});

test('separate SMS pages preview a saved template and verify a selected OTP scenario', async ({ page }) => {
  await withLegacySms(page);
  await page.goto('/sms-config/templates');
  await expect(page.getByRole('region', { name: '短信模板', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: '短信通道', exact: true })).toHaveCount(0);
  await expect(page.getByRole('region', { name: '验证码场景', exact: true })).toHaveCount(0);
  const templates = page.getByRole('region', { name: '短信模板', exact: true });
  await expect(templates.getByRole('row')).toHaveCount(3);
  await expect(templates.getByLabel('所属短信通道')).toHaveCount(0);
  await templates.getByRole('button', { name: '新增短信模板' }).click();
  const editor = page.getByRole('dialog', { name: '新增短信模板' });
  await editor.getByLabel('所属短信通道').selectOption('TENCENT_SMS');
  await editor.getByLabel('模板名称').fill('审批验证码');
  await editor.getByLabel('短信签名').fill('审批系统');
  await editor.getByLabel('云端模板 ID').fill('SMS_123456');
  await editor.getByLabel('短信正文').fill('审批验证码 {{code}}');
  await editor.getByRole('button', { name: '保存模板' }).click();
  await expect(editor.getByRole('alert')).toContainText('云端模板 ID');
  await editor.getByLabel('云端模板 ID').fill('123457');
  await editor.getByRole('button', { name: '保存模板' }).click();
  await expect(editor).toHaveCount(0);
  const template = templates.getByRole('row').filter({ hasText: '审批验证码' });
  await expect(template).toContainText('123457');
  const previewButton = template.getByRole('button', { name: '预览', exact: true });
  await expect(previewButton).toHaveText('');
  await previewButton.click();
  const preview = page.getByRole('dialog', { name: '预览模板' });
  await preview.getByLabel('变量 code').fill('456789');
  await preview.getByRole('button', { name: '预览短信' }).click();
  await expect(preview.getByLabel('预览内容')).toHaveText('【审批系统】审批验证码 456789');
  await preview.getByRole('button', { name: '关闭侧栏' }).click();

  await page.goto('/sms-config/scenarios');
  await expect(page.getByRole('region', { name: '验证码场景', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: '短信模板', exact: true })).toHaveCount(0);
  const scenarios = page.getByRole('region', { name: '验证码场景', exact: true });
  await scenarios.getByRole('button', { name: '新增验证码场景' }).click();
  const sceneEditor = page.getByRole('dialog', { name: '新增验证码场景' });
  await sceneEditor.getByLabel('场景名称').fill('审批确认');
  await sceneEditor.getByLabel('验证码模板').selectOption({ label: '审批验证码' });
  await sceneEditor.getByRole('button', { name: '保存场景' }).click();
  await expect(sceneEditor).toHaveCount(0);
  const scene = scenarios.getByRole('row').filter({ hasText: '审批确认' });
  await expect(scene).toContainText('审批验证码');
  await scene.getByRole('button', { name: '编辑' }).click();
  const editScene = page.getByRole('dialog', { name: '编辑验证码场景' });
  await editScene.getByLabel('有效期（秒）').fill('180');
  await editScene.getByRole('button', { name: '保存场景' }).click();
  await expect(scene).toContainText('180 秒');

  const simulator = page.getByRole('region', { name: '验证码试发与校验', exact: true });
  await simulator.getByLabel('选择验证码场景').selectOption({ label: '审批确认' });
  await simulator.getByLabel('接收手机号').fill(phone);
  await simulator.getByRole('button', { name: '模拟试发' }).click();
  const sendStatus = simulator.getByRole('status').filter({ hasText: '演示验证码' });
  await expect(sendStatus).toBeVisible();
  const code = await sendStatus.locator('strong').innerText();
  await simulator.getByLabel('手机验证码').fill(code);
  await simulator.getByRole('button', { name: '校验验证码' }).click();
  await expect(simulator.getByRole('status').filter({ hasText: '验证码校验成功' })).toBeVisible();
  await expect(sendStatus).toHaveCount(0);
});

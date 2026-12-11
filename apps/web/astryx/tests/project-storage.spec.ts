import { expect, test } from '@playwright/test';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer, type ViteDevServer } from 'vite';
import { createDemoDirectory } from '../src/data/model';
import { storageKeys } from '../src/data/storageKeys';

test('opening a newly configured application preserves saved records and ordinary role grants', async ({ page }) => {
  const snapshot = createDemoDirectory();
  snapshot.business.atlas.messages = { version: 9, draft: '已有应用的草稿', published: '之前发布的消息', delivered: true };
  delete snapshot.business.spark;
  const operator = snapshot.roles.find(role => role.id === 'operator')!;
  operator.appGrants = { atlas: ['messages.read'] };
  operator.permissions.push('apps.read', 'group.business');
  operator.apiIds!.push('apps.open', 'messages.read');
  await page.goto('/login');
  await page.evaluate(({ data, keys }) => {
    localStorage.setItem(keys.directory, JSON.stringify(data));
    localStorage.setItem(keys.session, '1');
  }, { data: snapshot, keys: storageKeys });
  await page.goto('/applications');
  await expect(page.getByLabel('消息内容')).toHaveValue('已有应用的草稿');
  await page.getByLabel('当前应用').selectOption('spark');
  await expect(page.getByLabel('消息内容')).toHaveValue('灵感应用更新提醒');
  const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), storageKeys.directory);
  expect(saved.business.atlas).toEqual(snapshot.business.atlas);
  expect(saved.roles.find((role: { id: string }) => role.id === 'operator').appGrants).toEqual(operator.appGrants);
  await page.evaluate(key => localStorage.setItem(key, '2'), storageKeys.session);
  await page.reload();
  await expect(page.getByLabel('当前应用')).toHaveValue('atlas');
  await expect(page.getByRole('option', { name: '灵感应用' })).toHaveCount(0);
});

type Project = { name: string; storageNamespace?: string };

async function withProjectCopy(project: Project, check: (origin: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'admin-template-copy-'));
  let server: ViteDevServer | undefined;
  try {
    await cp('src', join(root, 'src'), { recursive: true });
    await cp('public', join(root, 'public'), { recursive: true });
    await cp('index.html', join(root, 'index.html'));
    await cp('vite.config.ts', join(root, 'vite.config.ts'));
    const manifest = JSON.parse(await readFile('package.json', 'utf8'));
    await writeFile(join(root, 'package.json'), JSON.stringify({ ...manifest, storageNamespace: undefined, ...project }));
    await symlink(resolve('node_modules'), join(root, 'node_modules'), 'junction');
    server = await createServer({ root, cacheDir: join(root, '.vite'), logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, hmr: false } });
    await server.listen();
    await check(server.resolvedUrls!.local[0]);
  } finally {
    await server?.close();
    await rm(root, { recursive: true, force: true });
  }
}

// Serve actual copies on origins pre-populated with historical template data.
for (const { label, project, prefix } of [
  { label: 'renamed package', project: { name: '@team/project' }, prefix: 'astryx-project:%40team%2Fproject' },
  { label: 'namespace override', project: { name: 'astryx-admin-template', storageNamespace: '@team-project' },
    prefix: 'astryx-project:%40team-project' },
]) {
  test(label + ' isolates the directory, session, login flow and write lock', async ({ page }) => {
    await withProjectCopy(project, async origin => {
      await page.goto(new URL('/login', origin).href);
      const legacy = createDemoDirectory();
      legacy.users[0].name = '原模板管理员';
      await page.evaluate(data => {
        localStorage.setItem('astryx-admin-template:directory:v1', JSON.stringify(data));
        localStorage.setItem('astryx-admin-template:session:v1', '1');
        sessionStorage.setItem('astryx:enterprise:proof', JSON.stringify({
          subject: 'employee-1001', nonce: 'prior-proof', expires: Date.now() + 300_000,
        }));
      }, legacy);
      await page.goto(new URL('/applications', origin).href);
      await expect(page.getByRole('button', { name: '进入工作空间' })).toBeVisible();
      await expect(page.getByRole('radio', { name: /原模板管理员/ })).toHaveCount(0);
      await page.goto(new URL('/access/apply', origin).href);
      await expect(page.getByRole('link', { name: '重新发起企业登录' })).toBeVisible();
      await page.goto(new URL('/login', origin).href);
      await page.evaluate(() => new Promise<void>(acquired => {
        void navigator.locks.request('astryx-admin-template:directory:v1', () =>
          new Promise<void>(() => acquired()));
      }));
      await page.getByRole('button', { name: '进入工作空间' }).click();
      await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible();
      const snapshot = await page.evaluate(prefix => ({
        user: JSON.parse(localStorage.getItem(prefix + ':directory:v1')!).users[0].name,
        session: JSON.parse(localStorage.getItem(prefix + ':session:v1')!).userId,
      }), prefix);
      expect(snapshot).toEqual({ user: '林悦', session: '1' });
      await page.getByRole('link', { name: '企业登录设置' }).click();
      await page.getByRole('radio', { name: '飞书', exact: true }).check();
      await page.getByRole('button', { name: '确认初始化' }).click();
      await expect(page.getByText('本系统已完成初始化。')).toBeVisible();
      await page.getByRole('button', { name: '退出登录' }).click();
      await page.goto(new URL('/enterprise', origin).href);
      await expect(page.getByRole('img', { name: '飞书登录二维码' })).toBeVisible();
      expect(await page.evaluate(prefix => sessionStorage.getItem(prefix + ':enterprise:request'), prefix)).toBeTruthy();
      const retained = await page.evaluate(() => ({
        user: JSON.parse(localStorage.getItem('astryx-admin-template:directory:v1')!).users[0].name,
        session: localStorage.getItem('astryx-admin-template:session:v1'),
        proof: JSON.parse(sessionStorage.getItem('astryx:enterprise:proof')!).nonce,
      }));
      expect(retained).toEqual({ user: '原模板管理员', session: '1', proof: 'prior-proof' });
    });
  });
}

test('the original project can resume its historical session and enterprise flow', async ({ page }) => {
  await withProjectCopy({ name: 'astryx-admin-template' }, async origin => {
    await page.goto(new URL('/login', origin).href);
    const legacy = createDemoDirectory();
    legacy.business.atlas.messages.draft = '历史草稿';
    legacy.applications = [{ id: 'AP-legacy', subject: 'employee-1001', name: '季然', reason: '历史申请',
      status: 'pending', submittedAt: 1000 }];
    await page.evaluate(data => {
      localStorage.setItem('astryx-admin-template:directory:v1', JSON.stringify(data));
      localStorage.setItem('astryx-admin-template:session:v1', '1');
      sessionStorage.setItem('astryx:enterprise:proof', JSON.stringify({
        subject: 'employee-1001', nonce: 'prior-proof', expires: Date.now() + 300_000,
      }));
    }, { ...legacy, enterpriseMode: undefined });
    await page.goto(new URL('/applications', origin).href);
    await expect(page.getByLabel('消息内容')).toHaveValue('历史草稿');
    await page.goto(new URL('/access/apply', origin).href);
    await expect(page.getByLabel('申请说明')).toBeVisible();
  });
});

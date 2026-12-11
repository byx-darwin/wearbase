import type { Page } from '@playwright/test';
import { test as base } from '@playwright/test';
import { storageKeys } from '../src/data/storageKeys';

declare global {
  interface Window { workspaceTestKeys: typeof storageKeys }
}

// Each page, including a second tab, uses the keys for the copy under test.
export const test = base.extend({
  context: async ({ context }, use) => {
    await context.addInitScript(keys => { window.workspaceTestKeys = keys; }, storageKeys);
    await use(context);
  },
});
export { expect } from '@playwright/test';

export async function useDemoAccount(page: Page, name?: string) {
  await page.getByRole('link', { name: '演示账号登录', exact: true }).click();
  if (name) await page.getByRole('radio', { name: new RegExp(name) }).check();
  await page.getByRole('button', { name: '进入工作空间' }).click();
}

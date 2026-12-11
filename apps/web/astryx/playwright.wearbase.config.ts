import { defineConfig } from '@playwright/test';

const baseURL = process.env.WEARBASE_LIVE_TEST_URL;
if (!baseURL || !['127.0.0.1', 'localhost'].includes(new URL(baseURL).hostname)) {
  throw new Error('Run this suite against an isolated loopback WearBase deployment.');
}

export default defineConfig({
  testDir: './tests-live',
  use: { baseURL, screenshot: 'only-on-failure' },
  outputDir: 'test-results/wearbase-live',
});

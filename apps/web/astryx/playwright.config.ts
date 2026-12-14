import { defineConfig, devices } from '@playwright/test';

const preview = process.env.PLAYWRIGHT_PREVIEW === '1';
const port = preview ? 45124 : 4179;
const baseURL = 'http://127.0.0.1:' + port;

export default defineConfig({
  testDir: './tests',
  use: { ...devices['Desktop Chrome'], baseURL },
  webServer: {
    command: 'npm run ' + (preview ? 'preview' : 'dev') + ' -- --host 127.0.0.1 --port ' + port + ' --strictPort',
    url: baseURL,
    reuseExistingServer: false,
  },
});

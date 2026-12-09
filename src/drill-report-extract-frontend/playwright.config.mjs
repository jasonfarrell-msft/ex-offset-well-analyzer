import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './browser',
  fullyParallel: false,
  workers: 1,
  use: { baseURL: 'http://127.0.0.1:5182', browserName: 'chromium' },
  webServer: {
    command: 'node browser/serve.mjs',
    url: 'http://127.0.0.1:5182',
    reuseExistingServer: false,
  },
});

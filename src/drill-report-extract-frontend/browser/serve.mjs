import { createApp } from '../server/app.mjs';

// Exercise the production assets and security headers without Azure credentials.
const app = createApp({
  config: { publicOrigin: 'http://127.0.0.1:5182', enabled: false, onAzure: false },
  readiness: { ready: false },
  analyzer: { analyze() { throw new Error('Azure is disabled in browser tests.'); } },
});
app.listen(5182, '127.0.0.1', () => console.log('Synthetic browser test server ready.'));

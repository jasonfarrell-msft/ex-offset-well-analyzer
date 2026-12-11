import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AdmissionGate } from './limits.mjs';
import { readConfig } from './config.mjs';

test('rolling page quotas reserve before execution and never refund failed analyses', () => {
  let clock = 0;
  const gate = new AdmissionGate(readConfig({
    ANALYSIS_ENABLED: 'true',
    MAX_REQUESTS_PER_HOUR: '2',
    MAX_REQUESTS_PER_DAY: '10',
    MAX_REQUESTS_PER_PROCESS: '100',
    MAX_PAGES_PER_HOUR: '20',
    MAX_PAGES_PER_DAY: '100',
    MAX_PAGES_PER_PROCESS: '100',
  }), () => clock);
  for (let i = 0; i < 2; i += 1) { gate.acquire(); gate.reserve(10); gate.release(); }
  gate.acquire();
  assert.throws(() => gate.reserve(1), { code: 'usage_limit' });
  gate.release();
  clock = 3_600_001;
  gate.acquire();
  gate.reserve(10);
  gate.release();
  assert.equal(gate.totalPages, 30);
});

test('process lifetime limits do not reset when a rolling window expires', () => {
  let clock = 0;
  const config = readConfig({ ANALYSIS_ENABLED: 'true', MAX_REQUESTS_PER_PROCESS: '1' });
  const gate = new AdmissionGate(config, () => clock);
  gate.acquire(); gate.reserve(1); gate.release();
  clock += 2 * 86_400_000;
  gate.acquire();
  assert.throws(() => gate.reserve(1), { code: 'usage_limit' });
  gate.release();
});

test('Azure never falls back to CLI or user-assigned identity and uploads default disabled', () => {
  assert.equal(readConfig({}).enabled, false);
  assert.throws(() => readConfig({ WEBSITE_INSTANCE_ID: 'test', AZURE_AUTH_MODE: 'azure-cli' }));
  assert.throws(() => readConfig({ WEBSITE_INSTANCE_ID: 'test', PUBLIC_ORIGIN: 'https://test.azurewebsites.net', AZURE_CLIENT_ID: 'test' }));
});

test('resolving uncertainty reopens only admission, without refunding quota or overriding the kill switch', () => {
  const config = readConfig({ ANALYSIS_ENABLED: 'true', MAX_REQUESTS_PER_PROCESS: '1' });
  const gate = new AdmissionGate(config);
  gate.acquire(); gate.reserve(1); gate.release({ uncertain: true });
  assert.throws(() => gate.acquire(), { code: 'analysis_paused' });
  gate.resolveUncertainty();
  gate.acquire();
  gate.acquire();
  gate.acquire();
  assert.throws(() => gate.acquire(), { code: 'busy' });
  assert.throws(() => gate.reserve(1), { code: 'usage_limit' });
  gate.release();
  const disabled = new AdmissionGate(readConfig({}));
  disabled.resolveUncertainty();
  assert.throws(() => disabled.acquire(), { code: 'analysis_paused' });
});

test('bootstrap App Service setting keeps analysis disabled until explicitly enabled', () => {
  const path = fileURLToPath(new URL('../../../infra/drill-report-extraction/modules/app-service.bicep', import.meta.url));
  const bicep = readFileSync(path, 'utf8');
  assert.doesNotMatch(bicep, /ANALYSIS_ENABLED\s*:/);
});

test('one resolved uncertain analysis cannot reopen admission while another remains unresolved', () => {
  const gate = new AdmissionGate(readConfig({ ANALYSIS_ENABLED: 'true' }));
  gate.acquire();
  gate.acquire();
  gate.release({ uncertain: true });
  gate.release({ uncertain: true });
  assert.throws(() => gate.acquire(), { code: 'analysis_paused' });
  gate.resolveUncertainty();
  assert.equal(gate.paused, true);
  assert.throws(() => gate.acquire(), { code: 'analysis_paused' });
  gate.resolveUncertainty();
  assert.equal(gate.paused, false);
  gate.acquire();
  gate.release();
});

test('reserveAdditionalPages enforces Stage 2 page quotas without double-counting logical requests', () => {
  const gate = new AdmissionGate(readConfig({
    ANALYSIS_ENABLED: 'true',
    MAX_REQUESTS_PER_HOUR: '2',
    MAX_PAGES_PER_HOUR: '3',
    MAX_PAGES_PER_DAY: '10',
    MAX_PAGES_PER_PROCESS: '10',
  }));
  // Report 1: 1 page Stage 1 + 1 page Stage 2 = 2 pages, 1 logical request
  gate.acquire();
  gate.reserve(1);
  gate.reserveAdditionalPages(1);
  gate.release();
  // Report 2: 1 page Stage 1 succeeds (total 3 pages, 2 logical requests), Stage 2 exceeds hourlyPages=3
  gate.acquire();
  gate.reserve(1);
  assert.throws(() => gate.reserveAdditionalPages(1), { code: 'usage_limit' });
  gate.release();
  assert.equal(gate.totalRequests, 2);
  assert.equal(gate.totalPages, 3);
});

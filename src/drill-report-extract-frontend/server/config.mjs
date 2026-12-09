const endpoint = 'https://foundry-sandbox-swc-mx01.services.ai.azure.com';
const analyzerId = 'drill_report_extraction_complete_v4';
const apiVersion = '2026-06-01-preview';

function boundedInteger(env, name, fallback, min, max) {
  const value = env[name] === undefined ? fallback : Number(env[name]);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name}; expected an integer from ${min} to ${max}.`);
  }
  return value;
}

export function readConfig(env = process.env) {
  const onAzure = Boolean(env.WEBSITE_INSTANCE_ID);
  const authMode = env.AZURE_AUTH_MODE ?? (onAzure ? 'managed-identity' : 'azure-cli');
  if (!['managed-identity', 'azure-cli'].includes(authMode) || (onAzure && authMode !== 'managed-identity')) {
    throw new Error('Azure requires managed-identity authentication; local development supports azure-cli.');
  }
  if (onAzure && (env.AZURE_CLIENT_ID || env.AZURE_CLIENT_SECRET)) {
    throw new Error('This app requires system-assigned identity, without client IDs or secrets.');
  }
  const publicOrigin = env.PUBLIC_ORIGIN ?? (onAzure ? '' : 'http://127.0.0.1:5173');
  const origin = new URL(publicOrigin);
  if (origin.origin !== publicOrigin || (onAzure && origin.protocol !== 'https:')) {
    throw new Error('PUBLIC_ORIGIN must be an exact HTTPS origin on Azure.');
  }
  if (!onAzure && !['localhost', '127.0.0.1'].includes(origin.hostname)) {
    throw new Error('Local development origin must be localhost or 127.0.0.1.');
  }
  if (env.ANALYSIS_ENABLED !== undefined && !['true', 'false'].includes(env.ANALYSIS_ENABLED)) {
    throw new Error('ANALYSIS_ENABLED must be true or false.');
  }
  return Object.freeze({
    endpoint, analyzerId, apiVersion, authMode, onAzure, publicOrigin,
    enabled: env.ANALYSIS_ENABLED === 'true',
    port: boundedInteger(env, 'PORT', 8080, 1, 65535),
    maxBytes: 2 * 1024 * 1024,
    maxPages: 10,
    maxJobs: 10,
    retentionMs: 15 * 60 * 1000,
    analysisTimeoutMs: 10 * 60 * 1000,
    recoveryTimeoutMs: 50 * 60 * 1000,
    recoveryPollMs: 30_000,
    hourlyRequests: boundedInteger(env, 'MAX_REQUESTS_PER_HOUR', 6, 1, 6),
    dailyRequests: boundedInteger(env, 'MAX_REQUESTS_PER_DAY', 20, 1, 20),
    lifetimeRequests: boundedInteger(env, 'MAX_REQUESTS_PER_PROCESS', 40, 1, 40),
    hourlyPages: boundedInteger(env, 'MAX_PAGES_PER_HOUR', 20, 1, 20),
    dailyPages: boundedInteger(env, 'MAX_PAGES_PER_DAY', 50, 1, 50),
    lifetimePages: boundedInteger(env, 'MAX_PAGES_PER_PROCESS', 100, 1, 100),
  });
}

const endpoint = 'https://foundry-sandbox-swc-mx01.services.ai.azure.com';
const analyzerId = 'drill_report_extraction_complete_v5';
const apiVersion = '2026-06-01-preview';
const kocAnalyzerId = 'koc_drill_report_v1';
const kocAnalyzerRequestedName = 'koc-drill-report-v1';
const kocApiVersion = '2025-11-01';
const classifierProjectName = 'cu-drill-report-classifier-v1';
const classifierAnalyzerId = 'cu_drill_report_classifier_v1';
const classifierApiVersion = '2025-11-01';
const boundaryDeployment = 'gpt-5.4-mini';
const boundaryApiVersion = '2024-10-21';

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
    kocAnalyzerId, kocAnalyzerRequestedName, kocApiVersion,
    classifierProjectName, classifierAnalyzerId, classifierApiVersion,
    foundryEndpoint: endpoint, boundaryDeployment: env.BOUNDARY_MODEL_DEPLOYMENT ?? boundaryDeployment,
    boundaryApiVersion: env.BOUNDARY_API_VERSION ?? boundaryApiVersion,
    enabled: env.ANALYSIS_ENABLED === 'true',
    port: boundedInteger(env, 'PORT', 8080, 1, 65535),
    maxBytes: 2 * 1024 * 1024,
    maxPages: 62,
    maxJobs: 50,
    retentionMs: 45 * 60 * 1000,
    analysisConcurrency: boundedInteger(env, 'ANALYSIS_CONCURRENT_REQUESTS', 3, 1, 3),
    attemptLimit: boundedInteger(env, 'MAX_UPLOAD_ATTEMPTS_PER_MINUTE', 50, 10, 500),
    analysisTimeoutMs: 10 * 60 * 1000,
    recoveryTimeoutMs: 50 * 60 * 1000,
    recoveryPollMs: 30_000,
    hourlyRequests: boundedInteger(env, 'MAX_REQUESTS_PER_HOUR', 50, 1, 1000),
    dailyRequests: boundedInteger(env, 'MAX_REQUESTS_PER_DAY', 150, 1, 10000),
    lifetimeRequests: boundedInteger(env, 'MAX_REQUESTS_PER_PROCESS', 300, 1, 100000),
    hourlyPages: boundedInteger(env, 'MAX_PAGES_PER_HOUR', 150, 1, 10000),
    dailyPages: boundedInteger(env, 'MAX_PAGES_PER_DAY', 400, 1, 100000),
    lifetimePages: boundedInteger(env, 'MAX_PAGES_PER_PROCESS', 800, 1, 100000),
    boundaryMaxBytes: 512 * 1024,
    boundaryMaxReports: 31,
    boundaryConcurrency: boundedInteger(env, 'BOUNDARY_CONCURRENT_REQUESTS', 1, 1, 3),
    boundaryAttemptsPerMinute: boundedInteger(env, 'BOUNDARY_ATTEMPTS_PER_MINUTE', 10, 1, 60),
    boundaryTimeoutMs: boundedInteger(env, 'BOUNDARY_TIMEOUT_MS', 30_000, 1000, 60_000),
  });
}

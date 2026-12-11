targetScope = 'resourceGroup'

@description('Exact approved App Service name.')
param appServiceName string

@description('Complete live app-settings collection; preserve Key Vault references and unrelated settings.')
@secure()
param currentSettings object

resource webApp 'Microsoft.Web/sites@2026-08-01' existing = {
  name: appServiceName
}

// Separate child avoids a self-reference and uses the actual platform hostname,
// which may include a platform-assigned suffix.
resource appSettings 'Microsoft.Web/sites/config@2026-08-01' = {
  parent: webApp
  name: 'appsettings'
  properties: union(currentSettings, {
    AZURE_AUTH_MODE: 'managed-identity'
    NODE_ENV: 'production'
    SCM_DO_BUILD_DURING_DEPLOYMENT: 'true'
    ENABLE_ORYX_BUILD: 'true'
    ORYX_DISABLE_COMPRESSION: 'true'
    NPM_CONFIG_PRODUCTION: 'false'
    WEBSITES_CONTAINER_START_TIME_LIMIT: '1800'
    // Raise the existing in-memory quotas for the approved 31-report / 62-page batch.
    MAX_REQUESTS_PER_HOUR: '50'
    MAX_REQUESTS_PER_DAY: '150'
    MAX_REQUESTS_PER_PROCESS: '300'
    MAX_PAGES_PER_HOUR: '150'
    MAX_PAGES_PER_DAY: '400'
    MAX_PAGES_PER_PROCESS: '800'
    ANALYSIS_CONCURRENT_REQUESTS: '3'
    BOUNDARY_CONCURRENT_REQUESTS: '1'
    BOUNDARY_ATTEMPTS_PER_MINUTE: '10'
    BOUNDARY_TIMEOUT_MS: '30000'
    BOUNDARY_MODEL_DEPLOYMENT: 'gpt-5.4-mini'
    BOUNDARY_API_VERSION: '2024-10-21'
  })
}

resource scmBasicAuth 'Microsoft.Web/sites/basicPublishingCredentialsPolicies@2026-08-01' = {
  parent: webApp
  name: 'scm'
  properties: {
    // Entra-authenticated deployment only; never enable basic auth temporarily.
    allow: false
  }
}

resource ftpBasicAuth 'Microsoft.Web/sites/basicPublishingCredentialsPolicies@2026-08-01' = {
  parent: webApp
  name: 'ftp'
  properties: {
    allow: false
  }
}

// Config and publishing-policy children do not support independent tags.
output appServiceId string = webApp.id
output principalId string = webApp.identity.principalId
output defaultHostName string = webApp.properties.defaultHostName
output publicOrigin string = 'https://${webApp.properties.defaultHostName}'

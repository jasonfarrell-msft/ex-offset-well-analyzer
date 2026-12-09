targetScope = 'resourceGroup'

@description('Approved hosting region.')
param location string

@description('Five session and ownership tags, applied to the new web app.')
param tags object

@description('Exact approved App Service name.')
param appServiceName string

@description('Resource ID of the new single-instance Linux S1 plan.')
param appServicePlanId string

resource webApp 'Microsoft.Web/sites@2026-08-01' = {
  name: appServiceName
  location: location
  tags: tags
  kind: 'app,linux'
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    serverFarmId: appServicePlanId
    reserved: true
    httpsOnly: true
    // Intentional anonymous demo ingress. No shared networking or SCM restrictions.
    publicNetworkAccess: 'Enabled'
    siteConfig: {
      linuxFxVersion: 'NODE|24-lts'
      alwaysOn: true
      numberOfWorkers: 1
      healthCheckPath: '/api/health'
      minTlsVersion: '1.2'
      scmMinTlsVersion: '1.2'
      ftpsState: 'Disabled'
      httpLoggingEnabled: false
      detailedErrorLoggingEnabled: false
      requestTracingEnabled: false
      remoteDebuggingEnabled: false
      // Oryx uses npm start (plain node server/index.mjs); no startup override,
      // PM2 cluster, Easy Auth, CORS or browser credentials.
    }
  }
}

// Separate child avoids a self-reference and uses the actual platform hostname,
// which may include a platform-assigned suffix.
resource appSettings 'Microsoft.Web/sites/config@2026-08-01' = {
  parent: webApp
  name: 'appsettings'
  properties: {
    AZURE_AUTH_MODE: 'managed-identity'
    ANALYSIS_ENABLED: 'true'
    PUBLIC_ORIGIN: 'https://${webApp.properties.defaultHostName}'
    NODE_ENV: 'production'
    SCM_DO_BUILD_DURING_DEPLOYMENT: 'true'
    ENABLE_ORYX_BUILD: 'true'
    ORYX_DISABLE_COMPRESSION: 'true'
    NPM_CONFIG_PRODUCTION: 'false'
    WEBSITES_CONTAINER_START_TIME_LIMIT: '1800'
    // App Service supplies PORT; server/config.mjs otherwise defaults to 8080.
    // Explicitly preserve the safe config.mjs defaults; these in-memory limits
    // reset on restart/replacement and are NOT a durable or financial cap.
    MAX_REQUESTS_PER_HOUR: '6'
    MAX_REQUESTS_PER_DAY: '20'
    MAX_REQUESTS_PER_PROCESS: '40'
    MAX_PAGES_PER_HOUR: '20'
    MAX_PAGES_PER_DAY: '50'
    MAX_PAGES_PER_PROCESS: '100'
    // Endpoint, analyzer ID and required preview API are fixed in config.mjs.
    // WEBSITE_INSTANCE_ID is platform supplied. No AZURE_CLIENT_ID or secrets.
  }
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

targetScope = 'resourceGroup'

param appServiceName string
param vaultName string
param integrationSubnetId string
@secure()
param currentSettings object
@secure()
param currentWebConfig object
@secure()
param currentSite object

resource app 'Microsoft.Web/sites@2026-08-01' = {
  name: appServiceName
  location: currentSite.location
  kind: currentSite.kind
  tags: currentSite.tags
  identity: {
    type: 'SystemAssigned'
  }
  // Preserve the deployed site instead of reconciling unrelated bootstrap-template drift.
  properties: union(currentSite.properties, {
    vnetRouteAllEnabled: true
    outboundVnetRouting: union(currentSite.properties.outboundVnetRouting ?? {}, {
      allTraffic: true
    })
    siteConfig: union(currentWebConfig, {
      vnetRouteAllEnabled: true
    })
  })
}

var references = {
  FABRIC_TENANT_ID: '@Microsoft.KeyVault(VaultName=${vaultName};SecretName=fabric-tenant-id)'
  FABRIC_CLIENT_ID: '@Microsoft.KeyVault(VaultName=${vaultName};SecretName=fabric-client-id)'
  FABRIC_CLIENT_SECRET: '@Microsoft.KeyVault(VaultName=${vaultName};SecretName=fabric-client-secret)'
  FABRIC_WORKSPACE_ID: '@Microsoft.KeyVault(VaultName=${vaultName};SecretName=fabric-workspace-id)'
  FABRIC_LAKEHOUSE_ID: '@Microsoft.KeyVault(VaultName=${vaultName};SecretName=fabric-lakehouse-id)'
  FABRIC_SERVICE_PRINCIPAL: '@Microsoft.KeyVault(VaultName=${vaultName};SecretName=fabric-service-principal)'
}

resource integration 'Microsoft.Web/sites/networkConfig@2026-08-01' = {
  parent: app
  name: 'virtualNetwork'
  properties: {
    subnetResourceId: integrationSubnetId
    swiftSupported: true
  }
}

// Patch the complete settings collection without discarding existing kill switches or quotas.
resource settings 'Microsoft.Web/sites/config@2026-08-01' = {
  parent: app
  name: 'appsettings'
  properties: union(currentSettings, references)
  dependsOn: [
    integration
  ]
}

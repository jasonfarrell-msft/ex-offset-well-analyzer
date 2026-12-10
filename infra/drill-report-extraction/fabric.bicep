targetScope = 'subscription'

@description('Subscription containing the existing application and approved new vault.')
@allowed([
  'bb4b2781-6739-4fa1-994e-4ad6ce55c59c'
])
param targetSubscriptionId string = 'bb4b2781-6739-4fa1-994e-4ad6ce55c59c'

param appResourceGroupName string = 'rg-welladvisor-mx01'
param appServiceName string = 'app-drill-extract-dev-da6a'

@minLength(3)
@maxLength(24)
param vaultName string = 'kv-drill-extract-da6a'

@allowed([
  'centralus'
])
param location string = 'centralus'

@description('Temporary operator IPv4 address without a CIDR suffix. Empty disables public vault access.')
@secure()
param operatorPublicIp string = ''

resource app 'Microsoft.Web/sites@2026-08-01' existing = {
  name: appServiceName
  scope: resourceGroup(targetSubscriptionId, appResourceGroupName)
}

module vault './modules/fabric-key-vault.bicep' = {
  name: '${vaultName}-deployment'
  scope: resourceGroup(targetSubscriptionId, appResourceGroupName)
  params: {
    vaultName: vaultName
    location: location
    principalId: app.identity.principalId!
    operatorPublicIp: operatorPublicIp
  }
}

module references './modules/fabric-references.bicep' = {
  name: '${appServiceName}-fabric-references'
  scope: resourceGroup(targetSubscriptionId, appResourceGroupName)
  params: {
    appServiceName: appServiceName
    vaultName: vault.outputs.vaultName
    integrationSubnetId: vault.outputs.integrationSubnetId
    // Read outside the child deployment that writes these resources to avoid ARM self-dependencies.
    currentSettings: list('${app.id}/config/appsettings', '2026-08-01').properties
    currentWebConfig: reference('${app.id}/config/web', '2026-08-01', 'Full').properties
    currentSite: reference(app.id, '2026-08-01', 'Full')
  }
}

output keyVaultName string = vault.outputs.vaultName
output keyVaultUri string = vault.outputs.vaultUri
output keyVaultId string = vault.outputs.vaultId

targetScope = 'subscription'

@description('Approved subscription containing both existing resource groups. Deploy the entry point in this subscription.')
@allowed([
  'bb4b2781-6739-4fa1-994e-4ad6ce55c59c'
])
param targetSubscriptionId string = 'bb4b2781-6739-4fa1-994e-4ad6ce55c59c'

@description('Existing hosting resource group. This template does not create, update or tag resource groups.')
param appResourceGroupName string = 'rg-welladvisor-mx01'

@description('Existing resource group containing the unchanged Foundry account.')
param foundryResourceGroupName string = 'rg-client-sandbox-eus2-mx01'

@description('Existing Foundry account; only an account-scoped Foundry User assignment is created.')
param foundryAccountName string = 'foundry-sandbox-swc-mx01'

@description('Exact hosting plan name approved in prepare-plan.json.')
param appServicePlanName string = 'asp-drill-extract-dev-da6a'

@description('Exact web app name approved in prepare-plan.json; no generated naming suffix.')
param appServiceName string = 'app-drill-extract-dev-da6a'

@description('Region for the new hosting resources only; does not change Foundry location.')
@allowed([
  'centralus'
])
param location string = 'centralus'

@description('Environment tag from the approved deployment variables.')
param environmentName string = 'drill-extract-dev-da6a'

@description('Scaffolding session tag.')
param sessionId string = 'da6acc81-f659-480a-8d10-e749b93b24be'

@description('Resource ownership tag; grants no permissions.')
param deployedBy string = 'Jason Farrell'

@description('Actual UTC scaffold timestamp; retain on redeployment to preserve creation tags.')
param createdAt string = '2026-12-08T21:36:44Z'

var tags = {
  'app-onboard-skill': 'true'
  'app-onboard-session-id': sessionId
  'created-at': createdAt
  environment: environmentName
  'deployed-by': deployedBy
}

// Scope expressions target existing groups without declaring or mutating them.
module hostingPlan './modules/app-service-plan.bicep' = {
  name: '${appServicePlanName}-deployment'
  scope: resourceGroup(targetSubscriptionId, appResourceGroupName)
  params: {
    location: location
    tags: tags
    appServicePlanName: appServicePlanName
  }
}

resource existingApp 'Microsoft.Web/sites@2026-08-01' existing = {
  name: appServiceName
  scope: resourceGroup(targetSubscriptionId, appResourceGroupName)
}

var currentAppSettings = list('${existingApp.id}/config/appsettings', '2026-08-01').properties

module webApp './modules/app-service.bicep' = {
  name: '${appServiceName}-deployment'
  scope: resourceGroup(targetSubscriptionId, appResourceGroupName)
  params: {
    appServiceName: appServiceName
    currentSettings: currentAppSettings
  }
}

module foundryUser './modules/role-assignments.bicep' = {
  name: '${appServiceName}-foundry-user'
  scope: resourceGroup(targetSubscriptionId, foundryResourceGroupName)
  params: {
    foundryAccountName: foundryAccountName
    principalId: webApp.outputs.principalId
  }
}

output appServiceId string = webApp.outputs.appServiceId
output appServicePlanId string = hostingPlan.outputs.appServicePlanId
output principalId string = webApp.outputs.principalId
output defaultHostName string = webApp.outputs.defaultHostName
output publicOrigin string = webApp.outputs.publicOrigin
output foundryRoleAssignmentId string = foundryUser.outputs.roleAssignmentId

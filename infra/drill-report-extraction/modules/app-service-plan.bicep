targetScope = 'resourceGroup'

@description('Approved Azure region.')
param location string

@description('Five session and ownership tags, applied only to the new hosting plan.')
param tags object

@description('Exact approved Linux S1 plan name.')
param appServicePlanName string

// One dedicated instance. No autoscale, slots, containers or additional services.
resource hostingPlan 'Microsoft.Web/serverfarms@2026-08-01' = {
  name: appServicePlanName
  location: location
  tags: tags
  kind: 'linux'
  sku: {
    name: 'S1'
    tier: 'Standard'
    capacity: 1
  }
  properties: {
    reserved: true
  }
}

output appServicePlanId string = hostingPlan.id

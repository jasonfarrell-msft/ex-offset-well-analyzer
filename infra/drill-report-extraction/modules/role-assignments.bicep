targetScope = 'resourceGroup'

@description('Existing Foundry account in this module scope; never created or updated.')
param foundryAccountName string

@description('System-assigned principal of the newly created web app.')
param principalId string

resource foundryAccount 'Microsoft.CognitiveServices/accounts@2026-11-01' existing = {
  name: foundryAccountName
}

// Foundry User is required for Azure AI Foundry model operations.
var foundryUserRoleId = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  '53ca6127-db72-4b80-b1b0-d745d6d5456d'
)

// This module performs one account-scoped assignment for Foundry model operations.
// Role assignments do not support tags. No deployer or group-wide grants.
resource foundryUser 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(foundryAccount.id, principalId, foundryUserRoleId)
  scope: foundryAccount
  properties: {
    roleDefinitionId: foundryUserRoleId
    principalId: principalId
    principalType: 'ServicePrincipal'
  }
}

output roleAssignmentId string = foundryUser.id

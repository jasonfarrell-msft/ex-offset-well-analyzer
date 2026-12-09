targetScope = 'resourceGroup'

@description('Existing Foundry account in this module scope; never created or updated.')
param foundryAccountName string

@description('System-assigned principal of the newly created web app.')
param principalId string

resource foundryAccount 'Microsoft.CognitiveServices/accounts@2026-11-01' existing = {
  name: foundryAccountName
}

// Caller verified this built-in role includes binary analyze/read/results.
var readerRoleId = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  '379c52cb-64de-498c-8b5b-c6170d6c49d4'
)

// This module performs exactly one mutation: this account-scoped assignment.
// Role assignments do not support tags. No deployer or group-wide grants.
resource contentUnderstandingReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(foundryAccount.id, principalId, readerRoleId)
  scope: foundryAccount
  properties: {
    roleDefinitionId: readerRoleId
    principalId: principalId
    principalType: 'ServicePrincipal'
  }
}

output roleAssignmentId string = contentUnderstandingReader.id

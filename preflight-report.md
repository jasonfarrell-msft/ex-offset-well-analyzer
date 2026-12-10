# Fabric private Key Vault preflight

## Summary

Provider validation and infrastructure deployment succeeded for the additive subscription entry point
`infra/drill-report-extraction/fabric.bicep` in the approved subscription, existing
`rg-welladvisor-mx01`, Central US. No application ZIP is part of this deployment.
The final deployment used the default empty operator-IP parameter and keeps
the vault private-only with zero IP rules. All Fabric values are omitted.
The five non-secret configuration values were later seeded under the approved
temporary network exception. The user set `fabric-client-secret` out-of-band;
live App Service references now resolve.

## Tools executed

- Azure CLI 2.86.0; Bicep 0.49.2.
- Bicep build succeeded.
- Subscription what-if with `--validation-level Provider` succeeded; no RBAC
  validation downgrade was needed.
- Repeated Provider what-if before the reviewed site-level routing correction;
  no deletes. Corrected deployment provisioning state: Succeeded.

## Issues

- BCP081: installed Bicep lacks local schemas for latest GA Web/Network APIs.
  Provider validation succeeded; live settings and resource checks are still
  required after deployment.
- The new vault role-assignment resource ID depends on the existing app identity.
  What-if reports that expression as Unsupported; the template limits it to
  Key Vault Secrets User at the new vault, with ServicePrincipal principal type.
- Computed merge properties for current App Service settings/configuration are
  not fully resolved in what-if. Verify preservation after deployment.
- Initial child-deployment self-references caused an ARM circular dependency
  after network/vault resources were created. Parent-side reads passed as secure
  object parameters corrected this; subsequent deployments succeeded.
- Management-group modify policy `KeyVault_PublicNetwork_Modify` initially
  restricted public access and required an approved exemption for temporary
  operator data-plane administration. The application uses RBAC and private
  endpoint DNS normally; no broad operator role grant was needed.
- `/config/web`'s legacy route-all flag was insufficient. A separately reviewed
  correction preserves existing site state and enables site-level
  `outboundVnetRouting.allTraffic`; all effective component flags are now true.

## What-if results

- Initial create: Standard RBAC vault, VNet with two subnets, private endpoint, private
  DNS zone/link/group, plus the scoped identity reader assignment.
- Modify: existing app VNet integration, route-all setting and six versionless
  Key Vault reference app settings.
- Delete: none.
- Correction: site-level routing and removal of the ineffective temporary IP
  rule; provider-normalized network metadata also appears as Modify.
- Existing plan, resource group and unrelated resources: not changed.

## Verified state and remaining work

Independent correctness and security reviews approved the implementation and
focused routing correction. Live checks confirmed the same system identity,
S1 capacity one, HTTPS/TLS, disabled SCM/FTP basic publishing, all 15 original
settings unchanged, and exactly six correct Key Vault references added. Private
endpoint is Approved and private DNS record/link are present. All six reference statuses were then confirmed resolved after the client secret
was set and App Service references were refreshed.

Anonymous Foundry health recovered to HTTP 200 after the configuration-induced
restart, with verified analyzer access and uploads ready. Azure normalized
`minimumElasticInstanceCount` from 0 to 1; the dedicated S1 plan remains capacity
one, with no plan scaling change. Original app ZIP remains deployed.

Use an approved private administrative path for ongoing administration. The
five non-secret values are populated and the user set `fabric-client-secret`
out-of-band. Leave public access only in the explicitly approved temporary
state until closure is performed. Do not grant roles to remediate a network denial.
No live Fabric write, new app-code deployment, commit, push or PR.

## Subsequent user-authorized operations

The user later authorized the reviewed application ZIP deployment and configured
a temporary vault policy-exemption tag with public access enabled. The specifically
approved CLI firewall rule was added while preserving the original rule, all
tags and public access. A later CLI request used a different unallowed egress
address, so no configuration values were seeded and no operator role was added.
Do not infer an RBAC issue from that network denial or redeploy the default
private-only template over the user-managed temporary exception.

The code ZIP was submitted once. Although CLI polling returned gateway 504,
ARM/Kudu confirmed active deployment status 4 (success). An explicit app restart
activated the new backend. Eight public assets matched local SHA-256 hashes;
anonymous health returned 200, Foundry verified and uploads ready. All 21 app
settings and the predeployment identity/VNet/routing/TLS/publishing snapshot
were unchanged. Processing is disabled pending configuration; no live Fabric
write, commit, push or PR.

The user then explicitly authorized temporary `defaultAction: Allow` with public
access Enabled, preserving RBAC, the exemption tag, IP rules and private endpoint.
Five configuration values were seeded and privately verified; no operator role
was needed or added. The user set `fabric-client-secret` directly. App Service
reference refresh then confirmed all six `FABRIC_*` references as `Resolved`.
The temporary public access remains open only as requested for the setup window,
with exact lockdown/refresh commands supplied in the deployment handoff. No live
Fabric write was attempted.

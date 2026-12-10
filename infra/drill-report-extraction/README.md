# Drill extraction App Service

This deployment is independent of `infra/container-app/` and `src/app/`.
It creates only a Linux S1 plan and web app in the existing well history resource
group, plus one account-scoped Content Understanding Reader assignment.
It does not create, tag, update, or delete either existing resource group.

## Fabric Key Vault milestone (additive deployment)

`fabric.bicep` is a separate subscription entry point for the existing app. It
does not reconcile the bootstrap app/plan/Foundry defaults or publish application
code. It adds Standard RBAC Key Vault `kv-drill-extract-da6a`, VNet integration,
a vault private endpoint and linked private DNS zone. The app keeps anonymous
ingress and its existing identity; only that identity receives vault-scoped
**Key Vault Secrets User**. Public app HTTPS/TLS, publishing restrictions, current
app settings and quota kill switches are preserved. The reference module merges
the current settings collection before adding six `FABRIC_*` references. The
parent reads existing site/configuration state into secure module parameters;
the child preserves it while changing routing. Reading and writing these
resources inside the same child deployment causes ARM circular dependencies.

The Key Vault and network management APIs use current provider-supported GA
versions. Bicep may report BCP081 missing local schemas for newer APIs; perform
Provider what-if validation, not syntax compilation alone.

| Resource | Name / setting |
| --- | --- |
| VNet | `vnet-drill-extract-da6a`, `10.84.0.0/24` |
| App subnet | `app-integration`, `/26`, delegated to `Microsoft.Web/serverFarms` |
| Private endpoint subnet | `private-endpoints`, `10.84.0.64/27` |
| Vault private endpoint | `pe-drill-extract-vault-da6a` |
| Private DNS | `privatelink.vaultcore.azure.net`, linked only to the new VNet |
| App outbound routing | Site-level `outboundVnetRouting.allTraffic: true` |
| Vault protection | RBAC, soft delete, purge protection, 90-day retention |

Purge protection cannot be disabled once enabled; deleted vaults/secrets cannot
be permanently purged before retention expires, affecting name reuse and
cleanup. Key Vault transactions, private endpoint hours/data and private DNS
zone/queries incur additional ongoing charges. This does not change S1 capacity.
No NSG, NAT gateway or new outbound restrictions are introduced: Foundry and
OneLake still use authenticated public HTTPS egress. Vault secret resolution
uses the private endpoint; do not rely on App Service public outbound IPs for
Key Vault reference firewall access.

`operatorPublicIp` is a secure deployment-time parameter, never a committed IP.
Its default `''` disables public vault access. During approved initial setup
only, pass this machine's currently detected IPv4 address without a CIDR suffix:
the template enables public access with default deny, no trusted-service bypass,
and only that `/32` rule. The template permits no other public IP range; the
separately approved temporary exception below was applied outside this template.

The management-group `KeyVault_PublicNetwork_Modify` policy normally forces
vault public access to Disabled. The user subsequently configured an approved
temporary policy-exemption tag and authorized public access with
`defaultAction: Allow` because CLI egress addresses varied. RBAC remains enforced,
and existing rules, tags and private endpoint were preserved. Do not remove that
user-managed exemption or close public access while the user is setting the
client secret. This is a temporary user-approved exception, not the template
default. All five non-secret configuration values are seeded and verified.
The user has also set `fabric-client-secret`; live App Service reference refresh
confirmed all six `FABRIC_*` references as `Resolved`. The signed-in operator
already had effective secret-write permission; no role was added.

The template's default remains private-only and its tags do not model that
temporary external exemption. **Do not redeploy the default template during
this setup window:** it would reconcile those settings instead of preserving
the user-managed exception. After approved closure, ongoing administration
requires an approved private-network path or another explicit access decision.

```sh
az bicep build --file infra/drill-report-extraction/fabric.bicep --stdout > /dev/null
az deployment sub what-if --subscription <hosting-subscription> \
  --location centralus --name drill-extract-fabric \
  --template-file infra/drill-report-extraction/fabric.bicep \
  --validation-level Provider
# After approved what-if:
az deployment sub create --subscription <hosting-subscription> \
  --location centralus --name drill-extract-fabric \
  --template-file infra/drill-report-extraction/fabric.bicep \
  --output none
```

Never put Fabric tenant/client/workspace/lakehouse IDs, principal names or secret
values in Bicep or parameter files. Populate five supplied configuration values
directly through the Key Vault data plane, suppressing response bodies. Check
effective data-plane write access first; if required, grant only the operator
**Key Vault Secrets Officer** at this vault, not subscription Contributor/Owner.
The app must not receive secret-write permission. A network denial is not proof
that a role is missing; no operator role has been granted during this milestone.

The six versionless App Service references use this syntax:

```text
@Microsoft.KeyVault(VaultName=kv-drill-extract-da6a;SecretName=fabric-tenant-id)
@Microsoft.KeyVault(VaultName=kv-drill-extract-da6a;SecretName=fabric-client-id)
@Microsoft.KeyVault(VaultName=kv-drill-extract-da6a;SecretName=fabric-client-secret)
@Microsoft.KeyVault(VaultName=kv-drill-extract-da6a;SecretName=fabric-workspace-id)
@Microsoft.KeyVault(VaultName=kv-drill-extract-da6a;SecretName=fabric-lakehouse-id)
@Microsoft.KeyVault(VaultName=kv-drill-extract-da6a;SecretName=fabric-service-principal)
```

The client secret is deliberately left unset. Run the following in **Bash** from
the approved setup machine while temporary access is open, or an approved
private-network path. This avoids putting the secret in shell history, process
arguments, files or CLI response output:

```bash
set +x
read -r -s -p 'Fabric client secret: ' FABRIC_CLIENT_SECRET
printf '\n'
printf '%s' "$FABRIC_CLIENT_SECRET" | az keyvault secret set \
  --subscription bb4b2781-6739-4fa1-994e-4ad6ce55c59c \
  --vault-name kv-drill-extract-da6a --name fabric-client-secret \
  --file /dev/stdin --encoding utf-8 --output none
unset FABRIC_CLIENT_SECRET
```

Leave current public access and the exemption tag unchanged during setup.
Only after all six values are configured and closure is approved:

```bash
az keyvault update --subscription bb4b2781-6739-4fa1-994e-4ad6ce55c59c \
  --resource-group rg-welladvisor-mx01 --name kv-drill-extract-da6a \
  --default-action Deny --public-network-access Disabled --output none
```

Do not run with shell tracing enabled. Close the explicitly approved temporary
opening promptly after setup. A normal `fabric.bicep` redeploy with its default
empty IP keeps public access disabled and removes any temporary rule.
Versionless references can cache for up to 24 hours; configuration change or the
App Service reference-refresh API forces a refetch. After refreshing, restart the
app to reconstruct its startup-only Fabric client from the resolved environment.
Inspect reference **statuses only**, never resolved values. The Bronze app code
is deployed; no live OneLake write has been attempted or authorized.

The latest Web API normalizes legacy `vnetRouteAllEnabled` to null; effective
`outboundVnetRouting.allTraffic` and all component flags were verified true.
Setting only `/config/web`'s legacy flag did not enable effective routing.
See [App Service routing guidance](https://learn.microsoft.com/azure/app-service/configure-vnet-integration-routing).

The original `main.bicep` is the pre-Fabric bootstrap template: if reused, run
`fabric.bicep` afterward to reapply Fabric settings and outbound routing. Do not
silently reconcile unrelated original-template drift during this milestone.

Verified deployment (2026-12-08):
https://app-drill-extract-dev-da6a.azurewebsites.net/

The page, upload, and result polling were verified without cookies,
Authorization headers, or login redirects. The backend verified its analyzer
access with the system-assigned identity. One fictional one-page PDF produced
43 rows, including 31 nested/repeated rows; 35 had actual source confidence and
8 correctly reported unavailable confidence. No extracted values were retained
in the deployment evidence. The Azure CLI ZIP command returned an error, but
ARM reported the deployment active/succeeded and live verification succeeded
after startup settled; no second ZIP upload was needed.

| Target | Approved value |
| --- | --- |
| Subscription | TSJasonFarrell-Sub (`bb4b2781-6739-4fa1-994e-4ad6ce55c59c`) |
| Hosting group / region | Existing `rg-welladvisor-mx01` / `centralus` |
| Plan / app | `asp-drill-extract-dev-da6a` / `app-drill-extract-dev-da6a` |
| Runtime / scale | Node.js 24 LTS, Linux S1, one instance/process |
| Authentication | Anonymous visitors; system-assigned backend identity |
| Foundry group / account | Existing `rg-client-sandbox-eus2-mx01` / `foundry-sandbox-swc-mx01` |
| Identity grant | Content Understanding Reader (`379c52cb-64de-498c-8b5b-c6170d6c49d4`), account scope only |
| Fixed compute estimate | $0.095/hour, $69.35 for 730 hours; AI/model usage and other variable charges excluded |

The actual Foundry resource is in Sweden Central; hosting in Central US does not
establish processing residency. The selected analyzer requires
`2026-06-01-preview`; GA could not resolve it. Public HTTPS ingress/egress, upstream
retention, and restartable in-memory quotas are explicit demo limitations, not
production controls or a spending cap. No saving, storage, keys, secrets,
Document Intelligence, private networking, autoscale, or telemetry services are
added. Basic publishing remains disabled throughout, including code deployment.

## Approval and validation

Obtain separate scaffold and deployment approvals before provisioning. Changing
subscription, names, region, SKU, identity scope, or services needs new approval.
Azure CLI must be signed into the approved subscription with deployment/resource
creation access and role-assignment permission at the Foundry account scope.
Do not grant extra permissions to the application or list publishing credentials.

From the repository root:

```sh
az bicep build --file infra/drill-report-extraction/main.bicep --stdout > /dev/null
az deployment sub what-if \
  --subscription bb4b2781-6739-4fa1-994e-4ad6ce55c59c \
  --location centralus --name drill-extract-dev-da6a \
  --template-file infra/drill-report-extraction/main.bicep \
  --parameters @infra/drill-report-extraction/main.parameters.json
```

Inspect provider what-if output before creating resources. Latest GA management
APIs are used. Installed Bicep may emit BCP081 missing-schema warnings; compilation
alone does not validate all current API properties.

Only after explicit deployment approval and a clean, in-scope what-if:

```sh
az deployment sub create \
  --subscription bb4b2781-6739-4fa1-994e-4ad6ce55c59c \
  --location centralus --name drill-extract-dev-da6a \
  --template-file infra/drill-report-extraction/main.bicep \
  --parameters @infra/drill-report-extraction/main.parameters.json \
  --query properties.outputs -o json
```

No deployer-object-ID or secret parameters are needed. The modules derive
`PUBLIC_ORIGIN` from the web app's real platform-assigned hostname and grant only
the system principal access to the existing Foundry account.

## Code deployment and verification

See the [application guide](../../src/drill-report-extract-frontend/README.md)
for Node 24 installation, tests, local credentials, and build instructions.
Build and ZIP only that application, with its `package.json`, lockfile,
`vite.config.mjs`, `index.html`, `client/`, `server/`, and `dist/` at ZIP root.
Exclude `node_modules`, test files, local environment files, and user documents.
Oryx installs/builds on Linux; development build dependencies are enabled for Vite.

```sh
az webapp deploy \
  --subscription bb4b2781-6739-4fa1-994e-4ad6ce55c59c \
  --resource-group rg-welladvisor-mx01 --name app-drill-extract-dev-da6a \
  --type zip --src-path /tmp/drill-extraction-deploy.zip
```

This command supports Entra authentication. Do not use legacy `config-zip`,
publishing passwords, or enable SCM/FTP basic auth as a fallback.
Keep configuration changes in reviewed Bicep, not imperative app-setting commands.

Use the deployment's actual `publicOrigin` output, not a guessed hostname.
Verify `/` serves this app and `/api/health` returns HTTP 200 with
`analyzerAccess: "verified"` and `authentication: "system-assigned"`.
This proves a real authenticated analyzer read, not binary extraction.
Allow bounded time for RBAC propagation without broadening the grant.
Separately submit one authorized fictional one-page fixture through `/api/analyses`
and poll its opaque result capability; record whether extraction succeeds and
whether returned confidence is available. Do not log documents, result contents,
capability URLs, or Azure tokens.

## Cleanup constraints

Stopping the web app does not stop the dedicated plan charge. After explicit
cleanup approval, remove only this deployment's role assignment (using its exact
`foundryRoleAssignmentId` output), this named web app, and this named plan after
verifying it hosts no other apps. Preserve the existing resource groups, Foundry
account, Function App, Container Apps, Fabric, storage, networking, and all other
shared resources. Never delete an entire resource group.

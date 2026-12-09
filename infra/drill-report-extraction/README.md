# Drill extraction App Service

This deployment is independent of `infra/container-app/` and `src/app/`.
It creates only a Linux S1 plan and web app in the existing well history resource
group, plus one account-scoped Content Understanding Reader assignment.
It does not create, tag, update, or delete either existing resource group.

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

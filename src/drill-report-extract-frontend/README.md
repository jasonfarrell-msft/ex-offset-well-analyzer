# Drill report extraction

Independent React application with a same-origin Express backend, for anonymous
PDF extraction, human review, and explicit Fabric processing. All application code lives here. The existing
`src/app` Drill Advisor application is unchanged.

## Local development

Use Node.js 24 LTS and Azure CLI. Sign in with `az login` and select the intended
subscription with `az account set --subscription <subscription-id>`. Your local
identity needs Content Understanding analyzer read/analyze/result permissions
on the Foundry resource.

```sh
npm ci
ANALYSIS_ENABLED=true AZURE_AUTH_MODE=azure-cli npm run dev:server
```

In another terminal, run `npm run dev`, then open `http://127.0.0.1:5173`.
Use that exact origin, not `localhost`, unless you also set `PUBLIC_ORIGIN`.
The development server proxies `/api` to port 8080.

```sh
npm test
npm run check
npm run build
PUBLIC_ORIGIN=http://127.0.0.1:8080 ANALYSIS_ENABLED=true npm start
```

No Azure credentials, tokens, keys, or document URLs are accepted from browsers.
Local authentication uses **AzureCliCredential only**. App Service uses
**ManagedIdentityCredential without a client ID**, selecting its system-assigned
identity. Extraction has no key, secret, browser-token, or credential-chain fallback.
Fabric uses a separate, explicitly configured cross-tenant service principal
with `ClientSecretCredential`; its secret is supplied by Key Vault, never the
browser. It does not replace the extraction managed identity.

Keep private local inputs in this directory's ignored `local/` folder. Build
outputs, caches, `artifacts/`, and root-level PDF, ZIP, and PEM files are ignored;
infrastructure also excludes local parameter overrides (`*.parameters.local.json`).
Source, tests, lockfiles, sanitized environment examples, and nested fixture
directories remain trackable. Commit only deliberately sanitized fixtures;
ignore rules do not inspect file contents or protect already tracked files.

## Content Understanding contract

Fixed service: `https://foundry-sandbox-swc-mx01.services.ai.azure.com`.
Analyzer: `drill_report_extraction_complete_v4`.
API: `2026-06-01-preview`.

The configured analyzer uses `standard.2026-06-01-preview` and was verified
ready with `estimateFieldSourceAndConfidence=true`. Reading it through GA
`2025-11-01` returned `ModelNotFound`, so the required preview version is retained
explicitly. This preview has no production SLA; do not silently substitute a
different analyzer or older API.

The backend sends raw PDF bytes to
`POST /contentunderstanding/analyzers/{id}:analyzeBinary`, with
`allowInputTruncation=false`, then polls the validated `Operation-Location`.
It does **not** JSON-encode file bytes, create a public document URL, or call
Document Intelligence. The token scope is
`https://cognitiveservices.azure.com/.default`.

Only exact HTTPS polling URLs on this Foundry host, with the expected result
path and API version, are accepted. Authenticated requests never follow redirects.
The billable POST is never retried. Foreground polling uses an actual ten-minute
deadline, 30-second network timeouts (shortened to the remaining deadline), and
2 MiB response limits. Valid `Running`/`NotStarted` responses are not failures at
five minutes or 100 polls. Transient GET transport failures, HTTP 408/429 and
500/502/503/504 are retried without another analysis POST; `Retry-After` seconds
and HTTP dates are respected, bounded by the remaining polling window.

If foreground polling ends with uncertain status and a validated operation
address, the server retains that address privately and keeps admission closed
while reconciling **the same operation using GET only**, at most once per 30
seconds for up to another 50 minutes. A confirmed success, failure, or
cancellation reopens admission automatically, without refunding request/page
reservations or bypassing the kill switch, readiness, rate, or lifetime limits.
Transport errors, invalid status responses, missing/untrusted operation addresses,
and recovery exhaustion never count as proof of completion. Unresolved status
remains fail-closed and requires operator investigation; time alone cannot
safely authorize another concurrent paid operation.

The browser polls the original job for up to 14.5 minutes and shows recovery
progress rather than submitting again. API config/health expose only coarse
upload availability (`ready`, `busy`, `recovering`, `paused`, `disabled`, or
`unavailable`), never upstream operation addresses. Availability refreshes every
15 seconds, so an already-open tab notices recovery without a reload. Results
still expire 15 minutes after creation; a later confirmed completion can release
admission but its expired result is not restored. Logs include only fixed retry,
recovery and error codes, never operation addresses or result contents.

For an unresolved operation, investigate upstream status before restarting or
explicitly submitting again. A restart loses in-memory operation tracking and
quotas; it does not cancel Azure processing. Older app versions discarded the
operation address at timeout, so their lost result cannot be recovered by this
fix. No claim is made that every upstream analysis finishes within these limits.

Nested objects and repeated arrays retain their paths. Scores come only from the
specific field's returned `confidence`; zero is preserved, missing/invalid scores
are unavailable, and parent scores are never copied to children. Confidence is
not a guarantee of accuracy. Display bounds: 2,000 rows, 20 nesting levels, 4,000
characters per value, 1,000 per path; any truncation is disclosed. Review warnings
and compare extracted values against the PDF.

## Anonymous demo limits and privacy

The user explicitly approved **restartable in-memory demo limits**, not a durable
financial cap. All callers share these rolling limits:

| Limit | Default / maximum |
| --- | --- |
| Upload bytes / PDF pages | 2 MiB / 10 |
| Concurrent upload, parse, or analysis | 1 |
| Upload attempts | 10/minute |
| Analyses | 6/hour, 20/day, 40/process lifetime |
| Pages reserved before analysis | 20/hour, 50/day, 100/process lifetime |
| Upload duration | 20 seconds |
| Temporary results | 10 jobs, 15 minutes |

`MAX_REQUESTS_PER_HOUR`, `MAX_REQUESTS_PER_DAY`, `MAX_REQUESTS_PER_PROCESS`,
`MAX_PAGES_PER_HOUR`, `MAX_PAGES_PER_DAY`, and `MAX_PAGES_PER_PROCESS` may lower
but not raise these limits. Reservations are not refunded on upstream failure.
`ANALYSIS_ENABLED=false` is the server-side kill switch and is the default.

Run exactly one Node process on exactly one App Service instance; no cluster,
autoscale, deployment slots, or process manager. Limits reset on restart and
overlapping replacements can briefly have independent allowances. Other users
can exhaust the public allowance. Page limits do not bound model-token charges.
Origin checks/CORS do not stop direct HTTP clients. No forwarded IP headers are
trusted or used for financial decisions; no IP map or IP logging is needed.
PDF validation runs in a time-limited worker with heap limits, not a hard
security sandbox: native/external memory can still affect the process.
The five-second deadline and heap limits remain enforced. Parser rejection or
encryption returns `invalid_pdf` (400); worker heap exhaustion returns
`pdf_complexity_limit` (422). Worker startup/exit failure returns
`pdf_validator_unavailable` (503), and deadline expiry returns
`pdf_validation_timeout` (503), not a claim that the file is invalid. All stop
before an analyzer call; no automatic retry is made. Worker stdout/stderr are
discarded rather than logging potential parser output.

The app does not persist original PDFs, does not use browser storage, and sends
`Cache-Control: no-store` for API responses. Only an explicit successful Process
request writes extracted JSON to Fabric; temporary server-side results
expire after 15 minutes or are lost on restart; already displayed values remain
in React memory until another report is chosen, the page reloads, or the tab
closes. Server expiry/restart cannot erase an open browser's displayed values.
A result URL is an opaque bearer capability. Do not share it.
Application logging contains only fixed event/error codes, never document
contents, filenames, URLs, job IDs, IP addresses, or Azure tokens. Keep platform
HTTP/body logging and external request-body telemetry disabled.

Content Understanding may retain uploaded input, intermediate data, and results
for up to 24 hours. Processing defaults to global; the App Service resource group's
region does not establish analyzer/model data residency. Only upload documents
you are authorized to share. Do not use this preview for sensitive or regulated
documents without a separately approved data-handling review.

The UI has four steps. Upload/analyze in Step 1; success automatically replaces
the upload screen with **Review results** in Step 2 and moves focus to its heading
at the top of the page. Object/array groups expand and collapse with native
keyboard-accessible buttons; nested children are indented and retain their own
confidence. Review places the original PDF on the left and the extracted field
table on the right (stacked on smaller screens). **Looks good** advances to Step 3,
which shows the field table alone and the green **Process** action.
Back to review keeps the current result; choosing another report clears it from
the UI.

Uploads and extraction show an indeterminate, reduced-motion-aware busy indicator
with real phase messaging, not estimated percentages. Duplicate submissions are
blocked while work is in flight. Process has its own accessible busy indicator
and blocks navigation/duplicate submissions. Only confirmed success advances to
**Part 4 / Complete**, with a button back to Step 1 that clears the document and
result. Errors stay on Step 3; uncertain browser outcomes are not resubmitted.

### Fabric processing configuration and endpoint

The reviewed integration is deployed to the existing App Service, and all six
Key Vault references resolve in live configuration. A live Fabric write has
**not** been attempted. Obtain separate write approval before testing the live
workflow.

The backend requires these six environment variables. App Service must store
**references**, not credential values:

| Environment variable | Key Vault secret |
| --- | --- |
| `FABRIC_TENANT_ID` | `fabric-tenant-id` |
| `FABRIC_CLIENT_ID` | `fabric-client-id` |
| `FABRIC_CLIENT_SECRET` | `fabric-client-secret` |
| `FABRIC_WORKSPACE_ID` | `fabric-workspace-id` |
| `FABRIC_LAKEHOUSE_ID` | `fabric-lakehouse-id` |
| `FABRIC_SERVICE_PRINCIPAL` | `fabric-service-principal` |

Reference syntax, without a version, for example:

```text
@Microsoft.KeyVault(VaultName=<vault-name>;SecretName=fabric-client-secret)
```

App Service resolves references with its existing system-assigned identity and
vault-scoped **Key Vault Secrets User** role. Local Node does not resolve that
syntax: use `.env.example` as a schema and inject local values from a secure
store or an ignored local environment file. Do not commit credentials or
destination identifiers. Missing/invalid values or unresolved references disable
processing without preventing PDF extraction. The existing `ANALYSIS_ENABLED`
kill switch also gates processing. The service-principal display name is required
metadata, not a second secret or an Entra object ID.

`POST /api/process` accepts `{ "analysisId": "<opaque-job-capability>", "data":
<complete-normalized-result> }`. It requires the exact application Origin and
`X-Drill-Process: 1`, uncompressed JSON of at most 2 MiB, and a retained succeeded
analysis with an identical result. The capability is kept only in the current
tab; a forged payload, changed field, incomplete/running analysis, or expired
result is rejected before Fabric access. This prevents an anonymous general-
purpose write proxy; origin headers alone are not authentication.

### Bronze JSON landing

There are no SQL tables, SQL inserts, shredding notebooks or Delta writes.
Each confirmed Process lands one JSON file at:

```text
/<workspaceId>/<lakehouseId>/Files/bronze/drill-report-extraction-<docId>.json
```

`docId` is a fresh server-generated UUID for the validated submission, not the
opaque result capability or a browser-selected filename. Its matching `.pending`
staging path is also inside `Files/bronze/`.

The server constructs this authoritative envelope; the browser still submits
only the capability and unchanged normalized UI result:

```json
{
  "metadata": {
    "docId": "<server UUID>",
    "fileName": "<sanitized basename or null>",
    "contentType": "application/pdf",
    "fileSizeBytes": 12345,
    "fileSha256": "<64 lowercase SHA-256 hex characters>",
    "pageCount": 3,
    "uploadedBy": "anonymous",
    "analyzerId": "<configured analyzer>",
    "apiVersion": "<configured Content Understanding API version>",
    "analyzedAt": "<UTC ISO-8601 success time>",
    "sentAt": "<UTC ISO-8601 process-invocation time>"
  },
  "extracted": { "tables": [], "truncated": false, "warnings": false },
  "rawResult": { "contents": [] }
}
```

`extracted` retains the full normalized view, including its truncation/warning
indicators. `rawResult` is the complete, unmodified upstream CU **result object**,
not the polling wrapper: typed field values, confidence, grounding, native
`contents[].tables`, warning details and any other returned properties survive.
It is retained privately with the analysis job and is not added to browser API
responses. Display truncation never truncates the raw Bronze result. The entire
UTF-8 serialized envelope, including metadata and both representations, must fit
`PROCESS_MAX_BYTES` (2 MiB). Oversize envelopes are rejected before Fabric access,
not silently trimmed or published incompletely; extraction/review remains usable.

The verified upload bytes determine size and SHA-256; the PDF validator determines
page count. Recovery of a late analysis preserves its original source metadata
and timestamps success when recovered. Optional `X-Drill-File-Name` contains a
URI-encoded browser filename (bounded to 180 UTF-16 code units before encoding).
The server caps the header at 2,048 characters and the decoded value at 255,
rejects invalid encoding/control characters, takes only the final slash/backslash
basename, replaces characters outside ASCII letters/digits/space/`._-`, removes
leading/trailing dots/spaces, and caps the stored name at 180 characters. Omitted
or invalid names become null; names never select paths and are never logged.
Filename is optional, client-reported descriptive metadata, not trusted identity.
SHA-256 is lineage information, not an automatic duplicate-document rejection.
Original PDF bytes are never included in the envelope or sent to Fabric.

The OneLake client uses existing `@azure/identity` `ClientSecretCredential` and
Node's HTTPS fetch; no new package is needed. It requests
`https://storage.azure.com/.default` and writes only to the fixed OneLake DFS
host with workspace/lakehouse GUIDs from server configuration. It first
conditionally creates **Files/bronze/** using `PUT ?resource=directory` and
`If-None-Match: *`. An existing-path response is accepted only for
`409 PathAlreadyExists` or `412 ConditionNotMet`, followed by HEAD confirming
`x-ms-resource-type: directory`. Conflicting files, unknown errors and missing
type evidence fail closed. No folder is overwritten or silently assumed.
The [DFS Path Create contract](https://learn.microsoft.com/en-us/rest/api/storageservices/datalakestoragegen2/path/create)
separates directory/file creation and requires an existing parent for rename;
OneLake's [documented folder-creation example](https://learn.microsoft.com/en-us/fabric/onelake/onelake-api-parity#examples)
creates folders below Files explicitly. The implementation therefore does not
rely on undocumented recursive parent creation by a file PUT.

It exclusively creates the UUID-named `.pending` file under **Files/bronze/**,
then appends UTF-8 bytes and flushes at the exact byte offset. Only after a
confirmed complete flush does it atomically rename to a `.json` file, with
destination overwrite forbidden. Complete requires the rename acknowledgement.
It uses the latest GA Storage API version `2026-10-06`; live OneLake compatibility
remains unverified until separately approved testing. It does not write
Delta tables, create workspaces, transmit PDFs, follow redirects, or accept
browser-selected paths. See the [OneLake API contract](https://learn.microsoft.com/en-us/fabric/onelake/onelake-access-api)
and [API parity](https://learn.microsoft.com/en-us/fabric/onelake/onelake-api-parity).
Fabric tenant settings must allow this service principal, and it must have write
access to the selected workspace/lakehouse; configuring Key Vault does not grant
Fabric permissions. The global OneLake endpoint does not guarantee processing
residency in Central US.

Success returns HTTP 201 `{ "status": "succeeded" }`; a confirmed duplicate for
the same retained analysis returns 200 without rewriting. Limits: one processing
request at a time, 10 attempts/minute, and independent reservations of 6/hour,
20/day, 40/process (lower configured request limits apply). Request bodies have a
10-second deadline; authentication and writes share a 40-second deadline.
Non-idempotent writes are never automatically retried; unknown completion
quarantines processing and requires operator reconciliation. Failures may leave
an empty/partial `.pending` file, never intentionally publish partial `.json`.
An uncertain rename can leave a fully written JSON file despite an error shown
in the UI. Operators must distinguish `.pending` artifacts from published
`.json` and reconcile before retrying. Private per-job write context retains
the generated paths, byte length and last phase until job expiry/restart, but
is never exposed through API results or logs. Logs contain only fixed codes.

Processing/deduplication and quotas are in memory, not durable exactly-once
delivery or a financial cap. Expiration/restart loses the analysis capability;
later re-extraction is a different job and can create another file. Fabric data
persists after this tab is cleared or the server restarts; retention, review and
cleanup in Fabric are operator responsibilities.

### Original PDF and source outlines

The submitted `File` and its result remain paired in React memory. PDF.js renders
that same local file, not a document URL, iframe, or remote viewer. No Storage
account, SAS, extra upload, browser storage, or new Azure permission is needed.
The original is released when another report is chosen, on reload, or tab close;
the browser's own file picker retains no app-managed copy. Moving to Process
unmounts the viewer and disposes its workers/canvases; Back to review opens the
same in-memory file again.

The backend preserves each field's own `source` using the documented
`D(page,x1,y1,x2,y2,x3,y3,x4,y4)` quadrilateral and
`D(page,left,top,width,height)` formats, including semicolon-separated regions.
Page numbers are absolute and one-based. Coordinates are normalized against
the owning content's `pages` dimensions and `unit`, never inferred from field
text, confidence, ancestors, or array position. Invalid, missing, ambiguous,
out-of-bounds, or degenerate sources are unavailable. Bounds are 16,384 source
characters, 32 regions per row, and 4,000 regions per result, in addition to
existing row/depth/value limits. Partial source data is disclosed on the row.

Source buttons identify the field, page, and region for keyboard/screen-reader
users; selection jumps to that page and centers its source while retaining
keyboard focus. All valid returned sources on the current page are outlined.
Selected outlines have a thicker dashed border, not just a different color.
Fit width, bounded zoom, resize, and user quarter-turns use the same PDF/SVG
geometry. CU's `angle` is text skew and is not applied as page rotation.

**Coordinate limitation:** CU documents top-left rendered-page inch coordinates,
but does not specify native PDF rotation/crop/UserUnit conventions. Outlines
are therefore limited to unrotated PDFs with zero-origin page boxes, UserUnit 1,
inch grounding, and matching physical page dimensions (within one PDF point).
Native rotated/cropped/scaled or mismatched pages still render, with an explicit
source-location-unavailable message rather than potentially incorrect outlines.
User rotation of supported pages is handled. No new Azure request was used to
guess native transform behavior; extending support needs a verified paired
CU/PDF fixture or explicit service contract.

PDF.js and its parser/renderer workers, CMaps, fonts, image decoders, and ICC assets
are pinned and served from this application. No CDN, scripting manager, XFA,
annotation/link layer, or arbitrary document URL loading is used. PDF rendering
disables annotations and WebAssembly; the existing Content Security Policy is
not weakened. Parser logs do not expose document content. Preview failures show
fixed messages and do not discard extracted fields.

Local preview allows at most 2 MiB/10 pages, renders one page at a time, caps the
backing canvas at 8 megapixels and intermediate canvas budget at 32 MB, and times
out load/render operations after 15 seconds. Cleanup cancels renders and destroys
owned workers, forcibly terminating them after one second if needed. Images above
8 megapixels and unsupported PDF features can be omitted; the preview explicitly
warns about this. These are resource safeguards, not a hard browser memory/security
sandbox: compressed images/vector complexity and main-thread rendering fallback
can still affect responsiveness. Use a trusted original-document viewer if
anything appears missing. The visual canvas has no selectable PDF text; the
accessible extracted-field table remains available.

Grounding references:
[preview REST result example](https://learn.microsoft.com/en-us/rest/api/contentunderstanding/content-analyzers/get-result?view=rest-contentunderstanding-2026-06-01-preview),
[source formats, units, and pages](https://learn.microsoft.com/en-us/azure/ai-services/content-understanding/document/elements#source).
The configured analyzer/API preview limitation above remains unchanged.

### Browser verification without Azure

```sh
npx playwright install chromium
npm run build
npm run test:browser
```

Browser tests serve the production build and existing security headers with Azure
disabled, intercept analysis responses locally, and generate only fictional
three-page PDFs. They cover real canvas rendering, source mapping, multipage
selection, zoom/rotation, desktop/mobile layout, keyboard focus, worker cleanup,
and the table-only Process step. Set `REVIEW_ARTIFACTS` to an absolute directory
to save desktop, mobile, page-two, rotated/zoomed, and Process screenshots.
These mocks do not verify a live analyzer's grounding quality or undocumented
native-PDF transform semantics. Never upload real/private PDFs for these tests.

## App Service deployment

Deployment must use the existing `rg-welladvisor-mx01` group in Central US,
subscription `bb4b2781-6739-4fa1-994e-4ad6ce55c59c`, with a separately approved
Linux **S1** plan and system-assigned identity. Infrastructure is generated only
after the scaffold gate; provisioning and code deployment need a separate gate.
Do not modify existing Container Apps, Function Apps, or shared networking.

Use `NODE|24-lts`, `PORT` provided by App Service, and `npm start` (one process).
Deploy this directory as the deployment root, including `package-lock.json`,
`dist/`, `server/`, and production dependencies. No root repository wrapper or
changes to the separate advisor app are required.

Set `PUBLIC_ORIGIN` to the canonical App Service HTTPS origin,
`AZURE_AUTH_MODE=managed-identity`, and enable analysis only after RBAC and health
verification. Never set `AZURE_CLIENT_ID`, a client secret, or service keys.
Assign the built-in **Cognitive Services Content Understanding Reader**
(`379c52cb-64de-498c-8b5b-c6170d6c49d4`) at the **specific Foundry resource** scope;
its live definition includes analyzer read, binary analyze, and result read.
Do not assign subscription/RG Contributor, Foundry-wide management privileges,
or permissions on the separate Document Intelligence resource.

`GET /api/health` is 200 only after a real authenticated analyzer-read succeeds,
refreshed every minute. It reports `authentication: "system-assigned"` in Azure
and `analyzerAccess: "verified"`; it performs no billable analysis. A full upload
is a separate integration check, not implied by health.

To generate a safe fictional fixture without using a real report:

```sh
node scripts/make-synthetic-pdf.mjs /tmp/drill-extraction-synthetic.pdf
```

HTTPS-only public ingress is intentional. Private endpoints/VNet integration
require separate network planning/approval; do not alter the shared Foundry
resource's network settings. Stopping the web app does not stop App Service
plan charges. See the approved deployment evidence for exact resource names,
costs, verification outcomes, and resource-specific cleanup commands.

References: [binary REST API](https://learn.microsoft.com/en-us/rest/api/contentunderstanding/content-analyzers/analyze-binary?view=rest-contentunderstanding-2026-06-01-preview),
[data handling](https://learn.microsoft.com/en-us/azure/foundry/responsible-ai/content-understanding/data-privacy),
[pricing](https://learn.microsoft.com/en-us/azure/ai-services/content-understanding/pricing-explainer).

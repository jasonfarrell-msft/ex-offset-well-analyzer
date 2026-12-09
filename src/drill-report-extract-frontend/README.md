# Drill report extraction

Independent React application with a same-origin Express backend, for anonymous
PDF extraction and human review. All application code lives here. The existing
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
identity. There is no key, secret, browser-token, or credential-chain fallback.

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
The billable POST is never retried. Polling is bounded by 100 attempts/five minutes,
30-second network timeouts, and 2 MiB response limits. Uncertain upstream status
pauses uploads until an operator investigates and restarts the process.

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

The app does not persist documents or extracted results, does not use browser
storage, and sends `Cache-Control: no-store` for API responses. Server-side results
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

The UI has three steps. Upload/analyze in Step 1; success automatically replaces
the upload screen with **Review results** in Step 2 and moves focus to its heading
at the top of the page. Object/array groups expand and collapse with native
keyboard-accessible buttons; nested children are indented and retain their own
confidence. **Looks good** advances to Step 3, which contains the green, disabled
**Process** placeholder. Back to review keeps the current result; choosing another
report clears it from the UI.

Uploads and extraction show an indeterminate, reduced-motion-aware busy indicator
with real phase messaging, not estimated percentages. Duplicate submissions are
blocked while work is in flight. Saving, Fabric integration, and other persistence
remain **not implemented**.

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

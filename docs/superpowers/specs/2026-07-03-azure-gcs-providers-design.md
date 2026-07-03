# Azure Blob + GCS Storage Providers — Design

**Date:** 2026-07-03 · **Status:** approved (approach B)
**Context:** The audit log viewer currently reads only AWS S3, behind the
`LogStorageProvider` seam (`functions/lib/storage/types.ts`). Contentful can
deliver audit logs to Azure Blob Storage and Google Cloud Storage; customers
need those destinations supported. No live Azure/GCS test credentials exist
yet — providers ship code-complete, unit-tested against published signing
test vectors, and are explicitly documented as unverified against live
storage until credentials are available.

## Decision: hand-rolled REST + WebCrypto (approach B)

No provider SDKs. Each provider implements the seam's two operations — list
objects by prefix, mint a time-limited GET URL — as plain `fetch` calls plus
WebCrypto signing. Rationale: the Functions runtime has repeatedly broken SDK
assumptions (AWS needed a fetch handler + DOMParser/Node polyfills, found
only via live debugging); Google's SDK is Node-only; with no live testing
available, correctness must be provable offline, and the documented signing
algorithms (Azure service-SAS HMAC-SHA256, GCS V4 RSA-SHA256) come with
worked examples usable as unit-test vectors. Trade-off accepted: we own
~200 lines of signing code per provider; these wire formats have been stable
for a decade.

## Architecture

```
functions/lib/storage/
  types.ts        (unchanged seam: LogStorageProvider, LogFileRef, ListResult)
  s3.ts           (unchanged)
  azure.ts        NEW — AzureLogStorage
  gcs.ts          NEW — GcsLogStorage
  factory.ts      NEW — createStorage(cfg): LogStorageProvider  (switch on cfg.provider)
functions/auditLogBroker.ts   readConfig() gains provider discrimination; calls factory
```

The wire contract (`{ ok, files: [{key,url,size,coveredDate}], truncated }`)
is identical for all providers → **zero frontend data-flow changes**. The
existing filename parsing (`coveredDateFromKey`), MAX_FILES=120 cap,
newest-first sort, and 900-second URL TTL apply uniformly (helpers shared,
not duplicated).

## Installation parameters

New `provider` param (Symbol: `s3` | `azure` | `gcs`), **absent/empty means
`s3`** so existing installs keep working unmodified.

| provider | params (● = Secret) |
|---|---|
| s3 (existing) | bucketName, region, prefix?, roleArn?, externalId?, ●awsAccessKeyId, ●awsSecretAccessKey |
| azure | azureAccountName, azureContainerName, prefix?, ●azureAccountKey |
| gcs | gcsBucketName, prefix?, ●gcsServiceAccountKey (full JSON key file pasted verbatim) |

`readConfig` validates the required params **for the selected provider only**
and reports missing ones by name (existing error style).

## Provider implementations

**AzureLogStorage** (`azure.ts`):
- List: `GET https://{account}.blob.core.windows.net/{container}?restype=container&comp=list&prefix={prefix}contentful-audit-&marker=...` with SharedKey authorization header (HMAC-SHA256 canonical string, WebCrypto). XML response parsed with `@xmldom/xmldom` (already bundled); paginate via `NextMarker`.
- URLs: service SAS per blob — string-to-sign per Azure's documented format (sv=2022-11-02 or later, sp=r, 15-min expiry), HMAC-SHA256 of the account key, returned as `https://{account}.blob.core.windows.net/{container}/{blob}?{sas}`.

**GcsLogStorage** (`gcs.ts`):
- Auth: OAuth2 access token via service-account JWT grant — RS256-sign a JWT with WebCrypto (`importKey('pkcs8', …, 'RSASSA-PKCS1-v1_5')`), exchange at `https://oauth2.googleapis.com/token`. Token cached for the handler invocation.
- List: `GET https://storage.googleapis.com/storage/v1/b/{bucket}/o?prefix=...&pageToken=...` (JSON), paginate via `nextPageToken`.
- URLs: V4 signed URLs — canonical request + string-to-sign per Google's spec, RSA-SHA256 with the service-account key, 15-min expiry.

Both keep the S3 provider's DI pattern (injectable fetch/signer for unit
tests) and error style (throw; the handler's catch converts to
`{ ok:false, error }`, message-only).

## Manifest

`allowNetworks` gains: `*.blob.core.windows.net`, `storage.googleapis.com`,
`oauth2.googleapis.com` (wildcard form already proven to pass validation and
work at runtime for AWS).

## Config screen

- Provider `Select` at the top (Amazon S3 / Azure Blob Storage / Google
  Cloud Storage) driving which credential fields render; saved values load
  into the matching provider's fields.
- `buildParametersOnSave`/`missingRequiredParameters` become
  provider-aware (same secret-preservation semantics: typed value wins,
  saved redacted value re-sent, missing reported by name for the selected
  provider only).
- Setup accordions per provider: Azure — account-key location + Blob CORS
  (GET/HEAD from `https://app.contentful.com` and `https://*.ctfcloud.net`);
  GCS — service-account creation (Storage Object Viewer), key JSON, bucket
  CORS JSON. S3 content unchanged.

## Testing

- Unit tests per provider with injected fakes: list pagination, prefix
  handling, covered-date filtering, MAX_FILES/truncation (mirroring s3.test).
- **Signing test vectors:** Azure SAS string-to-sign and GCS V4 canonical
  request/string-to-sign asserted against the worked examples in the
  providers' public docs (fixed keys, fixed timestamps injected — no
  `Date.now()` inside signing functions; clock passed in).
- Handler tests extended: provider selection, per-provider missing-param
  messages, unknown provider → clean error.
- `npm run invoke` remains the live verification command once credentials
  exist; console-warning diagnostics included as in the S3 path.

## Documentation

README: provider matrix, Azure + GCS setup walkthroughs (portal/console
click-paths, CORS JSON per provider), and a prominent **"Azure and GCS are
implemented to spec and unit-tested but not yet verified against live
storage"** note to be removed after first successful verification.

## Out of scope

- Live verification (blocked on credentials; one `npm run invoke` when ready).
- Cross-provider aggregation (one provider per installation).
- Any frontend changes beyond the config screen.

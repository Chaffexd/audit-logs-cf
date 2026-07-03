# Audit Log Viewer — Contentful App

View and filter your organisation's Contentful audit logs (delivered to your own
AWS S3 bucket) from a page inside the Contentful web app.

**Security model:** the browser never sees AWS credentials. A Contentful-hosted
App Action Function holds them (secure installation parameters), optionally
assumes a read-only IAM role via STS, lists matching log files, and returns
short-lived (15 min) pre-signed GET URLs. The browser fetches and parses the
log files itself and renders the table and charts.

```
┌─────────────────────┐   app action call    ┌──────────────────────────┐
│ Page location (React│ ───────────────────► │ Function "auditLogBroker"│
│ + Forma 36, iframe) │ ◄─────────────────── │ (Contentful-hosted)      │
│ no secrets          │   presigned URLs     │ Secret params → STS → S3 │
└─────────┬───────────┘                      └────────────┬─────────────┘
          │  GET (presigned, CORS)                        │ ListObjectsV2
          ▼                                               ▼
   ┌──────────────────────── your S3 bucket ────────────────────────┐
   │ contentful-audit-<orgId>-<YYYYMMDDTHHMMSSsssZ>.json (daily)    │
   └────────────────────────────────────────────────────────────────┘
```

### Access model — read before installing

Installing this app in a space exposes the **entire organization's** audit
logs (all spaces, all users' actions) to **every user** who can access that
space's Apps/page locations. The Function performs no per-user authorization
of its own — any member of a space where the app is installed can invoke the
action and read the whole org's audit logs. **Install it only into a
restricted, admin-only space.**

## AWS SDK compatibility in the Contentful Functions runtime

The Step-1 gate test passed on 2026-07-02 (full record: `docs/superpowers/plans/gate-result.md` in the repo root). `@aws-sdk/client-s3`, `@aws-sdk/client-sts` and `@aws-sdk/s3-request-presigner` (v3.1078) all run inside the Contentful Functions runtime, with two required adjustments:

1. Every AWS client must be constructed with `requestHandler: new FetchHttpHandler()` (`@smithy/fetch-http-handler`) — the runtime has no `node:http`/`node:https`.
2. The runtime lacks the DOM globals the SDK's browser build uses to deserialize S3's XML responses. `DOMParser` and `Node` are polyfilled from `@xmldom/xmldom` at module load (see `functions/lib/storage/s3.ts`); without this the SDK fails with `ReferenceError: DOMParser is not defined`.

The manifest's `allowNetworks: ["*.amazonaws.com"]` wildcard was accepted at build, upload and runtime. One platform quirk to know: **activating a new bundle wipes the app installation's parameters** — after every app update, re-save the configuration screen (or in development run `npm run install-app`, which re-installs the app with parameters from `.env`).

## Prerequisites

- Contentful org on a plan with **Functions** (Premium) and **Audit Logs** enabled,
  with audit-log delivery to S3 already configured
  (https://www.contentful.com/developers/docs/tutorials/general/audit-logs/).
- Node 20+, a CMA token with org admin rights.
- AWS access to create one IAM user (and ideally one IAM role).

## AWS IAM setup (customer side)

1. **Read-only role** `contentful-audit-log-reader` with policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": "s3:ListBucket", "Resource": "arn:aws:s3:::<bucket>" },
    { "Effect": "Allow", "Action": "s3:GetObject", "Resource": "arn:aws:s3:::<bucket>/*contentful-audit-*" }
  ]
}
```

2. **IAM user** for the app with the *only* permission of assuming that role:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": "sts:AssumeRole", "Resource": "arn:aws:iam::<account>:role/contentful-audit-log-reader" }
  ]
}
```

   Role trust policy (use any random string as ExternalId and enter it in the app config):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::<account>:user/<app-user>" },
      "Action": "sts:AssumeRole",
      "Condition": { "StringEquals": { "sts:ExternalId": "<external-id>" } }
    }
  ]
}
```

   (Simpler alternative: skip the role and attach the read-only policy directly
   to the IAM user; leave "role ARN" blank in the app config.)

3. **Bucket CORS** — required, because editors' browsers download the log files.
   Contentful serves hosted app bundles from a sandboxed per-app origin on
   `ctfcloud.net` (not `app.contentful.com`), so both origins are needed:

```json
[
  {
    "AllowedHeaders": ["*"],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedOrigins": ["https://app.contentful.com", "https://*.ctfcloud.net"],
    "ExposeHeaders": [],
    "MaxAgeSeconds": 3000
  }
]
```

4. **Optional IP allowlisting** — the Function's outbound calls always come from
   Contentful's static egress IPs: `104.28.4.4/32`, `104.28.4.5/32`,
   `104.28.4.6/32`, `104.28.4.7/32`, `2a09:bac5:fff0:95::/64`,
   `2a09:bac6:fff0:95::/64`. You may add an `aws:SourceIp` condition for these
   on `s3:ListBucket` / `sts:AssumeRole`. **Do not** put an IP condition on
   `s3:GetObject`: pre-signed downloads come from your editors' browser IPs.

## Create the app definition & deploy

```bash
npm install
npm run create-app-definition   # name: Audit Log Viewer; locations: Page + App configuration screen
# put CONTENTFUL_ACCESS_TOKEN / CONTENTFUL_ORG_ID / CONTENTFUL_APP_DEF_ID
# / CONTENTFUL_SPACE_ID in .env
# for `npm run install-app` (dev), also add AWS_BUCKET_NAME / AWS_REGION /
# AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY (+ optional AWS_ROLE_ARN,
# AWS_EXTERNAL_ID, AWS_PREFIX) — these mirror the installation parameters
# you would otherwise enter on the app configuration screen
npm run build && npm run upload # bundles frontend + function, activates
npm run configure-app           # installation parameters + app action
```

## Install & configure

Install the app into a space (Apps → Custom apps). On the configuration screen
enter: bucket name, region, optional key prefix, AWS access key id + secret
(stored as **Secret** parameters), optional role ARN + external ID. The screen
also shows the IAM policy, CORS rule and egress IPs to copy.

Saving the configuration without retyping the secrets **preserves the stored values**: verified against the platform — re-sending the redacted placeholders on save leaves the original secrets intact and the Function continues to authenticate.

## Installation parameters

| id | type | required | purpose |
|---|---|---|---|
| `bucketName` | Symbol | yes | audit-log bucket |
| `region` | Symbol | yes | bucket region, e.g. `eu-west-1` |
| `prefix` | Symbol | no | key prefix if files live under a folder (end with `/`) |
| `roleArn` | Symbol | no | read-only role the function assumes |
| `externalId` | Symbol | no | STS external id for the trust policy |
| `awsAccessKeyId` | **Secret** | yes | never readable by the browser |
| `awsSecretAccessKey` | **Secret** | yes | never readable by the browser |

## Local development

```bash
npm run dev          # frontend on http://localhost:3000 (set as app URL for dev)
npx vitest run       # unit tests (function + parser + UI)
npm run invoke -- 2026-06-01 2026-06-30   # smoke-invoke the deployed action
npm run install-app   # re-install app + parameters from .env (needed after every upload)
```

The Function cannot run locally (no emulator) — the dev loop is: edit →
`npm run build && npm run upload` → `npm run invoke`.

## Design notes & limits

- One app action `listAuditLogFiles(startDate, endDate)` returns at most 120
  presigned URLs (`truncated: true` beyond that — narrow the range).
- Audit files are flat daily objects named
  `contentful-audit-<orgId>-<datetime>.json`; each covers the **previous** day.
  Date filtering parses the filename; there is no key partitioning.
- The parser tolerates gzip/plain and JSON-array/single-object/NDJSON layouts,
  since Contentful documents only ".json".
- Aggregation happens client-side from the already-downloaded events, keeping
  the Function inside its CPU/time limits and the 32 MB response cap.
- Storage access is behind `functions/lib/storage/` (`LogStorageProvider`) so a
  second provider (Azure/GCS) can be added without touching the handler or UI.

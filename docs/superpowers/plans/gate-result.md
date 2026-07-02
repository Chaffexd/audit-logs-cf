# Step 1 SDK-Compatibility Gate — Result

**Date:** 2026-07-02
**Verdict: PASS** (with two required polyfill globals)

## Setup

- App definition "Audit Logs Visualiser" (TAM Global Org), function `auditLogBroker` deployed via `contentful-app-scripts upload`.
- Test bucket `shaneon-logs-tam` (`us-east-1`) containing real Contentful audit-log deliveries.
- Auth path exercised: direct IAM user access key from Secret installation parameters (`usedRole: false` — no role ARN configured on the test account; the STS code path compiles and loads but was not exercised end-to-end).

## What ran cleanly in the Contentful Functions runtime

- `@aws-sdk/client-s3`, `@aws-sdk/client-sts`, `@aws-sdk/s3-request-presigner` (v3.1078) module load and client construction — with `requestHandler: new FetchHttpHandler()` (`@smithy/fetch-http-handler`), which is REQUIRED: the runtime has no `node:http/https`.
- Reading Secret installation parameters via `context.appInstallationParameters`.
- SigV4 signing (WebCrypto), outbound HTTPS to S3, `ListObjectsV2`, and `getSignedUrl` presigning.
- `allowNetworks: ["*.amazonaws.com"]` wildcard: accepted by `build-functions --ci`, accepted at upload, and worked at runtime.

## Required adjustment: DOM globals polyfill

The SDK's browser build deserializes S3's XML responses with DOM APIs the
runtime lacks. Two successive `ReferenceError`s were observed and fixed by
polyfilling from `@xmldom/xmldom`:

1. `ReferenceError: DOMParser is not defined` (stage: list)
2. `ReferenceError: Node is not defined` (stage: list, after DOMParser was polyfilled)

Fix (top of the function entry file, before any SDK call):

```typescript
import { DOMParser, Node as XmlNode } from '@xmldom/xmldom';
const g = globalThis as { DOMParser?: unknown; Node?: unknown };
g.DOMParser ??= DOMParser;
g.Node ??= XmlNode;
```

## Final gate invocation

```json
{
  "ok": true,
  "usedRole": false,
  "key": "contentful-audit-5VDDxNiRZqKD9HgjcND221-20250311T040259184Z.json",
  "url": "https://s3.us-east-1.amazonaws.com/shaneon-logs-tam/contentful-audit-...json?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=300&...<signature redacted>"
}
```

`curl` of the presigned URL: HTTP 200, 157,460 bytes.

## Real audit-log file format (empirical, settles the plan's open question)

- **Plain UTF-8 JSON array on a single line. NOT gzipped, NOT NDJSON.**
- Filename matches the documented `contentful-audit-{orgId}-{YYYYMMDDTHHMMSSsssZ}.json` pattern.
- Events are OCSF as documented; note this 2025 file has only top-level
  `actor.type`/`actor.id` (no nested `actor.user`), empty `enrichments` on
  login events (`POST /oauth/token`), and empty `web_resources` for
  non-entity events — the normalizer's fallbacks must (and do) cover this.

## Platform quirk discovered

**Activating a new bundle wipes the app installation's parameters** in the
test space (observed twice: invoke → `Missing installation parameters`
immediately after every `upload-ci` activation). Dev workaround: re-PUT the
app installation after each upload (`npm run install-app`, added as
`scripts/install-app.mjs`). Installers via the UI config screen are
unaffected in normal operation (they save parameters after the bundle is
already active), but README should note that re-saving configuration is
needed after an app update.

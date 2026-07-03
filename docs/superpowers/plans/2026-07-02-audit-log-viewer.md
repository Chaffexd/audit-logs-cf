# Contentful Audit Log Viewer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Contentful page-location app that lets space admins browse and visualise their org's audit logs from S3, with all AWS credential handling isolated in a Contentful-hosted App Action Function.

**Architecture:** Three tiers. (1) React front end (Forma 36) at a page location that renders filters, a paginated event table, and charts. (2) One App Action Function (`auditLogBroker`) that reads AWS config from secure installation parameters, optionally assumes an STS role, lists audit-log objects for a date range, and returns short-lived pre-signed GET URLs. (3) The customer's S3 bucket, read only by tier 2 (list) and the browser (presigned GETs). The browser downloads/parses log files itself and computes chart aggregates client-side — the Function never downloads objects.

**Tech Stack:** TypeScript, Vite + React (create-contentful-app 3.0.1 template), `@contentful/app-sdk` ^4.62, `@contentful/react-apps-toolkit`, `@contentful/f36-components` ^6.12, `@contentful/node-apps-toolkit` ^4, AWS SDK v3 (`@aws-sdk/client-s3`, `@aws-sdk/client-sts`, `@aws-sdk/s3-request-presigner`) ^3.1078 with `@smithy/fetch-http-handler`, `recharts` ^3.9, `vitest`.

## Global Constraints

Copied from the spec — every task implicitly includes these:

- **No AWS credentials in the browser, ever.** Credentials live only in `Secret` installation parameters, readable only inside the Function via `context.appInstallationParameters`. The browser receives only pre-signed URLs and JSON results. If any step would require static AWS creds client-side, STOP and flag it.
- **The Function stays thin.** It only: validates input → (optionally) STS AssumeRole → `ListObjectsV2` → presign ≤ `MAX_FILES` GET URLs → return JSON. It never calls `GetObject`, never parses log content. No retries on timeout, so no long work.
- **32 MB request/response cap** — response is a bounded list of `{key, url, size, coveredDate}` (≤120 entries ≈ a few hundred KB).
- **Restricted runtime:** Node `http`/`https`/`fs` are NOT available in Contentful Functions. All AWS SDK clients MUST be constructed with `requestHandler: new FetchHttpHandler()`. esbuild bundles functions with `platform: browser` defaults + node polyfill plugins.
- **`allowNetworks`** in the manifest must cover STS + S3 endpoints. Try `"*.amazonaws.com"` first; if upload/validation rejects wildcards, enumerate `sts.amazonaws.com`, `sts.<region>.amazonaws.com`, `s3.<region>.amazonaws.com` for supported regions (Task 2 resolves this empirically).
- **Documented egress IPs** (show on config screen + README): IPv4 `104.28.4.4/32`, `104.28.4.5/32`, `104.28.4.6/32`, `104.28.4.7/32`; IPv6 `2a09:bac5:fff0:95::/64`, `2a09:bac6:fff0:95::/64`.
- **Audit-log file reality (verified against Contentful docs, 2026-07):** flat daily files named `contentful-audit-{orgId}-{YYYYMMDDTHHMMSSsssZ}.json`, one per day, covering the *previous* day. No documented partitioned prefixes, no documented gzip/NDJSON. The client-side parser must tolerate: gzip or plain, JSON array / single object / NDJSON. Date filtering happens on the filename datetime (minus one day), not on key prefixes.
- **Naming (used across tasks — do not drift):** manifest function id `auditLogBroker`; app action name `listAuditLogFiles`; installation parameter ids `bucketName`, `region`, `prefix`, `roleArn`, `externalId`, `awsAccessKeyId` (Secret), `awsSecretAccessKey` (Secret).
- **Aggregation decision:** client-side. Files are daily and the browser already downloads them for the table; charts derive from the same in-memory events. This keeps the Function inside CPU/time limits by construction. (Spec allowed either; this is the choice — documented in README.)
- **Second storage provider is out of scope**, but all S3 access lives behind `functions/lib/storage/` (interface `LogStorageProvider`) as the seam.
- Node 20.18 / npm 10.8 on the dev machine. TDD with vitest; conventional commits; commit at the end of every task.

## Inputs required from the user (execution-time)

Deployment tasks (2, 5, 11) are blocked without these — collect them before starting Task 2:

1. `CONTENTFUL_ACCESS_TOKEN` — CMA token for an org with **Functions enabled (Premium plan)**.
2. `CONTENTFUL_ORG_ID`, plus a test `CONTENTFUL_SPACE_ID` / `CONTENTFUL_ENVIRONMENT_ID` (default `master`) where the app will be installed.
3. A test S3 bucket containing **at least one real audit-log object** (or a synthetic file following the documented naming/schema — Task 2 includes one), its **region**, and:
4. An **IAM user access key** (id + secret) that can either read the bucket directly or `sts:AssumeRole` into a read-only role; optionally the **role ARN** and **external ID**.

Put them in `audit-log-viewer/.env` (gitignored):

```bash
CONTENTFUL_ACCESS_TOKEN=...
CONTENTFUL_ORG_ID=...
CONTENTFUL_APP_DEF_ID=...   # produced by Task 2 step 6
CONTENTFUL_SPACE_ID=...
CONTENTFUL_ENVIRONMENT_ID=master
```

## File structure

Project root: `/Users/shane.chaffe/Documents/logs-visualiser/audit-log-viewer/` (all paths below relative to it).

```
contentful-app-manifest.json        # function registration (Task 2)
functions/
  auditLogBroker.ts                 # handler: spike in Task 2, real impl in Task 5
  lib/
    filenames.ts                    # filename→covered-date parsing (Task 3)
    storage/
      types.ts                      # LogStorageProvider seam + config types (Task 3)
      s3.ts                         # S3LogStorage (Task 4)
  __tests__/                        # vitest, node environment
scripts/
  configure-app.mjs                 # upsert installation params + app action (Task 2)
  invoke-action.mjs                 # CLI smoke-invoke of the app action (Task 2)
src/
  locations/Page.tsx                # main UI (Task 7)
  locations/ConfigScreen.tsx        # installer config (Task 9)
  lib/
    types.ts                        # frontend copies of wire types (Task 6)
    invokeAction.ts                 # app action invocation (Task 6)
    parseLogFile.ts                 # gzip/NDJSON/array tolerant parser (Task 6)
    events.ts                       # OCSF normalisation + aggregates (Task 6)
    useAuditLogs.ts                 # load state machine (Task 7)
  components/
    EventsTable.tsx                 # paginated table (Task 7)
    ChartsPanel.tsx                 # recharts charts (Task 8)
README.md                           # Task 10
docs/superpowers/plans/gate-result.md   # written by Task 2 (repo root docs/, not app dir)
```

---

### Task 1: Scaffold the app project

**Files:**
- Create: entire `audit-log-viewer/` tree via `create-contentful-app` (function template)
- Modify: `audit-log-viewer/package.json` (test script), `audit-log-viewer/.gitignore` (`.env`)

**Interfaces:**
- Consumes: nothing.
- Produces: a building Vite app with `src/locations/Page.tsx`, `src/locations/ConfigScreen.tsx`, `functions/` dir, `contentful-app-manifest.json`, and npm scripts `build`, `build:functions`, `upload`, `create-app-definition`.

- [ ] **Step 1: Scaffold**

```bash
cd /Users/shane.chaffe/Documents/logs-visualiser
npx create-contentful-app@latest audit-log-viewer --function appaction-call
cd audit-log-viewer
```

Accept defaults if prompted (TypeScript). Verify the layout: `ls functions/ src/locations/ contentful-app-manifest.json` — expect a generated example function (name may be `example.ts` or similar) and the standard locations.

- [ ] **Step 2: Baseline build passes**

```bash
npm run build
```

Expected: Vite build succeeds AND function bundle lands in `build/functions/` (script `build:functions` runs `contentful-app-scripts build-functions --ci`). If `build:functions` is not chained into `build`, edit `package.json` scripts to:

```json
"build": "vite build && npm run build:functions",
"build:functions": "contentful-app-scripts build-functions --ci"
```

- [ ] **Step 3: Test tooling present**

Check `package.json` for `vitest`. If missing:

```bash
npm i -D vitest @testing-library/react @testing-library/jest-dom jsdom
```

Ensure scripts contain `"test": "vitest run"`. Run `npm test` — expect it to pass (template tests) or report "no test files" without erroring.

- [ ] **Step 4: Git + hygiene**

```bash
git init 2>/dev/null; echo ".env" >> .gitignore
git add -A && git commit -m "chore: scaffold Contentful app with function template

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 2: SDK-compatibility gate (BUILD STEP 1 — hard gate)

Prove AWS SDK v3 runs inside the Contentful Functions runtime by deploying a minimal handler that assumes a role and presigns one GET URL. **If the SDK fails in-runtime, STOP the plan and report the exact error** — do not work around it silently.

**Files:**
- Create: `functions/auditLogBroker.ts` (spike version), `scripts/configure-app.mjs`, `scripts/invoke-action.mjs`, `/Users/shane.chaffe/Documents/logs-visualiser/docs/superpowers/plans/gate-result.md`
- Modify: `contentful-app-manifest.json`, `package.json` (deps + scripts)
- Delete: the generated example function file and its manifest entry

**Interfaces:**
- Consumes: user-supplied `.env` values (see plan header).
- Produces: deployed function id `auditLogBroker`; app action named `listAuditLogFiles` with `Symbol` parameters `startDate`, `endDate`; installation parameter ids per Global Constraints; `npm run configure-app` and `npm run invoke -- <start> <end>` scripts. Later tasks keep ALL of these ids/names.

- [ ] **Step 1: Install AWS deps**

```bash
npm i @aws-sdk/client-s3 @aws-sdk/client-sts @aws-sdk/s3-request-presigner @smithy/fetch-http-handler
npm i -D dotenv contentful-management
```

- [ ] **Step 2: Manifest**

Replace `contentful-app-manifest.json` content with:

```json
{
  "functions": [
    {
      "id": "auditLogBroker",
      "name": "Audit Log Broker",
      "description": "Lists audit log files in the customer S3 bucket for a date range and returns short-lived pre-signed GET URLs. Never returns credentials.",
      "path": "functions/auditLogBroker.js",
      "entryFile": "functions/auditLogBroker.ts",
      "allowNetworks": ["*.amazonaws.com"],
      "accepts": ["appaction.call"]
    }
  ]
}
```

Delete the generated example function source file. If a later step (build or upload) rejects the wildcard in `allowNetworks`, replace it with an explicit list and record that in the gate result:

```json
"allowNetworks": [
  "sts.amazonaws.com",
  "sts.us-east-1.amazonaws.com",
  "sts.eu-west-1.amazonaws.com",
  "sts.eu-central-1.amazonaws.com",
  "s3.us-east-1.amazonaws.com",
  "s3.eu-west-1.amazonaws.com",
  "s3.eu-central-1.amazonaws.com"
]
```

(Path-style S3 URLs — `forcePathStyle: true` — keep hostnames bucket-independent, so only regions need enumerating. The browser fetches presigned URLs itself; `allowNetworks` only governs the Function.)

- [ ] **Step 3: Spike handler**

Create `functions/auditLogBroker.ts`:

```typescript
import type { FunctionEventHandler } from '@contentful/node-apps-toolkit';
import type {
  AppActionRequest,
  FunctionEventContext,
  FunctionTypeEnum,
} from '@contentful/node-apps-toolkit/lib/requests/typings';
import { S3Client, GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { STSClient, AssumeRoleCommand } from '@aws-sdk/client-sts';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { FetchHttpHandler } from '@smithy/fetch-http-handler';

type SpikeParams = {
  bucketName: string;
  region: string;
  roleArn?: string;
  externalId?: string;
  awsAccessKeyId: string;
  awsSecretAccessKey: string;
};

// Temporary SDK-compatibility spike (plan Task 2). Replaced by the real
// broker in Task 5 — same function id, same app action.
export const handler: FunctionEventHandler<FunctionTypeEnum.AppActionCall> = async (
  _event: AppActionRequest<'Custom', { startDate?: string; endDate?: string }>,
  context: FunctionEventContext,
) => {
  const p = context.appInstallationParameters as SpikeParams;
  const stage = { current: 'init' };
  try {
    if (!p?.bucketName || !p?.awsAccessKeyId) {
      return { ok: false, stage: 'params', error: 'Missing installation parameters' };
    }
    let credentials: {
      accessKeyId: string;
      secretAccessKey: string;
      sessionToken?: string;
    } = { accessKeyId: p.awsAccessKeyId, secretAccessKey: p.awsSecretAccessKey };

    if (p.roleArn) {
      stage.current = 'sts';
      const sts = new STSClient({
        region: p.region,
        credentials,
        requestHandler: new FetchHttpHandler(),
      });
      const assumed = await sts.send(
        new AssumeRoleCommand({
          RoleArn: p.roleArn,
          RoleSessionName: 'contentful-audit-log-viewer-spike',
          ExternalId: p.externalId || undefined,
          DurationSeconds: 900,
        }),
      );
      if (!assumed.Credentials?.AccessKeyId || !assumed.Credentials.SecretAccessKey) {
        return { ok: false, stage: 'sts', error: 'AssumeRole returned no credentials' };
      }
      credentials = {
        accessKeyId: assumed.Credentials.AccessKeyId,
        secretAccessKey: assumed.Credentials.SecretAccessKey,
        sessionToken: assumed.Credentials.SessionToken,
      };
    }

    stage.current = 'list';
    const s3 = new S3Client({
      region: p.region,
      credentials,
      requestHandler: new FetchHttpHandler(),
      forcePathStyle: true,
    });
    const list = await s3.send(new ListObjectsV2Command({ Bucket: p.bucketName, MaxKeys: 1 }));
    const key = list.Contents?.[0]?.Key;
    if (!key) return { ok: false, stage: 'list', error: 'Bucket is empty' };

    stage.current = 'presign';
    const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: p.bucketName, Key: key }), {
      expiresIn: 300,
    });
    return { ok: true, key, url, usedRole: Boolean(p.roleArn) };
  } catch (e) {
    return {
      ok: false,
      stage: stage.current,
      error: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
    };
  }
};
```

- [ ] **Step 4: configure-app script**

Create `scripts/configure-app.mjs` (idempotent; defines installation params on the AppDefinition and upserts the app action bound to the function):

```javascript
import 'dotenv/config';
import { createClient } from 'contentful-management';

const { CONTENTFUL_ACCESS_TOKEN, CONTENTFUL_ORG_ID, CONTENTFUL_APP_DEF_ID } = process.env;
if (!CONTENTFUL_ACCESS_TOKEN || !CONTENTFUL_ORG_ID || !CONTENTFUL_APP_DEF_ID) {
  console.error('Set CONTENTFUL_ACCESS_TOKEN, CONTENTFUL_ORG_ID, CONTENTFUL_APP_DEF_ID in .env');
  process.exit(1);
}
const client = createClient({ accessToken: CONTENTFUL_ACCESS_TOKEN }, { type: 'plain' });
const ids = { organizationId: CONTENTFUL_ORG_ID, appDefinitionId: CONTENTFUL_APP_DEF_ID };

const def = await client.appDefinition.get(ids);
def.parameters = {
  installation: [
    { id: 'bucketName', name: 'S3 bucket name', type: 'Symbol' },
    { id: 'region', name: 'AWS region (e.g. eu-west-1)', type: 'Symbol' },
    { id: 'prefix', name: 'S3 key prefix (optional, must end with /)', type: 'Symbol' },
    { id: 'roleArn', name: 'IAM role ARN to assume (optional)', type: 'Symbol' },
    { id: 'externalId', name: 'STS external ID (optional)', type: 'Symbol' },
    { id: 'awsAccessKeyId', name: 'AWS access key ID', type: 'Secret' },
    { id: 'awsSecretAccessKey', name: 'AWS secret access key', type: 'Secret' },
  ],
};
await client.appDefinition.update(ids, def);
console.log('✔ installation parameters updated');

const ACTION = {
  name: 'listAuditLogFiles',
  description:
    'Lists audit log files for a date range and returns short-lived pre-signed GET URLs',
  type: 'function-invocation',
  function: { sys: { type: 'Link', linkType: 'Function', id: 'auditLogBroker' } },
  category: 'Custom',
  parameters: [
    { id: 'startDate', name: 'Start date (YYYY-MM-DD)', type: 'Symbol' },
    { id: 'endDate', name: 'End date (YYYY-MM-DD)', type: 'Symbol' },
  ],
};
const existing = await client.appAction.getMany(ids);
const found = existing.items.find((a) => a.name === ACTION.name);
if (found) {
  await client.appAction.update({ ...ids, appActionId: found.sys.id }, ACTION);
  console.log(`✔ app action updated: ${found.sys.id}`);
} else {
  const created = await client.appAction.create(ids, ACTION);
  console.log(`✔ app action created: ${created.sys.id}`);
}
```

- [ ] **Step 5: invoke script**

Create `scripts/invoke-action.mjs`:

```javascript
import 'dotenv/config';
import { createClient } from 'contentful-management';

const {
  CONTENTFUL_ACCESS_TOKEN,
  CONTENTFUL_SPACE_ID,
  CONTENTFUL_ENVIRONMENT_ID = 'master',
  CONTENTFUL_APP_DEF_ID,
} = process.env;
if (!CONTENTFUL_ACCESS_TOKEN || !CONTENTFUL_SPACE_ID || !CONTENTFUL_APP_DEF_ID) {
  console.error('Set CONTENTFUL_ACCESS_TOKEN, CONTENTFUL_SPACE_ID, CONTENTFUL_APP_DEF_ID in .env');
  process.exit(1);
}
const [startDate = '2026-01-01', endDate = '2026-12-31'] = process.argv.slice(2);
const client = createClient({ accessToken: CONTENTFUL_ACCESS_TOKEN }, { type: 'plain' });
const env = { spaceId: CONTENTFUL_SPACE_ID, environmentId: CONTENTFUL_ENVIRONMENT_ID };

const actions = await client.appAction.getManyForEnvironment(env);
const action = actions.items.find(
  (a) => a.name === 'listAuditLogFiles' && a.sys.appDefinition.sys.id === CONTENTFUL_APP_DEF_ID,
);
if (!action) {
  console.error('App action "listAuditLogFiles" not found — run npm run configure-app first');
  process.exit(1);
}
const call = await client.appActionCall.createWithResult(
  { ...env, appDefinitionId: CONTENTFUL_APP_DEF_ID, appActionId: action.sys.id, retries: 15 },
  { parameters: { startDate, endDate } },
);
if (call.sys.status !== 'succeeded') {
  console.error(JSON.stringify(call.sys, null, 2));
  process.exit(1);
}
console.log(JSON.stringify(call.sys.result, null, 2));
```

Add to `package.json` scripts:

```json
"configure-app": "node scripts/configure-app.mjs",
"invoke": "node scripts/invoke-action.mjs"
```

- [ ] **Step 6: Create app definition (interactive — needs user token)**

```bash
npm run create-app-definition
```

Answers: name `Audit Log Viewer`; locations: **Page** and **App configuration screen**; frontend URL `http://localhost:3000` (dev for now). Record the printed app definition id into `.env` as `CONTENTFUL_APP_DEF_ID`.

- [ ] **Step 7: Build + upload + configure**

```bash
npm run build
npm run upload        # prompts: org, definition id, activate bundle → yes
npm run configure-app
```

Expected: upload succeeds and activates; configure-app prints both ✔ lines. If the manifest wildcard is rejected here, apply the Step 2 fallback list and re-run.

- [ ] **Step 8: Install the app with real parameters**

In the Contentful web app: test space → Apps → Custom apps → Audit Log Viewer → Install. Fill bucket name, region, access key id/secret (+ role ARN/external ID if using role assumption). Save.
(If the test bucket has no real audit log file yet, upload the synthetic sample from Task 6 Step 1 first: `aws s3 cp contentful-audit-TESTORG-20260630T040000000Z.json s3://<bucket>/`.)

- [ ] **Step 9: THE GATE — invoke and judge**

```bash
npm run invoke -- 2026-01-01 2026-12-31
```

- `{ "ok": true, "key": "...", "url": "https://s3..." }` → **GATE PASSED.** Optionally `curl -sI "<url>"` to confirm the presigned URL returns 200/403-on-expiry semantics.
- `ok:false` with `stage` — diagnose: `params` = installation not saved; `sts`/`list` with a network/handler error (e.g. `TypeError: ... http`, blocked egress) = runtime incompatibility → **STOP THE PLAN** and report the exact JSON verbatim to the user. `allowNetworks` errors → apply Step 2 fallback, re-upload, retry once.

- [ ] **Step 10: Record the outcome**

Write `/Users/shane.chaffe/Documents/logs-visualiser/docs/superpowers/plans/gate-result.md` containing: date, PASS/FAIL, the exact invoke output JSON (redact the presigned URL signature query params), whether `allowNetworks` wildcard worked or the fallback list was needed, and any SDK adjustments. Task 10's README cites this file.

- [ ] **Step 11: Commit**

```bash
git add -A && git commit -m "feat: SDK-compatibility spike function, app action, deploy scripts

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 3: Storage seam types + filename/date utilities

**Files:**
- Create: `functions/lib/storage/types.ts`, `functions/lib/filenames.ts`
- Test: `functions/__tests__/filenames.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces (used verbatim by Tasks 4–6):
  - `LogFileRef = { key: string; url: string; size: number; coveredDate: string }`
  - `ListResult = { files: LogFileRef[]; truncated: boolean }`
  - `LogStorageProvider.listLogFiles(startDate: string, endDate: string): Promise<ListResult>`
  - `StorageConfig = { bucketName; region; prefix?; roleArn?; externalId?; awsAccessKeyId; awsSecretAccessKey }` (all strings)
  - `coveredDateFromKey(key: string): string | null`

- [ ] **Step 1: Write the failing test**

Create `functions/__tests__/filenames.test.ts`:

```typescript
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { coveredDateFromKey } from '../lib/filenames';

describe('coveredDateFromKey', () => {
  it('returns the day before the filename datetime (docs example)', () => {
    expect(
      coveredDateFromKey('contentful-audit-7BLDDu2FYCNoN4QIWys1BR-20251009T040839978Z.json'),
    ).toBe('2025-10-08');
  });

  it('handles keys under a prefix', () => {
    expect(coveredDateFromKey('audit/contentful-audit-org1-20260101T050000000Z.json')).toBe(
      '2025-12-31',
    );
  });

  it('accepts .json.gz too', () => {
    expect(coveredDateFromKey('contentful-audit-org1-20260302T041000123Z.json.gz')).toBe(
      '2026-03-01',
    );
  });

  it('rejects non-matching keys', () => {
    expect(coveredDateFromKey('somethingelse.json')).toBeNull();
    expect(coveredDateFromKey('contentful-audit-org1-notadate.json')).toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run functions/__tests__/filenames.test.ts`
Expected: FAIL — cannot resolve `../lib/filenames`.

- [ ] **Step 3: Implement**

Create `functions/lib/storage/types.ts`:

```typescript
export interface LogFileRef {
  key: string;
  url: string;
  size: number;
  /** YYYY-MM-DD day the file's events belong to (filename date minus one day) */
  coveredDate: string;
}

export interface ListResult {
  files: LogFileRef[];
  truncated: boolean;
}

/** Seam for a future second storage provider (Azure/GCS) — S3 is the only impl for now. */
export interface LogStorageProvider {
  listLogFiles(startDate: string, endDate: string): Promise<ListResult>;
}

export interface StorageConfig {
  bucketName: string;
  region: string;
  prefix?: string;
  roleArn?: string;
  externalId?: string;
  awsAccessKeyId: string;
  awsSecretAccessKey: string;
}
```

Create `functions/lib/filenames.ts`:

```typescript
const FILE_RE = /contentful-audit-[A-Za-z0-9_-]+-(\d{4})(\d{2})(\d{2})T\d{9}Z\.json(\.gz)?$/;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Audit log files are named contentful-audit-{orgId}-{YYYYMMDDTHHMMSSsssZ}.json
 * and contain the events of the day BEFORE the export datetime.
 */
export function coveredDateFromKey(key: string): string | null {
  const m = FILE_RE.exec(key);
  if (!m) return null;
  const exportedUtc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (Number.isNaN(exportedUtc)) return null;
  return new Date(exportedUtc - DAY_MS).toISOString().slice(0, 10);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run functions/__tests__/filenames.test.ts`
Expected: 4 passed.

- [ ] **Step 5: Commit**

```bash
git add functions && git commit -m "feat: storage provider seam types and audit filename parsing

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 4: S3 storage provider

**Files:**
- Create: `functions/lib/storage/s3.ts`
- Test: `functions/__tests__/s3.test.ts`

**Interfaces:**
- Consumes: `LogStorageProvider`, `StorageConfig`, `ListResult`, `LogFileRef` from `functions/lib/storage/types.ts`; `coveredDateFromKey` from `functions/lib/filenames.ts`.
- Produces (used by Task 5):
  - `class S3LogStorage implements LogStorageProvider` — `new S3LogStorage(cfg: StorageConfig, deps?: { getClient?; presign? })`
  - `createS3Client(cfg: StorageConfig): Promise<S3Client>` (STS AssumeRole when `roleArn` set; always `FetchHttpHandler` + `forcePathStyle`)
  - `MAX_FILES = 120`

- [ ] **Step 1: Write the failing test**

Create `functions/__tests__/s3.test.ts` — inject a fake client + presigner, never hit the network:

```typescript
// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { MAX_FILES, S3LogStorage } from '../lib/storage/s3';
import type { StorageConfig } from '../lib/storage/types';

const cfg: StorageConfig = {
  bucketName: 'test-bucket',
  region: 'eu-west-1',
  awsAccessKeyId: 'AKIATEST',
  awsSecretAccessKey: 'secret',
};

const key = (yyyymmdd: string) => `contentful-audit-org1-${yyyymmdd}T040000000Z.json`;

function fakeStorage(pages: Array<{ Contents: { Key: string; Size?: number }[]; NextContinuationToken?: string }>) {
  let call = 0;
  const send = vi.fn(async () => {
    const page = pages[call++];
    return { ...page, IsTruncated: Boolean(page.NextContinuationToken) };
  });
  const presign = vi.fn(async (_s3: unknown, _bucket: string, k: string) => `https://signed/${k}`);
  const storage = new S3LogStorage(cfg, {
    getClient: async () => ({ send }) as never,
    presign,
  });
  return { storage, send, presign };
}

describe('S3LogStorage.listLogFiles', () => {
  it('returns only files whose covered date is inside the range, with presigned URLs', async () => {
    const { storage } = fakeStorage([
      {
        Contents: [
          { Key: key('20260601'), Size: 10 }, // covers 2026-05-31 → out
          { Key: key('20260603'), Size: 20 }, // covers 2026-06-02 → in
          { Key: 'unrelated.txt', Size: 1 },
        ],
      },
    ]);
    const result = await storage.listLogFiles('2026-06-01', '2026-06-10');
    expect(result.files).toEqual([
      {
        key: key('20260603'),
        size: 20,
        coveredDate: '2026-06-02',
        url: `https://signed/${key('20260603')}`,
      },
    ]);
    expect(result.truncated).toBe(false);
  });

  it('paginates through continuation tokens', async () => {
    const { storage, send } = fakeStorage([
      { Contents: [{ Key: key('20260603'), Size: 1 }], NextContinuationToken: 't1' },
      { Contents: [{ Key: key('20260604'), Size: 1 }] },
    ]);
    const result = await storage.listLogFiles('2026-06-01', '2026-06-10');
    expect(send).toHaveBeenCalledTimes(2);
    expect(result.files).toHaveLength(2);
  });

  it('sorts newest first, caps at MAX_FILES and sets truncated', async () => {
    const contents = Array.from({ length: MAX_FILES + 5 }, (_, i) => ({
      Key: key(`202601${String((i % 28) + 1).padStart(2, '0')}`),
      Size: 1,
    }));
    const { storage } = fakeStorage([{ Contents: contents }]);
    const result = await storage.listLogFiles('2025-12-01', '2026-02-28');
    expect(result.files).toHaveLength(MAX_FILES);
    expect(result.truncated).toBe(true);
    expect(result.files[0].coveredDate >= result.files[1].coveredDate).toBe(true);
  });

  it('lists with the configured prefix + contentful-audit-', async () => {
    const { storage, send } = fakeStorage([{ Contents: [] }]);
    await new S3LogStorage({ ...cfg, prefix: 'audit/' }, {
      getClient: async () => ({ send }) as never,
      presign: async () => 'u',
    }).listLogFiles('2026-06-01', '2026-06-10');
    const cmdInput = send.mock.calls[0][0].input;
    expect(cmdInput.Prefix).toBe('audit/contentful-audit-');
    expect(cmdInput.Bucket).toBe('test-bucket');
    void storage;
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run functions/__tests__/s3.test.ts`
Expected: FAIL — cannot resolve `../lib/storage/s3`.

- [ ] **Step 3: Implement**

Create `functions/lib/storage/s3.ts`:

```typescript
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { FetchHttpHandler } from '@smithy/fetch-http-handler';
import { coveredDateFromKey } from '../filenames';
import type { ListResult, LogFileRef, LogStorageProvider, StorageConfig } from './types';

export const MAX_FILES = 120;
const URL_TTL_SECONDS = 900;

/**
 * Contentful Functions do not support node:http/https — every client must use
 * the fetch-based handler. forcePathStyle keeps S3 hostnames bucket-independent
 * so the manifest allowNetworks list stays static.
 */
export async function createS3Client(cfg: StorageConfig): Promise<S3Client> {
  let credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string } = {
    accessKeyId: cfg.awsAccessKeyId,
    secretAccessKey: cfg.awsSecretAccessKey,
  };
  if (cfg.roleArn) {
    const sts = new STSClient({
      region: cfg.region,
      credentials,
      requestHandler: new FetchHttpHandler(),
    });
    const assumed = await sts.send(
      new AssumeRoleCommand({
        RoleArn: cfg.roleArn,
        RoleSessionName: 'contentful-audit-log-viewer',
        ExternalId: cfg.externalId || undefined,
        DurationSeconds: 3600,
      }),
    );
    if (!assumed.Credentials?.AccessKeyId || !assumed.Credentials.SecretAccessKey) {
      throw new Error('STS AssumeRole returned no credentials');
    }
    credentials = {
      accessKeyId: assumed.Credentials.AccessKeyId,
      secretAccessKey: assumed.Credentials.SecretAccessKey,
      sessionToken: assumed.Credentials.SessionToken,
    };
  }
  return new S3Client({
    region: cfg.region,
    credentials,
    requestHandler: new FetchHttpHandler(),
    forcePathStyle: true,
  });
}

type Deps = {
  getClient?: (cfg: StorageConfig) => Promise<S3Client>;
  presign?: (s3: S3Client, bucket: string, key: string) => Promise<string>;
};

const defaultPresign = (s3: S3Client, bucket: string, key: string) =>
  getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key }), {
    expiresIn: URL_TTL_SECONDS,
  });

export class S3LogStorage implements LogStorageProvider {
  private readonly getClient: NonNullable<Deps['getClient']>;
  private readonly presign: NonNullable<Deps['presign']>;

  constructor(
    private readonly cfg: StorageConfig,
    deps: Deps = {},
  ) {
    this.getClient = deps.getClient ?? createS3Client;
    this.presign = deps.presign ?? defaultPresign;
  }

  async listLogFiles(startDate: string, endDate: string): Promise<ListResult> {
    const s3 = await this.getClient(this.cfg);
    const prefix = `${this.cfg.prefix ?? ''}contentful-audit-`;
    const matches: Array<Omit<LogFileRef, 'url'>> = [];
    let token: string | undefined;
    do {
      const page = await s3.send(
        new ListObjectsV2Command({
          Bucket: this.cfg.bucketName,
          Prefix: prefix,
          ContinuationToken: token,
        }),
      );
      for (const obj of page.Contents ?? []) {
        if (!obj.Key) continue;
        const coveredDate = coveredDateFromKey(obj.Key);
        if (coveredDate && coveredDate >= startDate && coveredDate <= endDate) {
          matches.push({ key: obj.Key, size: obj.Size ?? 0, coveredDate });
        }
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);

    matches.sort((a, b) => b.coveredDate.localeCompare(a.coveredDate));
    const truncated = matches.length > MAX_FILES;
    const selected = matches.slice(0, MAX_FILES);
    const files = await Promise.all(
      selected.map(async (m) => ({
        ...m,
        url: await this.presign(s3, this.cfg.bucketName, m.key),
      })),
    );
    return { files, truncated };
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run functions/__tests__/s3.test.ts`
Expected: 4 passed.

- [ ] **Step 5: Commit**

```bash
git add functions && git commit -m "feat: S3 log storage provider with STS assume-role and presigned URLs

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 5: Real broker handler + redeploy

Replaces the Task 2 spike body with the production handler (same function id, same app action) and proves it end-to-end against the test bucket.

**Files:**
- Modify: `functions/auditLogBroker.ts` (full replacement)
- Test: `functions/__tests__/auditLogBroker.test.ts`

**Interfaces:**
- Consumes: `S3LogStorage`, `StorageConfig`, `ListResult` (Tasks 3–4).
- Produces (the wire contract Task 6's frontend relies on):
  - Success: `{ ok: true, files: LogFileRef[], truncated: boolean }`
  - Failure: `{ ok: false, error: string }` (never throws, never leaks stack traces or credentials)
  - `makeHandler(storageFactory?)` exported for tests; default export `handler`.

- [ ] **Step 1: Write the failing test**

Create `functions/__tests__/auditLogBroker.test.ts`:

```typescript
// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { makeHandler } from '../auditLogBroker';

const goodParams = {
  bucketName: 'b',
  region: 'eu-west-1',
  awsAccessKeyId: 'AKIA',
  awsSecretAccessKey: 's',
};

const event = (body: Record<string, unknown>) =>
  ({ type: 'appaction.call', headers: {}, body }) as never;
const context = (params: Record<string, unknown>) =>
  ({ spaceId: 'sp', environmentId: 'master', appInstallationParameters: params }) as never;

describe('auditLogBroker handler', () => {
  it('returns files from storage for a valid range', async () => {
    const listLogFiles = vi.fn(async () => ({
      files: [{ key: 'k', url: 'u', size: 1, coveredDate: '2026-06-02' }],
      truncated: false,
    }));
    const handler = makeHandler(() => ({ listLogFiles }));
    const res = await handler(event({ startDate: '2026-06-01', endDate: '2026-06-10' }), context(goodParams));
    expect(res).toEqual({
      ok: true,
      files: [{ key: 'k', url: 'u', size: 1, coveredDate: '2026-06-02' }],
      truncated: false,
    });
    expect(listLogFiles).toHaveBeenCalledWith('2026-06-01', '2026-06-10');
  });

  it('rejects malformed or inverted date ranges without calling storage', async () => {
    const listLogFiles = vi.fn();
    const handler = makeHandler(() => ({ listLogFiles }));
    for (const body of [
      {},
      { startDate: 'junk', endDate: '2026-06-10' },
      { startDate: '2026-06-10', endDate: '2026-06-01' },
    ]) {
      const res = (await handler(event(body), context(goodParams))) as { ok: boolean };
      expect(res.ok).toBe(false);
    }
    expect(listLogFiles).not.toHaveBeenCalled();
  });

  it('reports missing installation parameters by name', async () => {
    const handler = makeHandler(() => ({ listLogFiles: vi.fn() }));
    const res = (await handler(
      event({ startDate: '2026-06-01', endDate: '2026-06-10' }),
      context({ bucketName: 'b' }),
    )) as { ok: boolean; error: string };
    expect(res.ok).toBe(false);
    expect(res.error).toContain('region');
  });

  it('converts storage errors into { ok:false } without a stack', async () => {
    const handler = makeHandler(() => ({
      listLogFiles: vi.fn(async () => {
        throw new Error('AccessDenied');
      }),
    }));
    const res = (await handler(
      event({ startDate: '2026-06-01', endDate: '2026-06-10' }),
      context(goodParams),
    )) as { ok: boolean; error: string };
    expect(res.ok).toBe(false);
    expect(res.error).toContain('AccessDenied');
    expect(JSON.stringify(res)).not.toContain('at ');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run functions/__tests__/auditLogBroker.test.ts`
Expected: FAIL — `makeHandler` is not exported (file still holds the spike).

- [ ] **Step 3: Replace the spike with the real handler**

Replace the full content of `functions/auditLogBroker.ts`:

```typescript
import type { FunctionEventHandler } from '@contentful/node-apps-toolkit';
import type {
  AppActionRequest,
  FunctionEventContext,
  FunctionTypeEnum,
} from '@contentful/node-apps-toolkit/lib/requests/typings';
import { S3LogStorage } from './lib/storage/s3';
import type { LogStorageProvider, StorageConfig } from './lib/storage/types';

type ActionParams = { startDate: string; endDate: string };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const REQUIRED = ['bucketName', 'region', 'awsAccessKeyId', 'awsSecretAccessKey'] as const;

function readConfig(params: Record<string, unknown>): StorageConfig | { configError: string } {
  const p = params as Partial<StorageConfig>;
  for (const key of REQUIRED) {
    if (typeof p[key] !== 'string' || p[key] === '') {
      return { configError: `App is not configured: missing installation parameter "${key}"` };
    }
  }
  return {
    bucketName: p.bucketName!,
    region: p.region!,
    prefix: p.prefix || undefined,
    roleArn: p.roleArn || undefined,
    externalId: p.externalId || undefined,
    awsAccessKeyId: p.awsAccessKeyId!,
    awsSecretAccessKey: p.awsSecretAccessKey!,
  };
}

type StorageFactory = (cfg: StorageConfig) => LogStorageProvider;

export const makeHandler =
  (
    storageFactory: StorageFactory = (cfg) => new S3LogStorage(cfg),
  ): FunctionEventHandler<FunctionTypeEnum.AppActionCall> =>
  async (event: AppActionRequest<'Custom', ActionParams>, context: FunctionEventContext) => {
    try {
      const { startDate, endDate } = (event.body ?? {}) as Partial<ActionParams>;
      if (!DATE_RE.test(startDate ?? '') || !DATE_RE.test(endDate ?? '')) {
        return { ok: false, error: 'startDate and endDate must be YYYY-MM-DD' };
      }
      if (startDate! > endDate!) {
        return { ok: false, error: 'startDate must not be after endDate' };
      }
      const cfg = readConfig(context.appInstallationParameters);
      if ('configError' in cfg) return { ok: false, error: cfg.configError };
      const { files, truncated } = await storageFactory(cfg).listLogFiles(startDate!, endDate!);
      return { ok: true, files, truncated };
    } catch (e) {
      // Message only — no stack, no config echo, so nothing sensitive reaches the browser.
      return { ok: false, error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
    }
  };

export const handler = makeHandler();
```

- [ ] **Step 4: Run all function tests**

Run: `npx vitest run functions`
Expected: filenames (4) + s3 (4) + broker (4) all pass.

- [ ] **Step 5: Redeploy and smoke-invoke against the real bucket**

```bash
npm run build && npm run upload
npm run invoke -- 2026-06-01 2026-07-01
```

Expected: `{ "ok": true, "files": [ { "key": "contentful-audit-...", "url": "https://...", "size": ..., "coveredDate": "..." } ], "truncated": false }` with only files whose covered date falls in the range. Then verify a URL works: `curl -s "<url>" | head -c 200` shows JSON.

- [ ] **Step 6: Commit**

```bash
git add functions && git commit -m "feat: production audit log broker handler

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 6: Front-end data layer (invoke, parse, normalise, aggregate)

**Files:**
- Create: `src/lib/types.ts`, `src/lib/invokeAction.ts`, `src/lib/parseLogFile.ts`, `src/lib/events.ts`, `test-fixtures/contentful-audit-TESTORG-20260630T040000000Z.json`
- Test: `src/lib/parseLogFile.test.ts`, `src/lib/events.test.ts`

**Interfaces:**
- Consumes: the Task 5 wire contract (`{ ok, files, truncated }` / `{ ok:false, error }`); app action name `listAuditLogFiles`.
- Produces (used by Tasks 7–9):
  - `LogFileRef`, `ListLogFilesResult = { files: LogFileRef[]; truncated: boolean }` (src/lib/types.ts)
  - `invokeListAction(sdk: PageAppSDK, params: { startDate; endDate }): Promise<ListLogFilesResult>` (throws Error on failure)
  - `parseLogFile(buf: ArrayBuffer): Promise<unknown[]>`
  - `AuditEvent = { time: number; timeIso: string; activity: string; actorType: string; actorId: string; actorName: string; entityType: string; entityId: string; spaceId: string; path: string; method: string; status?: number; raw: Record<string, unknown> }`
  - `normalizeEvent(raw: unknown): AuditEvent | null`
  - `eventsPerDay(events: AuditEvent[]): { date: string; count: number }[]` (ascending by date)
  - `topBy(events: AuditEvent[], key: (e: AuditEvent) => string, n?: number): { name: string; count: number }[]` (descending by count)

- [ ] **Step 1: Synthetic fixture (also used to seed empty test buckets in Task 2)**

Create `test-fixtures/contentful-audit-TESTORG-20260630T040000000Z.json` — NDJSON, two OCSF events matching the documented schema:

```json
{"activity_name":"Update","activity_id":3,"category_uid":"6","class_uid":"6001","type_uid":"600103","time":"2026-06-29 10:15:42.123","actor":{"type":"User","id":"user1","user":{"email_addr":"jane.smith@company.com","full_name":"Jane Smith","type":"User","type_id":1,"uid":"user1"}},"enrichments":[{"name":"http_request.url.path","type":"Space","value":"/spaces/sp1/environments/master/entries/e1/published","data":{"id":"sp1"}}],"severity_id":0,"http_request":{"http_method":"PUT","referrer":"https://app.contentful.com/","url":{"path":"/spaces/sp1/environments/master/entries/e1/published"}},"http_response":{"code":200},"web_resources":[{"type":"Entry","uid":"e1"}],"metadata":{"version":"1.3.0","uid":"req-1"}}
{"activity_name":"Delete","activity_id":4,"category_uid":"6","class_uid":"6001","type_uid":"600104","time":"2026-06-29 11:02:03.456","actor":{"type":"App","id":"app1","user":{"type":"App","type_id":99,"uid":"app1"}},"enrichments":[{"name":"http_request.url.path","type":"Space","value":"/spaces/sp1/environments/master/assets/a1","data":{"id":"sp1"}}],"severity_id":0,"http_request":{"http_method":"DELETE","referrer":"https://app.contentful.com/","url":{"path":"/spaces/sp1/environments/master/assets/a1"}},"http_response":{"code":204},"web_resources":[{"type":"Asset","uid":"a1"}],"metadata":{"version":"1.3.0","uid":"req-2"}}
```

- [ ] **Step 2: Write the failing parser test**

Create `src/lib/parseLogFile.test.ts`:

```typescript
// @vitest-environment node
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { parseLogFile } from './parseLogFile';

const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
const gz = (s: string) => {
  const b = gzipSync(Buffer.from(s));
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
};

describe('parseLogFile', () => {
  it('parses a JSON array', async () => {
    expect(await parseLogFile(enc('[{"a":1},{"a":2}]'))).toEqual([{ a: 1 }, { a: 2 }]);
  });

  it('wraps a single JSON object in an array', async () => {
    expect(await parseLogFile(enc('{"a":1}'))).toEqual([{ a: 1 }]);
  });

  it('parses NDJSON, skipping blank and malformed lines', async () => {
    expect(await parseLogFile(enc('{"a":1}\n\nnot-json\n{"a":2}\n'))).toEqual([
      { a: 1 },
      { a: 2 },
    ]);
  });

  it('transparently gunzips (magic-byte detection)', async () => {
    expect(await parseLogFile(gz('{"a":1}\n{"a":2}'))).toEqual([{ a: 1 }, { a: 2 }]);
  });

  it('returns [] for an empty file', async () => {
    expect(await parseLogFile(enc(''))).toEqual([]);
  });
});
```

- [ ] **Step 3: Run to verify failure**

Run: `npx vitest run src/lib/parseLogFile.test.ts`
Expected: FAIL — cannot resolve `./parseLogFile`. (Node 20 provides `DecompressionStream`, `Blob`, `Response` globally, so the node vitest environment can execute the browser code path.)

- [ ] **Step 4: Implement the parser**

Create `src/lib/parseLogFile.ts`:

```typescript
/**
 * Contentful documents audit files only as ".json" — compression and internal
 * layout (array vs NDJSON) are undocumented, so tolerate all of:
 * gzip or plain; JSON array; single JSON object; newline-delimited JSON.
 */
export async function parseLogFile(buf: ArrayBuffer): Promise<unknown[]> {
  const bytes = new Uint8Array(buf);
  let text: string;
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
    text = await new Response(stream).text();
  } else {
    text = new TextDecoder().decode(buf);
  }
  const trimmed = text.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return trimmed.split('\n').flatMap((line) => {
      const l = line.trim();
      if (!l) return [];
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
  }
}
```

Run: `npx vitest run src/lib/parseLogFile.test.ts` — expect 5 passed.

- [ ] **Step 5: Write the failing events test**

Create `src/lib/events.test.ts` (reads the fixture from Step 1):

```typescript
// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { eventsPerDay, normalizeEvent, topBy, type AuditEvent } from './events';

const fixture = readFileSync(
  join(__dirname, '../../test-fixtures/contentful-audit-TESTORG-20260630T040000000Z.json'),
  'utf8',
)
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l));

describe('normalizeEvent', () => {
  it('maps a documented OCSF user event', () => {
    const ev = normalizeEvent(fixture[0])!;
    expect(ev.activity).toBe('Update');
    expect(ev.actorName).toBe('Jane Smith');
    expect(ev.actorType).toBe('User');
    expect(ev.entityType).toBe('Entry');
    expect(ev.entityId).toBe('e1');
    expect(ev.spaceId).toBe('sp1');
    expect(ev.method).toBe('PUT');
    expect(ev.status).toBe(200);
    expect(ev.timeIso).toBe('2026-06-29T10:15:42.123Z'); // "time" treated as UTC
  });

  it('falls back to uid for app actors without name/email', () => {
    const ev = normalizeEvent(fixture[1])!;
    expect(ev.actorType).toBe('App');
    expect(ev.actorName).toBe('app1');
  });

  it('accepts ISO timestamps too and rejects garbage', () => {
    expect(normalizeEvent({ time: '2026-06-29T10:15:42.123Z' })).not.toBeNull();
    expect(normalizeEvent({ time: 'never' })).toBeNull();
    expect(normalizeEvent('nope')).toBeNull();
    expect(normalizeEvent(null)).toBeNull();
  });
});

describe('aggregations', () => {
  const events = fixture.map((f) => normalizeEvent(f)!) as AuditEvent[];

  it('eventsPerDay counts by UTC day ascending', () => {
    expect(eventsPerDay(events)).toEqual([{ date: '2026-06-29', count: 2 }]);
  });

  it('topBy ranks by count descending', () => {
    expect(topBy(events, (e) => e.activity, 1)).toEqual([
      expect.objectContaining({ count: 1 }),
    ]);
    expect(topBy(events, (e) => e.actorName)).toHaveLength(2);
  });
});
```

- [ ] **Step 6: Run to verify failure**

Run: `npx vitest run src/lib/events.test.ts`
Expected: FAIL — cannot resolve `./events`.

- [ ] **Step 7: Implement events module**

Create `src/lib/events.ts`:

```typescript
export interface AuditEvent {
  time: number;
  timeIso: string;
  activity: string;
  actorType: string;
  actorId: string;
  actorName: string;
  entityType: string;
  entityId: string;
  spaceId: string;
  path: string;
  method: string;
  status?: number;
  raw: Record<string, unknown>;
}

/**
 * Normalise one OCSF Web Resource Activity event (schema 1.3.0).
 * Prefers the nested actor.user fields; falls back to the deprecated
 * top-level actor.type/actor.id. Docs give "time" as
 * "yyyy-MM-dd hh:mm:ss.SSS" with no zone — treated as UTC.
 */
export function normalizeEvent(input: unknown): AuditEvent | null {
  if (!input || typeof input !== 'object') return null;
  const raw = input as Record<string, any>;
  const t = typeof raw.time === 'string' ? raw.time : '';
  let ms = Date.parse(t.includes('T') ? t : `${t.replace(' ', 'T')}Z`);
  if (Number.isNaN(ms)) ms = Date.parse(t);
  if (Number.isNaN(ms)) return null;

  const user = raw.actor?.user;
  const spaceEnrichment = Array.isArray(raw.enrichments)
    ? raw.enrichments.find((e: any) => e?.type === 'Space')
    : undefined;
  const resource = Array.isArray(raw.web_resources) ? raw.web_resources[0] : undefined;
  const actorId = user?.uid ?? raw.actor?.id ?? '';

  return {
    time: ms,
    timeIso: new Date(ms).toISOString(),
    activity: typeof raw.activity_name === 'string' ? raw.activity_name : 'Unknown',
    actorType: user?.type ?? raw.actor?.type ?? 'Unknown',
    actorId,
    actorName: user?.full_name || user?.email_addr || actorId || 'Unknown',
    entityType: resource?.type ?? 'Unknown',
    entityId: resource?.uid ?? '',
    spaceId: spaceEnrichment?.data?.id ?? '',
    path: raw.http_request?.url?.path ?? '',
    method: raw.http_request?.http_method ?? '',
    status: typeof raw.http_response?.code === 'number' ? raw.http_response.code : undefined,
    raw,
  };
}

export function eventsPerDay(events: AuditEvent[]): { date: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const e of events) {
    const d = e.timeIso.slice(0, 10);
    counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([date, count]) => ({ date, count }))
    .sort((a, b) => (a.date < b.date ? -1 : 1));
}

export function topBy(
  events: AuditEvent[],
  key: (e: AuditEvent) => string,
  n = 10,
): { name: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const e of events) {
    const k = key(e) || 'Unknown';
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, n);
}
```

Run: `npx vitest run src/lib/events.test.ts` — expect all passed.

- [ ] **Step 8: Wire types + action invocation (no unit test — thin SDK adapter, exercised in Task 11)**

Create `src/lib/types.ts`:

```typescript
// Wire types for the listAuditLogFiles app action.
// Keep in sync with functions/lib/storage/types.ts (separate build roots — deliberate copy).
export interface LogFileRef {
  key: string;
  url: string;
  size: number;
  coveredDate: string;
}

export interface ListLogFilesResult {
  files: LogFileRef[];
  truncated: boolean;
}
```

Create `src/lib/invokeAction.ts`:

```typescript
import type { PageAppSDK } from '@contentful/app-sdk';
import type { ListLogFilesResult } from './types';

const ACTION_NAME = 'listAuditLogFiles';

type WireResult =
  | ({ ok: true } & ListLogFilesResult)
  | { ok: false; error: string };

export async function invokeListAction(
  sdk: PageAppSDK,
  params: { startDate: string; endDate: string },
): Promise<ListLogFilesResult> {
  const { items } = await sdk.cma.appAction.getManyForEnvironment({
    spaceId: sdk.ids.space,
    environmentId: sdk.ids.environment,
  });
  const action = items.find(
    (a) => a.name === ACTION_NAME && a.sys.appDefinition?.sys.id === sdk.ids.app,
  );
  if (!action) {
    throw new Error(`App action "${ACTION_NAME}" not found — run npm run configure-app`);
  }
  const call = await sdk.cma.appActionCall.createWithResult(
    {
      appDefinitionId: sdk.ids.app!,
      appActionId: action.sys.id,
      retries: 15,
    },
    { parameters: params },
  );
  if (call.sys.status !== 'succeeded') {
    throw new Error(call.sys.error?.message ?? 'App action call failed');
  }
  const result = call.sys.result as WireResult;
  if (!result.ok) throw new Error(result.error);
  return { files: result.files, truncated: result.truncated };
}
```

(If the installed `@contentful/app-sdk` CMA adapter lacks `createWithResult`, use `createWithResponse` with the same first argument and `JSON.parse(response.body)` — check `node_modules/contentful-management` typings before deviating.)

- [ ] **Step 9: Full test suite + commit**

```bash
npx vitest run
git add src test-fixtures && git commit -m "feat: frontend data layer — action invocation, tolerant log parser, OCSF normalisation

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 7: Page location — filters + events table

**Files:**
- Create: `src/lib/useAuditLogs.ts`, `src/components/EventsTable.tsx`
- Modify: `src/locations/Page.tsx` (full replacement of template content)
- Test: `src/components/EventsTable.test.tsx`

**Interfaces:**
- Consumes: `invokeListAction`, `parseLogFile`, `normalizeEvent`, `AuditEvent`, `LogFileRef` (Task 6).
- Produces: `useAuditLogs(sdk): { state: LoadState; load(startDate, endDate): Promise<void> }` with `LoadState` statuses `idle | loading | ready | error`; `<EventsTable events={AuditEvent[]} />`. Task 8's `<ChartsPanel events={AuditEvent[]} />` slots into the layout marked below.

- [ ] **Step 1: Write the failing table test**

Create `src/components/EventsTable.test.tsx`:

```tsx
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { AuditEvent } from '../lib/events';
import { EventsTable } from './EventsTable';

const ev = (over: Partial<AuditEvent>): AuditEvent => ({
  time: Date.parse('2026-06-29T10:15:42.123Z'),
  timeIso: '2026-06-29T10:15:42.123Z',
  activity: 'Update',
  actorType: 'User',
  actorId: 'u1',
  actorName: 'Jane Smith',
  entityType: 'Entry',
  entityId: 'e1',
  spaceId: 'sp1',
  path: '/spaces/sp1/entries/e1',
  method: 'PUT',
  status: 200,
  raw: {},
  ...over,
});

describe('EventsTable', () => {
  it('renders one row per event with actor and action', () => {
    render(<EventsTable events={[ev({}), ev({ actorName: 'app1', activity: 'Delete' })]} />);
    expect(screen.getByText('Jane Smith')).toBeInTheDocument();
    expect(screen.getByText('Delete')).toBeInTheDocument();
  });

  it('paginates past 25 rows', () => {
    const events = Array.from({ length: 30 }, (_, i) => ev({ entityId: `e${i}` }));
    render(<EventsTable events={events} />);
    expect(screen.getAllByRole('row')).toHaveLength(26); // header + 25
  });
});
```

If the template has no jsdom test environment for `.tsx`, add to `vite.config.mts` test block: `environment: 'jsdom'` (node-env test files already pin themselves via the docblock) and a setup file importing `@testing-library/jest-dom/vitest`.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/components/EventsTable.test.tsx`
Expected: FAIL — cannot resolve `./EventsTable`.

- [ ] **Step 3: Implement EventsTable**

Create `src/components/EventsTable.tsx`:

```tsx
import { useState } from 'react';
import { Badge, Pagination, Table, Text } from '@contentful/f36-components';
import type { AuditEvent } from '../lib/events';

const ACTIVITY_VARIANT: Record<string, 'positive' | 'primary' | 'negative' | 'warning' | 'secondary'> = {
  Create: 'positive',
  Update: 'primary',
  Delete: 'negative',
  Import: 'warning',
  Export: 'warning',
};
const PAGE_SIZE = 25;

export const EventsTable = ({ events }: { events: AuditEvent[] }) => {
  const [page, setPage] = useState(0);
  // Clamp: filtering can shrink events below the current page's offset.
  const maxPage = Math.max(0, Math.ceil(events.length / PAGE_SIZE) - 1);
  const activePage = Math.min(page, maxPage);
  const pageEvents = events.slice(activePage * PAGE_SIZE, (activePage + 1) * PAGE_SIZE);
  return (
    <>
      <Table>
        <Table.Head>
          <Table.Row>
            <Table.Cell>Time (UTC)</Table.Cell>
            <Table.Cell>Action</Table.Cell>
            <Table.Cell>Actor</Table.Cell>
            <Table.Cell>Entity</Table.Cell>
            <Table.Cell>Space</Table.Cell>
            <Table.Cell>Request</Table.Cell>
          </Table.Row>
        </Table.Head>
        <Table.Body>
          {pageEvents.map((e, i) => (
            <Table.Row key={`${e.time}-${e.entityId}-${i}`}>
              <Table.Cell>
                <Text fontColor="gray700">{e.timeIso.replace('T', ' ').slice(0, 19)}</Text>
              </Table.Cell>
              <Table.Cell>
                <Badge variant={ACTIVITY_VARIANT[e.activity] ?? 'secondary'}>{e.activity}</Badge>
              </Table.Cell>
              <Table.Cell>
                {e.actorName}
                {e.actorType === 'App' ? ' (app)' : ''}
              </Table.Cell>
              <Table.Cell>
                {e.entityType}
                {e.entityId ? ` · ${e.entityId}` : ''}
              </Table.Cell>
              <Table.Cell>{e.spaceId || '—'}</Table.Cell>
              <Table.Cell>
                <Text fontColor="gray600" as="span">
                  {e.method} {e.path}
                </Text>
                {e.status ? ` → ${e.status}` : ''}
              </Table.Cell>
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
      {events.length > PAGE_SIZE && (
        <Pagination
          activePage={activePage}
          onPageChange={setPage}
          itemsPerPage={PAGE_SIZE}
          totalItems={events.length}
        />
      )}
    </>
  );
};
```

Run: `npx vitest run src/components/EventsTable.test.tsx` — expect 2 passed.

- [ ] **Step 4: Implement the load hook**

Create `src/lib/useAuditLogs.ts`:

```typescript
import { useCallback, useState } from 'react';
import type { PageAppSDK } from '@contentful/app-sdk';
import { invokeListAction } from './invokeAction';
import { parseLogFile } from './parseLogFile';
import { normalizeEvent, type AuditEvent } from './events';
import type { LogFileRef } from './types';

export type LoadState =
  | { status: 'idle' }
  | { status: 'loading'; done: number; total: number }
  | {
      status: 'ready';
      events: AuditEvent[];
      files: LogFileRef[];
      truncated: boolean;
      failedFiles: string[];
    }
  | { status: 'error'; message: string };

const CONCURRENCY = 4;

export function useAuditLogs(sdk: PageAppSDK) {
  const [state, setState] = useState<LoadState>({ status: 'idle' });

  const load = useCallback(
    async (startDate: string, endDate: string) => {
      setState({ status: 'loading', done: 0, total: 0 });
      try {
        const { files, truncated } = await invokeListAction(sdk, { startDate, endDate });
        setState({ status: 'loading', done: 0, total: files.length });
        const events: AuditEvent[] = [];
        const failedFiles: string[] = [];
        const queue = [...files];
        let done = 0;
        const worker = async () => {
          for (let f = queue.shift(); f; f = queue.shift()) {
            try {
              const res = await fetch(f.url);
              if (!res.ok) throw new Error(`HTTP ${res.status}`);
              for (const raw of await parseLogFile(await res.arrayBuffer())) {
                const ev = normalizeEvent(raw);
                if (ev) events.push(ev);
              }
            } catch {
              failedFiles.push(f.key);
            }
            done += 1;
            setState({ status: 'loading', done, total: files.length });
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(CONCURRENCY, Math.max(files.length, 1)) }, worker),
        );
        events.sort((a, b) => b.time - a.time);
        setState({ status: 'ready', events, files, truncated, failedFiles });
      } catch (e) {
        setState({ status: 'error', message: e instanceof Error ? e.message : String(e) });
      }
    },
    [sdk],
  );

  return { state, load };
}
```

- [ ] **Step 5: Implement the Page location**

Replace `src/locations/Page.tsx`:

```tsx
import { useMemo, useState } from 'react';
import {
  Box,
  Button,
  Flex,
  FormControl,
  Heading,
  Note,
  Select,
  Spinner,
  Text,
  TextInput,
} from '@contentful/f36-components';
import type { PageAppSDK } from '@contentful/app-sdk';
import { useSDK } from '@contentful/react-apps-toolkit';
import { EventsTable } from '../components/EventsTable';
import { ChartsPanel } from '../components/ChartsPanel';
import { useAuditLogs } from '../lib/useAuditLogs';

const daysAgoIso = (n: number) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

const Page = () => {
  const sdk = useSDK<PageAppSDK>();
  const { state, load } = useAuditLogs(sdk);
  const [startDate, setStartDate] = useState(daysAgoIso(14));
  const [endDate, setEndDate] = useState(daysAgoIso(1));
  const [actor, setActor] = useState('');
  const [activity, setActivity] = useState('');

  const events = state.status === 'ready' ? state.events : [];
  const actors = useMemo(() => [...new Set(events.map((e) => e.actorName))].sort(), [events]);
  const activities = useMemo(() => [...new Set(events.map((e) => e.activity))].sort(), [events]);
  const filtered = useMemo(
    () =>
      events.filter(
        (e) => (!actor || e.actorName === actor) && (!activity || e.activity === activity),
      ),
    [events, actor, activity],
  );

  return (
    <Box padding="spacingXl" style={{ maxWidth: 1200, margin: '0 auto' }}>
      <Heading as="h1">Audit logs</Heading>
      <Text fontColor="gray600">
        Who did what, when — read from your audit-log bucket. Log files cover full days (UTC) and
        are delivered daily, so the most recent complete day is usually yesterday.
      </Text>

      <Flex gap="spacingM" alignItems="flex-end" marginTop="spacingL" marginBottom="spacingL">
        <FormControl marginBottom="none">
          <FormControl.Label>From</FormControl.Label>
          <TextInput
            type="date"
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
          />
        </FormControl>
        <FormControl marginBottom="none">
          <FormControl.Label>To</FormControl.Label>
          <TextInput type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
        </FormControl>
        <Button
          variant="primary"
          isDisabled={state.status === 'loading' || !startDate || !endDate}
          onClick={() => {
            // Stale filters from a previous load can silently hide fresh results.
            setActor('');
            setActivity('');
            load(startDate, endDate);
          }}
        >
          Load logs
        </Button>
        {state.status === 'ready' && (
          <>
            <FormControl marginBottom="none">
              <FormControl.Label>Actor</FormControl.Label>
              <Select value={actor} onChange={(e) => setActor(e.target.value)}>
                <Select.Option value="">All actors</Select.Option>
                {actors.map((a) => (
                  <Select.Option key={a} value={a}>
                    {a}
                  </Select.Option>
                ))}
              </Select>
            </FormControl>
            <FormControl marginBottom="none">
              <FormControl.Label>Action</FormControl.Label>
              <Select value={activity} onChange={(e) => setActivity(e.target.value)}>
                <Select.Option value="">All actions</Select.Option>
                {activities.map((a) => (
                  <Select.Option key={a} value={a}>
                    {a}
                  </Select.Option>
                ))}
              </Select>
            </FormControl>
          </>
        )}
      </Flex>

      {state.status === 'loading' && (
        <Flex gap="spacingS" alignItems="center">
          <Spinner />
          <Text>
            {state.total === 0
              ? 'Listing log files…'
              : `Fetching log files ${state.done}/${state.total}…`}
          </Text>
        </Flex>
      )}
      {state.status === 'error' && (
        <Note variant="negative" title="Could not load audit logs">
          {state.message}
        </Note>
      )}
      {state.status === 'ready' && (
        <>
          {state.truncated && (
            <Note variant="warning" title="Result truncated">
              More log files matched than the per-request limit. Narrow the date range to see
              everything.
            </Note>
          )}
          {state.failedFiles.length > 0 && (
            <Note variant="warning" title={`${state.failedFiles.length} file(s) failed to load`}>
              Check the bucket CORS configuration (see the app configuration screen).
            </Note>
          )}
          {filtered.length === 0 ? (
            <Note title="No events">No audit events match the current range and filters.</Note>
          ) : (
            <>
              <ChartsPanel events={filtered} />
              <Box marginTop="spacingL">
                <Text fontColor="gray600">
                  {filtered.length} event{filtered.length === 1 ? '' : 's'}
                </Text>
                <EventsTable events={filtered} />
              </Box>
            </>
          )}
        </>
      )}
    </Box>
  );
};

export default Page;
```

Note: `ChartsPanel` doesn't exist until Task 8 — create a placeholder so this task builds standalone, Task 8 replaces it. Create `src/components/ChartsPanel.tsx`:

```tsx
import type { AuditEvent } from '../lib/events';

// Placeholder — replaced with real charts in the charts task.
export const ChartsPanel = (_props: { events: AuditEvent[] }) => null;
```

- [ ] **Step 6: Verify build + tests, then commit**

```bash
npx vitest run && npm run build
git add src && git commit -m "feat: page location with date/actor/action filters and paginated event table

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 8: Charts

**Files:**
- Modify: `src/components/ChartsPanel.tsx` (replace placeholder)
- Test: `src/components/ChartsPanel.test.tsx`

**Interfaces:**
- Consumes: `eventsPerDay`, `topBy`, `AuditEvent` (Task 6); the `<ChartsPanel events={filtered} />` slot in Page.tsx (Task 7).
- Produces: final `<ChartsPanel events={AuditEvent[]} />`.

- [ ] **Step 0: Invoke the dataviz skill**

The executing agent MUST invoke the `dataviz` skill (Skill tool) before writing chart code and apply its palette/mark guidance to the code below (adjust colors/axis/tooltip styling per the skill; keep component names and props exactly as specified here).

- [ ] **Step 1: Install recharts**

```bash
npm i recharts
```

- [ ] **Step 2: Write the failing test**

Create `src/components/ChartsPanel.test.tsx`:

```tsx
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { AuditEvent } from '../lib/events';
import { ChartsPanel } from './ChartsPanel';

const ev = (activity: string, actorName: string, timeIso: string): AuditEvent => ({
  time: Date.parse(timeIso),
  timeIso,
  activity,
  actorType: 'User',
  actorId: actorName,
  actorName,
  entityType: 'Entry',
  entityId: 'e',
  spaceId: 's',
  path: '/p',
  method: 'PUT',
  status: 200,
  raw: {},
});

describe('ChartsPanel', () => {
  it('renders three chart headings', () => {
    const { getByText } = render(
      <ChartsPanel
        events={[
          ev('Update', 'Jane', '2026-06-28T10:00:00.000Z'),
          ev('Delete', 'Bob', '2026-06-29T10:00:00.000Z'),
        ]}
      />,
    );
    expect(getByText('Events over time')).toBeInTheDocument();
    expect(getByText('Top actors')).toBeInTheDocument();
    expect(getByText('Actions')).toBeInTheDocument();
  });
});
```

Run: `npx vitest run src/components/ChartsPanel.test.tsx` — expect FAIL (placeholder renders nothing).

- [ ] **Step 3: Implement**

Replace `src/components/ChartsPanel.tsx` (baseline below; refine visuals per the dataviz skill):

```tsx
import { Box, Flex, Subheading } from '@contentful/f36-components';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { eventsPerDay, topBy, type AuditEvent } from '../lib/events';

const LINE = '#0059C8';
const BAR_A = '#0059C8';
const BAR_B = '#67728A';

const Card = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <Box
    padding="spacingM"
    style={{ border: '1px solid #E7EBEE', borderRadius: 6, flex: '1 1 320px', minWidth: 320 }}
  >
    <Subheading marginBottom="spacingS">{title}</Subheading>
    <div style={{ width: '100%', height: 220 }}>{children}</div>
  </Box>
);

export const ChartsPanel = ({ events }: { events: AuditEvent[] }) => {
  // Memoized: events can be thousands and the parent re-renders on filter typing.
  const perDay = useMemo(() => eventsPerDay(events), [events]);
  const topActors = useMemo(() => topBy(events, (e) => e.actorName, 8), [events]);
  const topActions = useMemo(() => topBy(events, (e) => e.activity, 8), [events]);

  return (
    <Flex gap="spacingM" flexWrap="wrap">
      <Card title="Events over time">
        <ResponsiveContainer>
          <LineChart data={perDay} margin={{ top: 8, right: 8, bottom: 0, left: -16 }}>
            <CartesianGrid strokeDasharray="3 3" vertical={false} />
            <XAxis dataKey="date" tick={{ fontSize: 11 }} />
            <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
            <Tooltip />
            <Line type="monotone" dataKey="count" stroke={LINE} strokeWidth={2} dot={false} />
          </LineChart>
        </ResponsiveContainer>
      </Card>
      <Card title="Top actors">
        <ResponsiveContainer>
          <BarChart data={topActors} layout="vertical" margin={{ top: 8, right: 8, left: 24 }}>
            <XAxis type="number" allowDecimals={false} tick={{ fontSize: 11 }} />
            <YAxis type="category" dataKey="name" width={120} tick={{ fontSize: 11 }} />
            <Tooltip />
            <Bar dataKey="count" fill={BAR_A} radius={[0, 3, 3, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </Card>
      <Card title="Actions">
        <ResponsiveContainer>
          <BarChart data={topActions} margin={{ top: 8, right: 8, bottom: 0, left: -16 }}>
            <XAxis dataKey="name" tick={{ fontSize: 11 }} />
            <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
            <Tooltip />
            <Bar dataKey="count" fill={BAR_B} radius={[3, 3, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </Card>
    </Flex>
  );
};
```

- [ ] **Step 4: Verify + commit**

```bash
npx vitest run && npm run build
git add src package.json package-lock.json && git commit -m "feat: events-over-time, top-actors and actions charts

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 9: Config screen

**Files:**
- Modify: `src/locations/ConfigScreen.tsx` (full replacement)
- Create: `src/lib/configParams.ts`
- Test: `src/lib/configParams.test.ts`

**Interfaces:**
- Consumes: installation parameter ids from Global Constraints.
- Produces: `buildParametersOnSave(form: ConfigFormState, saved: Record<string, unknown>): Record<string, string>`; a config screen that collects all parameters and shows the installer the egress IPs, IAM policy, and CORS snippet.

**Secret-parameter caveat (verify at execution):** the front end reads Secret params back **redacted**. On save we must not clobber the stored secret with the redacted placeholder. Strategy: only include a secret key in the saved parameters when the installer typed a new value; otherwise re-send the exact redacted value we received and verify (by invoking the action after a no-change save) that Contentful preserves the original. If it does NOT, change `buildParametersOnSave` to always require re-entry (drop the fallback branch) and surface that in the form help text — record whichever behaviour is observed in the README.

- [ ] **Step 1: Write the failing test**

Create `src/lib/configParams.test.ts`:

```typescript
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { buildParametersOnSave, type ConfigFormState } from './configParams';

const form: ConfigFormState = {
  bucketName: 'my-bucket',
  region: 'eu-west-1',
  prefix: '',
  roleArn: '',
  externalId: '',
  awsAccessKeyId: '',
  awsSecretAccessKey: '',
};

describe('buildParametersOnSave', () => {
  it('always includes non-secret fields', () => {
    const out = buildParametersOnSave(form, {});
    expect(out.bucketName).toBe('my-bucket');
    expect(out.region).toBe('eu-west-1');
  });

  it('uses newly typed secrets', () => {
    const out = buildParametersOnSave(
      { ...form, awsAccessKeyId: 'AKIANEW', awsSecretAccessKey: 'newsecret' },
      { awsAccessKeyId: '***', awsSecretAccessKey: '***' },
    );
    expect(out.awsAccessKeyId).toBe('AKIANEW');
    expect(out.awsSecretAccessKey).toBe('newsecret');
  });

  it('re-sends previously saved (redacted) secrets when the field is left empty', () => {
    const out = buildParametersOnSave(form, {
      awsAccessKeyId: '<redacted-a>',
      awsSecretAccessKey: '<redacted-b>',
    });
    expect(out.awsAccessKeyId).toBe('<redacted-a>');
    expect(out.awsSecretAccessKey).toBe('<redacted-b>');
  });

  it('omits empty secrets on first install', () => {
    const out = buildParametersOnSave(form, {});
    expect(out).not.toHaveProperty('awsAccessKeyId');
    expect(out).not.toHaveProperty('awsSecretAccessKey');
  });
});
```

Run: `npx vitest run src/lib/configParams.test.ts` — expect FAIL (module missing).

- [ ] **Step 2: Implement the pure logic**

Create `src/lib/configParams.ts`:

```typescript
export interface ConfigFormState {
  bucketName: string;
  region: string;
  prefix: string;
  roleArn: string;
  externalId: string;
  awsAccessKeyId: string;
  awsSecretAccessKey: string;
}

const SECRET_KEYS = ['awsAccessKeyId', 'awsSecretAccessKey'] as const;

/**
 * Secrets read back from Contentful are redacted. Send a typed value when the
 * installer entered one; otherwise re-send the stored (redacted) value so the
 * platform keeps the original; omit entirely when nothing was ever saved.
 */
export function buildParametersOnSave(
  form: ConfigFormState,
  saved: Record<string, unknown>,
): Record<string, string> {
  const out: Record<string, string> = {
    bucketName: form.bucketName.trim(),
    region: form.region.trim(),
    prefix: form.prefix.trim(),
    roleArn: form.roleArn.trim(),
    externalId: form.externalId.trim(),
  };
  for (const key of SECRET_KEYS) {
    const typed = form[key].trim();
    if (typed) out[key] = typed;
    else if (typeof saved[key] === 'string' && saved[key] !== '') out[key] = saved[key] as string;
  }
  return out;
}

export const EGRESS_IPS = [
  '104.28.4.4/32',
  '104.28.4.5/32',
  '104.28.4.6/32',
  '104.28.4.7/32',
  '2a09:bac5:fff0:95::/64',
  '2a09:bac6:fff0:95::/64',
];
```

Run: `npx vitest run src/lib/configParams.test.ts` — expect 4 passed.

- [ ] **Step 3: Implement the config screen**

Replace `src/locations/ConfigScreen.tsx`:

```tsx
import { useCallback, useEffect, useState } from 'react';
import {
  Accordion,
  Box,
  Flex,
  FormControl,
  Heading,
  Note,
  Text,
  TextInput,
} from '@contentful/f36-components';
import type { ConfigAppSDK } from '@contentful/app-sdk';
import { useSDK } from '@contentful/react-apps-toolkit';
import { buildParametersOnSave, EGRESS_IPS, type ConfigFormState } from '../lib/configParams';

const EMPTY: ConfigFormState = {
  bucketName: '',
  region: '',
  prefix: '',
  roleArn: '',
  externalId: '',
  awsAccessKeyId: '',
  awsSecretAccessKey: '',
};

const iamPolicy = (bucket: string) =>
  JSON.stringify(
    {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Action: 's3:ListBucket',
          Resource: `arn:aws:s3:::${bucket || '<bucket>'}`,
        },
        {
          Effect: 'Allow',
          Action: 's3:GetObject',
          Resource: `arn:aws:s3:::${bucket || '<bucket>'}/*contentful-audit-*`,
        },
      ],
    },
    null,
    2,
  );

const corsRule = JSON.stringify(
  [
    {
      AllowedHeaders: ['*'],
      AllowedMethods: ['GET', 'HEAD'],
      // Hosted app bundles are served from a sandboxed *.ctfcloud.net origin.
      AllowedOrigins: ['https://app.contentful.com', 'https://*.ctfcloud.net'],
      ExposeHeaders: [],
      MaxAgeSeconds: 3000,
    },
  ],
  null,
  2,
);

const Code = ({ children }: { children: string }) => (
  <pre
    style={{
      background: '#F7F9FA',
      border: '1px solid #E7EBEE',
      borderRadius: 6,
      padding: 12,
      fontSize: 12,
      overflowX: 'auto',
      whiteSpace: 'pre-wrap',
    }}
  >
    {children}
  </pre>
);

const ConfigScreen = () => {
  const sdk = useSDK<ConfigAppSDK>();
  const [form, setForm] = useState<ConfigFormState>(EMPTY);
  const [saved, setSaved] = useState<Record<string, unknown>>({});

  const onConfigure = useCallback(async () => {
    const currentState = await sdk.app.getCurrentState();
    return { parameters: buildParametersOnSave(form, saved), targetState: currentState };
  }, [form, saved, sdk]);

  useEffect(() => {
    sdk.app.onConfigure(() => onConfigure());
  }, [sdk, onConfigure]);

  useEffect(() => {
    (async () => {
      const current = (await sdk.app.getParameters()) as Record<string, string> | null;
      if (current) {
        setSaved(current);
        setForm({
          ...EMPTY,
          bucketName: current.bucketName ?? '',
          region: current.region ?? '',
          prefix: current.prefix ?? '',
          roleArn: current.roleArn ?? '',
          externalId: current.externalId ?? '',
          // secrets stay blank — placeholder tells the installer a value is stored
        });
      }
      sdk.app.setReady();
    })();
  }, [sdk]);

  const set = (key: keyof ConfigFormState) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));
  const hasSavedSecret = (key: string) => typeof saved[key] === 'string' && saved[key] !== '';

  return (
    <Flex justifyContent="center">
      <Box padding="spacingXl" style={{ maxWidth: 720, width: '100%' }}>
        <Heading as="h1">Audit Log Viewer configuration</Heading>
        <Note variant="primary" title="Security model">
          AWS credentials are stored as secure installation parameters and are only readable by
          the app&apos;s server-side Function. The browser only ever receives short-lived,
          read-only pre-signed URLs.
        </Note>

        <FormControl isRequired marginTop="spacingL">
          <FormControl.Label>S3 bucket name</FormControl.Label>
          <TextInput value={form.bucketName} onChange={set('bucketName')} />
        </FormControl>
        <FormControl isRequired>
          <FormControl.Label>AWS region</FormControl.Label>
          <TextInput value={form.region} onChange={set('region')} placeholder="eu-west-1" />
        </FormControl>
        <FormControl>
          <FormControl.Label>Key prefix (optional)</FormControl.Label>
          <TextInput value={form.prefix} onChange={set('prefix')} placeholder="audit/" />
          <FormControl.HelpText>
            Only needed if your audit files live under a folder. Must end with /
          </FormControl.HelpText>
        </FormControl>
        <FormControl isRequired>
          <FormControl.Label>AWS access key ID</FormControl.Label>
          <TextInput
            value={form.awsAccessKeyId}
            onChange={set('awsAccessKeyId')}
            type="password"
            placeholder={hasSavedSecret('awsAccessKeyId') ? '••••••••  (saved)' : ''}
          />
        </FormControl>
        <FormControl isRequired>
          <FormControl.Label>AWS secret access key</FormControl.Label>
          <TextInput
            value={form.awsSecretAccessKey}
            onChange={set('awsSecretAccessKey')}
            type="password"
            placeholder={hasSavedSecret('awsSecretAccessKey') ? '••••••••  (saved)' : ''}
          />
          <FormControl.HelpText>
            Stored as a secure parameter — never sent to the browser after saving.
          </FormControl.HelpText>
        </FormControl>
        <FormControl>
          <FormControl.Label>IAM role ARN to assume (optional, recommended)</FormControl.Label>
          <TextInput
            value={form.roleArn}
            onChange={set('roleArn')}
            placeholder="arn:aws:iam::123456789012:role/contentful-audit-log-reader"
          />
        </FormControl>
        <FormControl>
          <FormControl.Label>STS external ID (optional)</FormControl.Label>
          <TextInput value={form.externalId} onChange={set('externalId')} />
        </FormControl>

        <Accordion>
          <Accordion.Item title="AWS setup — read-only IAM policy">
            <Text>
              Attach this policy to the IAM role (or directly to the IAM user if not using a
              role):
            </Text>
            <Code>{iamPolicy(form.bucketName)}</Code>
          </Accordion.Item>
          <Accordion.Item title="Bucket CORS (required)">
            <Text>
              The browser downloads log files via pre-signed URLs, so the bucket must allow GET
              from the Contentful web app origin:
            </Text>
            <Code>{corsRule}</Code>
          </Accordion.Item>
          <Accordion.Item title="Function egress IPs (optional allowlisting)">
            <Text>
              The server-side Function always calls AWS from these static IPs. You can restrict
              the IAM user/role with an aws:SourceIp condition on ListBucket. Do NOT apply an IP
              condition to s3:GetObject — pre-signed downloads come from your editors&apos;
              browsers, not from these IPs.
            </Text>
            <Code>{EGRESS_IPS.join('\n')}</Code>
          </Accordion.Item>
        </Accordion>
      </Box>
    </Flex>
  );
};

export default ConfigScreen;
```

- [ ] **Step 4: Verify + commit**

```bash
npx vitest run && npm run build
git add src && git commit -m "feat: config screen with AWS setup guidance and secret-preserving save

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

- [ ] **Step 5: Execution-time verification of the secret caveat**

Redeploy the frontend (or run `npm run dev` against the dev URL), open the config screen for the installed app, save WITHOUT retyping secrets, then `npm run invoke -- 2026-06-01 2026-07-01`. If `ok:true` → redacted re-send preserves secrets (record in README). If it fails with a credential error → apply the fallback described in the task header (require re-entry), re-test, and record that instead.

---

### Task 10: README

**Files:**
- Create/Replace: `README.md`
- Consumes: `gate-result.md` (Task 2), the secret-save behaviour observed in Task 9 Step 5.

- [ ] **Step 1: Write README.md**

Write the following, replacing the two `«...»` insertions with the recorded execution-time facts (gate outcome from `docs/superpowers/plans/gate-result.md`; secret-save behaviour from Task 9 Step 5) — everything else verbatim:

````markdown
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

## AWS SDK compatibility in the Contentful Functions runtime

«Insert the outcome recorded in docs/superpowers/plans/gate-result.md: whether
@aws-sdk/client-s3 / client-sts / s3-request-presigner ran cleanly, that all
clients require `requestHandler: new FetchHttpHandler()` because the runtime
lacks node:http/https, and whether the manifest wildcard `*.amazonaws.com`
was accepted for allowNetworks or a per-region list was required.»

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

3. **Bucket CORS** — required, because editors' browsers download the log files:

```json
[
  {
    "AllowedHeaders": ["*"],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedOrigins": ["https://app.contentful.com"],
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

«Insert the observed secret-save behaviour from Task 9 Step 5: either "Saving
the form without retyping secrets preserves the stored values" or "Secrets must
be re-entered whenever the configuration is saved".»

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
````

- [ ] **Step 2: Commit**

```bash
git add README.md && git commit -m "docs: installation, IAM setup and design notes

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 11: End-to-end acceptance verification

No new code — this task proves the acceptance criteria against the real deployment. REQUIRED SUB-SKILL for the executor: superpowers:verification-before-completion.

- [ ] **Step 1: Full local gate**

```bash
npx vitest run && npm run build
```

Expected: all tests pass; build completes.

- [ ] **Step 2: No credentials in the shipped bundle**

```bash
grep -RniE "(awsSecretAccessKey|secretAccessKey|AKIA[A-Z0-9]{16})" build/ --include='*.js' -l | grep -v build/functions || echo "CLEAN"
```

Expected: `CLEAN` — the frontend bundle must contain no credential material or secret-param reads. (`build/functions/*.js` legitimately references the parameter *names*; it never leaves Contentful's infra.)

- [ ] **Step 3: Redeploy + install check**

```bash
npm run build && npm run upload
```

Then in the web app, set the app definition's frontend to the uploaded bundle (upload prompt handles this) and confirm the app is installed with real parameters in the test space.

- [ ] **Step 4: Real-data walkthrough (in the browser)**

Open the test space → Apps → Audit Log Viewer (page location). Verify each acceptance criterion and record the result:

1. Page renders inside Contentful with Forma 36 styling.
2. Pick a range covering the bucket's real files → **Load logs** → table shows real events (actor names/emails, actions, entities).
3. Date-range change reloads the right files; actor filter and action filter narrow the table AND the charts.
4. All three charts render with data.
5. DevTools → Network: only requests are the CMA app-action call and presigned `X-Amz-Signature` GETs; no AWS keys anywhere in requests, responses (except inside the presigned query string, which is by design), or JS sources (search the loaded bundles for `awsSecretAccessKey` / `AKIA`).
6. `npm run invoke` on a wide range returns in seconds with a bounded payload (well under 32 MB) — Function limits respected.

- [ ] **Step 5: Failure-mode spot checks**

- Save the config with a wrong bucket name → UI shows the Function's `ok:false` error in a Note (no stack traces).
- Request a range with no files → "No events" note.
- If bucket CORS is temporarily removed, files fail client-side and the "failed to load" warning names the CORS fix.

- [ ] **Step 6: Record + commit any fixes**

Update `gate-result.md` with a final "acceptance run" section (date, criteria checklist, screenshots optional). Commit:

```bash
git add -A && git commit -m "test: end-to-end acceptance verification notes

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

## Self-review notes (plan author)

- **Spec coverage:** security constraint (no creds in browser) → Global Constraints + Tasks 2/5/9/11; Step-1 gate → Task 2 (hard stop, `gate-result.md`); thin Function → Task 5 (list+presign only); 32 MB → `MAX_FILES` cap; restricted runtime → `FetchHttpHandler` everywhere; egress IPs → config screen + README; manifest/app action/params → Tasks 2; config screen → Task 9; README → Task 10; charts + filters + table → Tasks 6–8; storage seam → Task 3; out-of-scope items excluded.
- **Spec deviations (deliberate, evidence-based):** audit files are flat daily `.json` (docs), not partitioned gzipped NDJSON — parser tolerates both; aggregation is client-side (rationale in Global Constraints); STS AssumeRole needs base credentials, so Secret access-key params are unavoidable — role assumption remains the recommended hardening on top.
- **Known execution-time risks (each has an in-plan probe):** `allowNetworks` wildcard support (Task 2 Step 2 fallback); `createWithResult` availability in the app-sdk CMA adapter (Task 6 Step 8 fallback); secret re-save semantics (Task 9 Step 5); real audit file layout (tolerant parser + Task 11).
- **Type consistency check:** `LogFileRef`/`ListResult`/`StorageConfig`/`coveredDateFromKey`/`S3LogStorage.listLogFiles(startDate, endDate)`/`makeHandler`/wire shape `{ ok, files, truncated }`/`invokeListAction`/`AuditEvent`/`eventsPerDay`/`topBy`/`buildParametersOnSave` — names and signatures verified consistent across Tasks 3→9.


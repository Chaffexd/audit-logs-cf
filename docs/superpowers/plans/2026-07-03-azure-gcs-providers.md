# Azure Blob + GCS Storage Providers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Azure Blob Storage and Google Cloud Storage as audit-log storage providers behind the existing `LogStorageProvider` seam, selected by a new `provider` installation parameter.

**Architecture:** Hand-rolled REST + WebCrypto (approved spec: `docs/superpowers/specs/2026-07-03-azure-gcs-providers-design.md`). Each provider implements list-by-prefix + mint-15-min-GET-URL as plain `fetch` calls: Azure uses account-key-signed service SAS for both listing (container SAS, `sp=l`) and reads (blob SAS, `sp=r`) — one signing routine, no SharedKey header canonicalization (deliberate simplification of the spec's list mechanism; same credential, same security); GCS uses a service-account JWT grant for an OAuth token (list) and V4 RSA-signed URLs (reads). A factory switches on `cfg.provider`; the wire contract and frontend data flow are unchanged.

**Tech Stack:** TypeScript, WebCrypto (`globalThis.crypto.subtle` — present in the Functions runtime and Node 20), `@xmldom/xmldom` (already bundled) for Azure's XML, vitest with `node:crypto` as the independent verifier for signatures.

## Global Constraints

- **No provider SDKs, no new runtime npm dependencies.** `fetch` + WebCrypto + the existing `@xmldom/xmldom` only.
- **Back-compat:** `provider` param absent or empty ⇒ `'s3'`. Existing installs must keep working with zero parameter changes. The S3 provider's behavior must not change (its existing tests are the guard).
- **Wire contract unchanged:** `{ ok: true, files: [{key,url,size,coveredDate}], truncated }` / `{ ok: false, error }` for every provider. Message-only errors — never a stack, never credential material, never the service-account JSON.
- **Shared semantics for all providers:** filename parsing via `coveredDateFromKey`, list prefix = `(cfg.prefix ?? '') + 'contentful-audit-'`, newest-first sort, `MAX_FILES = 120` cap with `truncated` flag, URL TTL 900 seconds.
- **No `Date.now()`/`new Date()` inside signing logic** — every signing function takes the time as a parameter; providers accept an injectable `now` dep (default `() => new Date()` at the class boundary only).
- **Names used verbatim across tasks:** `ProviderConfig`, `AzureConfig`, `GcsConfig`, `createStorage`, `AzureLogStorage`, `GcsLogStorage`, `selectLogFiles`; installation parameter ids `provider`, `azureAccountName`, `azureContainerName`, `azureAccountKey` (Secret), `gcsBucketName`, `gcsServiceAccountKey` (Secret).
- **Manifest `allowNetworks` adds:** `"*.windows.net"`, `"storage.googleapis.com"`, `"oauth2.googleapis.com"` (keep `"*.amazonaws.com"`). (Execution finding: the CLI validator only accepts wildcards of the form `*.<label>.<tld>`, so the originally planned `*.blob.core.windows.net` is rejected at upload; `*.windows.net` passes and covers the blob endpoints.)
- **Signature tests verify against an independent implementation** (`node:crypto` HMAC/verify) plus exact string-to-sign literals — not against values the same code produced.
- **Deploy loop (Tasks 6–7):** `npm run build` → `set -a && source .env && set +a && npm run upload-ci` → `npm run install-app` (bundle activation wipes installation parameters).
- Azure/GCS ship **unverified against live storage** — README labels this explicitly; console-warn diagnostics mirror the S3 path.

## File structure

All paths relative to `audit-log-viewer/`.

```
functions/lib/storage/
  types.ts        MODIFY — add AzureConfig, GcsConfig, ProviderConfig (S3 shape stays `StorageConfig`)
  select.ts       CREATE — selectLogFiles(): shared filter/sort/cap (extracted from s3.ts)
  webcrypto.ts    CREATE — base64/PEM helpers, hmacSha256, rsaSha256Sign, sha256Hex
  s3.ts           MODIFY — use selectLogFiles (behavior unchanged)
  azure.ts        CREATE — AzureLogStorage + exported pure signing functions
  gcs.ts          CREATE — GcsLogStorage + exported pure signing/JWT functions
  factory.ts      CREATE — createStorage(cfg: ProviderConfig)
functions/auditLogBroker.ts   MODIFY — provider-aware readConfig, factory default
functions/__tests__/          ADD select/webcrypto/azure/gcs tests; extend broker tests
contentful-app-manifest.json  MODIFY — allowNetworks
scripts/configure-app.mjs     MODIFY — new parameter definitions
scripts/install-app.mjs       MODIFY — PROVIDER/AZURE_*/GCS_* env support
src/lib/configParams.ts       MODIFY — provider-aware form state/save/validation
src/lib/configParams.test.ts  MODIFY — provider cases
src/locations/ConfigScreen.tsx MODIFY — provider dropdown, conditional fields, per-provider accordions
README.md                     MODIFY — provider matrix, walkthroughs, unverified note
```

---

### Task 1: Shared helpers — `selectLogFiles` extraction + WebCrypto primitives

**Files:**
- Create: `functions/lib/storage/select.ts`, `functions/lib/storage/webcrypto.ts`
- Modify: `functions/lib/storage/s3.ts` (use `selectLogFiles`; no behavior change)
- Test: `functions/__tests__/select.test.ts`, `functions/__tests__/webcrypto.test.ts`

**Interfaces:**
- Consumes: `coveredDateFromKey` (`functions/lib/filenames.ts`), `LogFileRef` (`types.ts`).
- Produces (used by Tasks 3–4):
  - `selectLogFiles(objects: Array<{ key: string; size: number }>, startDate: string, endDate: string): { selected: Array<Omit<LogFileRef, 'url'>>; truncated: boolean }` — filters by covered date within `[startDate, endDate]`, sorts newest-first, caps at `MAX_FILES`.
  - `MAX_FILES = 120` moves to `select.ts` (re-exported from `s3.ts` for the existing test import).
  - `webcrypto.ts`: `base64Decode(s: string): Uint8Array`, `base64Encode(b: Uint8Array): string`, `base64UrlEncode(b: Uint8Array): string`, `pemToPkcs8Bytes(pem: string): Uint8Array`, `hmacSha256(keyBytes: Uint8Array, message: string): Promise<Uint8Array>`, `rsaSha256Sign(pkcs8Pem: string, message: string): Promise<Uint8Array>`, `sha256Hex(message: string): Promise<string>`.

- [ ] **Step 1: Write the failing tests**

Create `functions/__tests__/select.test.ts`:

```typescript
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { MAX_FILES, selectLogFiles } from '../lib/storage/select';

const key = (yyyymmdd: string) => `contentful-audit-org1-${yyyymmdd}T040000000Z.json`;

describe('selectLogFiles', () => {
  it('keeps only files whose covered date is inside the range', () => {
    const { selected, truncated } = selectLogFiles(
      [
        { key: key('20260601'), size: 10 }, // covers 2026-05-31 → out
        { key: key('20260603'), size: 20 }, // covers 2026-06-02 → in
        { key: 'unrelated.txt', size: 1 },
      ],
      '2026-06-01',
      '2026-06-10',
    );
    expect(selected).toEqual([{ key: key('20260603'), size: 20, coveredDate: '2026-06-02' }]);
    expect(truncated).toBe(false);
  });

  it('sorts newest first, caps at MAX_FILES and sets truncated', () => {
    const objects = Array.from({ length: MAX_FILES + 5 }, (_, i) => ({
      key: key(`202601${String((i % 28) + 1).padStart(2, '0')}`),
      size: 1,
    }));
    const { selected, truncated } = selectLogFiles(objects, '2025-12-01', '2026-02-28');
    expect(selected).toHaveLength(MAX_FILES);
    expect(truncated).toBe(true);
    expect(selected[0].coveredDate >= selected[1].coveredDate).toBe(true);
  });
});
```

Create `functions/__tests__/webcrypto.test.ts` — `node:crypto` is the independent verifier:

```typescript
// @vitest-environment node
import { createHmac, createSign, createVerify, generateKeyPairSync, createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  base64Decode,
  base64Encode,
  base64UrlEncode,
  hmacSha256,
  pemToPkcs8Bytes,
  rsaSha256Sign,
  sha256Hex,
} from '../lib/storage/webcrypto';

describe('base64 helpers', () => {
  it('round-trips bytes', () => {
    const bytes = new Uint8Array([0, 1, 254, 255, 100]);
    expect(base64Decode(base64Encode(bytes))).toEqual(bytes);
  });

  it('base64url uses -_ and strips padding', () => {
    // 0xfb 0xff encodes to "+/8=" in standard base64
    expect(base64UrlEncode(new Uint8Array([0xfb, 0xff]))).toBe('-_8');
  });
});

describe('hmacSha256', () => {
  it('matches node:crypto for the same key and message', async () => {
    const keyBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const message = 'r\n\n2026-07-04T00:00:00Z\n/blob/acct/container/file.json\n\n\nhttps\n2022-11-02\nb\n\n\n\n\n\n\n';
    const ours = await hmacSha256(keyBytes, message);
    const expected = createHmac('sha256', Buffer.from(keyBytes)).update(message, 'utf8').digest();
    expect(Buffer.from(ours).equals(expected)).toBe(true);
  });
});

describe('rsaSha256Sign', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  it('produces a signature node:crypto verifies (RSASSA-PKCS1-v1_5)', async () => {
    const message = 'GOOG4-RSA-SHA256\n20260704T000000Z\n20260704/auto/storage/goog4_request\nabc';
    const sig = await rsaSha256Sign(privateKey, message);
    const verify = createVerify('RSA-SHA256').update(message, 'utf8');
    expect(verify.verify(publicKey, Buffer.from(sig))).toBe(true);
  });

  it('pemToPkcs8Bytes matches node DER output', () => {
    const der = pemToPkcs8Bytes(privateKey);
    const body = privateKey
      .replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '')
      .replace(/\s+/g, '');
    expect(Buffer.from(der).equals(Buffer.from(body, 'base64'))).toBe(true);
  });
});

describe('sha256Hex', () => {
  it('matches node:crypto', async () => {
    expect(await sha256Hex('hello')).toBe(createHash('sha256').update('hello').digest('hex'));
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run functions/__tests__/select.test.ts functions/__tests__/webcrypto.test.ts`
Expected: FAIL — cannot resolve `../lib/storage/select` and `../lib/storage/webcrypto`.

- [ ] **Step 3: Implement**

Create `functions/lib/storage/select.ts`:

```typescript
import { coveredDateFromKey } from '../filenames';
import type { LogFileRef } from './types';

export const MAX_FILES = 120;

/**
 * Provider-independent selection: keep audit files whose covered date falls
 * inside [startDate, endDate], newest first, capped at MAX_FILES.
 */
export function selectLogFiles(
  objects: Array<{ key: string; size: number }>,
  startDate: string,
  endDate: string,
): { selected: Array<Omit<LogFileRef, 'url'>>; truncated: boolean } {
  const matches: Array<Omit<LogFileRef, 'url'>> = [];
  for (const obj of objects) {
    const coveredDate = coveredDateFromKey(obj.key);
    if (coveredDate && coveredDate >= startDate && coveredDate <= endDate) {
      matches.push({ key: obj.key, size: obj.size, coveredDate });
    }
  }
  matches.sort((a, b) => b.coveredDate.localeCompare(a.coveredDate));
  const truncated = matches.length > MAX_FILES;
  return { selected: matches.slice(0, MAX_FILES), truncated };
}
```

Create `functions/lib/storage/webcrypto.ts`:

```typescript
/**
 * Minimal WebCrypto signing helpers shared by the Azure and GCS providers.
 * globalThis.crypto.subtle exists in the Contentful Functions runtime and in
 * Node 20 (vitest). atob/btoa exist in both.
 */

export function base64Decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function base64Encode(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function base64UrlEncode(bytes: Uint8Array): string {
  return base64Encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function pemToPkcs8Bytes(pem: string): Uint8Array {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '');
  return base64Decode(body);
}

const encoder = new TextEncoder();

export async function hmacSha256(keyBytes: Uint8Array, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes as unknown as ArrayBuffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return new Uint8Array(sig);
}

export async function rsaSha256Sign(pkcs8Pem: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToPkcs8Bytes(pkcs8Pem) as unknown as ArrayBuffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(message));
  return new Uint8Array(sig);
}

export async function sha256Hex(message: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(message));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
```

- [ ] **Step 4: Refactor `s3.ts` to use the shared selection**

In `functions/lib/storage/s3.ts`: replace the `MAX_FILES` constant, the match-collection loop's filtering/sort/cap with `selectLogFiles`. The listing method becomes:

```typescript
import { MAX_FILES, selectLogFiles } from './select';
// keep the existing imports; DELETE the local `export const MAX_FILES = 120;`
// and the coveredDateFromKey import if now unused. Re-export for the existing test:
export { MAX_FILES };
```

and inside `listLogFiles`, collect raw objects then delegate:

```typescript
  async listLogFiles(startDate: string, endDate: string): Promise<ListResult> {
    const s3 = await this.getClient(this.cfg);
    const prefix = `${this.cfg.prefix ?? ''}contentful-audit-`;
    const objects: Array<{ key: string; size: number }> = [];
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
        if (obj.Key) objects.push({ key: obj.Key, size: obj.Size ?? 0 });
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);

    const { selected, truncated } = selectLogFiles(objects, startDate, endDate);
    const files = await Promise.all(
      selected.map(async (m) => ({
        ...m,
        url: await this.presign(s3, this.cfg.bucketName, m.key),
      })),
    );
    return { files, truncated };
  }
```

- [ ] **Step 5: Run the full function suite**

Run: `npx vitest run functions`
Expected: previous 12 broker/s3/filenames tests still pass + new select (2) + webcrypto (5) = 19 passed. The unchanged `s3.test.ts` passing proves the refactor preserved behavior.

- [ ] **Step 6: Commit**

```bash
git add audit-log-viewer/functions && git commit -m "feat: shared file-selection and WebCrypto signing helpers

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 2: Provider config types, factory, provider-aware broker

**Files:**
- Modify: `functions/lib/storage/types.ts`, `functions/auditLogBroker.ts`
- Create: `functions/lib/storage/factory.ts`
- Test: extend `functions/__tests__/auditLogBroker.test.ts`

**Interfaces:**
- Consumes: `S3LogStorage` (existing), `LogStorageProvider`.
- Produces (used by Tasks 3–6):
  - In `types.ts` (append; existing `StorageConfig` untouched — it remains the S3 shape):

```typescript
export interface AzureConfig {
  azureAccountName: string;
  azureContainerName: string;
  prefix?: string;
  azureAccountKey: string; // base64 account key — Secret installation parameter
}

export interface GcsConfig {
  gcsBucketName: string;
  prefix?: string;
  gcsServiceAccountKey: string; // full service-account JSON — Secret installation parameter
}

export type ProviderConfig =
  | ({ provider: 's3' } & StorageConfig)
  | ({ provider: 'azure' } & AzureConfig)
  | ({ provider: 'gcs' } & GcsConfig);
```

  - `factory.ts`: `createStorage(cfg: ProviderConfig): LogStorageProvider`.
  - Broker: `makeHandler(storageFactory: (cfg: ProviderConfig) => LogStorageProvider = createStorage)`; `readConfig` validates per selected provider; missing/absent `provider` ⇒ `'s3'`; unknown provider string ⇒ `{ ok:false, error: 'Unknown storage provider "<value>"' }`; invalid GCS JSON ⇒ `{ ok:false, error: 'gcsServiceAccountKey is not valid service-account JSON (expected client_email and private_key)' }`.

- [ ] **Step 1: Write the failing tests**

NOTE: Azure/GCS provider classes don't exist yet — the factory in this task wires only S3 and throws `new Error('provider not implemented: <p>')` for the others; Tasks 3–4 replace those throws. Tests here exercise routing/validation with injected fakes, so nothing depends on the real classes.

Append to `functions/__tests__/auditLogBroker.test.ts`:

```typescript
describe('provider routing and validation', () => {
  const listLogFiles = vi.fn(async () => ({ files: [], truncated: false }));

  it('defaults to s3 when provider is absent and routes the s3 config', async () => {
    const factory = vi.fn(() => ({ listLogFiles }));
    const handler = makeHandler(factory);
    await handler(event({ startDate: '2026-06-01', endDate: '2026-06-10' }), context(goodParams));
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ provider: 's3', bucketName: 'b' }));
  });

  it('routes azure config when provider=azure', async () => {
    const factory = vi.fn(() => ({ listLogFiles }));
    const handler = makeHandler(factory);
    const res = await handler(
      event({ startDate: '2026-06-01', endDate: '2026-06-10' }),
      context({
        provider: 'azure',
        azureAccountName: 'acct',
        azureContainerName: 'logs',
        azureAccountKey: 'a2V5',
      }),
    );
    expect(res).toEqual({ ok: true, files: [], truncated: false });
    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'azure', azureAccountName: 'acct' }),
    );
  });

  it('reports azure missing params by name', async () => {
    const handler = makeHandler(() => ({ listLogFiles }));
    const res = (await handler(
      event({ startDate: '2026-06-01', endDate: '2026-06-10' }),
      context({ provider: 'azure', azureAccountName: 'acct' }),
    )) as { ok: boolean; error: string };
    expect(res.ok).toBe(false);
    expect(res.error).toContain('azureContainerName');
  });

  it('validates gcs service-account JSON shape', async () => {
    const handler = makeHandler(() => ({ listLogFiles }));
    const res = (await handler(
      event({ startDate: '2026-06-01', endDate: '2026-06-10' }),
      context({ provider: 'gcs', gcsBucketName: 'b', gcsServiceAccountKey: '{"nope":1}' }),
    )) as { ok: boolean; error: string };
    expect(res.ok).toBe(false);
    expect(res.error).toContain('client_email');
  });

  it('accepts valid gcs params', async () => {
    const factory = vi.fn(() => ({ listLogFiles }));
    const handler = makeHandler(factory);
    const key = JSON.stringify({ client_email: 'x@y.iam.gserviceaccount.com', private_key: 'PEM' });
    const res = await handler(
      event({ startDate: '2026-06-01', endDate: '2026-06-10' }),
      context({ provider: 'gcs', gcsBucketName: 'b', gcsServiceAccountKey: key }),
    );
    expect(res).toEqual({ ok: true, files: [], truncated: false });
  });

  it('rejects unknown providers cleanly', async () => {
    const handler = makeHandler(() => ({ listLogFiles }));
    const res = (await handler(
      event({ startDate: '2026-06-01', endDate: '2026-06-10' }),
      context({ provider: 'ftp' }),
    )) as { ok: boolean; error: string };
    expect(res.ok).toBe(false);
    expect(res.error).toContain('Unknown storage provider');
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run functions/__tests__/auditLogBroker.test.ts`
Expected: FAIL — the new describe block fails (existing 4 tests still pass; factory currently typed for `StorageConfig` and provider routing absent).

- [ ] **Step 3: Implement**

Append the `AzureConfig`/`GcsConfig`/`ProviderConfig` block above to `functions/lib/storage/types.ts`.

Create `functions/lib/storage/factory.ts`:

```typescript
import { S3LogStorage } from './s3';
import type { LogStorageProvider, ProviderConfig } from './types';

/** Single seam through which the handler obtains a provider. */
export function createStorage(cfg: ProviderConfig): LogStorageProvider {
  switch (cfg.provider) {
    case 's3':
      return new S3LogStorage(cfg);
    case 'azure':
      throw new Error('provider not implemented: azure'); // replaced in Task 3
    case 'gcs':
      throw new Error('provider not implemented: gcs'); // replaced in Task 4
  }
}
```

Replace `readConfig` and the factory typing in `functions/auditLogBroker.ts`:

```typescript
import type { FunctionEventHandler } from '@contentful/node-apps-toolkit';
import type {
  AppActionRequest,
  FunctionEventContext,
  FunctionTypeEnum,
} from '@contentful/node-apps-toolkit/lib/requests/typings';
import { createStorage } from './lib/storage/factory';
import type { LogStorageProvider, ProviderConfig } from './lib/storage/types';

type ActionParams = { startDate: string; endDate: string };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const REQUIRED_BY_PROVIDER = {
  s3: ['bucketName', 'region', 'awsAccessKeyId', 'awsSecretAccessKey'],
  azure: ['azureAccountName', 'azureContainerName', 'azureAccountKey'],
  gcs: ['gcsBucketName', 'gcsServiceAccountKey'],
} as const;

function readConfig(params: Record<string, unknown>): ProviderConfig | { configError: string } {
  const p = params as Record<string, string | undefined>;
  const provider = p.provider || 's3';
  if (provider !== 's3' && provider !== 'azure' && provider !== 'gcs') {
    return { configError: `Unknown storage provider "${provider}"` };
  }
  for (const key of REQUIRED_BY_PROVIDER[provider]) {
    if (typeof p[key] !== 'string' || p[key] === '') {
      return { configError: `App is not configured: missing installation parameter "${key}"` };
    }
  }
  if (provider === 'gcs') {
    try {
      const parsed = JSON.parse(p.gcsServiceAccountKey!);
      if (!parsed.client_email || !parsed.private_key) throw new Error('missing fields');
    } catch {
      return {
        configError:
          'gcsServiceAccountKey is not valid service-account JSON (expected client_email and private_key)',
      };
    }
  }
  const prefix = p.prefix || undefined;
  if (provider === 'azure') {
    return {
      provider,
      azureAccountName: p.azureAccountName!,
      azureContainerName: p.azureContainerName!,
      azureAccountKey: p.azureAccountKey!,
      prefix,
    };
  }
  if (provider === 'gcs') {
    return { provider, gcsBucketName: p.gcsBucketName!, gcsServiceAccountKey: p.gcsServiceAccountKey!, prefix };
  }
  return {
    provider,
    bucketName: p.bucketName!,
    region: p.region!,
    prefix,
    roleArn: p.roleArn || undefined,
    externalId: p.externalId || undefined,
    awsAccessKeyId: p.awsAccessKeyId!,
    awsSecretAccessKey: p.awsSecretAccessKey!,
  };
}

type StorageFactory = (cfg: ProviderConfig) => LogStorageProvider;

export const makeHandler =
  (storageFactory: StorageFactory = createStorage): FunctionEventHandler<FunctionTypeEnum.AppActionCall> =>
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

(The existing S3 tests in this file keep passing: `readConfig` produces the same S3 fields plus `provider: 's3'`, and the first routing test pins that.)

- [ ] **Step 4: Run the full function suite**

Run: `npx vitest run functions`
Expected: all pass (19 from Task 1 state + 6 new broker tests = 25; the original 4 broker tests still green).

- [ ] **Step 5: Commit**

```bash
git add audit-log-viewer/functions && git commit -m "feat: provider config union, storage factory, provider-aware broker

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 3: Azure Blob provider

**Files:**
- Create: `functions/lib/storage/azure.ts`
- Modify: `functions/lib/storage/factory.ts` (replace the azure throw)
- Test: `functions/__tests__/azure.test.ts`

**Interfaces:**
- Consumes: `AzureConfig`, `ListResult`, `LogStorageProvider` (types.ts), `selectLogFiles` (select.ts), `hmacSha256`/`base64Decode`/`base64Encode` (webcrypto.ts), `DOMParser` from `@xmldom/xmldom`.
- Produces: `class AzureLogStorage implements LogStorageProvider` with `constructor(cfg: AzureConfig, deps?: { fetchFn?: typeof fetch; now?: () => Date })`; exported pure pieces `AZURE_SAS_VERSION = '2022-11-02'`, `azureSasStringToSign(i: AzureSasInput): string`, `azureMintSas(accountKeyBase64: string, i: AzureSasInput): Promise<string>` where `AzureSasInput = { permissions: 'r' | 'l'; resource: 'b' | 'c'; canonicalizedResource: string; expiryIso: string }`.

- [ ] **Step 1: Write the failing tests**

Create `functions/__tests__/azure.test.ts`:

```typescript
// @vitest-environment node
import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AZURE_SAS_VERSION, AzureLogStorage, azureMintSas, azureSasStringToSign } from '../lib/storage/azure';
import { createStorage } from '../lib/storage/factory';
import type { AzureConfig } from '../lib/storage/types';

const cfg: AzureConfig = {
  azureAccountName: 'acct',
  azureContainerName: 'logs',
  azureAccountKey: Buffer.from('super-secret-account-key').toString('base64'),
};

const key = (yyyymmdd: string) => `contentful-audit-org1-${yyyymmdd}T040000000Z.json`;

const listXml = (names: string[], nextMarker = '') => `<?xml version="1.0" encoding="utf-8"?>
<EnumerationResults ServiceEndpoint="https://acct.blob.core.windows.net/" ContainerName="logs">
  <Blobs>${names
    .map(
      (n) => `<Blob><Name>${n}</Name><Properties><Content-Length>42</Content-Length></Properties></Blob>`,
    )
    .join('')}</Blobs>
  <NextMarker>${nextMarker}</NextMarker>
</EnumerationResults>`;

describe('azureSasStringToSign', () => {
  it('produces the documented 16-field service-SAS string', () => {
    const s = azureSasStringToSign({
      permissions: 'r',
      resource: 'b',
      canonicalizedResource: '/blob/acct/logs/file.json',
      expiryIso: '2026-07-04T00:15:00Z',
    });
    expect(s).toBe(
      'r\n\n2026-07-04T00:15:00Z\n/blob/acct/logs/file.json\n\n\nhttps\n' +
        AZURE_SAS_VERSION +
        '\nb\n\n\n\n\n\n\n',
    );
    expect(s.split('\n')).toHaveLength(16);
  });
});

describe('azureMintSas', () => {
  it('signs with HMAC-SHA256 of the base64-decoded key (verified via node:crypto)', async () => {
    const input = {
      permissions: 'l' as const,
      resource: 'c' as const,
      canonicalizedResource: '/blob/acct/logs',
      expiryIso: '2026-07-04T00:15:00Z',
    };
    const sas = new URLSearchParams(await azureMintSas(cfg.azureAccountKey, input));
    expect(sas.get('sv')).toBe(AZURE_SAS_VERSION);
    expect(sas.get('sp')).toBe('l');
    expect(sas.get('sr')).toBe('c');
    expect(sas.get('spr')).toBe('https');
    expect(sas.get('se')).toBe('2026-07-04T00:15:00Z');
    const expected = createHmac('sha256', Buffer.from(cfg.azureAccountKey, 'base64'))
      .update(azureSasStringToSign(input), 'utf8')
      .digest('base64');
    expect(sas.get('sig')).toBe(expected);
  });
});

describe('AzureLogStorage.listLogFiles', () => {
  const now = () => new Date('2026-07-04T00:00:00.000Z');

  it('paginates via NextMarker, filters by covered date, returns SAS URLs', async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, text: async () => listXml([key('20260603')], 'M1') })
      .mockResolvedValueOnce({ ok: true, text: async () => listXml([key('20260605'), 'noise.txt']) });
    const storage = new AzureLogStorage(cfg, { fetchFn: fetchFn as unknown as typeof fetch, now });
    const { files, truncated } = await storage.listLogFiles('2026-06-01', '2026-06-10');

    expect(fetchFn).toHaveBeenCalledTimes(2);
    const firstUrl: string = fetchFn.mock.calls[0][0];
    expect(firstUrl).toContain('https://acct.blob.core.windows.net/logs?restype=container&comp=list');
    expect(firstUrl).toContain('prefix=contentful-audit-');
    const secondUrl: string = fetchFn.mock.calls[1][0];
    expect(secondUrl).toContain('marker=M1');

    expect(truncated).toBe(false);
    expect(files.map((f) => f.coveredDate)).toEqual(['2026-06-04', '2026-06-02']); // newest first
    for (const f of files) {
      expect(f.url).toContain(`https://acct.blob.core.windows.net/logs/${f.key}?`);
      expect(f.url).toContain('sp=r');
      expect(f.url).toContain('sr=b');
      expect(f.url).toContain('se=2026-07-04T00%3A15%3A00Z'); // now + 900s, URL-encoded
      expect(f.url).toContain('sig=');
    }
  });

  it('honors the configured prefix', async () => {
    const fetchFn = vi.fn().mockResolvedValue({ ok: true, text: async () => listXml([]) });
    await new AzureLogStorage({ ...cfg, prefix: 'audit/' }, { fetchFn: fetchFn as unknown as typeof fetch, now })
      .listLogFiles('2026-06-01', '2026-06-10');
    expect(fetchFn.mock.calls[0][0]).toContain(`prefix=${encodeURIComponent('audit/contentful-audit-')}`);
  });

  it('throws a clean error on non-200', async () => {
    const fetchFn = vi.fn().mockResolvedValue({ ok: false, status: 403, text: async () => '' });
    await expect(
      new AzureLogStorage(cfg, { fetchFn: fetchFn as unknown as typeof fetch, now }).listLogFiles(
        '2026-06-01',
        '2026-06-10',
      ),
    ).rejects.toThrow('Azure list failed: HTTP 403');
  });
});

describe('factory', () => {
  it('routes provider=azure to AzureLogStorage', () => {
    expect(createStorage({ provider: 'azure', ...cfg })).toBeInstanceOf(AzureLogStorage);
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run functions/__tests__/azure.test.ts`
Expected: FAIL — cannot resolve `../lib/storage/azure`.

- [ ] **Step 3: Implement**

Create `functions/lib/storage/azure.ts`:

```typescript
import { DOMParser } from '@xmldom/xmldom';
import { selectLogFiles } from './select';
import { base64Decode, base64Encode, hmacSha256 } from './webcrypto';
import type { AzureConfig, ListResult, LogStorageProvider } from './types';

export const AZURE_SAS_VERSION = '2022-11-02';
const URL_TTL_SECONDS = 900;

export interface AzureSasInput {
  permissions: 'r' | 'l';
  resource: 'b' | 'c';
  /** /blob/{account}/{container}[/{blobName}] */
  canonicalizedResource: string;
  /** ISO-8601 without milliseconds, e.g. 2026-07-04T00:15:00Z */
  expiryIso: string;
}

/**
 * Service-SAS string-to-sign for the blob service, version 2020-12-06+.
 * Sixteen newline-separated fields; we leave start time, identifier, IP,
 * snapshot time, encryption scope and the five response-header overrides
 * empty. https://learn.microsoft.com/rest/api/storageservices/create-service-sas
 */
export function azureSasStringToSign(i: AzureSasInput): string {
  return [
    i.permissions, // signedPermissions (sp)
    '', // signedStart (st)
    i.expiryIso, // signedExpiry (se)
    i.canonicalizedResource,
    '', // signedIdentifier
    '', // signedIP
    'https', // signedProtocol (spr)
    AZURE_SAS_VERSION, // signedVersion (sv)
    i.resource, // signedResource (sr)
    '', // signedSnapshotTime
    '', // signedEncryptionScope
    '', // rscc
    '', // rscd
    '', // rsce
    '', // rscl
    '', // rsct
  ].join('\n');
}

/** Returns the SAS query string (sv/spr/se/sr/sp/sig). */
export async function azureMintSas(accountKeyBase64: string, i: AzureSasInput): Promise<string> {
  const sig = await hmacSha256(base64Decode(accountKeyBase64), azureSasStringToSign(i));
  const q = new URLSearchParams({
    sv: AZURE_SAS_VERSION,
    spr: 'https',
    se: i.expiryIso,
    sr: i.resource,
    sp: i.permissions,
    sig: base64Encode(sig),
  });
  return q.toString();
}

type Deps = { fetchFn?: typeof fetch; now?: () => Date };

export class AzureLogStorage implements LogStorageProvider {
  private readonly fetchFn: typeof fetch;
  private readonly now: () => Date;

  constructor(
    private readonly cfg: AzureConfig,
    deps: Deps = {},
  ) {
    this.fetchFn = deps.fetchFn ?? fetch;
    this.now = deps.now ?? (() => new Date());
  }

  private containerUrl(): string {
    return `https://${this.cfg.azureAccountName}.blob.core.windows.net/${this.cfg.azureContainerName}`;
  }

  private containerResource(): string {
    return `/blob/${this.cfg.azureAccountName}/${this.cfg.azureContainerName}`;
  }

  private expiryIso(): string {
    return new Date(this.now().getTime() + URL_TTL_SECONDS * 1000)
      .toISOString()
      .replace(/\.\d{3}Z$/, 'Z');
  }

  async listLogFiles(startDate: string, endDate: string): Promise<ListResult> {
    const prefix = `${this.cfg.prefix ?? ''}contentful-audit-`;
    const expiryIso = this.expiryIso();
    const listSas = await azureMintSas(this.cfg.azureAccountKey, {
      permissions: 'l',
      resource: 'c',
      canonicalizedResource: this.containerResource(),
      expiryIso,
    });

    const objects: Array<{ key: string; size: number }> = [];
    let marker = '';
    do {
      const url =
        `${this.containerUrl()}?restype=container&comp=list` +
        `&prefix=${encodeURIComponent(prefix)}` +
        (marker ? `&marker=${encodeURIComponent(marker)}` : '') +
        `&${listSas}`;
      const res = await this.fetchFn(url);
      if (!res.ok) throw new Error(`Azure list failed: HTTP ${res.status}`);
      const doc = new DOMParser().parseFromString(await res.text(), 'text/xml');
      const blobs = doc.getElementsByTagName('Blob');
      for (let i = 0; i < blobs.length; i++) {
        const blob = blobs.item(i);
        const name = blob?.getElementsByTagName('Name').item(0)?.textContent ?? '';
        const size = Number(
          blob?.getElementsByTagName('Content-Length').item(0)?.textContent ?? '0',
        );
        if (name) objects.push({ key: name, size });
      }
      marker = doc.getElementsByTagName('NextMarker').item(0)?.textContent?.trim() ?? '';
    } while (marker);

    const { selected, truncated } = selectLogFiles(objects, startDate, endDate);
    const files = await Promise.all(
      selected.map(async (m) => ({
        ...m,
        url:
          `${this.containerUrl()}/${m.key.split('/').map(encodeURIComponent).join('/')}?` +
          (await azureMintSas(this.cfg.azureAccountKey, {
            permissions: 'r',
            resource: 'b',
            canonicalizedResource: `${this.containerResource()}/${m.key}`,
            expiryIso,
          })),
      })),
    );
    return { files, truncated };
  }
}
```

In `functions/lib/storage/factory.ts`, replace the azure case:

```typescript
import { AzureLogStorage } from './azure';
// ...
    case 'azure':
      return new AzureLogStorage(cfg);
```

- [ ] **Step 4: Run the full function suite**

Run: `npx vitest run functions`
Expected: all pass (25 + 7 new azure = 32).

- [ ] **Step 5: Commit**

```bash
git add audit-log-viewer/functions && git commit -m "feat: Azure Blob provider — account-key SAS listing and per-blob read URLs

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 4: GCS provider

**Files:**
- Create: `functions/lib/storage/gcs.ts`
- Modify: `functions/lib/storage/factory.ts` (replace the gcs throw)
- Test: `functions/__tests__/gcs.test.ts`

**Interfaces:**
- Consumes: `GcsConfig`, `ListResult`, `LogStorageProvider`, `selectLogFiles`, `rsaSha256Sign`/`sha256Hex`/`base64UrlEncode` (webcrypto.ts).
- Produces: `class GcsLogStorage implements LogStorageProvider` with `constructor(cfg: GcsConfig, deps?: { fetchFn?: typeof fetch; now?: () => Date })`; exported pure pieces `GcsKey = { client_email: string; private_key: string }`, `gcsDatestamps(now: Date): { date: string; timestamp: string }`, `gcsCanonicalQuery(key, now, expires?)`, `gcsResourcePath(bucket, object)`, `gcsCanonicalRequest(path, canonicalQuery)`, `gcsStringToSign(timestamp, date, canonicalRequestHashHex)`, `gcsSignedUrl(key, bucket, object, now): Promise<string>`, `gcsAccessToken(key, fetchFn, now): Promise<string>`.

- [ ] **Step 1: Write the failing tests**

Create `functions/__tests__/gcs.test.ts`:

```typescript
// @vitest-environment node
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createStorage } from '../lib/storage/factory';
import {
  GcsLogStorage,
  gcsAccessToken,
  gcsCanonicalQuery,
  gcsCanonicalRequest,
  gcsDatestamps,
  gcsResourcePath,
  gcsSignedUrl,
  gcsStringToSign,
} from '../lib/storage/gcs';
import { sha256Hex } from '../lib/storage/webcrypto';
import type { GcsConfig } from '../lib/storage/types';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const saKey = { client_email: 'reader@proj.iam.gserviceaccount.com', private_key: privateKey };
const cfg: GcsConfig = {
  gcsBucketName: 'my-logs',
  gcsServiceAccountKey: JSON.stringify(saKey),
};
const NOW = new Date('2026-07-04T01:02:03.000Z');
const key = (yyyymmdd: string) => `contentful-audit-org1-${yyyymmdd}T040000000Z.json`;

describe('V4 signing pieces (documented formats)', () => {
  it('datestamps', () => {
    expect(gcsDatestamps(NOW)).toEqual({ date: '20260704', timestamp: '20260704T010203Z' });
  });

  it('canonical query is alphabetical with encoded credential', () => {
    expect(gcsCanonicalQuery(saKey, NOW)).toBe(
      'X-Goog-Algorithm=GOOG4-RSA-SHA256' +
        '&X-Goog-Credential=reader%40proj.iam.gserviceaccount.com%2F20260704%2Fauto%2Fstorage%2Fgoog4_request' +
        '&X-Goog-Date=20260704T010203Z' +
        '&X-Goog-Expires=900' +
        '&X-Goog-SignedHeaders=host',
    );
  });

  it('canonical request has the documented 7 lines', () => {
    const cr = gcsCanonicalRequest('/my-logs/a%20b.json', 'Q=1');
    expect(cr).toBe('GET\n/my-logs/a%20b.json\nQ=1\nhost:storage.googleapis.com\n\nhost\nUNSIGNED-PAYLOAD');
  });

  it('string-to-sign has the documented 4 lines', () => {
    expect(gcsStringToSign('20260704T010203Z', '20260704', 'deadbeef')).toBe(
      'GOOG4-RSA-SHA256\n20260704T010203Z\n20260704/auto/storage/goog4_request\ndeadbeef',
    );
  });

  it('resource path encodes segments but keeps slashes', () => {
    expect(gcsResourcePath('b', 'audit/file name.json')).toBe('/b/audit/file%20name.json');
  });
});

describe('gcsSignedUrl', () => {
  it('produces a URL whose signature node:crypto verifies end-to-end', async () => {
    const url = new URL(await gcsSignedUrl(saKey, 'my-logs', 'x.json', NOW));
    const sigHex = url.searchParams.get('X-Goog-Signature')!;
    url.searchParams.delete('X-Goog-Signature');
    const canonicalQuery = url.search.slice(1);
    const { date, timestamp } = gcsDatestamps(NOW);
    const hash = await sha256Hex(gcsCanonicalRequest(url.pathname, canonicalQuery));
    const verify = createVerify('RSA-SHA256').update(gcsStringToSign(timestamp, date, hash), 'utf8');
    expect(verify.verify(publicKey, Buffer.from(sigHex, 'hex'))).toBe(true);
  });
});

describe('gcsAccessToken', () => {
  it('sends an RS256 JWT grant that node:crypto verifies, returns the token', async () => {
    const fetchFn = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ access_token: 'tok' }) });
    const token = await gcsAccessToken(saKey, fetchFn as unknown as typeof fetch, NOW);
    expect(token).toBe('tok');
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe('https://oauth2.googleapis.com/token');
    const assertion = new URLSearchParams(init.body).get('assertion')!;
    const [h, c, s] = assertion.split('.');
    const fromUrl = (x: string) => Buffer.from(x.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    expect(JSON.parse(fromUrl(h).toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    const claims = JSON.parse(fromUrl(c).toString());
    expect(claims.iss).toBe(saKey.client_email);
    expect(claims.aud).toBe('https://oauth2.googleapis.com/token');
    expect(claims.exp - claims.iat).toBe(3600);
    const verify = createVerify('RSA-SHA256').update(`${h}.${c}`, 'utf8');
    expect(verify.verify(publicKey, fromUrl(s))).toBe(true);
  });

  it('throws cleanly on exchange failure', async () => {
    const fetchFn = vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({}) });
    await expect(gcsAccessToken(saKey, fetchFn as unknown as typeof fetch, NOW)).rejects.toThrow(
      'GCS token exchange failed: HTTP 401',
    );
  });
});

describe('GcsLogStorage.listLogFiles', () => {
  const now = () => NOW;

  it('exchanges a token, paginates the JSON API, returns signed URLs', async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: 'tok' }) })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ items: [{ name: key('20260603'), size: '10' }], nextPageToken: 'P2' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ items: [{ name: key('20260605'), size: '20' }, { name: 'noise.txt', size: '1' }] }),
      });
    const storage = new GcsLogStorage(cfg, { fetchFn: fetchFn as unknown as typeof fetch, now });
    const { files, truncated } = await storage.listLogFiles('2026-06-01', '2026-06-10');

    const listUrl1: string = fetchFn.mock.calls[1][0];
    expect(listUrl1).toContain('https://storage.googleapis.com/storage/v1/b/my-logs/o?');
    expect(listUrl1).toContain(`prefix=${encodeURIComponent('contentful-audit-')}`);
    expect(fetchFn.mock.calls[1][1].headers.Authorization).toBe('Bearer tok');
    expect(fetchFn.mock.calls[2][0]).toContain('pageToken=P2');

    expect(truncated).toBe(false);
    expect(files.map((f) => f.coveredDate)).toEqual(['2026-06-04', '2026-06-02']);
    for (const f of files) {
      expect(f.url).toContain(`https://storage.googleapis.com/my-logs/${f.key}?`);
      expect(f.url).toContain('X-Goog-Signature=');
    }
    expect(files[0].size).toBe(20); // numeric coercion of the JSON API's string sizes
  });

  it('throws a clean error on list failure', async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: 'tok' }) })
      .mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({}) });
    await expect(
      new GcsLogStorage(cfg, { fetchFn: fetchFn as unknown as typeof fetch, now }).listLogFiles(
        '2026-06-01',
        '2026-06-10',
      ),
    ).rejects.toThrow('GCS list failed: HTTP 403');
  });
});

describe('factory', () => {
  it('routes provider=gcs to GcsLogStorage', () => {
    expect(createStorage({ provider: 'gcs', ...cfg })).toBeInstanceOf(GcsLogStorage);
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run functions/__tests__/gcs.test.ts`
Expected: FAIL — cannot resolve `../lib/storage/gcs`.

- [ ] **Step 3: Implement**

Create `functions/lib/storage/gcs.ts`:

```typescript
import { selectLogFiles } from './select';
import { base64UrlEncode, rsaSha256Sign, sha256Hex } from './webcrypto';
import type { GcsConfig, ListResult, LogStorageProvider } from './types';

const HOST = 'storage.googleapis.com';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/devstorage.read_only';
const URL_TTL_SECONDS = 900;
const encoder = new TextEncoder();

export interface GcsKey {
  client_email: string;
  private_key: string;
}

export function gcsDatestamps(now: Date): { date: string; timestamp: string } {
  const iso = now.toISOString(); // 2026-07-04T01:02:03.000Z
  const date = iso.slice(0, 10).replace(/-/g, '');
  return { date, timestamp: `${date}T${iso.slice(11, 19).replace(/:/g, '')}Z` };
}

/** V4 canonical query (already alphabetical). https://cloud.google.com/storage/docs/access-control/signed-urls */
export function gcsCanonicalQuery(key: GcsKey, now: Date, expires = URL_TTL_SECONDS): string {
  const { date, timestamp } = gcsDatestamps(now);
  const credential = `${key.client_email}/${date}/auto/storage/goog4_request`;
  return (
    'X-Goog-Algorithm=GOOG4-RSA-SHA256' +
    `&X-Goog-Credential=${encodeURIComponent(credential)}` +
    `&X-Goog-Date=${timestamp}` +
    `&X-Goog-Expires=${expires}` +
    '&X-Goog-SignedHeaders=host'
  );
}

export function gcsResourcePath(bucket: string, object: string): string {
  return `/${bucket}/${object.split('/').map(encodeURIComponent).join('/')}`;
}

export function gcsCanonicalRequest(path: string, canonicalQuery: string): string {
  return ['GET', path, canonicalQuery, `host:${HOST}`, '', 'host', 'UNSIGNED-PAYLOAD'].join('\n');
}

export function gcsStringToSign(timestamp: string, date: string, canonicalRequestHashHex: string): string {
  return ['GOOG4-RSA-SHA256', timestamp, `${date}/auto/storage/goog4_request`, canonicalRequestHashHex].join('\n');
}

const toHex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function gcsSignedUrl(key: GcsKey, bucket: string, object: string, now: Date): Promise<string> {
  const { date, timestamp } = gcsDatestamps(now);
  const path = gcsResourcePath(bucket, object);
  const query = gcsCanonicalQuery(key, now);
  const hash = await sha256Hex(gcsCanonicalRequest(path, query));
  const sig = await rsaSha256Sign(key.private_key, gcsStringToSign(timestamp, date, hash));
  return `https://${HOST}${path}?${query}&X-Goog-Signature=${toHex(sig)}`;
}

export async function gcsAccessToken(key: GcsKey, fetchFn: typeof fetch, now: Date): Promise<string> {
  const iat = Math.floor(now.getTime() / 1000);
  const header = base64UrlEncode(encoder.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claims = base64UrlEncode(
    encoder.encode(
      JSON.stringify({ iss: key.client_email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 }),
    ),
  );
  const unsigned = `${header}.${claims}`;
  const assertion = `${unsigned}.${base64UrlEncode(await rsaSha256Sign(key.private_key, unsigned))}`;
  const res = await fetchFn(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body:
      `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}` +
      `&assertion=${assertion}`,
  });
  if (!res.ok) throw new Error(`GCS token exchange failed: HTTP ${res.status}`);
  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) throw new Error('GCS token exchange returned no access_token');
  return data.access_token;
}

type Deps = { fetchFn?: typeof fetch; now?: () => Date };

export class GcsLogStorage implements LogStorageProvider {
  private readonly fetchFn: typeof fetch;
  private readonly now: () => Date;
  private readonly key: GcsKey;

  constructor(
    private readonly cfg: GcsConfig,
    deps: Deps = {},
  ) {
    this.fetchFn = deps.fetchFn ?? fetch;
    this.now = deps.now ?? (() => new Date());
    this.key = JSON.parse(cfg.gcsServiceAccountKey) as GcsKey; // shape pre-validated by readConfig
  }

  async listLogFiles(startDate: string, endDate: string): Promise<ListResult> {
    const now = this.now();
    const token = await gcsAccessToken(this.key, this.fetchFn, now);
    const prefix = `${this.cfg.prefix ?? ''}contentful-audit-`;

    const objects: Array<{ key: string; size: number }> = [];
    let pageToken = '';
    do {
      const url =
        `https://${HOST}/storage/v1/b/${encodeURIComponent(this.cfg.gcsBucketName)}/o` +
        `?prefix=${encodeURIComponent(prefix)}&fields=${encodeURIComponent('items(name,size),nextPageToken')}` +
        (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
      const res = await this.fetchFn(url, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error(`GCS list failed: HTTP ${res.status}`);
      const data = (await res.json()) as {
        items?: Array<{ name: string; size?: string | number }>;
        nextPageToken?: string;
      };
      for (const item of data.items ?? []) {
        if (item.name) objects.push({ key: item.name, size: Number(item.size ?? 0) });
      }
      pageToken = data.nextPageToken ?? '';
    } while (pageToken);

    const { selected, truncated } = selectLogFiles(objects, startDate, endDate);
    const files = await Promise.all(
      selected.map(async (m) => ({
        ...m,
        url: await gcsSignedUrl(this.key, this.cfg.gcsBucketName, m.key, now),
      })),
    );
    return { files, truncated };
  }
}
```

In `functions/lib/storage/factory.ts`, replace the gcs case:

```typescript
import { GcsLogStorage } from './gcs';
// ...
    case 'gcs':
      return new GcsLogStorage(cfg);
```

- [ ] **Step 4: Run the full function suite**

Run: `npx vitest run functions`
Expected: all pass (32 + 10 new gcs = 42).

- [ ] **Step 5: Commit**

```bash
git add audit-log-viewer/functions && git commit -m "feat: GCS provider — JWT-grant listing and V4 signed URLs

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 5: Manifest + registration scripts

**Files:**
- Modify: `contentful-app-manifest.json`, `scripts/configure-app.mjs`, `scripts/install-app.mjs`

**Interfaces:**
- Consumes: parameter ids from Global Constraints.
- Produces: manifest egress for Azure/GCS hosts; installation-parameter definitions for the new params; `install-app` support for `PROVIDER=azure|gcs` with `AZURE_ACCOUNT_NAME`, `AZURE_CONTAINER_NAME`, `AZURE_ACCOUNT_KEY`, `GCS_BUCKET_NAME`, `GCS_SERVICE_ACCOUNT_KEY_FILE` (path to the JSON key file — the file content is read, never logged) env vars.

- [ ] **Step 1: Manifest**

In `contentful-app-manifest.json`, replace the `allowNetworks` array with:

```json
      "allowNetworks": [
        "*.amazonaws.com",
        "*.blob.core.windows.net",
        "storage.googleapis.com",
        "oauth2.googleapis.com"
      ],
```

- [ ] **Step 2: configure-app.mjs parameter definitions**

In `scripts/configure-app.mjs`, replace the `def.parameters` assignment with:

```javascript
def.parameters = {
  installation: [
    { id: 'provider', name: 'Storage provider (s3 | azure | gcs; empty = s3)', type: 'Symbol' },
    { id: 'prefix', name: 'Object key prefix (optional, must end with /)', type: 'Symbol' },
    // Amazon S3
    { id: 'bucketName', name: 'S3 bucket name', type: 'Symbol' },
    { id: 'region', name: 'AWS region (e.g. eu-west-1)', type: 'Symbol' },
    { id: 'roleArn', name: 'IAM role ARN to assume (optional)', type: 'Symbol' },
    { id: 'externalId', name: 'STS external ID (optional)', type: 'Symbol' },
    { id: 'awsAccessKeyId', name: 'AWS access key ID', type: 'Secret' },
    { id: 'awsSecretAccessKey', name: 'AWS secret access key', type: 'Secret' },
    // Azure Blob Storage
    { id: 'azureAccountName', name: 'Azure storage account name', type: 'Symbol' },
    { id: 'azureContainerName', name: 'Azure container name', type: 'Symbol' },
    { id: 'azureAccountKey', name: 'Azure storage account key', type: 'Secret' },
    // Google Cloud Storage
    { id: 'gcsBucketName', name: 'GCS bucket name', type: 'Symbol' },
    { id: 'gcsServiceAccountKey', name: 'GCS service account key (JSON)', type: 'Secret' },
  ],
};
```

- [ ] **Step 3: install-app.mjs provider support**

Replace the body of `scripts/install-app.mjs` between the imports/comment and the `fetch` call with:

```javascript
const e = process.env;
const provider = (e.PROVIDER || 's3').toLowerCase();

const contentfulRequired = ['CONTENTFUL_ACCESS_TOKEN', 'CONTENTFUL_SPACE_ID', 'CONTENTFUL_APP_DEF_ID'];
const providerRequired = {
  s3: ['AWS_BUCKET_NAME', 'AWS_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'],
  azure: ['AZURE_ACCOUNT_NAME', 'AZURE_CONTAINER_NAME', 'AZURE_ACCOUNT_KEY'],
  gcs: ['GCS_BUCKET_NAME', 'GCS_SERVICE_ACCOUNT_KEY_FILE'],
};
if (!providerRequired[provider]) {
  console.error(`Unknown PROVIDER "${provider}" (use s3, azure or gcs)`);
  process.exit(1);
}
const missing = [...contentfulRequired, ...providerRequired[provider]].filter((k) => !e[k]);
if (missing.length) {
  console.error(`Set ${missing.join(', ')} in .env`);
  process.exit(1);
}

const params = { provider };
if (e.AWS_PREFIX || e.STORAGE_PREFIX) params.prefix = e.STORAGE_PREFIX || e.AWS_PREFIX;
if (provider === 's3') {
  params.bucketName = e.AWS_BUCKET_NAME;
  params.region = e.AWS_REGION;
  params.awsAccessKeyId = e.AWS_ACCESS_KEY_ID;
  params.awsSecretAccessKey = e.AWS_SECRET_ACCESS_KEY;
  if (e.AWS_ROLE_ARN) params.roleArn = e.AWS_ROLE_ARN;
  if (e.AWS_EXTERNAL_ID) params.externalId = e.AWS_EXTERNAL_ID;
} else if (provider === 'azure') {
  params.azureAccountName = e.AZURE_ACCOUNT_NAME;
  params.azureContainerName = e.AZURE_CONTAINER_NAME;
  params.azureAccountKey = e.AZURE_ACCOUNT_KEY;
} else {
  const { readFileSync } = await import('node:fs');
  params.gcsBucketName = e.GCS_BUCKET_NAME;
  params.gcsServiceAccountKey = readFileSync(e.GCS_SERVICE_ACCOUNT_KEY_FILE, 'utf8');
}
```

(The trailing `fetch` PUT and success/error reporting stay exactly as they are.)

- [ ] **Step 4: Verify + commit**

```bash
npm run build       # build-functions validates the manifest
node scripts/configure-app.mjs 2>/dev/null || true   # without env: still exits 1 with the missing-env message
PROVIDER=ftp node scripts/install-app.mjs; test $? -eq 1 && echo GUARD_OK
git add audit-log-viewer/contentful-app-manifest.json audit-log-viewer/scripts
git commit -m "feat: manifest egress and registration for azure/gcs parameters

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

Expected: build OK (manifest accepted), `GUARD_OK` printed.

---

### Task 6: Provider-aware config screen

**Files:**
- Modify: `src/lib/configParams.ts` (full replacement below), `src/locations/ConfigScreen.tsx`
- Test: `src/lib/configParams.test.ts` (full replacement below)

**Interfaces:**
- Consumes: parameter ids from Global Constraints; existing ConfigScreen structure (Notes, Accordion, secret-preserving save semantics, `sdk.notifier.error` validation from the earlier feature work).
- Produces: `Provider = 's3' | 'azure' | 'gcs'`; `ConfigFormState` with all provider fields + `provider`; `buildParametersOnSave(form, saved)` emitting `provider`, `prefix`, and ONLY the selected provider's fields (secret preservation unchanged: typed value wins, else saved value re-sent, else omitted); `missingRequiredParameters(form, saved): string[]` validating only the selected provider's requirements.

- [ ] **Step 1: Replace `src/lib/configParams.test.ts`**

```typescript
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  buildParametersOnSave,
  EGRESS_IPS,
  emptyConfigForm,
  missingRequiredParameters,
  type ConfigFormState,
} from './configParams';

const s3Form = (): ConfigFormState => ({
  ...emptyConfigForm(),
  provider: 's3',
  bucketName: 'my-bucket',
  region: 'eu-west-1',
});

describe('buildParametersOnSave', () => {
  it('always includes provider and only the selected provider fields', () => {
    const out = buildParametersOnSave(
      { ...s3Form(), azureAccountName: 'should-not-leak' },
      {},
    );
    expect(out.provider).toBe('s3');
    expect(out.bucketName).toBe('my-bucket');
    expect(out).not.toHaveProperty('azureAccountName');
    expect(out).not.toHaveProperty('gcsBucketName');
  });

  it('uses newly typed secrets and re-sends saved (redacted) ones when blank', () => {
    const typed = buildParametersOnSave(
      { ...s3Form(), awsAccessKeyId: 'AKIANEW', awsSecretAccessKey: 'new' },
      { awsAccessKeyId: '***', awsSecretAccessKey: '***' },
    );
    expect(typed.awsAccessKeyId).toBe('AKIANEW');
    const preserved = buildParametersOnSave(s3Form(), {
      awsAccessKeyId: '<redacted-a>',
      awsSecretAccessKey: '<redacted-b>',
    });
    expect(preserved.awsAccessKeyId).toBe('<redacted-a>');
    expect(preserved.awsSecretAccessKey).toBe('<redacted-b>');
  });

  it('azure form emits azure fields only', () => {
    const out = buildParametersOnSave(
      {
        ...emptyConfigForm(),
        provider: 'azure',
        azureAccountName: 'acct',
        azureContainerName: 'logs',
        azureAccountKey: 'a2V5',
      },
      {},
    );
    expect(out).toEqual({
      provider: 'azure',
      prefix: '',
      azureAccountName: 'acct',
      azureContainerName: 'logs',
      azureAccountKey: 'a2V5',
    });
  });

  it('gcs form emits gcs fields only, preserving a saved key', () => {
    const out = buildParametersOnSave(
      { ...emptyConfigForm(), provider: 'gcs', gcsBucketName: 'b' },
      { gcsServiceAccountKey: '<redacted>' },
    );
    expect(out).toEqual({
      provider: 'gcs',
      prefix: '',
      gcsBucketName: 'b',
      gcsServiceAccountKey: '<redacted>',
    });
  });
});

describe('missingRequiredParameters', () => {
  it('reports the selected provider requirements only', () => {
    expect(missingRequiredParameters({ ...emptyConfigForm(), provider: 'azure' }, {})).toEqual([
      'azureAccountName',
      'azureContainerName',
      'azureAccountKey',
    ]);
    expect(missingRequiredParameters(emptyConfigForm(), {})).toEqual([
      'bucketName',
      'region',
      'awsAccessKeyId',
      'awsSecretAccessKey',
    ]);
  });

  it('passes when required fields are typed or saved', () => {
    expect(
      missingRequiredParameters(
        { ...emptyConfigForm(), provider: 'gcs', gcsBucketName: 'b' },
        { gcsServiceAccountKey: '<redacted>' },
      ),
    ).toEqual([]);
  });
});

describe('EGRESS_IPS', () => {
  it('is unchanged', () => {
    expect(EGRESS_IPS).toHaveLength(6);
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/lib/configParams.test.ts`
Expected: FAIL — `emptyConfigForm` not exported; provider fields missing.

- [ ] **Step 3: Replace `src/lib/configParams.ts`**

```typescript
export type Provider = 's3' | 'azure' | 'gcs';

export interface ConfigFormState {
  provider: Provider;
  prefix: string;
  // s3
  bucketName: string;
  region: string;
  roleArn: string;
  externalId: string;
  awsAccessKeyId: string;
  awsSecretAccessKey: string;
  // azure
  azureAccountName: string;
  azureContainerName: string;
  azureAccountKey: string;
  // gcs
  gcsBucketName: string;
  gcsServiceAccountKey: string;
}

export function emptyConfigForm(): ConfigFormState {
  return {
    provider: 's3',
    prefix: '',
    bucketName: '',
    region: '',
    roleArn: '',
    externalId: '',
    awsAccessKeyId: '',
    awsSecretAccessKey: '',
    azureAccountName: '',
    azureContainerName: '',
    azureAccountKey: '',
    gcsBucketName: '',
    gcsServiceAccountKey: '',
  };
}

const TEXT_FIELDS: Record<Provider, Array<keyof ConfigFormState>> = {
  s3: ['bucketName', 'region', 'roleArn', 'externalId'],
  azure: ['azureAccountName', 'azureContainerName'],
  gcs: ['gcsBucketName'],
};

export const SECRET_FIELDS: Record<Provider, Array<keyof ConfigFormState>> = {
  s3: ['awsAccessKeyId', 'awsSecretAccessKey'],
  azure: ['azureAccountKey'],
  gcs: ['gcsServiceAccountKey'],
};

const REQUIRED_TEXT: Record<Provider, Array<keyof ConfigFormState>> = {
  s3: ['bucketName', 'region'],
  azure: ['azureAccountName', 'azureContainerName'],
  gcs: ['gcsBucketName'],
};

/**
 * Emit `provider`, `prefix` and only the selected provider's fields.
 * Secrets read back from Contentful are redacted: send a typed value when the
 * installer entered one; otherwise re-send the stored (redacted) value so the
 * platform keeps the original; omit entirely when nothing was ever saved.
 */
export function buildParametersOnSave(
  form: ConfigFormState,
  saved: Record<string, unknown>,
): Record<string, string> {
  const out: Record<string, string> = { provider: form.provider, prefix: form.prefix.trim() };
  for (const key of TEXT_FIELDS[form.provider]) out[key] = (form[key] as string).trim();
  for (const key of SECRET_FIELDS[form.provider]) {
    const typed = (form[key] as string).trim();
    if (typed) out[key] = typed;
    else if (typeof saved[key] === 'string' && saved[key] !== '') out[key] = saved[key] as string;
  }
  return out;
}

/** Names of the selected provider's required parameters that would be empty after this save. */
export function missingRequiredParameters(
  form: ConfigFormState,
  saved: Record<string, unknown>,
): string[] {
  const out = buildParametersOnSave(form, saved);
  const missing: string[] = REQUIRED_TEXT[form.provider].filter((k) => !out[k]);
  for (const key of SECRET_FIELDS[form.provider]) if (!out[key]) missing.push(key);
  return missing;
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

Run: `npx vitest run src/lib/configParams.test.ts` — expect all passed.

- [ ] **Step 4: Rework `src/locations/ConfigScreen.tsx`**

Keep: the component skeleton, `onConfigure` (validation via `missingRequiredParameters` + `sdk.notifier.error` + `return false`), mount effect, `saved` state, secret-preservation semantics, the "After app updates" warning Note, the security-model Note (both paragraphs), the egress-IPs accordion item, the `Code` helper, `hasSavedSecret`, and the `set` helper. Change:

1. Initialize state with `emptyConfigForm()` (import from configParams). On mount, copy `provider` (default `'s3'` when absent) and every non-secret field present in `current` into the form; secrets stay blank.
2. Add the provider selector directly under the security Note:

```tsx
<FormControl isRequired marginTop="spacingL">
  <FormControl.Label>Storage provider</FormControl.Label>
  <Select
    value={form.provider}
    onChange={(e) => setForm((f) => ({ ...f, provider: e.target.value as Provider }))}
  >
    <Select.Option value="s3">Amazon S3</Select.Option>
    <Select.Option value="azure">Azure Blob Storage</Select.Option>
    <Select.Option value="gcs">Google Cloud Storage</Select.Option>
  </Select>
</FormControl>
```

(Import `Select` from f36 and `type Provider`, `emptyConfigForm` from '../lib/configParams'.)

3. Render the existing S3 fields only when `form.provider === 's3'`. Add the two new field groups:

```tsx
{form.provider === 'azure' && (
  <>
    <FormControl isRequired>
      <FormControl.Label>Storage account name</FormControl.Label>
      <TextInput value={form.azureAccountName} onChange={set('azureAccountName')} />
    </FormControl>
    <FormControl isRequired>
      <FormControl.Label>Container name</FormControl.Label>
      <TextInput value={form.azureContainerName} onChange={set('azureContainerName')} />
    </FormControl>
    <FormControl isRequired>
      <FormControl.Label>Storage account key</FormControl.Label>
      <TextInput
        value={form.azureAccountKey}
        onChange={set('azureAccountKey')}
        type="password"
        placeholder={hasSavedSecret('azureAccountKey') ? '••••••••  (saved)' : ''}
      />
      <FormControl.HelpText>
        Azure portal → storage account → Access keys. Stored as a secure parameter.
      </FormControl.HelpText>
    </FormControl>
  </>
)}
{form.provider === 'gcs' && (
  <>
    <FormControl isRequired>
      <FormControl.Label>Bucket name</FormControl.Label>
      <TextInput value={form.gcsBucketName} onChange={set('gcsBucketName')} />
    </FormControl>
    <FormControl isRequired>
      <FormControl.Label>Service account key (JSON)</FormControl.Label>
      <Textarea
        value={form.gcsServiceAccountKey}
        onChange={(e) => setForm((f) => ({ ...f, gcsServiceAccountKey: e.target.value }))}
        rows={6}
        placeholder={
          hasSavedSecret('gcsServiceAccountKey') ? '(saved — paste a new key to replace)' : '{ "type": "service_account", ... }'
        }
      />
      <FormControl.HelpText>
        Paste the full JSON key file of a service account with the Storage Object Viewer role.
        Stored as a secure parameter.
      </FormControl.HelpText>
    </FormControl>
  </>
)}
```

(Import `Textarea` from f36.) The shared `prefix` field stays visible for all providers.

4. Accordion: keep the existing three S3 items rendered only when `form.provider === 's3'`; add:

```tsx
{form.provider === 'azure' && (
  <Accordion.Item title="Azure setup — key and CORS">
    <Text>
      Access key: Azure portal → storage account → Security + networking → Access keys.
      The app mints short-lived read-only SAS URLs from it; the key itself never leaves
      Contentful&apos;s server-side Function. Blob CORS (storage account → Resource
      sharing) must allow GET/HEAD from:
    </Text>
    <Code>{'https://app.contentful.com\nhttps://*.ctfcloud.net'}</Code>
  </Accordion.Item>
)}
{form.provider === 'gcs' && (
  <Accordion.Item title="GCS setup — service account and CORS">
    <Text>
      Create a service account with the Storage Object Viewer role on the bucket, create a
      JSON key, and paste it above. Bucket CORS must allow GET/HEAD from the origins below
      (gcloud: gsutil cors set cors.json gs://&lt;bucket&gt;):
    </Text>
    <Code>{JSON.stringify([{ origin: ['https://app.contentful.com', 'https://*.ctfcloud.net'], method: ['GET', 'HEAD'], maxAgeSeconds: 3000 }], null, 2)}</Code>
  </Accordion.Item>
)}
```

The egress-IPs item stays for all providers (reword its intro to "The server-side Function always calls your storage provider from these static IPs.").

- [ ] **Step 5: Verify + commit**

```bash
npx vitest run && npx tsc --noEmit && npm run build
git add audit-log-viewer/src && git commit -m "feat: provider-aware config screen (S3 / Azure / GCS)

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

Expected: all tests green (the existing ConfigScreen.spec render test must still pass — the heading is unchanged and the default provider renders the S3 fields), tsc clean, build OK.

---

### Task 7: README, deploy, live S3 regression

**Files:**
- Modify: `README.md`
- No code changes.

- [ ] **Step 1: README updates**

1. Under the architecture diagram, add a provider matrix section:

```markdown
## Storage providers

| provider | list mechanism | browser URLs | credentials (Secret params) | status |
|---|---|---|---|---|
| `s3` (default) | ListObjectsV2 (AWS SDK v3) | presigned GET, 15 min | `awsAccessKeyId` + `awsSecretAccessKey` (optional STS role) | **verified live** |
| `azure` | List Blobs REST + container SAS | per-blob SAS, 15 min | `azureAccountKey` | implemented + unit-tested, **not yet verified against live storage** |
| `gcs` | JSON API + OAuth JWT grant | V4 signed URLs, 15 min | `gcsServiceAccountKey` (JSON) | implemented + unit-tested, **not yet verified against live storage** |

Azure and GCS are built on plain `fetch` + WebCrypto (no provider SDKs) with
signing verified in unit tests against an independent implementation. Until a
live verification run happens, treat them as beta: the first real installation
should smoke-test with `npm run invoke` and report errors (the Function logs
name the failing stage).
```

2. In "Installation parameters", add rows (keep existing ones):

```markdown
| `provider` | Symbol | no | `s3` (default), `azure`, or `gcs` |
| `azureAccountName` | Symbol | azure | storage account name |
| `azureContainerName` | Symbol | azure | container receiving the audit logs |
| `azureAccountKey` | **Secret** | azure | storage account access key |
| `gcsBucketName` | Symbol | gcs | bucket receiving the audit logs |
| `gcsServiceAccountKey` | **Secret** | gcs | full JSON key of a Storage Object Viewer service account |
```

3. Add setup walkthroughs after the AWS section:

```markdown
## Azure Blob setup (customer side)

1. Storage account → **Security + networking → Access keys** → copy key1.
2. App config screen: provider "Azure Blob Storage", account name, container
   name, account key. The key stays server-side; browsers only ever receive
   15-minute single-blob SAS URLs.
3. **Blob CORS** (storage account → Resource sharing (CORS) → Blob service):
   allowed origins `https://app.contentful.com` and `https://*.ctfcloud.net`,
   methods GET, HEAD; max age 3000.

## Google Cloud Storage setup (customer side)

1. Create a service account; grant it **Storage Object Viewer** on the bucket
   (bucket → Permissions → Grant access).
2. Service account → Keys → **Add key → JSON**; paste the downloaded file's
   entire content into the app config screen ("Service account key (JSON)").
3. **Bucket CORS** — save as `cors.json` and apply with
   `gsutil cors set cors.json gs://<bucket>`:

```json
[
  {
    "origin": ["https://app.contentful.com", "https://*.ctfcloud.net"],
    "method": ["GET", "HEAD"],
    "maxAgeSeconds": 3000
  }
]
```
```

4. In "Local development", document the provider envs for `npm run install-app`: `PROVIDER=azure` + `AZURE_ACCOUNT_NAME/AZURE_CONTAINER_NAME/AZURE_ACCOUNT_KEY`, or `PROVIDER=gcs` + `GCS_BUCKET_NAME/GCS_SERVICE_ACCOUNT_KEY_FILE` (path to the key file).

- [ ] **Step 2: Full verification + deploy + live S3 regression**

```bash
npx vitest run && npx tsc --noEmit && npm run build
set -a && source .env && set +a && npm run upload-ci
npm run install-app          # re-installs the existing S3 configuration
npm run invoke -- 2025-03-10 2025-03-12
```

Expected: suite green; upload activates; invoke returns `ok:true` with 3 files — proving the provider refactor did not regress the live S3 path (acceptance regression for the whole feature).

- [ ] **Step 3: Commit**

```bash
git add audit-log-viewer/README.md && git commit -m "docs: Azure/GCS provider matrix, setup walkthroughs, beta labeling

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

## Self-review notes (plan author)

- **Spec coverage:** provider modules + factory (Tasks 3/4/2), shared select/TTL/MAX_FILES semantics (Task 1), provider param + per-provider validation with exact error strings (Task 2), manifest egress (Task 5), config screen dropdown/conditional fields/per-provider accordions + provider-aware save/validation (Task 6), README matrix/walkthroughs/unverified labeling (Task 7), signing verified against an independent implementation (Tasks 1/3/4 tests), no `Date.now()` in signing (clock params; `now` deps), live-S3 regression before done (Task 7). Spec deviation documented in the header: Azure listing uses a container SAS instead of SharedKey headers — same credential, one signing routine, less code.
- **Placeholder scan:** clean — every code step carries complete code; no TBDs.
- **Type consistency check:** `ProviderConfig`/`AzureConfig`/`GcsConfig` (Task 2) match constructor params in Tasks 3–4 and the factory switch; `selectLogFiles` signature identical across Tasks 1/3/4; `MAX_FILES` re-export keeps the existing `s3.test.ts` import path working; `emptyConfigForm`/`SECRET_FIELDS`/`missingRequiredParameters` names consistent between configParams and ConfigScreen usage; parameter ids consistent across broker, configure-app, install-app, configParams, README.
- **Test count arithmetic** (36 current + Task 1 +7, Task 2 +6, Task 3 +7, Task 4 +10, Task 6 replaces 7 configParams tests with 8): expected ~74 total — treat exact counts as approximate; the gate is "all green".


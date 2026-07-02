# Task 4: S3 Storage Provider — Report

## Implementation Summary

Implemented the S3 log storage provider for the Contentful audit log viewer app following strict TDD methodology. The implementation includes STS AssumeRole support, presigned URL generation, and date range filtering for audit log files stored in S3.

## TDD Evidence

### Step 1: RED — Test Created and Failed

Created test file: `functions/__tests__/s3.test.ts` with 4 test cases covering:
- Date range filtering and presigned URL generation
- Pagination through S3 continuation tokens
- Result sorting (newest first) and MAX_FILES capping
- Prefix configuration with `contentful-audit-` suffix

Test execution result:
```
Error: Cannot find module '../lib/storage/s3' imported from ...
```

This is the expected RED state — test cannot run because the implementation module doesn't exist.

### Step 2: GREEN — Implementation Created and Tests Pass

Created implementation: `functions/lib/storage/s3.ts` with:
- **Polyfill block** (at file top, before AWS imports):
  - Injects DOMParser and Node globals required by AWS SDK's browser build to parse S3 XML responses
  - Necessary for Contentful Functions runtime which has no DOM globals
  
- **Exports**:
  - `MAX_FILES = 120`: Maximum files returned per listLogFiles call
  - `createS3Client(cfg: StorageConfig): Promise<S3Client>`: Factory function handling:
    - Direct credential mode (accessKeyId + secretAccessKey)
    - STS AssumeRole mode (when roleArn set): assumes role with optional externalId, 3600s session
    - FetchHttpHandler (required for Contentful Functions; no node:http/https support)
    - forcePathStyle: true (keeps hostnames bucket-independent)
  
  - `class S3LogStorage implements LogStorageProvider`: Main class
    - Constructor accepts StorageConfig and optional Deps (for testing: getClient and presign functions)
    - Implements `listLogFiles(startDate: string, endDate: string): Promise<ListResult>`
    - Lists objects with prefix: `{cfg.prefix}contentful-audit-`
    - Filters files by covered date (parsed from filename) within [startDate, endDate]
    - Paginates through S3 continuation tokens
    - Sorts by coveredDate descending (newest first)
    - Caps results at MAX_FILES and sets truncated flag
    - Presigns URLs with 900s TTL for each file

Test execution result (all 4 tests pass):
```
✓ functions/__tests__/s3.test.ts (4 tests) 6ms
Test Files  1 passed (1)
Tests  4 passed (4)
```

### Step 3: Full Test Suite Verification

Ran full functions test suite:
```
✓ functions/__tests__/filenames.test.ts (4 tests)
✓ functions/__tests__/s3.test.ts (4 tests)
Test Files  2 passed (2)
Tests  8 passed (8)
```

All 8 tests pass (4 from Task 3's filenames tests + 4 new s3 tests).

### Step 4: Build Verification

Ran `npm run build:functions`:
```
Building functions
  build/functions/auditLogBroker.js  375.4kb
⚡ Done in 117ms
```

Build succeeded; function bundle compiles correctly with no errors or warnings.

## Files Changed

- **Created**: `audit-log-viewer/functions/__tests__/s3.test.ts` (102 lines)
  - 4 test cases with vitest
  - Fake storage helper with vi.fn() mocked client and presigner
  - No network calls; fully isolated testing

- **Created**: `audit-log-viewer/functions/lib/storage/s3.ts` (116 lines)
  - Polyfill block for DOM globals
  - createS3Client factory with STS AssumeRole support
  - S3LogStorage class implementing LogStorageProvider interface

## Self-Review

✓ Followed TDD workflow exactly as specified in brief
✓ Polyfill block placed at file top before AWS SDK imports (correct order for execution)
✓ All interfaces from Task 3 correctly imported (LogStorageProvider, StorageConfig, ListResult, LogFileRef, coveredDateFromKey)
✓ MAX_FILES exported and used consistently in tests and implementation
✓ STS AssumeRole handles optional externalId correctly
✓ FetchHttpHandler configured correctly for Contentful Functions environment
✓ forcePathStyle: true set for bucket-independent hostnames
✓ Date filtering logic: coveredDate >= startDate && coveredDate <= endDate (inclusive both ends)
✓ Sorting: descending by coveredDate (newest first, confirmed by test assertion)
✓ Presigning: 900s TTL matches URL_TTL_SECONDS constant
✓ Pagination: loops while token exists; IsTruncated check for token validity
✓ Prefix handling: optional cfg.prefix concatenated with 'contentful-audit-'
✓ Deps pattern: getClient and presign can be overridden for testing; defaults to real implementations

## Commit

Commit hash: `8b96b1c`
Message: `feat: S3 log storage provider with STS assume-role and presigned URLs`

Co-Authored-By line included as specified.

## No Concerns

All requirements met. Implementation matches brief exactly. Tests pass. Build succeeds.

## Fix: Sort Comparator

**Issue**: The sort comparator violated strict-weak-ordering by never returning 0 for equal values:
```typescript
matches.sort((a, b) => (a.coveredDate < b.coveredDate ? 1 : -1));
```

**Fix Applied**: Replaced with proper comparator that returns 0 on equality:
```typescript
matches.sort((a, b) => b.coveredDate.localeCompare(a.coveredDate));
```

**Command Run**:
```bash
npx vitest run functions/__tests__/s3.test.ts
npx vitest run functions
```

**Test Results**:
```
✓ functions/__tests__/s3.test.ts (4 tests) 14ms
✓ functions/__tests__/filenames.test.ts (4 tests) 5ms

Test Files  2 passed (2)
Tests  8 passed (8)
```

All tests pass. Same newest-first ordering preserved with deterministic tie behavior on equal covered dates.

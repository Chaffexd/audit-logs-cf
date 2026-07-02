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

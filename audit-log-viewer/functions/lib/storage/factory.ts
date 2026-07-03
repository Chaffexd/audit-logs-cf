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

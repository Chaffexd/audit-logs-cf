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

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

const REQUIRED_TEXT: Array<keyof ConfigFormState> = ['bucketName', 'region'];

/** Names of required parameters that would be empty after this save. */
export function missingRequiredParameters(
  form: ConfigFormState,
  saved: Record<string, unknown>,
): string[] {
  const out = buildParametersOnSave(form, saved);
  const missing: string[] = REQUIRED_TEXT.filter((k) => !out[k]);
  for (const key of ['awsAccessKeyId', 'awsSecretAccessKey'] as const) {
    if (!out[key]) missing.push(key);
  }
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

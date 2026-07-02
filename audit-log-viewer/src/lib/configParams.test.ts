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

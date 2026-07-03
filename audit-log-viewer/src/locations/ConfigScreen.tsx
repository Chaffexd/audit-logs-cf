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
import {
  buildParametersOnSave,
  EGRESS_IPS,
  missingRequiredParameters,
  type ConfigFormState,
} from '../lib/configParams';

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
      // Hosted app bundles are served from a sandboxed *.ctfcloud.net origin,
      // not app.contentful.com — both are needed.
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
    const missing = missingRequiredParameters(form, saved);
    if (missing.length > 0) {
      sdk.notifier.error(`Missing required configuration: ${missing.join(', ')}`);
      return false;
    }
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
          <Text as="p">
            AWS credentials are stored as secure installation parameters and are only readable by
            the app&apos;s server-side Function. The browser only ever receives short-lived,
            read-only pre-signed URLs.
          </Text>
          <Text as="p" marginTop="spacingS">
            Anyone with access to this space can view the entire organization&apos;s audit logs
            through this app. Install it only into a space restricted to administrators.
          </Text>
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

        <Note variant="warning" title="After app updates">
          Contentful clears this app&apos;s saved parameters when a new app bundle is activated.
          After updating the app, revisit this screen and save the configuration again (secrets
          must be re-entered if the fields show as unsaved).
        </Note>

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
              from the Contentful web app origin. For local development, temporarily add
              http://localhost:3000 to AllowedOrigins.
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

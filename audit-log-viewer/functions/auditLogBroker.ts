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
import { DOMParser, Node as XmlNode } from '@xmldom/xmldom';

// The Contentful Functions runtime has no DOM globals; the AWS SDK's browser
// build needs DOMParser and Node (node-type constants) to deserialize S3's
// XML responses.
const g = globalThis as { DOMParser?: unknown; Node?: unknown };
g.DOMParser ??= DOMParser;
g.Node ??= XmlNode;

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

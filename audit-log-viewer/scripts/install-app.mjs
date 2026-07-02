import 'dotenv/config';

// Dev helper: (re-)installs the app into the test space with parameters from
// .env. Needed after every bundle upload — activation wipes the installation
// parameters (see docs/superpowers/plans/gate-result.md).
const e = process.env;
const required = [
  'CONTENTFUL_ACCESS_TOKEN',
  'CONTENTFUL_SPACE_ID',
  'CONTENTFUL_APP_DEF_ID',
  'AWS_BUCKET_NAME',
  'AWS_REGION',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
];
const missing = required.filter((k) => !e[k]);
if (missing.length) {
  console.error(`Set ${missing.join(', ')} in .env`);
  process.exit(1);
}

const params = {
  bucketName: e.AWS_BUCKET_NAME,
  region: e.AWS_REGION,
  awsAccessKeyId: e.AWS_ACCESS_KEY_ID,
  awsSecretAccessKey: e.AWS_SECRET_ACCESS_KEY,
};
if (e.AWS_ROLE_ARN) params.roleArn = e.AWS_ROLE_ARN;
if (e.AWS_EXTERNAL_ID) params.externalId = e.AWS_EXTERNAL_ID;
if (e.AWS_PREFIX) params.prefix = e.AWS_PREFIX;

const res = await fetch(
  `https://api.contentful.com/spaces/${e.CONTENTFUL_SPACE_ID}/environments/${
    e.CONTENTFUL_ENVIRONMENT_ID || 'master'
  }/app_installations/${e.CONTENTFUL_APP_DEF_ID}`,
  {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${e.CONTENTFUL_ACCESS_TOKEN}`,
      'Content-Type': 'application/vnd.contentful.management.v1+json',
    },
    body: JSON.stringify({ parameters: params }),
  },
);
if (!res.ok) {
  console.error(`Install failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  process.exit(1);
}
console.log('✔ app installed with parameters from .env');

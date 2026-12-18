import { describe, expect, it } from 'vitest';
import {
  computeSha256,
  formatSecretScanSummary,
  generateUlid,
  scanFieldsForSecrets,
  scanTextForSecrets,
  type SecretRuleId,
} from '../src/index.js';

function makeSyntheticJwt(): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString(
    'base64url',
  );
  const payload = Buffer.from(
    JSON.stringify({ sub: 'user-123', tenant_id: 'acme', exp: 1999999999 }),
    'utf8',
  ).toString('base64url');
  const signature = 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  return `${header}.${payload}.${signature}`;
}

describe('Deterministic Secret Scanner', () => {
  it('detects every required secret category and never leaks the raw secret value', () => {
    // Build synthetic test secrets dynamically so static push-protection scanners never flag test fixtures.
    const awsKey = ['AKIA', '7Q9W3E5R2T8Y4U6I'].join('');
    const ghClassic = ['ghp_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('');
    const ghFineGrained = [
      'github_pat_',
      '11ABCDEFG0987654321_aBcDeFgHiJkLmNoPqRsTuVwXyZ1234',
    ].join('');
    const skOpenAi = ['sk-proj-', '9xK2mP7qR4tV8wZ1aB3cD5eF6gH0jL2nM4pQ6rS8u'].join('');
    const skAnthropic = ['sk-ant-api03-', '8yJ4nQ9rT2wX5zB7cD1fG3hK6mP0sV2xY4aC6eH8'].join('');
    const skGeneric = ['sk-', '9aB8cD7eF6gH5iJ4kL3mN2oP1qR0sT'].join('');
    const jwt = makeSyntheticJwt();
    const pemBlock = [
      ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join(''),
      'MIIEpAIBAAKCAQEA7V5k9pQ2xR8wZ4mN1bC3vF6gH0jL2nM4pQ6rS8u',
      ['-----END ', 'RSA PRIVATE KEY-----'].join(''),
    ].join('\n');
    const pgConn = ['postgres', '://app_user:', 'Sup3rS3cr3tPass!@db.internal:5432/prod'].join('');
    const highEntropySecret = ['z9K4mP2qR7tV1wX8', 'bN3cF6hJ0lM5sY2a'].join('');
    const highEntropyApiKey = ['Q7wE2rT9yU4iO1pA', '8sD5fG3hJ6kL0zX2'].join('');
    const highEntropyToken = ['9f8e7d6c5b4a3928', '1726354453627180'].join('');

    const cases: Array<{
      readonly name: string;
      readonly text: string;
      readonly rawSecret: string;
      readonly expectedRule: SecretRuleId;
    }> = [
      {
        name: 'AWS Access Key ID',
        text: `export AWS_ACCESS_KEY_ID=${awsKey}`,
        rawSecret: awsKey,
        expectedRule: 'aws_access_key_id',
      },
      {
        name: 'GitHub classic token (ghp_)',
        text: `Use token ${ghClassic} to push.`,
        rawSecret: ghClassic,
        expectedRule: 'github_token',
      },
      {
        name: 'GitHub fine-grained token (github_pat_)',
        text: `Token: ${ghFineGrained}`,
        rawSecret: ghFineGrained,
        expectedRule: 'github_token',
      },
      {
        name: 'OpenAI sk-proj key',
        text: `OPENAI_API_KEY="${skOpenAi}"`,
        rawSecret: skOpenAi,
        expectedRule: 'api_key_sk',
      },
      {
        name: 'Anthropic sk-ant key',
        text: `ANTHROPIC_API_KEY=${skAnthropic}`,
        rawSecret: skAnthropic,
        expectedRule: 'api_key_sk',
      },
      {
        name: 'Generic sk- key',
        text: `Key is ${skGeneric} in staging`,
        rawSecret: skGeneric,
        expectedRule: 'api_key_sk',
      },
      {
        name: 'JWT bearer token',
        text: `Authorization: Bearer ${jwt}`,
        rawSecret: jwt,
        expectedRule: 'jwt',
      },
      {
        name: 'PEM private key block',
        text: pemBlock,
        rawSecret: 'MIIEpAIBAAKCAQEA7V5k9pQ2xR8wZ4mN1bC3vF6gH0jL2nM4pQ6rS8u',
        expectedRule: 'private_key_pem',
      },
      {
        name: 'Postgres connection string with password',
        text: `DATABASE_URL=${pgConn}`,
        rawSecret: 'Sup3rS3cr3tPass!',
        expectedRule: 'connection_string_password',
      },
      {
        name: 'High-entropy SECRET= assignment',
        text: `WEBHOOK_SECRET=${highEntropySecret}`,
        rawSecret: highEntropySecret,
        expectedRule: 'high_entropy_assignment',
      },
      {
        name: 'High-entropy API_KEY= assignment',
        text: `SERVICE_API_KEY="${highEntropyApiKey}"`,
        rawSecret: highEntropyApiKey,
        expectedRule: 'high_entropy_assignment',
      },
      {
        name: 'High-entropy hex TOKEN= assignment',
        text: `SYNC_TOKEN=${highEntropyToken}`,
        rawSecret: highEntropyToken,
        expectedRule: 'high_entropy_assignment',
      },
    ];

    for (const testCase of cases) {
      const result = scanTextForSecrets(testCase.text, 'body_md');
      expect(result.clean, `${testCase.name} should be flagged`).toBe(false);
      expect(
        result.findings.some((finding) => finding.rule === testCase.expectedRule),
        `${testCase.name} should match rule ${testCase.expectedRule}`,
      ).toBe(true);

      const summary = formatSecretScanSummary(result.findings);
      const serialized = JSON.stringify(result);

      expect(summary, `${testCase.name} summary must not leak secret`).not.toContain(
        testCase.rawSecret,
      );
      expect(serialized, `${testCase.name} findings JSON must not leak secret`).not.toContain(
        testCase.rawSecret,
      );
    }
  });

  it('produces zero false positives on SHA-256 hashes, Git SHAs, ULIDs, placeholders, and normal code', () => {
    const ulid1 = generateUlid();
    const ulid2 = generateUlid();
    const sha256 = computeSha256('deterministic-content-for-memorybox');
    const gitSha = '7b12153a9e8c4f1d2b6e3a7c8f0d1e2a3b4c5d6e';

    const cleanDocument = `
# Architecture Decision: SQLite WAL & FTS5

- id: ${ulid1}
- replaces_id: ${ulid2}
- token_id: ${ulid1}
- token_hash: ${sha256}
- content_hash: ${sha256}
- commit_sha: ${gitSha}
- repository: https://github.com/renandevcode/memorybox
- slug: sk-this-is-a-documentation-slug-only

## Safe Environment Examples
\`\`\`env
DATABASE_URL=postgres://user:\${DB_PASSWORD}@localhost:5432/memorybox
REDIS_URL=redis://default:<password>@127.0.0.1:6379
OPENAI_API_KEY=\${OPENAI_API_KEY}
WEBHOOK_SECRET=<set-in-keychain>
API_TOKEN=your_token_here
\`\`\`

## Code Snippet
\`\`\`ts
export const DEFAULT_CONSTITUTION_MAX_TOKENS = 3000;
const tokenHeader = 'Authorization';
const malformedJwtExample = 'eyJnotvalidjson.eyJalsoinvalid.signature1234567890abcd';
\`\`\`
`;

    const scan = scanFieldsForSecrets({
      title: `Decision ${ulid1} for commit ${gitSha}`,
      summary: `Verified hash ${sha256} in packages/storage-local/src/db.ts`,
      body_md: cleanDocument,
      source_ref: 'git:commit:7b12153a9e8c4f1d2b6e3a7c8f0d1e2a3b4c5d6e',
    });

    expect(scan.clean).toBe(true);
    expect(scan.findings).toEqual([]);
  });

  it('tracks accurate 1-based line and column locations across fields', () => {
    const awsKey = ['AKIA', '9Z8Y7X6W5V4U3T2S'].join('');
    const result = scanFieldsForSecrets({
      title: 'Clean title',
      body_md: `line 1\nline 2 prefix ${awsKey}\nline 3`,
    });

    expect(result.clean).toBe(false);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toEqual({
      rule: 'aws_access_key_id',
      field: 'body_md',
      line: 2,
      column: 15,
      location: 'body_md:2:15',
      redacted_hint: '[REDACTED:aws_access_key_id]',
    });
  });
});

import { describe, expect, it } from 'vitest';
import {
  formatSecretScanSummary,
  redactText,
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

describe('@memorybox/redaction', () => {
  it('detects and deterministically redacts every secret category without leaking raw material', () => {
    const awsKey = ['AKIA', '7Q9W3E5R2T8Y4U6I'].join('');
    const ghClassic = ['ghp_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('');
    const skOpenAi = ['sk-proj-', '9xK2mP7qR4tV8wZ1aB3cD5eF6gH0jL2nM4pQ6rS8u'].join('');
    const jwt = makeSyntheticJwt();
    const pemKeyMaterial = 'MIIEpAIBAAKCAQEA7V5k9pQ2xR8wZ4mN1bC3vF6gH0jL2nM4pQ6rS8u';
    const pemBlock = [
      ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join(''),
      pemKeyMaterial,
      ['-----END ', 'RSA PRIVATE KEY-----'].join(''),
    ].join('\n');
    const pgPassword = ['Sup3r', 'S3cr3tPass!'].join('');
    const pgConn = `postgres://app_user:${pgPassword}@db.internal:5432/prod`;
    const highEntropySecret = ['z9K4mP2qR7tV1wX8', 'bN3cF6hJ0lM5sY2a'].join('');

    const cases: ReadonlyArray<{
      readonly name: string;
      readonly input: string;
      readonly rawSecret: string;
      readonly expectedRule: SecretRuleId;
      readonly expectedHint: string;
    }> = [
      {
        name: 'AWS Access Key ID',
        input: `aws=${awsKey} ok`,
        rawSecret: awsKey,
        expectedRule: 'aws_access_key_id',
        expectedHint: '[REDACTED:aws_access_key_id]',
      },
      {
        name: 'GitHub classic token',
        input: `token ${ghClassic} end`,
        rawSecret: ghClassic,
        expectedRule: 'github_token',
        expectedHint: '[REDACTED:github_token]',
      },
      {
        name: 'OpenAI sk-proj key',
        input: `OPENAI_API_KEY="${skOpenAi}"`,
        rawSecret: skOpenAi,
        expectedRule: 'api_key_sk',
        expectedHint: '[REDACTED:api_key_sk]',
      },
      {
        name: 'JWT bearer token',
        input: `Authorization: Bearer ${jwt}`,
        rawSecret: jwt,
        expectedRule: 'jwt',
        expectedHint: '[REDACTED:jwt]',
      },
      {
        name: 'PEM private key block',
        input: `before\n${pemBlock}\nafter`,
        rawSecret: pemKeyMaterial,
        expectedRule: 'private_key_pem',
        expectedHint: '[REDACTED:private_key_pem]',
      },
      {
        name: 'Postgres connection string',
        input: `DATABASE_URL=${pgConn}`,
        rawSecret: pgPassword,
        expectedRule: 'connection_string_password',
        expectedHint: 'postgres://[REDACTED]@[REDACTED]',
      },
      {
        name: 'High-entropy assignment',
        input: `WEBHOOK_SECRET=${highEntropySecret}`,
        rawSecret: highEntropySecret,
        expectedRule: 'high_entropy_assignment',
        expectedHint: 'WEBHOOK_SECRET=[REDACTED]',
      },
    ];

    for (const testCase of cases) {
      const scan = scanTextForSecrets(testCase.input, 'log');
      expect(scan.clean, testCase.name).toBe(false);
      expect(scan.findings.some((f) => f.rule === testCase.expectedRule)).toBe(true);

      const redacted = redactText(testCase.input, 'log');
      expect(redacted.changed, testCase.name).toBe(true);
      expect(redacted.redacted, testCase.name).toContain(testCase.expectedHint);
      expect(redacted.redacted, testCase.name).not.toContain(testCase.rawSecret);
      expect(formatSecretScanSummary(redacted.findings)).not.toContain(testCase.rawSecret);
      // Redacted output must itself scan clean (idempotent)
      expect(scanTextForSecrets(redacted.redacted, 'log').clean, testCase.name).toBe(true);
    }
  });

  it('leaves clean logs, ULIDs, SHAs, and placeholders untouched', () => {
    const cleanText = [
      'work_item_id: 01JFA1B2C3D4E5F6G7H8J9K0M1',
      'commit_sha: 7b12153a9e8c4f1d2b6e3a7c8f0d1e2a3b4c5d6e',
      'DATABASE_URL=postgres://user:${DB_PASSWORD}@localhost:5432/memorybox',
      'API_TOKEN=your_token_here',
    ].join('\n');

    const redacted = redactText(cleanText, 'briefing');
    expect(redacted.changed).toBe(false);
    expect(redacted.redacted).toBe(cleanText);
    expect(redacted.findings).toEqual([]);
    expect(scanFieldsForSecrets({ briefing: cleanText }).clean).toBe(true);
  });

  it('redacts multiple secrets in a single multi-line payload deterministically', () => {
    const awsKey = ['AKIA', '9Z8Y7X6W5V4U3T2S'].join('');
    const secretVal = ['Q7wE2rT9yU4iO1pA', '8sD5fG3hJ6kL0zX2'].join('');
    const payload = `step1 key=${awsKey}\nstep2 SERVICE_API_KEY="${secretVal}"\nstep3 done`;

    const result = redactText(payload, 'diff');
    expect(result.changed).toBe(true);
    expect(result.findings).toHaveLength(2);
    expect(result.redacted).toBe(
      'step1 key=[REDACTED:aws_access_key_id]\nstep2 SERVICE_API_KEY=[REDACTED]\nstep3 done',
    );
  });
});

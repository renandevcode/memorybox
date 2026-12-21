import { z } from 'zod';

const ULID_REGEX = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export const SECRET_RULE_IDS = [
  'aws_access_key_id',
  'github_token',
  'api_key_sk',
  'jwt',
  'private_key_pem',
  'connection_string_password',
  'high_entropy_assignment',
] as const;

export const SecretRuleIdSchema = z.enum(SECRET_RULE_IDS);
export type SecretRuleId = z.infer<typeof SecretRuleIdSchema>;

export const SecretFindingSchema = z.object({
  rule: SecretRuleIdSchema,
  field: z.string().min(1),
  line: z.number().int().positive(),
  column: z.number().int().positive(),
  location: z.string().min(1),
  redacted_hint: z.string().min(1),
});
export type SecretFinding = z.infer<typeof SecretFindingSchema>;

export interface SecretScanResult {
  readonly clean: boolean;
  readonly findings: readonly SecretFinding[];
}

export interface RedactTextResult {
  readonly redacted: string;
  readonly changed: boolean;
  readonly findings: readonly SecretFinding[];
}

interface RawSpanMatch {
  readonly rule: SecretRuleId;
  readonly start: number;
  readonly end: number;
  readonly redactedHint: string;
}

const AWS_ACCESS_KEY_REGEX = /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g;
const GITHUB_CLASSIC_TOKEN_REGEX = /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/g;
const GITHUB_FINE_GRAINED_TOKEN_REGEX = /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g;
const API_KEY_SK_PREFIXED_REGEX =
  /\b(?:sk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{20,}|sk-(?:proj|svcacct)-[A-Za-z0-9_-]{20,}|(?:sk|rk)_live_[A-Za-z0-9]{16,})\b/g;
const API_KEY_SK_GENERIC_REGEX = /\bsk-[A-Za-z0-9_-]{20,}\b/g;
const JWT_REGEX = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}\b/g;
const PRIVATE_KEY_PEM_REGEX =
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----(?:[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----)?/g;
const CONNECTION_STRING_REGEX =
  /\b(postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|mssql):\/\/([^\s:/@"'`<>]+):([^\s@"'`<>]+)@([^\s/"'`<>]+)/gi;
const ASSIGNMENT_REGEX =
  /(?:^|[\s,{;("'`])([A-Za-z_][A-Za-z0-9_.-]{1,63})["']?\s*(?:=|:)\s*(?:(["'])([^"'\r\n]{16,256})\2|([^\s,;'"`<>}\])]{16,256}))/g;

const PLACEHOLDER_TOKENS = [
  'placeholder',
  'example',
  'sample',
  'dummy',
  'redacted',
  'changeme',
  'your_key',
  'your-key',
  'your_token',
  'your-token',
  'your_secret',
  'your-secret',
  'your_password',
  'your-password',
  'replace_me',
  'replace-me',
  'insert_here',
  'not_a_secret',
  'fake_key',
  'fake_token',
] as const;

const NON_SECRET_KEY_SUFFIXES = new Set([
  'id',
  'ids',
  'hash',
  'hashes',
  'sha',
  'sha1',
  'sha256',
  'sha512',
  'checksum',
  'digest',
  'path',
  'paths',
  'file',
  'files',
  'dir',
  'url',
  'uri',
  'endpoint',
  'host',
  'hostname',
  'port',
  'header',
  'prefix',
  'suffix',
  'name',
  'label',
  'type',
  'kind',
  'format',
  'version',
  'count',
  'length',
  'size',
  'limit',
  'max',
  'min',
  'timeout',
  'ttl',
  'ms',
  'seconds',
  'enabled',
  'disabled',
  'required',
  'optional',
  'mode',
  'scope',
  'scopes',
  'status',
  'state',
  'at',
  'from',
  'to',
  'ref',
  'store',
  'schema',
  'example',
  'sample',
  'placeholder',
  'description',
  'message',
  'error',
  'code',
  'rule',
  'rules',
]);

const SINGLE_SENSITIVE_KEY_TOKENS = new Set([
  'secret',
  'secrets',
  'token',
  'tokens',
  'password',
  'passwd',
  'pwd',
  'apikey',
  'bearer',
  'credential',
  'credentials',
]);

const KEY_MODIFIER_TOKENS = new Set([
  'api',
  'access',
  'private',
  'signing',
  'encryption',
  'master',
  'auth',
  'client',
  'webhook',
  'session',
  'jwt',
  'hmac',
  'aes',
  'dek',
  'kek',
  'service',
  'app',
  'db',
]);

export function computeShannonEntropy(value: string): number {
  if (value.length === 0) {
    return 0;
  }

  const counts = new Map<string, number>();
  for (const ch of value) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }

  let entropy = 0;
  const len = value.length;
  for (const count of counts.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function countCharClasses(value: string): number {
  let classes = 0;
  if (/[a-z]/.test(value)) classes += 1;
  if (/[A-Z]/.test(value)) classes += 1;
  if (/[0-9]/.test(value)) classes += 1;
  if (/[^A-Za-z0-9]/.test(value)) classes += 1;
  return classes;
}

function isTemplatePlaceholder(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return true;
  }
  if (
    /^\$\{[A-Za-z0-9_.-]+\}$/.test(trimmed) ||
    /^\$[A-Z_][A-Z0-9_]*$/.test(trimmed) ||
    /^<[^>]+>$/.test(trimmed) ||
    /^\{\{[^}]+\}\}$/.test(trimmed) ||
    /^\[REDACTED(?::[a-z0-9_]+)?\]$/i.test(trimmed)
  ) {
    return true;
  }
  return false;
}

function isLikelyPlaceholder(value: string): boolean {
  if (isTemplatePlaceholder(value)) {
    return true;
  }

  const lower = value.toLowerCase();
  if (PLACEHOLDER_TOKENS.some((token) => lower.includes(token))) {
    return true;
  }

  // Repeated single-char masks like "xxxxxxxxxxxx..." or "************..."
  if (/^(.)\1{7,}$/.test(value)) {
    return true;
  }

  return false;
}

function isValidJwtStructure(candidate: string): boolean {
  const parts = candidate.split('.');
  if (parts.length !== 3) {
    return false;
  }
  const [headerB64, payloadB64] = parts;
  if (headerB64 === undefined || payloadB64 === undefined) {
    return false;
  }

  try {
    const headerRaw = Buffer.from(headerB64, 'base64url').toString('utf8');
    const payloadRaw = Buffer.from(payloadB64, 'base64url').toString('utf8');
    const headerParsed: unknown = JSON.parse(headerRaw);
    const payloadParsed: unknown = JSON.parse(payloadRaw);

    if (
      typeof headerParsed !== 'object' ||
      headerParsed === null ||
      Array.isArray(headerParsed) ||
      typeof payloadParsed !== 'object' ||
      payloadParsed === null ||
      Array.isArray(payloadParsed)
    ) {
      return false;
    }

    const headerRecord = headerParsed as Record<string, unknown>;
    return typeof headerRecord['alg'] === 'string' || typeof headerRecord['typ'] === 'string';
  } catch {
    return false;
  }
}

function tokenizeKeyName(keyName: string): string[] {
  const normalized = keyName
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
  return normalized.split(/[^a-z0-9]+/).filter((token) => token.length > 0);
}

function isSensitiveAssignmentKey(keyName: string): boolean {
  const tokens = tokenizeKeyName(keyName);
  if (tokens.length === 0) {
    return false;
  }

  const lastToken = tokens[tokens.length - 1];
  if (lastToken !== undefined && NON_SECRET_KEY_SUFFIXES.has(lastToken)) {
    return false;
  }

  for (const token of tokens) {
    if (SINGLE_SENSITIVE_KEY_TOKENS.has(token)) {
      return true;
    }
  }

  if (lastToken === 'key' && tokens.length >= 2) {
    for (let i = 0; i < tokens.length - 1; i += 1) {
      const prev = tokens[i];
      if (prev !== undefined && KEY_MODIFIER_TOKENS.has(prev)) {
        return true;
      }
    }
  }

  return false;
}

function isHighEntropySecretValue(value: string): boolean {
  if (value.length < 16) {
    return false;
  }
  if (isLikelyPlaceholder(value)) {
    return false;
  }
  // Never flag standard ULIDs, file paths, or plain URLs without credentials.
  if (ULID_REGEX.test(value)) {
    return false;
  }
  if (/^https?:\/\//i.test(value) || value.startsWith('/') || value.startsWith('./')) {
    return false;
  }

  // Purely alphabetic snake_case / kebab-case identifiers (e.g. DEFAULT_CONSTITUTION_MAX_TOKENS)
  if (/^[A-Za-z_-]+$/.test(value) && (value.includes('_') || value.includes('-'))) {
    const classes = countCharClasses(value.replace(/[_-]/g, ''));
    if (classes < 2) {
      return false;
    }
  }

  const entropy = computeShannonEntropy(value);

  // Hexadecimal secrets (e.g. 32+ char HMAC keys) have max theoretical entropy of 4.0 bits/char.
  if (/^[0-9a-fA-F]+$/.test(value)) {
    return value.length >= 32 && entropy >= 3.3;
  }

  return countCharClasses(value) >= 2 && entropy >= 3.5;
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 0x0a) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLineColumn(
  lineStarts: readonly number[],
  offset: number,
): { line: number; column: number } {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const midStart = lineStarts[mid] ?? 0;
    if (midStart <= offset) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const lineIndex = Math.max(0, high);
  const lineStart = lineStarts[lineIndex] ?? 0;
  return {
    line: lineIndex + 1,
    column: offset - lineStart + 1,
  };
}

function overlapsExisting(spans: readonly RawSpanMatch[], start: number, end: number): boolean {
  return spans.some((span) => start < span.end && end > span.start);
}

function collectPatternMatches(
  text: string,
  regex: RegExp,
  rule: SecretRuleId,
  matches: RawSpanMatch[],
  predicate?: (match: RegExpExecArray) => boolean,
  hintBuilder?: (match: RegExpExecArray) => string,
): void {
  regex.lastIndex = 0;
  let execMatch: RegExpExecArray | null;
  while ((execMatch = regex.exec(text)) !== null) {
    const full = execMatch[0];
    if (full.length === 0) {
      regex.lastIndex += 1;
      continue;
    }
    const start = execMatch.index;
    const end = start + full.length;
    if (overlapsExisting(matches, start, end)) {
      continue;
    }
    if (predicate !== undefined && !predicate(execMatch)) {
      continue;
    }
    matches.push({
      rule,
      start,
      end,
      redactedHint: hintBuilder !== undefined ? hintBuilder(execMatch) : `[REDACTED:${rule}]`,
    });
  }
}

function collectRawSecretMatches(text: string): RawSpanMatch[] {
  if (text.length === 0) {
    return [];
  }

  const rawMatches: RawSpanMatch[] = [];

  // 1. Private key PEM blocks
  collectPatternMatches(text, PRIVATE_KEY_PEM_REGEX, 'private_key_pem', rawMatches);

  // 2. AWS Access Key IDs
  collectPatternMatches(text, AWS_ACCESS_KEY_REGEX, 'aws_access_key_id', rawMatches);

  // 3. GitHub tokens (classic + fine-grained)
  collectPatternMatches(text, GITHUB_CLASSIC_TOKEN_REGEX, 'github_token', rawMatches);
  collectPatternMatches(text, GITHUB_FINE_GRAINED_TOKEN_REGEX, 'github_token', rawMatches);

  // 4. API keys (sk-ant-, sk-proj-, sk-svcacct-, sk_live_, rk_live_, and high-entropy sk-...)
  collectPatternMatches(
    text,
    API_KEY_SK_PREFIXED_REGEX,
    'api_key_sk',
    rawMatches,
    (match) => !isLikelyPlaceholder(match[0]),
  );
  collectPatternMatches(text, API_KEY_SK_GENERIC_REGEX, 'api_key_sk', rawMatches, (match) => {
    const full = match[0];
    if (isLikelyPlaceholder(full)) {
      return false;
    }
    const body = full.slice(3);
    // Reject simple hyphenated prose/slugs like "sk-this-is-a-documentation-slug"
    if (/^[a-z]+(?:-[a-z]+)+$/.test(body)) {
      return false;
    }
    return countCharClasses(body) >= 2 && computeShannonEntropy(body) >= 3.2;
  });

  // 5. JWTs (structurally verified base64url JSON header + payload)
  collectPatternMatches(text, JWT_REGEX, 'jwt', rawMatches, (match) =>
    isValidJwtStructure(match[0]),
  );

  // 6. Connection strings with embedded password
  collectPatternMatches(
    text,
    CONNECTION_STRING_REGEX,
    'connection_string_password',
    rawMatches,
    (match) => {
      const password = match[3] ?? '';
      return password.length > 0 && !isTemplatePlaceholder(password);
    },
    (match) => {
      const scheme = (match[1] ?? 'db').toLowerCase();
      return `${scheme}://[REDACTED]@[REDACTED]`;
    },
  );

  // 7. High-entropy secret assignments (SECRET=..., API_KEY=..., TOKEN=...)
  ASSIGNMENT_REGEX.lastIndex = 0;
  let assignMatch: RegExpExecArray | null;
  while ((assignMatch = ASSIGNMENT_REGEX.exec(text)) !== null) {
    const keyName = assignMatch[1];
    const value = assignMatch[3] ?? assignMatch[4];
    if (keyName === undefined || value === undefined) {
      continue;
    }
    if (!isSensitiveAssignmentKey(keyName)) {
      continue;
    }
    if (!isHighEntropySecretValue(value)) {
      continue;
    }

    const fullMatch = assignMatch[0];
    const keyOffsetInMatch = fullMatch.indexOf(keyName);
    const start = assignMatch.index + Math.max(0, keyOffsetInMatch);
    const end = assignMatch.index + fullMatch.length;

    if (overlapsExisting(rawMatches, start, end)) {
      continue;
    }

    rawMatches.push({
      rule: 'high_entropy_assignment',
      start,
      end,
      redactedHint: `${keyName}=[REDACTED]`,
    });
  }

  rawMatches.sort((a, b) => a.start - b.start || a.end - b.end);
  return rawMatches;
}

function rawMatchesToFindings(
  text: string,
  field: string,
  rawMatches: readonly RawSpanMatch[],
): SecretFinding[] {
  const lineStarts = buildLineStarts(text);
  return rawMatches.map((match) => {
    const { line, column } = offsetToLineColumn(lineStarts, match.start);
    return {
      rule: match.rule,
      field,
      line,
      column,
      location: `${field}:${line}:${column}`,
      redacted_hint: match.redactedHint,
    };
  });
}

/**
 * Deterministic secret scanner shared across Memory Box and Orchestrator (SEC-008).
 * Detects real credentials while avoiding false positives on ULIDs, SHA-256 hashes,
 * Git commit SHAs, template placeholders, and normal code snippets.
 * Never returns raw secret material in findings or formatted messages.
 */
export function scanTextForSecrets(text: string, field = 'content'): SecretScanResult {
  const rawMatches = collectRawSecretMatches(text);
  if (rawMatches.length === 0) {
    return { clean: true, findings: [] };
  }

  return {
    clean: false,
    findings: rawMatchesToFindings(text, field, rawMatches),
  };
}

/**
 * Deterministically masks all detected secret spans inline using their safe
 * `redacted_hint` replacements without leaking raw secret material (SEC-008).
 */
export function redactText(text: string, field = 'content'): RedactTextResult {
  const rawMatches = collectRawSecretMatches(text);
  if (rawMatches.length === 0) {
    return {
      redacted: text,
      changed: false,
      findings: [],
    };
  }

  let cursor = 0;
  let redacted = '';
  for (const match of rawMatches) {
    if (match.start < cursor) {
      continue;
    }
    redacted += text.slice(cursor, match.start);
    redacted += match.redactedHint;
    cursor = match.end;
  }
  redacted += text.slice(cursor);

  return {
    redacted,
    changed: true,
    findings: rawMatchesToFindings(text, field, rawMatches),
  };
}

export function scanFieldsForSecrets(
  fields: Readonly<Record<string, string | null | undefined>>,
): SecretScanResult {
  const findings: SecretFinding[] = [];
  for (const [fieldName, value] of Object.entries(fields)) {
    if (typeof value !== 'string' || value.length === 0) {
      continue;
    }
    const result = scanTextForSecrets(value, fieldName);
    if (!result.clean) {
      findings.push(...result.findings);
    }
  }

  return {
    clean: findings.length === 0,
    findings,
  };
}

/**
 * Formats a safe, redacted error message describing detected secret findings
 * without ever including any portion of the raw credential value.
 */
export function formatSecretScanSummary(findings: readonly SecretFinding[]): string {
  if (findings.length === 0) {
    return 'No secrets detected';
  }

  const maxListed = 5;
  const listed = findings
    .slice(0, maxListed)
    .map((finding) => `${finding.rule} at ${finding.location} (${finding.redacted_hint})`);
  const overflow = findings.length > maxListed ? `; +${findings.length - maxListed} more` : '';

  return `Blocked potential secret(s): ${listed.join('; ')}${overflow}`;
}

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { scanTextForSecrets } from '../../packages/redaction/src/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURES_DIR = path.join(REPO_ROOT, 'tests', 'fixtures', 'cli-errors');

type CliProvider = 'claude' | 'codex' | 'agy';

interface CliInvocationFixture {
  readonly cli: CliProvider;
  readonly cli_version: string;
  readonly exit_code: number | null;
  readonly signal?: string | null;
  readonly stdout: string;
  readonly stderr: string;
}

type ParsedCliOutcome =
  | {
      readonly ok: true;
      readonly provider: CliProvider;
      readonly responseText: string;
    }
  | {
      readonly ok: false;
      readonly provider: CliProvider;
      readonly errorKind:
        | 'AUTH_ERROR'
        | 'INVALID_FLAG'
        | 'EMPTY_OUTPUT_ON_ZERO_EXIT'
        | 'INVALID_JSON_OUTPUT'
        | 'CLI_ERROR';
      readonly detail: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function classifyCliInvocation(input: CliInvocationFixture): ParsedCliOutcome {
  const combinedText = `${input.stdout}\n${input.stderr}`;

  if (
    /401\s+Unauthorized|Missing bearer or basic authentication|Not logged in|authentication/i.test(
      combinedText,
    )
  ) {
    return {
      ok: false,
      provider: input.cli,
      errorKind: 'AUTH_ERROR',
      detail: 'CLI reported authentication failure',
    };
  }

  if (input.exit_code !== 0) {
    if (
      /unknown option|unexpected argument|unknown flag|took .+ as its prompt/i.test(input.stderr)
    ) {
      return {
        ok: false,
        provider: input.cli,
        errorKind: 'INVALID_FLAG',
        detail: input.stderr.trim(),
      };
    }
    return {
      ok: false,
      provider: input.cli,
      errorKind: 'CLI_ERROR',
      detail: input.stderr.trim() || `Exited with status ${String(input.exit_code)}`,
    };
  }

  const trimmed = input.stdout.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      provider: input.cli,
      errorKind: 'EMPTY_OUTPUT_ON_ZERO_EXIT',
      detail: 'CLI exited 0 with empty stdout',
    };
  }

  if (input.cli === 'codex') {
    const lines = trimmed
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    let lastAgentText: string | null = null;
    for (const line of lines) {
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        return {
          ok: false,
          provider: 'codex',
          errorKind: 'INVALID_JSON_OUTPUT',
          detail: 'Malformed JSONL event from codex exec --json',
        };
      }
      if (!isRecord(event)) {
        return {
          ok: false,
          provider: 'codex',
          errorKind: 'INVALID_JSON_OUTPUT',
          detail: 'Non-object JSONL event from codex exec --json',
        };
      }
      if (event['type'] === 'item.completed' && isRecord(event['item'])) {
        const item = event['item'];
        if (item['type'] === 'agent_message' && typeof item['text'] === 'string') {
          lastAgentText = item['text'];
        }
      }
    }
    if (lastAgentText === null || lastAgentText.trim().length === 0) {
      return {
        ok: false,
        provider: 'codex',
        errorKind: 'EMPTY_OUTPUT_ON_ZERO_EXIT',
        detail: 'Codex JSONL stream contained no agent_message text',
      };
    }
    return { ok: true, provider: 'codex', responseText: lastAgentText.trim() };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      provider: input.cli,
      errorKind: 'INVALID_JSON_OUTPUT',
      detail: 'Malformed JSON stdout on exit 0',
    };
  }

  if (!isRecord(parsed)) {
    return {
      ok: false,
      provider: input.cli,
      errorKind: 'INVALID_JSON_OUTPUT',
      detail: 'Expected top-level JSON object',
    };
  }

  if (input.cli === 'claude') {
    if (parsed['is_error'] === true || parsed['subtype'] !== 'success') {
      return {
        ok: false,
        provider: 'claude',
        errorKind: 'CLI_ERROR',
        detail: `Unexpected Claude result subtype: ${String(parsed['subtype'])}`,
      };
    }
    if (typeof parsed['result'] !== 'string' || parsed['result'].trim().length === 0) {
      return {
        ok: false,
        provider: 'claude',
        errorKind: 'EMPTY_OUTPUT_ON_ZERO_EXIT',
        detail: 'Claude JSON result field was empty',
      };
    }
    return { ok: true, provider: 'claude', responseText: parsed['result'].trim() };
  }

  // agy JSON envelope
  if (parsed['status'] !== 'SUCCESS') {
    return {
      ok: false,
      provider: 'agy',
      errorKind: 'CLI_ERROR',
      detail: `Unexpected agy status: ${String(parsed['status'])}`,
    };
  }
  if (typeof parsed['response'] !== 'string' || parsed['response'].trim().length === 0) {
    return {
      ok: false,
      provider: 'agy',
      errorKind: 'EMPTY_OUTPUT_ON_ZERO_EXIT',
      detail: 'agy JSON response field was empty',
    };
  }
  return { ok: true, provider: 'agy', responseText: parsed['response'].trim() };
}

async function readJsonFixture(filename: string): Promise<CliInvocationFixture> {
  const raw = await fs.readFile(path.join(FIXTURES_DIR, filename), 'utf8');
  return JSON.parse(raw) as CliInvocationFixture;
}

describe('P0.2 Spike 2 — Sanitized CLI fixtures and output parser (SEC-008)', () => {
  it('ensures every fixture under tests/fixtures/cli-errors/ is free of secrets and personal paths', async () => {
    const entries = await fs.readdir(FIXTURES_DIR);
    expect(entries.length).toBeGreaterThanOrEqual(8);

    for (const entry of entries) {
      const fullPath = path.join(FIXTURES_DIR, entry);
      const content = await fs.readFile(fullPath, 'utf8');
      const scan = scanTextForSecrets(content, entry);
      expect(scan.clean, `secret found in ${entry}: ${JSON.stringify(scan.findings)}`).toBe(true);
      expect(content, `personal home path leaked in ${entry}`).not.toMatch(
        /\/home\/(?!workspace\b)[A-Za-z0-9._-]+/,
      );
      expect(content, `email leaked in ${entry}`).not.toMatch(
        /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
      );
    }
  });

  it('parses sanitized structured success fixtures for claude, codex, and agy', async () => {
    const claude = classifyCliInvocation(await readJsonFixture('claude-success.json'));
    expect(claude).toEqual({ ok: true, provider: 'claude', responseText: '{"ok":true}' });

    const codexJsonl = await fs.readFile(path.join(FIXTURES_DIR, 'codex-success.jsonl'), 'utf8');
    const codex = classifyCliInvocation({
      cli: 'codex',
      cli_version: '0.174.0',
      exit_code: 0,
      stdout: codexJsonl,
      stderr: '',
    });
    expect(codex).toEqual({ ok: true, provider: 'codex', responseText: '{"ok":true}' });

    const agy = classifyCliInvocation(await readJsonFixture('agy-success.json'));
    expect(agy).toEqual({ ok: true, provider: 'agy', responseText: '{"ok":true}' });
  });

  it('classifies real CLI flag errors and auth errors deterministically', async () => {
    const claudeFlag = classifyCliInvocation(await readJsonFixture('claude-flag-error.json'));
    expect(claudeFlag.ok).toBe(false);
    if (!claudeFlag.ok) {
      expect(claudeFlag.errorKind).toBe('INVALID_FLAG');
    }

    const codexAuth = classifyCliInvocation(await readJsonFixture('codex-auth-error.json'));
    expect(codexAuth.ok).toBe(false);
    if (!codexAuth.ok) {
      expect(codexAuth.errorKind).toBe('AUTH_ERROR');
    }

    const agyFlag = classifyCliInvocation(await readJsonFixture('agy-flag-error.json'));
    expect(agyFlag.ok).toBe(false);
    if (!agyFlag.ok) {
      expect(agyFlag.errorKind).toBe('INVALID_FLAG');
    }
  });

  it('rejects silent empty stdout on exit 0 and malformed JSON on exit 0', async () => {
    const emptyRes = classifyCliInvocation(await readJsonFixture('empty-exit-zero.json'));
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) {
      expect(emptyRes.errorKind).toBe('EMPTY_OUTPUT_ON_ZERO_EXIT');
    }

    const invalidJsonRes = classifyCliInvocation(await readJsonFixture('invalid-json.json'));
    expect(invalidJsonRes.ok).toBe(false);
    if (!invalidJsonRes.ok) {
      expect(invalidJsonRes.errorKind).toBe('INVALID_JSON_OUTPUT');
    }
  });
});

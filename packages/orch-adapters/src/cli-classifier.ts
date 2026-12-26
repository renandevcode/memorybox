import { redactText } from '@memorybox/redaction';
import type { CliErrorKind, CliProviderName } from './types.js';

export interface CliOutputInput {
  readonly cli: CliProviderName;
  readonly trustedDiagnosticsOnly?: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type ClassifiedCliOutput =
  | {
      readonly ok: true;
      readonly cli: CliProviderName;
      readonly responseText: string;
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly cacheReadTokens?: number;
      readonly costUsd: number;
      readonly durationMs: number | null;
    }
  | {
      readonly ok: false;
      readonly cli: CliProviderName;
      readonly errorKind: CliErrorKind;
      readonly detail: string;
      readonly retryAfterMs?: number;
      readonly inputTokens?: number;
      readonly outputTokens?: number;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readNumber(obj: Record<string, unknown>, key: string): number {
  const val = obj[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : 0;
}

/**
 * Deterministic CLI output classifier (ORCHESTRATOR_SPEC §5):
 * - Always checks `is_error === true` (never trusts `subtype === 'success'` alone)
 * - Treats empty stdout on exit 0 as `EMPTY_OUTPUT_ON_ZERO_EXIT` (maps to `INFRA_FAILURE`)
 * - Treats malformed JSON on exit 0 as `INVALID_JSON_OUTPUT` (maps to `INFRA_FAILURE`)
 * - Detects `AUTH_ERROR`, `INVALID_FLAG`, and `QUOTA_EXHAUSTED` across Claude, Codex, and agy
 */
export function classifyCliOutput(input: CliOutputInput): ClassifiedCliOutput {
  const combined = input.trustedDiagnosticsOnly ? input.stderr : `${input.stdout}\n${input.stderr}`;

  if (
    /401\s+Unauthorized|Missing bearer or basic authentication|Not logged in|invalid api key|authentication_error|authentication\s+required|authentication\s+failed(?:\s+or\s+timed\s+out)?|oauth\s+access\s+token\s+has\s+expired/i.test(
      combined,
    )
  ) {
    return {
      ok: false,
      cli: input.cli,
      errorKind: 'AUTH_ERROR',
      detail: redactText(input.stderr.trim() || 'CLI reported authentication failure').redacted,
    };
  }

  if (
    /rate[_\s-]?limit|429\s+Too Many Requests|quota\s+exceeded|usage\s+limit\s+reached|hit your limit/i.test(
      combined,
    )
  ) {
    return {
      ok: false,
      cli: input.cli,
      errorKind: 'QUOTA_EXHAUSTED',
      detail: redactText(input.stderr.trim() || input.stdout.trim()).redacted.slice(0, 500),
      retryAfterMs: 60_000,
    };
  }

  if (input.exitCode !== 0) {
    if (
      /unknown option|unexpected argument|unknown flag|took .+ as its prompt/i.test(input.stderr)
    ) {
      return {
        ok: false,
        cli: input.cli,
        errorKind: 'INVALID_FLAG',
        detail: redactText(input.stderr.trim()).redacted,
      };
    }
    return {
      ok: false,
      cli: input.cli,
      errorKind: 'CLI_ERROR',
      detail: redactText(input.stderr.trim() || `CLI exited with status ${String(input.exitCode)}`)
        .redacted,
    };
  }

  const trimmed = input.stdout.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      cli: input.cli,
      errorKind: 'EMPTY_OUTPUT_ON_ZERO_EXIT',
      detail: 'CLI exited 0 with empty stdout (treated as INFRA_FAILURE)',
    };
  }

  if (input.cli === 'codex') {
    const lines = trimmed
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    let lastAgentText: string | null = null;
    let inputTokens = 0;
    let outputTokens = 0;

    for (const line of lines) {
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        return {
          ok: false,
          cli: 'codex',
          errorKind: 'INVALID_JSON_OUTPUT',
          detail: 'Malformed JSONL line from codex exec --json',
        };
      }
      if (!isRecord(event)) {
        return {
          ok: false,
          cli: 'codex',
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
      if (event['type'] === 'turn.completed' && isRecord(event['usage'])) {
        inputTokens += readNumber(event['usage'], 'input_tokens');
        outputTokens += readNumber(event['usage'], 'output_tokens');
      }
    }

    if (lastAgentText === null || lastAgentText.trim().length === 0) {
      return {
        ok: false,
        cli: 'codex',
        errorKind: 'EMPTY_OUTPUT_ON_ZERO_EXIT',
        detail: 'Codex JSONL stream contained no agent_message text',
      };
    }

    return {
      ok: true,
      cli: 'codex',
      responseText: lastAgentText.trim(),
      inputTokens,
      outputTokens,
      costUsd: 0,
      durationMs: null,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      cli: input.cli,
      errorKind: 'INVALID_JSON_OUTPUT',
      detail: 'Malformed JSON stdout on exit 0',
    };
  }

  if (!isRecord(parsed)) {
    return {
      ok: false,
      cli: input.cli,
      errorKind: 'INVALID_JSON_OUTPUT',
      detail: 'Expected top-level JSON object',
    };
  }

  if (input.cli === 'claude') {
    // Always check is_error explicitly (ORCHESTRATOR_SPEC §5) — never trust subtype alone!
    if (parsed['is_error'] === true || parsed['subtype'] !== 'success') {
      const errDetail =
        typeof parsed['result'] === 'string' && parsed['result'].trim().length > 0
          ? parsed['result'].trim()
          : `Claude JSON envelope signaled error (is_error=${String(parsed['is_error'])}, subtype=${String(parsed['subtype'])})`;
      if (/rate[_\s-]?limit|quota|limit\s+reached/i.test(errDetail)) {
        return {
          ok: false,
          cli: 'claude',
          errorKind: 'QUOTA_EXHAUSTED',
          detail: redactText(errDetail).redacted,
          retryAfterMs: 60_000,
        };
      }
      return {
        ok: false,
        cli: 'claude',
        errorKind: 'CLI_ERROR',
        detail: redactText(errDetail).redacted,
      };
    }

    const resultText =
      typeof parsed['result'] === 'string' && parsed['result'].trim().length > 0
        ? parsed['result'].trim()
        : isRecord(parsed['structured_output'])
          ? JSON.stringify(parsed['structured_output'])
          : '';
    if (resultText.length === 0) {
      return {
        ok: false,
        cli: 'claude',
        errorKind: 'EMPTY_OUTPUT_ON_ZERO_EXIT',
        detail: 'Claude JSON result field was empty',
      };
    }

    const usage = isRecord(parsed['usage']) ? parsed['usage'] : {};
    const cacheReadTokens = readNumber(usage, 'cache_read_input_tokens');
    const inputTokens =
      readNumber(usage, 'input_tokens') + readNumber(usage, 'cache_creation_input_tokens');
    const outputTokens = readNumber(usage, 'output_tokens');
    const costUsd = readNumber(parsed, 'total_cost_usd');
    const durationMs = typeof parsed['duration_ms'] === 'number' ? parsed['duration_ms'] : null;

    return {
      ok: true,
      cli: 'claude',
      responseText: resultText,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      costUsd,
      durationMs,
    };
  }

  // agy JSON envelope
  if (parsed['status'] !== 'SUCCESS') {
    return {
      ok: false,
      cli: 'agy',
      errorKind: 'CLI_ERROR',
      detail: `Unexpected agy status: ${String(parsed['status'])}`,
    };
  }
  const usage = isRecord(parsed['usage']) ? parsed['usage'] : {};
  const inputTokens = readNumber(usage, 'input_tokens');
  const outputTokens = readNumber(usage, 'output_tokens');
  const rawDenied = Array.isArray(parsed['denied_actions']) ? parsed['denied_actions'] : [];
  const deniedLabels = rawDenied
    .map((item) => {
      if (!isRecord(item)) return null;
      const display = typeof item['display_name'] === 'string' ? item['display_name'].trim() : '';
      const action = typeof item['action'] === 'string' ? item['action'].trim() : '';
      if (
        display.length > 0 &&
        action.length > 0 &&
        display.toLowerCase() !== action.toLowerCase()
      ) {
        return `${display} (${action})`;
      }
      return display || action || null;
    })
    .filter((label): label is string => label !== null);

  if (typeof parsed['response'] !== 'string' || parsed['response'].trim().length === 0) {
    if (deniedLabels.length > 0) {
      const stderrNote = input.stderr.trim();
      const detail = redactText(
        `agy auto-denied tool permission (${deniedLabels.join(', ')}) in headless mode${stderrNote ? `: ${stderrNote}` : ''}`,
      ).redacted.slice(0, 500);
      return {
        ok: false,
        cli: 'agy',
        errorKind: 'CLI_ERROR',
        detail,
        inputTokens,
        outputTokens,
      };
    }
    return {
      ok: false,
      cli: 'agy',
      errorKind: 'EMPTY_OUTPUT_ON_ZERO_EXIT',
      detail: 'agy JSON response field was empty',
      inputTokens,
      outputTokens,
    };
  }
  return {
    ok: true,
    cli: 'agy',
    responseText: parsed['response'].trim(),
    inputTokens,
    outputTokens,
    costUsd: 0,
    durationMs:
      typeof parsed['duration_seconds'] === 'number'
        ? Math.round(parsed['duration_seconds'] * 1000)
        : null,
  };
}

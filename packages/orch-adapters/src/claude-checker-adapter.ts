import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { isAgentInstructionPath, type ModelIdentity } from '@memorybox/orch-core';
import {
  SandboxUnavailableError,
  buildExecutorSandboxCommand,
  probeBwrapAvailability,
  type BwrapProbeResult,
  type SandboxCommandSpec,
} from '@memorybox/orch-runtime';
import { redactText } from '@memorybox/redaction';
import { classifyCheckerFailure } from './checker-failure.js';
import { populateCheckerReviewTree } from './checker-review-tree.js';
import { classifyCliOutput } from './cli-classifier.js';
import { buildCodexCheckerPrompt, parseCheckerResultFromText } from './codex-checker-adapter.js';
import type {
  BillingMode,
  CheckerAdapter,
  CheckerInvocationContext,
  CheckerInvocationResult,
  CheckerOutcomeKind,
} from './types.js';

export const DEFAULT_CLAUDE_CHECKER_MODEL = 'claude-sonnet-4-6';
export const DEFAULT_CLAUDE_CHECKER_EFFORT = 'low' as const;
export const CLAUDE_CHECKER_MAX_INLINE_DIFF_CHARS = 24_000;
export type ClaudeCheckerEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * Compact JSON Schema passed via `--json-schema` to Claude Code CLI (`--print` mode) so
 * responses conform deterministically to `CheckerResultSchema` without extra retry turns.
 */
export const CLAUDE_CHECKER_JSON_SCHEMA = JSON.stringify({
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'scope_compliant', 'summary', 'evidence', 'concerns'],
  properties: {
    verdict: {
      type: 'string',
      enum: ['APPROVED', 'REJECTED_WITH_EVIDENCE', 'CONCERNS', 'UNAVAILABLE'],
    },
    scope_compliant: { type: 'boolean' },
    summary: { type: 'string', minLength: 1 },
    evidence: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          file: { type: 'string' },
          line: { type: 'integer', minimum: 1 },
          command_or_test: { type: 'string' },
          violation: { type: 'string' },
        },
      },
    },
    concerns: { type: 'array', items: { type: 'string' } },
    unavailable_reason: { type: 'string' },
  },
});

function extractStructuredClaudeAuthError(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const row = parsed as Record<string, unknown>;
    if (row['is_error'] !== true) return null;
    const apiStatus = row['api_error_status'];
    const apiType = row['api_error_type'];
    const result = typeof row['result'] === 'string' ? row['result'].trim() : '';
    const isAuthError =
      apiStatus === 401 ||
      apiType === 'authentication_error' ||
      /\b401\b.*(?:auth|oauth|token)|authentication_error|oauth\s+access\s+token\s+has\s+expired|failed to authenticate/i.test(
        result,
      );
    if (!isAuthError) return null;
    return redactText(result || 'Claude Checker reported authentication failure (HTTP 401)')
      .redacted;
  } catch {
    return null;
  }
}

export interface ClaudeCheckerAdapterOptions {
  readonly claudeBinary?: string;
  readonly bwrapBinary?: string;
  readonly billingMode?: BillingMode;
  readonly model?: string;
  readonly effort?: ClaudeCheckerEffort;
  readonly tools?: string;
  readonly useJsonSchema?: boolean;
  readonly maskDirs?: readonly string[];
  readonly hideDirs?: readonly string[];
  readonly homeDir?: string;
  readonly allowlistedEnv?: Readonly<Record<string, string>>;
  /** Injectable probe for deterministic unit testing of fail-closed sandbox enforcement. */
  readonly probeBwrap?: (bwrapBinary?: string) => BwrapProbeResult;
}

/**
 * Headless read-only argv for Claude Code as an exogenous Checker (`SEC-001`, `SEC-004`, `SEC-006`):
 * - `--permission-mode plan` + `--tools` (`""` when the complete diff fits inline, or `Read,Glob,Grep`)
 * - `--effort low` (configurable) to prevent unbounded extended thinking latency
 * - `--json-schema` for deterministic `CheckerResultSchema` output
 * - `--strict-mcp-config --no-session-persistence --setting-sources ''` (zero project/user config bleed)
 */
export function buildClaudeCheckerArgv(
  prompt: string,
  options?: Pick<ClaudeCheckerAdapterOptions, 'model' | 'effort' | 'tools' | 'useJsonSchema'>,
): readonly string[] {
  const effort = options?.effort ?? DEFAULT_CLAUDE_CHECKER_EFFORT;
  const tools = options?.tools ?? 'Read,Glob,Grep';
  const useJsonSchema = options?.useJsonSchema ?? true;
  const argv: string[] = [
    '-p',
    '--safe-mode',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--output-format',
    'json',
    '--permission-mode',
    'plan',
    '--setting-sources',
    '',
    '--effort',
    effort,
    '--tools',
    tools,
  ];

  if (useJsonSchema) {
    argv.push('--json-schema', CLAUDE_CHECKER_JSON_SCHEMA);
  }

  if (options?.model !== undefined && options.model.length > 0) {
    argv.push('--model', options.model);
  }

  argv.push('--', prompt);
  return argv;
}

/**
 * Concrete Exogenous Checker adapter powered by Claude Code CLI:
 * - Always runs inside Linux `bwrap` OS sandbox with `--ro-bind` on an isolated review checkout
 *   (`worktreeReadOnly: true`, repository/worktree/orchestratorHome masked) AND `--permission-mode plan`
 * - **Fail-closed:** throws `SandboxUnavailableError` if `bwrap` is unavailable — NEVER falls back.
 * - Never receives Maker prose; maps malformed/unparseable output to `UNAVAILABLE` (never silently approves).
 */
export class ClaudeCheckerAdapter implements CheckerAdapter {
  readonly name = 'claude-checker';
  readonly provider = 'claude-code' as const;
  /** Honra `ctx.consultMode` (effort low + sem ferramentas) para a consulta consultiva. */
  readonly supportsReadOnlyConsult = true as const;
  readonly modelIdentity: ModelIdentity;
  readonly billingMode: BillingMode;
  private readonly claudeBinary: string;
  private readonly bwrapBinary: string;
  private readonly model: string;
  private readonly effort: ClaudeCheckerEffort;
  private readonly toolsOverride?: string;
  private readonly useJsonSchema: boolean;
  private readonly maskDirs?: readonly string[];
  private readonly hideDirs?: readonly string[];
  private readonly homeDir?: string;
  private readonly allowlistedEnv?: Readonly<Record<string, string>>;
  private readonly probeBwrap: (bwrapBinary?: string) => BwrapProbeResult;

  constructor(options: ClaudeCheckerAdapterOptions = {}) {
    this.claudeBinary = options.claudeBinary ?? 'claude';
    this.bwrapBinary = options.bwrapBinary ?? 'bwrap';
    this.billingMode = options.billingMode ?? 'subscription';
    this.model = options.model ?? DEFAULT_CLAUDE_CHECKER_MODEL;
    this.effort = options.effort ?? DEFAULT_CLAUDE_CHECKER_EFFORT;
    this.toolsOverride = options.tools;
    this.useJsonSchema = options.useJsonSchema ?? true;
    this.modelIdentity = {
      adapter: 'claude',
      model_provider: 'anthropic',
      model_id: this.model,
      quota_pool_id: `anthropic:${this.billingMode}`,
      identity_verified:
        /^claude-(?:sonnet|opus|haiku)-[0-9][a-z0-9.-]*$/.test(this.model) &&
        options.allowlistedEnv === undefined,
    };
    this.maskDirs = options.maskDirs;
    this.hideDirs = options.hideDirs;
    this.homeDir = options.homeDir;
    this.allowlistedEnv = options.allowlistedEnv;
    this.probeBwrap = options.probeBwrap ?? probeBwrapAvailability;
  }

  buildSandboxedCommand(ctx: CheckerInvocationContext, reviewSource: string): SandboxCommandSpec {
    const probe = this.probeBwrap(this.bwrapBinary);
    if (!probe.available) {
      throw new SandboxUnavailableError(probe.reason ?? 'bwrap probe failed');
    }

    const prompt = buildCodexCheckerPrompt(ctx);
    const changesInstructions = ctx.changes.some(
      (change) =>
        isAgentInstructionPath(change.path) ||
        (change.oldPath !== undefined && isAgentInstructionPath(change.oldPath)),
    );
    const diffFitsInline =
      !changesInstructions && ctx.diffRedacted.length <= CLAUDE_CHECKER_MAX_INLINE_DIFF_CHARS;
    // Consulta consultiva (ctx.consultMode): effort fixo e SEM ferramentas (read-only).
    const tools =
      ctx.consultMode !== undefined
        ? ''
        : (this.toolsOverride ?? (diffFitsInline ? '' : 'Read,Glob,Grep'));
    const claudeArgv = buildClaudeCheckerArgv(prompt, {
      model: this.model,
      effort: ctx.consultMode !== undefined ? ctx.consultMode.effort : this.effort,
      tools,
      useJsonSchema: this.useJsonSchema,
    });

    return buildExecutorSandboxCommand({
      worktreeDir: reviewSource,
      skillGuidanceDir: ctx.skillGuidanceDir,
      emptyRoDir: ctx.emptyRoDir,
      homeDir: this.homeDir,
      bwrapBinary: this.bwrapBinary,
      allowlistedEnv: this.allowlistedEnv,
      claudeRuntime: true,
      maskDirs: [
        ...(this.maskDirs ?? []),
        ctx.plan.repo_path,
        ctx.worktreePath,
        ...(ctx.orchestratorHome !== undefined ? [ctx.orchestratorHome] : []),
      ],
      hideDirs: this.hideDirs,
      worktreeReadOnly: true,
      command: [this.claudeBinary, ...claudeArgv],
    });
  }

  async review(ctx: CheckerInvocationContext): Promise<CheckerInvocationResult> {
    if (!this.modelIdentity.identity_verified) {
      throw new SandboxUnavailableError('Unverified Claude Checker model');
    }

    const supervised = await this.runInReviewTree(ctx);

    if (supervised.exitReason === 'TIMEOUT_IDLE' || supervised.exitReason === 'TIMEOUT_WALL') {
      const outcome: CheckerOutcomeKind =
        supervised.exitReason === 'TIMEOUT_IDLE' ? 'TIMEOUT_IDLE' : 'TIMEOUT_WALL';
      return {
        outcome,
        provider: this.provider,
        model: this.model,
        billingMode: this.billingMode,
        exitCode: supervised.exitCode,
        signal: supervised.signal,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        durationMs: supervised.durationMs,
        stdoutPath: supervised.stdoutPath,
        stderrPath: supervised.stderrPath,
        summary: `Claude Checker timed out (${outcome})`,
      };
    }

    if (supervised.exitReason === 'SPAWN_ERROR' || supervised.exitReason === 'ABORTED') {
      return {
        outcome: 'INFRA_FAILURE',
        provider: this.provider,
        model: this.model,
        billingMode: this.billingMode,
        exitCode: supervised.exitCode,
        signal: supervised.signal,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        durationMs: supervised.durationMs,
        stdoutPath: supervised.stdoutPath,
        stderrPath: supervised.stderrPath,
        summary: supervised.spawnError ?? `Claude Checker ${supervised.exitReason}`,
      };
    }

    const operationalFailure = classifyCheckerFailure(supervised.stderr);
    if (operationalFailure !== undefined) {
      return {
        outcome: operationalFailure,
        provider: this.provider,
        model: this.model,
        billingMode: this.billingMode,
        exitCode: supervised.exitCode,
        signal: supervised.signal,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        durationMs: supervised.durationMs,
        stdoutPath: supervised.stdoutPath,
        stderrPath: supervised.stderrPath,
        summary: `Claude Checker reported ${operationalFailure}`,
      };
    }

    if (supervised.exitCode !== 0 && supervised.stderr.trim().length === 0) {
      const structuredAuthError = extractStructuredClaudeAuthError(supervised.stdout);
      if (structuredAuthError !== null) {
        return {
          outcome: 'AUTH_ERROR',
          provider: this.provider,
          model: this.model,
          billingMode: this.billingMode,
          exitCode: supervised.exitCode,
          signal: supervised.signal,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          durationMs: supervised.durationMs,
          stdoutPath: supervised.stdoutPath,
          stderrPath: supervised.stderrPath,
          summary: structuredAuthError,
        };
      }
    }

    const classified = classifyCliOutput({
      cli: 'claude',
      trustedDiagnosticsOnly: true,
      exitCode: supervised.exitCode,
      stdout: supervised.stdout,
      stderr: supervised.stderr,
    });

    if (!classified.ok) {
      const outcomeMap: Record<typeof classified.errorKind, CheckerOutcomeKind> = {
        AUTH_ERROR: 'AUTH_ERROR',
        INVALID_FLAG: 'INVALID_FLAG',
        QUOTA_EXHAUSTED: 'QUOTA_EXHAUSTED',
        EMPTY_OUTPUT_ON_ZERO_EXIT: 'INFRA_FAILURE',
        INVALID_JSON_OUTPUT: 'INFRA_FAILURE',
        CLI_ERROR: 'CLI_ERROR',
      };
      return {
        outcome: outcomeMap[classified.errorKind],
        provider: this.provider,
        model: this.model,
        billingMode: this.billingMode,
        exitCode: supervised.exitCode,
        signal: supervised.signal,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        durationMs: supervised.durationMs,
        stdoutPath: supervised.stdoutPath,
        stderrPath: supervised.stderrPath,
        summary: classified.detail,
        retryAfterMs: classified.retryAfterMs,
      };
    }

    const parsedResult = parseCheckerResultFromText(classified.responseText);
    if (!parsedResult.ok) {
      return {
        outcome: 'COMPLETED',
        provider: this.provider,
        model: this.model,
        billingMode: this.billingMode,
        exitCode: supervised.exitCode,
        signal: supervised.signal,
        inputTokens: classified.inputTokens,
        outputTokens: classified.outputTokens,
        costUsd: classified.costUsd,
        durationMs: classified.durationMs ?? supervised.durationMs,
        stdoutPath: supervised.stdoutPath,
        stderrPath: supervised.stderrPath,
        result: {
          verdict: 'UNAVAILABLE',
          scope_compliant: true,
          summary: redactText(parsedResult.reason).redacted,
          evidence: [],
          concerns: [],
          unavailable_reason: 'MALFORMED_CHECKER_RESULT',
        },
        summary: redactText(parsedResult.reason).redacted,
      };
    }

    return {
      outcome: 'COMPLETED',
      provider: this.provider,
      model: this.model,
      billingMode: this.billingMode,
      exitCode: supervised.exitCode,
      signal: supervised.signal,
      inputTokens: classified.inputTokens,
      outputTokens: classified.outputTokens,
      costUsd: classified.costUsd,
      durationMs: classified.durationMs ?? supervised.durationMs,
      stdoutPath: supervised.stdoutPath,
      stderrPath: supervised.stderrPath,
      result: parsedResult.result,
      summary: redactText(parsedResult.result.summary).redacted.slice(0, 1000),
    };
  }

  private async runInReviewTree(ctx: CheckerInvocationContext) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'memorybox-claude-checker-'));
    try {
      await populateCheckerReviewTree(ctx, root, [
        '.claude',
        '.agy',
        '.agents',
        '.antigravity',
        '.gemini',
        '.mcp.json',
      ]);
      const sandboxed = this.buildSandboxedCommand(ctx, root);
      return await ctx.supervisor.run({
        executable: sandboxed.executable,
        argv: sandboxed.argv,
        cwd: sandboxed.cwd,
        env: sandboxed.env,
        wallTimeoutMs: ctx.wallTimeoutMs,
        idleTimeoutMs: ctx.idleTimeoutMs,
        artifactDir: ctx.artifactDir,
        onSpawned: ctx.onSpawned,
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
}

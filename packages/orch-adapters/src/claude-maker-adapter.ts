import * as path from 'node:path';
import type { ModelIdentity } from '@memorybox/orch-core';
import {
  EXECUTOR_SKILL_DIR,
  SandboxUnavailableError,
  buildExecutorSandboxCommand,
  probeBwrapAvailability,
  type BwrapProbeResult,
  type SandboxCommandSpec,
} from '@memorybox/orch-runtime';
import { redactText } from '@memorybox/redaction';
import { classifyCliOutput } from './cli-classifier.js';
import { readClaudeExploration } from './exploration.js';
import { extractWorkerQuestionFromText } from './worker-question-parser.js';
import type {
  BillingMode,
  MakerAdapter,
  MakerInvocationContext,
  MakerInvocationResult,
  MakerOutcomeKind,
} from './types.js';

export interface ClaudeMakerAdapterOptions {
  readonly claudeBinary?: string;
  readonly bwrapBinary?: string;
  readonly billingMode?: BillingMode;
  readonly model?: string;
  readonly maskDirs?: readonly string[];
  readonly hideDirs?: readonly string[];
  readonly onExploration?: (sample: ReturnType<typeof readClaudeExploration>['sample']) => void;
  readonly permissionMode?: 'acceptEdits' | 'default' | 'plan';
  readonly allowedTools?: readonly string[];
  readonly homeDir?: string;
  readonly allowlistedEnv?: Readonly<Record<string, string>>;
  /** Injectable probe for deterministic unit testing of fail-closed sandbox enforcement. */
  readonly probeBwrap?: (bwrapBinary?: string) => BwrapProbeResult;
}

export function buildClaudeMakerPrompt(ctx: MakerInvocationContext): string {
  const heading =
    ctx.cardNumber !== undefined
      ? `# Card #${ctx.cardNumber}: ${ctx.task.title} (${ctx.task.id})`
      : `# Task: ${ctx.task.title} (${ctx.task.id})`;
  const sections: string[] = [heading, `Objective: ${ctx.task.objective}`];

  if (ctx.task.non_goals.length > 0) {
    sections.push(`Non-goals:\n${ctx.task.non_goals.map((g) => `- ${g}`).join('\n')}`);
  }

  sections.push(
    `Allowed paths (touches_paths):\n${ctx.task.touches_paths.map((p) => `- ${p}`).join('\n')}`,
  );

  if (ctx.task.forbidden_paths.length > 0) {
    sections.push(
      `Forbidden paths (DO NOT TOUCH):\n${ctx.task.forbidden_paths.map((p) => `- ${p}`).join('\n')}`,
    );
  }

  if (ctx.plan.constraints.length > 0) {
    sections.push(
      `Plan constraints:\n${ctx.plan.constraints.map((c) => `- [${c.authority}] ${c.text}`).join('\n')}`,
    );
  }

  if (ctx.compiledBriefing !== undefined && ctx.compiledBriefing.trim().length > 0) {
    sections.push(
      `Compiled Context Briefing${ctx.snapshotId !== undefined ? ` (${ctx.snapshotId})` : ''}:\n${redactText(ctx.compiledBriefing).redacted}`,
    );
  }

  if (
    ctx.previousCardHandoffNote !== undefined &&
    ctx.previousCardHandoffNote !== null &&
    ctx.previousCardHandoffNote.trim().length > 0
  ) {
    sections.push(
      `Previous Card Handoff Note (ephemeral, <= 10 lines):\n${redactText(ctx.previousCardHandoffNote).redacted}`,
    );
  }

  sections.push(
    'Rules:\n- Edit files ONLY inside the current worktree and allowed touches_paths.\n- Do NOT run git commit or git push.\n- Adding new tests is permitted; do NOT edit or delete existing protected tests or linter/build configs.\n- If you are blocked on an ambiguity, permission, or product decision, DO NOT guess: output ONLY a JSON block with {"status":"NEEDS_DECISION","question":{"question_id":"...","execution_id":"...","category":"implementation|architecture|product|permission|risk","question":"...","options":[{"id":"...","label":"..."}],"affected_paths":[...],"evidence_refs":[...]}}.',
  );

  if (ctx.previousDecisionFeedback !== null && ctx.previousDecisionFeedback.trim().length > 0) {
    sections.push(
      `Resolved decision from Control Plane (follow strictly):\n${redactText(ctx.previousDecisionFeedback).redacted}`,
    );
  }

  if (ctx.previousGateFeedback !== null && ctx.previousGateFeedback.trim().length > 0) {
    sections.push(
      `Previous deterministic gate failure (fix these issues):\n${redactText(ctx.previousGateFeedback).redacted}`,
    );
  }

  if (ctx.skillGuidanceDir !== undefined) {
    sections.push(
      `Consult relevant guidance in ${EXECUTOR_SKILL_DIR}. Required policies and acceptance criteria take precedence.`,
    );
  }

  return redactText(sections.join('\n\n')).redacted;
}

export function buildClaudeMakerArgv(
  prompt: string,
  options?: Pick<ClaudeMakerAdapterOptions, 'model' | 'permissionMode' | 'allowedTools'> & {
    /** Extra flags emitted BEFORE the `--` separator (never after the positional prompt). */
    readonly extraFlags?: readonly string[];
    readonly outputFormat?: string;
  },
): readonly string[] {
  const argv: string[] = [
    '-p',
    '--safe-mode',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--output-format',
    options?.outputFormat ?? 'json',
    '--permission-mode',
    options?.permissionMode ?? 'acceptEdits',
  ];

  if (options?.model !== undefined && options.model.length > 0) {
    argv.push('--model', options.model);
  }

  if (options?.allowedTools !== undefined && options.allowedTools.length > 0) {
    argv.push('--allowedTools', options.allowedTools.join(','));
  }

  argv.push(...(options?.extraFlags ?? []));

  // `--allowedTools` is variadic in Claude Code >= 2.1.354: the `--` separator is mandatory so the
  // prompt is never consumed as a tool name.
  argv.push('--', prompt);
  return argv;
}

/**
 * Concrete Claude Code Maker adapter validated in P0.2:
 * - Always invokes `claude -p --safe-mode --strict-mcp-config --no-session-persistence --output-format json --permission-mode acceptEdits`
 * - Always executes inside the Linux `bwrap` OS sandbox (`SEC-001`, `SEC-004`)
 * - **Fail-closed:** throws `SandboxUnavailableError` if `bwrap` is unavailable — NEVER falls
 *   back silently to unsandboxed execution!
 */
export class ClaudeMakerAdapter implements MakerAdapter {
  readonly name = 'claude-maker';
  readonly provider = 'claude-code' as const;
  readonly modelIdentity: ModelIdentity;
  readonly billingMode: BillingMode;
  private readonly claudeBinary: string;
  private readonly bwrapBinary: string;
  private readonly model?: string;
  private readonly maskDirs?: readonly string[];
  private readonly hideDirs?: readonly string[];
  private readonly onExploration?: ClaudeMakerAdapterOptions['onExploration'];
  private readonly permissionMode: 'acceptEdits' | 'default' | 'plan';
  private readonly allowedTools?: readonly string[];
  private readonly homeDir?: string;
  private readonly allowlistedEnv?: Readonly<Record<string, string>>;
  private readonly probeBwrap: (bwrapBinary?: string) => BwrapProbeResult;

  constructor(options: ClaudeMakerAdapterOptions = {}) {
    this.claudeBinary = options.claudeBinary ?? 'claude';
    this.bwrapBinary = options.bwrapBinary ?? 'bwrap';
    this.billingMode = options.billingMode ?? 'subscription';
    this.model = options.model ?? 'claude-sonnet-4-6';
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
    this.onExploration = options.onExploration;
    this.permissionMode = options.permissionMode ?? 'acceptEdits';
    this.allowedTools = options.allowedTools;
    this.homeDir = options.homeDir;
    this.allowlistedEnv = options.allowlistedEnv;
    this.probeBwrap = options.probeBwrap ?? probeBwrapAvailability;
  }

  buildSandboxedCommand(ctx: MakerInvocationContext): SandboxCommandSpec {
    const probe = this.probeBwrap(this.bwrapBinary);
    if (!probe.available) {
      throw new SandboxUnavailableError(probe.reason ?? 'bwrap probe failed');
    }

    const prompt = buildClaudeMakerPrompt(ctx);
    const claudeArgv = buildClaudeMakerArgv(prompt, {
      model: this.model,
      permissionMode: this.permissionMode,
      allowedTools: this.allowedTools,
      extraFlags: ['--setting-sources', ''],
      ...(this.onExploration
        ? {
            outputFormat: 'stream-json',
            extraFlags: [
              '--setting-sources',
              '',
              '--verbose',
              '--tools',
              (this.allowedTools ?? ['Read', 'Glob', 'Grep', 'Edit', 'Write']).join(','),
            ],
          }
        : {}),
    });

    const relWorktree = path.relative(
      path.resolve(ctx.plan.repo_path),
      path.resolve(ctx.worktreePath),
    );
    const worktreeInsideRepo =
      relWorktree === '' || (!relWorktree.startsWith('..') && !path.isAbsolute(relWorktree));

    return buildExecutorSandboxCommand({
      worktreeDir: ctx.worktreePath,
      skillGuidanceDir: ctx.skillGuidanceDir,
      emptyRoDir: ctx.emptyRoDir,
      homeDir: this.homeDir,
      bwrapBinary: this.bwrapBinary,
      allowlistedEnv: this.allowlistedEnv,
      claudeRuntime: true,
      maskDirs: [
        ...(this.maskDirs ?? []),
        ...(!worktreeInsideRepo ? [ctx.plan.repo_path] : []),
        ...(ctx.orchestratorHome ? [ctx.orchestratorHome] : []),
      ],
      hideDirs: this.hideDirs,
      command: [this.claudeBinary, ...claudeArgv],
    });
  }

  async execute(ctx: MakerInvocationContext): Promise<MakerInvocationResult> {
    // Fail-closed check before spawning anything (SEC-001 / SEC-004).
    const sandboxed = this.buildSandboxedCommand(ctx);

    const supervised = await ctx.supervisor.run({
      executable: sandboxed.executable,
      argv: sandboxed.argv,
      cwd: sandboxed.cwd,
      env: sandboxed.env,
      wallTimeoutMs: ctx.wallTimeoutMs,
      idleTimeoutMs: ctx.idleTimeoutMs,
      artifactDir: ctx.artifactDir,
      onSpawned: ctx.onSpawned,
    });

    if (supervised.exitReason === 'TIMEOUT_IDLE') {
      return {
        outcome: 'TIMEOUT_IDLE',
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
        summary: 'Claude Maker timed out due to inactivity (idle timeout)',
      };
    }

    if (supervised.exitReason === 'TIMEOUT_WALL') {
      return {
        outcome: 'TIMEOUT_WALL',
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
        summary: 'Claude Maker exceeded wall timeout (CLOCK_BOOTTIME)',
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
        summary: supervised.spawnError ?? `Claude Maker ${supervised.exitReason}`,
      };
    }

    const trace = this.onExploration ? readClaudeExploration(supervised.stdout) : undefined;
    if (trace) this.onExploration?.(trace.sample);
    const classified = classifyCliOutput({
      cli: 'claude',
      exitCode: supervised.exitCode,
      stdout: trace?.result ?? supervised.stdout,
      stderr: supervised.stderr,
    });

    if (!classified.ok) {
      const outcomeMap: Record<typeof classified.errorKind, MakerOutcomeKind> = {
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

    const workerQuestion = extractWorkerQuestionFromText(classified.responseText, ctx.attemptId);
    if (workerQuestion !== null) {
      return {
        outcome: 'NEEDS_DECISION',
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
        summary: redactText(`NEEDS_DECISION: ${workerQuestion.question}`).redacted.slice(0, 1000),
        workerQuestion,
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
      summary: redactText(classified.responseText).redacted.slice(0, 1000),
    };
  }
}

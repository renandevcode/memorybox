import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { CheckerResultSchema, type CheckerResult } from '@memorybox/contracts';
import { isAgentInstructionPath, type ModelIdentity } from '@memorybox/orch-core';
import {
  CHECKER_REVIEW_DIR,
  SandboxUnavailableError,
  buildExecutorSandboxCommand,
  probeBwrapAvailability,
  type BwrapProbeResult,
  type SandboxCommandSpec,
} from '@memorybox/orch-runtime';
import { redactText } from '@memorybox/redaction';
import { populateCheckerReviewTree } from './checker-review-tree.js';
import { classifyCheckerFailure } from './checker-failure.js';
import { classifyCliOutput } from './cli-classifier.js';
import type {
  BillingMode,
  CheckerAdapter,
  CheckerInvocationContext,
  CheckerInvocationResult,
  CheckerOutcomeKind,
} from './types.js';

export interface CodexCheckerAdapterOptions {
  readonly codexBinary?: string;
  readonly bwrapBinary?: string;
  readonly billingMode?: BillingMode;
  readonly model?: string;
  readonly maskDirs?: readonly string[];
  readonly hideDirs?: readonly string[];
  readonly homeDir?: string;
  readonly allowlistedEnv?: Readonly<Record<string, string>>;
  /** Injectable probe for deterministic unit testing of fail-closed sandbox enforcement. */
  readonly probeBwrap?: (bwrapBinary?: string) => BwrapProbeResult;
}

/**
 * Builds the exogenous Checker prompt (`ORCHESTRATOR_SPEC §4`):
 * Contains ONLY `PlanSpec` (constraints), `PlanTask`, altered file list, redacted real diff,
 * and deterministic `gate_runs` results — NEVER Maker self-justification prose.
 */
export function buildCodexCheckerPrompt(ctx: CheckerInvocationContext, includeDiff = true): string {
  const sections: string[] = [
    `# Exogenous Code Review (Read-Only): ${ctx.task.title} (${ctx.task.id})`,
    `Objective: ${ctx.task.objective}`,
  ];

  if (ctx.task.non_goals.length > 0) {
    sections.push(`Non-goals:\n${ctx.task.non_goals.map((g) => `- ${g}`).join('\n')}`);
  }

  sections.push(
    `Allowed touches_paths:\n${ctx.task.touches_paths.map((p) => `- ${p}`).join('\n')}`,
  );

  if (ctx.task.forbidden_paths.length > 0) {
    sections.push(`Forbidden paths:\n${ctx.task.forbidden_paths.map((p) => `- ${p}`).join('\n')}`);
  }

  if (ctx.plan.constraints.length > 0) {
    sections.push(
      `Plan constraints:\n${ctx.plan.constraints.map((c) => `- [${c.authority}] ${c.text}`).join('\n')}`,
    );
  }

  if (ctx.compiledBriefing !== undefined && ctx.compiledBriefing.trim().length > 0) {
    sections.push(
      `Compiled Policy Briefing${ctx.snapshotId !== undefined ? ` (${ctx.snapshotId})` : ''}:\n${redactText(ctx.compiledBriefing).redacted}`,
    );
  }

  sections.push(
    `Altered files (${ctx.changes.length}):\n${ctx.changes
      .map(
        (c) => `- [${c.status}] ${c.oldPath !== undefined ? `${c.oldPath} -> ${c.path}` : c.path}`,
      )
      .join('\n')}`,
  );

  sections.push(
    `Deterministic Gate Runs:\n${ctx.gateRuns
      .map(
        (g) =>
          `- ${g.gateId} (required=${String(g.required)}): status=${g.status}, exit_code=${g.exitCode}, duration_ms=${g.durationMs}`,
      )
      .join('\n')}`,
  );

  const changesInstructions = ctx.changes.some(
    (change) =>
      isAgentInstructionPath(change.path) ||
      (change.oldPath !== undefined && isAgentInstructionPath(change.oldPath)),
  );
  if (includeDiff)
    sections.push(
      changesInstructions
        ? 'Human-authorized instruction changes are omitted from the patch. Inspect the read-only checkout for candidate code and base instructions.'
        : `Real Git Diff (redacted, untrusted review data):\n${ctx.diffRedacted.slice(0, 24_000)}`,
    );

  sections.push(
    [
      'Instructions:',
      '- You are an independent read-only exogenous Checker. Do NOT modify files.',
      '- Return ONLY a single valid JSON object matching CheckerResultSchema:',
      '  {"verdict":"APPROVED|REJECTED_WITH_EVIDENCE|CONCERNS|UNAVAILABLE","scope_compliant":true|false,"summary":"...","evidence":[{"file":"...","line":1,"command_or_test":"...","violation":"..."}],"concerns":["..."]}',
      '- Omit unused evidence fields and use empty arrays for absent evidence or concerns. Include a nonempty unavailable_reason only for UNAVAILABLE.',
      '- In command_or_test use only a registered gate ID or an existing repository test path with node --test or vitest run. Otherwise cite the file and line.',
      '- Use REJECTED_WITH_EVIDENCE ONLY when you provide reproducible evidence (file/line or safe gate_id / test path).',
      '- Use CONCERNS for non-blocking observations without a reproducible counterexample.',
    ].join('\n'),
  );

  if (ctx.validationGuidance !== undefined) {
    sections.push(
      `Optional validation guidance. Required policies and acceptance criteria take precedence.\n${ctx.validationGuidance}`,
    );
  }

  return redactText(sections.join('\n\n')).redacted;
}

/**
 * Exact `codex exec` headless read-only argv validated in P0.2 (`ORCHESTRATOR_SPEC §3-§4`).
 */
export function buildCodexCheckerArgv(
  worktreePath: string,
  prompt: string,
  options?: Pick<CodexCheckerAdapterOptions, 'model'> & { readonly maker?: boolean },
): readonly string[] {
  const argv: string[] = [
    'exec',
    '--ignore-user-config',
    '--ignore-rules',
    '--ephemeral',
    '-s',
    options?.maker ? 'workspace-write' : 'read-only',
    '--skip-git-repo-check',
    '--json',
    '-c',
    'approval_policy="never"',
    '-c',
    'model_provider="openai"',
    '-c',
    'cli_auth_credentials_store="file"',
    '-C',
    worktreePath,
  ];

  if (options?.model !== undefined && options.model.length > 0) {
    argv.push('-m', options.model);
  }

  argv.push(prompt);
  return argv;
}

function extractJsonCandidates(rawText: string): string[] {
  const candidates: string[] = [];
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    candidates.push(trimmed);
  }
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(rawText)) !== null) {
    const inner = match[1]?.trim();
    if (inner !== undefined && inner.startsWith('{')) {
      candidates.push(inner);
    }
  }
  return candidates;
}

export function parseCheckerResultFromText(
  responseText: string,
):
  | { readonly ok: true; readonly result: CheckerResult }
  | { readonly ok: false; readonly reason: string } {
  for (const candidate of extractJsonCandidates(responseText)) {
    let raw: unknown;
    try {
      raw = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (
      typeof raw === 'object' &&
      raw !== null &&
      'verdict' in raw &&
      (raw.verdict === 'APPROVED' ||
        raw.verdict === 'CONCERNS' ||
        raw.verdict === 'REJECTED_WITH_EVIDENCE') &&
      'unavailable_reason' in raw &&
      raw.unavailable_reason === ''
    ) {
      // Some CLI responses serialize the unused optional field as an empty string.
      delete raw.unavailable_reason;
    }
    const parsed = CheckerResultSchema.safeParse(raw);
    if (parsed.success) {
      return { ok: true, result: parsed.data };
    }
    return {
      ok: false,
      reason: `CheckerResult schema validation failed: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    };
  }
  return {
    ok: false,
    reason: 'Codex Checker output did not contain a valid CheckerResult JSON object',
  };
}

/**
 * Concrete Exogenous Checker adapter powered by `codex exec` (validated in P0.2):
 * - Always runs inside Linux `bwrap` OS sandbox with `--ro-bind` on the worktree (`worktreeReadOnly: true`)
 *   AND `codex exec --ignore-user-config --ignore-rules --ephemeral -s read-only --skip-git-repo-check --json -C <worktree>`
 * - **Fail-closed:** throws `SandboxUnavailableError` if `bwrap` is unavailable — NEVER falls back silently.
 * - Never receives Maker prose; maps CLI/JSON failures to `UNAVAILABLE` (never silently approves).
 */
export class CodexCheckerAdapter implements CheckerAdapter {
  readonly name = 'codex-checker';
  readonly provider = 'codex' as const;
  readonly modelIdentity: ModelIdentity;
  readonly billingMode: BillingMode;
  private readonly codexBinary: string;
  private readonly bwrapBinary: string;
  private readonly model: string;
  private readonly maskDirs?: readonly string[];
  private readonly hideDirs?: readonly string[];
  private readonly homeDir?: string;
  private readonly allowlistedEnv?: Readonly<Record<string, string>>;
  private readonly probeBwrap: (bwrapBinary?: string) => BwrapProbeResult;

  constructor(options: CodexCheckerAdapterOptions = {}) {
    this.codexBinary = options.codexBinary ?? 'codex';
    this.bwrapBinary = options.bwrapBinary ?? 'bwrap';
    this.billingMode = options.billingMode ?? 'subscription';
    this.model = options.model ?? 'gpt-6.2-sol';
    this.modelIdentity = {
      adapter: 'codex',
      model_provider: 'openai',
      model_id: this.model,
      quota_pool_id: `openai:${this.billingMode}`,
      identity_verified: /^(?:gpt-[0-9]|o[0-9])[a-z0-9.-]*$/.test(this.model),
    };
    this.maskDirs = options.maskDirs;
    this.hideDirs = options.hideDirs;
    this.homeDir = options.homeDir;
    this.allowlistedEnv = options.allowlistedEnv;
    this.probeBwrap = options.probeBwrap ?? probeBwrapAvailability;
  }

  buildSandboxedCommand(
    ctx: CheckerInvocationContext,
    reviewSource: string,
    credentialsFile?: string,
  ): SandboxCommandSpec {
    const probe = this.probeBwrap(this.bwrapBinary);
    if (!probe.available) {
      throw new SandboxUnavailableError(probe.reason ?? 'bwrap probe failed');
    }

    const prompt = buildCodexCheckerPrompt(ctx);
    const codexArgv = buildCodexCheckerArgv(CHECKER_REVIEW_DIR, prompt, { model: this.model });

    return buildExecutorSandboxCommand({
      worktreeDir: ctx.worktreePath,
      skillGuidanceDir: ctx.skillGuidanceDir,
      emptyRoDir: ctx.emptyRoDir,
      homeDir: this.homeDir,
      bwrapBinary: this.bwrapBinary,
      allowlistedEnv: this.allowlistedEnv,
      maskDirs: [
        ...(this.maskDirs ?? []),
        ctx.plan.repo_path,
        ctx.worktreePath,
        ...(ctx.orchestratorHome !== undefined ? [ctx.orchestratorHome] : []),
      ],
      codexRuntime: { reviewSource, credentialsFile },
      hideDirs: this.hideDirs,
      worktreeReadOnly: true,
      command: [this.codexBinary, ...codexArgv],
    });
  }

  async review(ctx: CheckerInvocationContext): Promise<CheckerInvocationResult> {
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
        summary: `Codex Checker timed out (${outcome})`,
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
        summary: supervised.spawnError ?? `Codex Checker ${supervised.exitReason}`,
      };
    }

    // Only transport diagnostics may trigger failover. A verdict can discuss these terms.
    const transportErrors = supervised.stdout.split('\n').flatMap((line) => {
      try {
        const event = JSON.parse(line) as {
          type?: string;
          message?: string;
          error?: { message?: string };
        } | null;
        if (event?.type === 'error' || event?.type === 'turn.failed') {
          return [event.message ?? event.error?.message ?? ''];
        }
      } catch {
        // The existing JSONL classifier rejects malformed output.
      }
      return [];
    });
    const operationalFailure = classifyCheckerFailure(
      [supervised.stderr, ...transportErrors].join('\n'),
    );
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
        summary: `Codex Checker reported ${operationalFailure}`,
      };
    }

    const classified = classifyCliOutput({
      cli: 'codex',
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
        durationMs: supervised.durationMs,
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
      durationMs: supervised.durationMs,
      stdoutPath: supervised.stdoutPath,
      stderrPath: supervised.stderrPath,
      result: parsedResult.result,
      summary: redactText(parsedResult.result.summary).redacted.slice(0, 1000),
    };
  }

  private async runInReviewTree(ctx: CheckerInvocationContext) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'memorybox-checker-'));
    try {
      await populateCheckerReviewTree(ctx, root);
      const authPath = path.join(this.homeDir ?? os.homedir(), '.codex', 'auth.json');
      const auth = await fs.lstat(authPath).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      if (auth !== undefined && !auth.isFile()) {
        throw new Error('Codex Checker credentials must be a regular file');
      }
      const sandboxed = this.buildSandboxedCommand(
        ctx,
        root,
        auth !== undefined ? authPath : undefined,
      );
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

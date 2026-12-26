import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  CHECKER_REVIEW_DIR,
  SandboxUnavailableError,
  buildExecutorSandboxCommand,
  probeBwrapAvailability,
  type BwrapProbeResult,
  type MakerExecutor,
  type MakerInvocationContext,
  type MakerInvocationResult,
  type QuotaAvailability,
} from '@memorybox/orch-runtime';
import { redactText } from '@memorybox/redaction';
import { AgyCheckerAdapter } from './agy-checker-adapter.js';
import { buildClaudeMakerPrompt } from './claude-maker-adapter.js';
import { CodexCheckerAdapter, buildCodexCheckerArgv } from './codex-checker-adapter.js';
import { classifyCheckerFailure } from './checker-failure.js';
import { classifyCliOutput } from './cli-classifier.js';
import { extractWorkerQuestionFromText } from './worker-question-parser.js';

export interface PooledMakerOptions {
  readonly adapter: 'codex' | 'agy';
  readonly model?: string;
  readonly credentialHome?: string;
  /** Injectable probe for deterministic unit testing of fail-closed sandbox enforcement. */
  readonly probeBwrap?: (bwrapBinary?: string) => BwrapProbeResult;
}

export class PooledMakerAdapter implements MakerExecutor {
  readonly modelIdentity: MakerExecutor['modelIdentity'];
  readonly provider: string;
  readonly name: string;
  readonly billingMode: string;
  private readonly agy?: AgyCheckerAdapter;

  constructor(private readonly options: PooledMakerOptions) {
    this.agy =
      options.adapter === 'agy'
        ? new AgyCheckerAdapter({ model: options.model, credentialHome: options.credentialHome })
        : undefined;
    const provider = this.agy ?? new CodexCheckerAdapter({ model: options.model });
    this.modelIdentity = provider.modelIdentity;
    this.provider = provider.provider;
    this.name = options.adapter + '-maker';
    this.billingMode = provider.billingMode;
  }

  async inspectQuota(): Promise<QuotaAvailability> {
    return this.agy?.inspectQuota() ?? { status: 'unknown' };
  }

  async execute(ctx: MakerInvocationContext): Promise<MakerInvocationResult> {
    const probe = (this.options.probeBwrap ?? probeBwrapAvailability)();
    if (!probe.available) throw new SandboxUnavailableError(probe.reason ?? 'Maker requires bwrap');
    const model = this.modelIdentity.model_id;
    const prompt = buildClaudeMakerPrompt(ctx);
    const runtime = { reviewSource: ctx.worktreePath, access: 'maker' as const };
    const codex = this.agy === undefined;
    const agyTokenFiles = this.agy !== undefined ? await this.agy.credentials() : undefined;
    if (this.agy !== undefined && agyTokenFiles !== undefined && agyTokenFiles.length === 0) {
      return {
        outcome: 'AUTH_ERROR',
        provider: this.provider,
        model,
        billingMode: this.billingMode,
        exitCode: null,
        signal: null,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        durationMs: 0,
        stdoutPath: null,
        stderrPath: null,
        summary:
          'agy requires a dedicated file-backed login for isolated Maker sessions (run AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login)',
      };
    }
    const authPath = path.join(this.options.credentialHome ?? os.homedir(), '.codex', 'auth.json');
    const auth = codex
      ? await fs.lstat(authPath).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
          throw error;
        })
      : undefined;
    if (
      auth !== undefined &&
      (!auth.isFile() || (auth.mode & 0o077) !== 0 || auth.uid !== process.getuid?.())
    ) {
      throw new SandboxUnavailableError(
        'Codex Maker credential must be a private, current-user regular file',
      );
    }
    const sandbox = buildExecutorSandboxCommand({
      worktreeDir: ctx.worktreePath,
      maskDirs: [
        ctx.plan.repo_path,
        ...(ctx.orchestratorHome ? [ctx.orchestratorHome] : []),
        ...(this.options.credentialHome ? [this.options.credentialHome] : []),
      ],
      worktreeReadOnly: false,
      emptyRoDir: ctx.emptyRoDir,
      skillGuidanceDir: ctx.skillGuidanceDir,
      ...(this.agy === undefined
        ? { codexRuntime: { ...runtime, credentialsFile: auth ? authPath : undefined } }
        : { agyRuntime: { ...runtime, tokenFiles: agyTokenFiles ?? [] } }),
      command: codex
        ? ['codex', ...buildCodexCheckerArgv(CHECKER_REVIEW_DIR, prompt, { model, maker: true })]
        : [
            'agy',
            '--no-server',
            '--disable-slash-commands',
            '--sandbox',
            '--model',
            model,
            '--mode',
            'accept-edits',
            '--dangerously-skip-permissions',
            '--output-format',
            'json',
            '--print',
            prompt,
          ],
    });
    const result = await ctx.supervisor.run({
      ...sandbox,
      wallTimeoutMs: ctx.wallTimeoutMs,
      idleTimeoutMs: ctx.idleTimeoutMs,
      artifactDir: ctx.artifactDir,
      onSpawned: ctx.onSpawned,
    });
    const base = {
      provider: this.provider,
      billingMode: this.billingMode,
      model,
      exitCode: result.exitCode,
      signal: result.signal,
      durationMs: result.durationMs,
      stdoutPath: result.stdoutPath,
      stderrPath: result.stderrPath,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    };
    if (result.exitReason !== 'EXITED') {
      const outcome =
        result.exitReason === 'TIMEOUT_IDLE' || result.exitReason === 'TIMEOUT_WALL'
          ? result.exitReason
          : 'INFRA_FAILURE';
      return { ...base, outcome, summary: result.exitReason };
    }
    const diagnostic =
      result.exitCode === 0
        ? result.stderrRedacted
        : [
            result.stderrRedacted,
            ...providerErrorMessages(this.options.adapter, result.stdoutRedacted),
          ].join('\n');
    const failure = classifyCheckerFailure(diagnostic);
    if (failure === 'AUTH_ERROR') {
      return {
        ...base,
        outcome: 'AUTH_ERROR',
        summary: redactText(diagnostic.trim() || 'Provider authentication failed').redacted.slice(
          0,
          1000,
        ),
      };
    }
    if (failure === 'QUOTA_EXHAUSTED' || failure === 'RATE_LIMIT') {
      return {
        ...base,
        outcome: 'QUOTA_EXHAUSTED',
        summary: 'Provider quota unavailable',
        retryAfterMs: 60_000,
      };
    }
    const classified = classifyCliOutput({
      cli: this.options.adapter,
      exitCode: result.exitCode,
      stdout: result.stdoutRedacted,
      stderr: result.stderrRedacted,
      trustedDiagnosticsOnly: true,
    });
    if (!classified.ok) {
      const error = classified.errorKind;
      const outcome =
        error === 'QUOTA_EXHAUSTED' ||
        error === 'AUTH_ERROR' ||
        error === 'INVALID_FLAG' ||
        error === 'CLI_ERROR'
          ? error
          : 'INFRA_FAILURE';
      return {
        ...base,
        outcome,
        inputTokens: classified.inputTokens ?? 0,
        outputTokens: classified.outputTokens ?? 0,
        summary: classified.detail,
        retryAfterMs: classified.retryAfterMs,
      };
    }
    const workerQuestion =
      extractWorkerQuestionFromText(classified.responseText, ctx.attemptId) ?? undefined;
    return {
      ...base,
      outcome: workerQuestion === undefined ? 'COMPLETED' : 'NEEDS_DECISION',
      workerQuestion,
      inputTokens: classified.inputTokens,
      outputTokens: classified.outputTokens,
      costUsd: classified.costUsd,
      summary: classified.responseText,
    };
  }
}

function providerErrorMessages(adapter: PooledMakerOptions['adapter'], stdout: string): string[] {
  const frames = adapter === 'codex' ? stdout.split('\n') : [stdout];
  return frames.flatMap((frame) => {
    try {
      const value: unknown = JSON.parse(frame);
      if (typeof value !== 'object' || value === null) return [];
      const row = value as Record<string, unknown>;
      if (adapter === 'codex' && row['type'] !== 'error' && row['type'] !== 'turn.failed')
        return [];
      if (adapter === 'agy' && row['status'] === 'SUCCESS') return [];
      const error = row['error'] ?? row['message'];
      if (typeof error === 'string') return [error];
      if (
        typeof error === 'object' &&
        error !== null &&
        'message' in error &&
        typeof error.message === 'string'
      ) {
        return [error.message];
      }
      return [];
    } catch (error) {
      if (error instanceof SyntaxError) return [];
      throw error;
    }
  });
}

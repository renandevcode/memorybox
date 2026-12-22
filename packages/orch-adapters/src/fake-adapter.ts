import type { ModelIdentity } from '@memorybox/orch-core';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { WorkerQuestion } from '@memorybox/contracts';
import type {
  BillingMode,
  MakerAdapter,
  MakerInvocationContext,
  MakerInvocationResult,
  MakerOutcomeKind,
} from './types.js';

export interface FakeFileEdit {
  readonly path: string;
  readonly content?: string;
  readonly delete?: boolean;
}

export interface FakeAttemptPlan {
  readonly outcome?: MakerOutcomeKind;
  readonly edits?: readonly FakeFileEdit[];
  readonly summary?: string;
  readonly workerQuestion?: WorkerQuestion;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly costUsd?: number;
  readonly retryAfterMs?: number;
  /** Optional real child command run through ProcessSupervisor (for kill-9/timeout tests). */
  readonly spawnCommand?: {
    readonly executable: string;
    readonly argv: readonly string[];
  };
  readonly customAction?: (ctx: MakerInvocationContext) => Promise<void>;
}

export type FakeAdapterHandler = (
  ctx: MakerInvocationContext,
) => FakeAttemptPlan | Promise<FakeAttemptPlan>;

export interface FakeAdapterOptions {
  readonly provider?: string;
  readonly billingMode?: BillingMode;
  readonly modelIdentity?: ModelIdentity;
  readonly handler: FakeAdapterHandler;
}

/**
 * Deterministic MakerAdapter for testing the state machine, budgets, loop detectors,
 * scope_guard, and kill-9 recovery without invoking any real LLM.
 */
export class FakeAdapter implements MakerAdapter {
  readonly name = 'fake-maker';
  readonly provider: string;
  readonly billingMode: BillingMode;
  readonly modelIdentity: ModelIdentity;
  private readonly handler: FakeAdapterHandler;

  constructor(options: FakeAdapterOptions) {
    this.provider = options.provider ?? 'fake-provider';
    this.billingMode = options.billingMode ?? 'local';
    this.modelIdentity = options.modelIdentity ?? {
      adapter: this.provider === 'claude-code' ? 'claude' : 'codex',
      model_provider: this.provider,
      model_id: 'test-fixture',
      quota_pool_id: `test:${this.provider}`,
      identity_verified: true,
    };
    this.handler = options.handler;
  }

  async execute(ctx: MakerInvocationContext): Promise<MakerInvocationResult> {
    const startMs = Date.now();
    const plan = await this.handler(ctx);

    if (plan.customAction !== undefined) {
      await plan.customAction(ctx);
    }

    if (plan.edits !== undefined) {
      for (const edit of plan.edits) {
        const target = path.join(ctx.worktreePath, edit.path);
        if (edit.delete === true) {
          await fs.rm(target, { force: true });
        } else {
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.writeFile(target, edit.content ?? '', 'utf8');
        }
      }
    }

    if (plan.spawnCommand !== undefined) {
      const supervised = await ctx.supervisor.run({
        executable: plan.spawnCommand.executable,
        argv: plan.spawnCommand.argv,
        cwd: ctx.worktreePath,
        env: {
          PATH: process.env['PATH'] ?? '/usr/bin:/bin',
          MEMORYBOX_ROLE: 'executor',
        },
        wallTimeoutMs: ctx.wallTimeoutMs,
        idleTimeoutMs: ctx.idleTimeoutMs,
        artifactDir: ctx.artifactDir,
        onSpawned: ctx.onSpawned,
      });

      const outcome: MakerOutcomeKind =
        plan.outcome ??
        (supervised.exitReason === 'TIMEOUT_IDLE'
          ? 'TIMEOUT_IDLE'
          : supervised.exitReason === 'TIMEOUT_WALL'
            ? 'TIMEOUT_WALL'
            : supervised.exitReason === 'EXITED' && supervised.exitCode === 0
              ? 'COMPLETED'
              : 'INFRA_FAILURE');

      return {
        outcome,
        provider: this.provider,
        billingMode: this.billingMode,
        exitCode: supervised.exitCode,
        signal: supervised.signal,
        inputTokens: plan.inputTokens ?? 100,
        outputTokens: plan.outputTokens ?? 50,
        costUsd: plan.costUsd ?? 0,
        durationMs: supervised.durationMs,
        stdoutPath: supervised.stdoutPath,
        stderrPath: supervised.stderrPath,
        summary: plan.summary ?? supervised.stdoutRedacted.trim() ?? 'fake supervised run',
        retryAfterMs: plan.retryAfterMs,
      };
    }

    const durationMs = Math.max(1, Date.now() - startMs);
    const resolvedOutcome: MakerOutcomeKind =
      plan.outcome ?? (plan.workerQuestion !== undefined ? 'NEEDS_DECISION' : 'COMPLETED');
    return {
      outcome: resolvedOutcome,
      provider: this.provider,
      billingMode: this.billingMode,
      exitCode: resolvedOutcome === 'COMPLETED' || resolvedOutcome === 'NEEDS_DECISION' ? 0 : 1,
      signal: null,
      inputTokens: plan.inputTokens ?? 100,
      outputTokens: plan.outputTokens ?? 50,
      costUsd: plan.costUsd ?? 0,
      durationMs,
      stdoutPath: null,
      stderrPath: null,
      summary: plan.summary ?? `FakeAdapter attempt #${ctx.attemptNumber} (${resolvedOutcome})`,
      workerQuestion: plan.workerQuestion,
      retryAfterMs: plan.retryAfterMs,
    };
  }
}

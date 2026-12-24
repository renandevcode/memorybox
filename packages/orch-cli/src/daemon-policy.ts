import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  PlanSpecSchema,
  ProcessingPolicySchema,
  type ProcessingPolicy,
} from '@memorybox/contracts';
import {
  AgyCheckerAdapter,
  ClaudeCheckerAdapter,
  ClaudeMakerAdapter,
  CodexCheckerAdapter,
  PooledMakerAdapter,
} from '@memorybox/orch-adapters';
import {
  DEFAULT_EXECUTION_PARALLELISM,
  MAX_OPT_IN_PARALLELISM,
  affinityModelKey,
  routingTaskClass,
  type AffinitySample,
} from '@memorybox/orch-core';
import {
  validateConcurrency,
  type CheckerPoolPolicy,
  type ConcurrencyLimits,
  type MakerExecutor,
} from '@memorybox/orch-runtime';

const DEFAULT_POLICY = {
  version: 1,
  maker: { adapter: 'claude' },
  checkers: [{ adapter: 'codex' }, { adapter: 'agy' }],
};

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected an Orchestrator policy object');
  }
  return value as Record<string, unknown>;
}

function model(entry: Record<string, unknown>): string | undefined {
  const value = entry['model'];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('Orchestrator policy model must be a nonempty string');
  }
  return value;
}

export async function loadDaemonPolicy(
  home: string,
  policyPath?: string,
): Promise<{
  readonly maker: MakerExecutor;
  readonly makers?: readonly MakerExecutor[];
  readonly concurrency?: ConcurrencyLimits;
  readonly affinity?: {
    readonly enabled: boolean;
    readonly replaySamples: readonly AffinitySample[];
  };
  readonly checkerPool: CheckerPoolPolicy;
  readonly processingPolicy?: ProcessingPolicy;
}> {
  const raw = await fs
    .readFile(policyPath ?? path.join(home, 'policy.json'), 'utf8')
    .catch((error: unknown) => {
      if (policyPath === undefined && (error as NodeJS.ErrnoException).code === 'ENOENT')
        return undefined;
      throw error;
    });
  const config = record(raw === undefined ? DEFAULT_POLICY : JSON.parse(raw));
  const version = config['version'];
  const makerEntries: unknown = version === 1 ? [config['maker']] : config['makers'];
  if (
    (version !== 1 && version !== 2) ||
    !Array.isArray(makerEntries) ||
    makerEntries.length === 0 ||
    !Array.isArray(config['checkers']) ||
    config['checkers'].length === 0
  ) {
    throw new Error('Expected policy version 1 or 2 with configured Makers and Checkers');
  }
  const makers: MakerExecutor[] = makerEntries.map((value: unknown) => {
    const entry = record(value);
    const adapter = entry['adapter'];
    if (adapter === 'claude') return new ClaudeMakerAdapter({ model: model(entry) });
    if (version === 2 && (adapter === 'codex' || adapter === 'agy')) {
      return new PooledMakerAdapter({
        adapter,
        model: model(entry),
        credentialHome: credentialHome(entry),
      });
    }
    throw new Error('Policy v1 requires a Claude Maker. Policy v2 supports claude, codex and agy');
  });
  const [maker] = makers;
  if (
    maker === undefined ||
    makers.some((candidate) => !candidate.modelIdentity.identity_verified)
  ) {
    throw new Error('Orchestrator policy contains an unverified Maker model');
  }
  const checkers = config['checkers'].map((value: unknown) => {
    const entry = record(value);
    const modelId = model(entry);
    if (entry['adapter'] === 'codex') return new CodexCheckerAdapter({ model: modelId });
    if (entry['adapter'] === 'agy') {
      return new AgyCheckerAdapter({ model: modelId, credentialHome: credentialHome(entry) });
    }
    if (entry['adapter'] === 'claude') return new ClaudeCheckerAdapter({ model: modelId });
    throw new Error('Supported Checker adapters are codex, agy and claude');
  });
  if (checkers.some((candidate) => !candidate.modelIdentity.identity_verified)) {
    throw new Error('Orchestrator policy contains an unverified Checker model');
  }
  return {
    maker,
    concurrency:
      version === 2
        ? concurrency(config['concurrency'])
        : { global: DEFAULT_EXECUTION_PARALLELISM, perQuotaPool: DEFAULT_EXECUTION_PARALLELISM },
    ...(version === 2
      ? {
          makers,
          affinity: await affinity(config['affinity']),
        }
      : {}),
    checkerPool: { version: 1, checkers },
    processingPolicy:
      config['processing_policy'] === undefined
        ? undefined
        : ProcessingPolicySchema.parse(config['processing_policy']),
  };
}

function credentialHome(entry: Record<string, unknown>): string | undefined {
  const value = entry['credential_home'];
  if (value !== undefined && (typeof value !== 'string' || !path.isAbsolute(value))) {
    throw new Error('credential_home must be an absolute directory path');
  }
  return value;
}

function concurrency(value: unknown): ConcurrencyLimits {
  if (value === undefined) {
    return {
      global: DEFAULT_EXECUTION_PARALLELISM,
      perQuotaPool: DEFAULT_EXECUTION_PARALLELISM,
    };
  }
  const config = record(value);
  const overrides = record(config['quota_pools'] ?? {});
  const cap = (n: number): number => Math.min(n, MAX_OPT_IN_PARALLELISM);
  const globalLimit =
    config['global'] === undefined
      ? DEFAULT_EXECUTION_PARALLELISM
      : cap(workerLimit(config['global']));
  const perPoolLimit =
    config['per_quota_pool'] === undefined
      ? DEFAULT_EXECUTION_PARALLELISM
      : cap(workerLimit(config['per_quota_pool']));
  return validateConcurrency({
    global: globalLimit,
    perQuotaPool: perPoolLimit,
    quotaPools: Object.fromEntries(
      Object.entries(overrides).map(([key, limit]) => [key, cap(workerLimit(limit))]),
    ),
  });
}

function workerLimit(value: unknown): number {
  if (typeof value !== 'number') throw new Error('Worker concurrency limits must be numbers');
  return value;
}

async function affinity(value: unknown) {
  const config = record(value ?? {});
  const enabled = config['enabled'] ?? false;
  if (typeof enabled !== 'boolean') throw new Error('affinity.enabled must be a boolean');
  const files = config['replay_artifacts'] ?? [];
  if (
    !Array.isArray(files) ||
    files.some((file: unknown) => typeof file !== 'string' || !path.isAbsolute(file))
  ) {
    throw new Error('affinity.replay_artifacts must contain absolute paths');
  }
  const replaySamples: AffinitySample[] = [];
  if (!enabled) return { enabled, replaySamples };
  for (const file of files as string[]) {
    const artifact = record(JSON.parse(await fs.readFile(file, 'utf8')));
    const runs = artifact['runs'];
    const digest = artifact['source_digest'];
    if (
      artifact['format'] !== 'memorybox-replay-v1' ||
      !Array.isArray(runs) ||
      typeof digest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(digest)
    ) {
      throw new Error('Invalid affinity Replay artifact');
    }
    const completedAt = (await fs.stat(file)).mtime.toISOString();
    for (const raw of runs) {
      const run = record(raw);
      const results = run['checker_results'];
      if (!Array.isArray(results) || (run['kind'] !== 'clean' && run['kind'] !== 'defect'))
        continue;
      const plan = PlanSpecSchema.parse(run['plan']);
      const task = plan.tasks.find(({ id }) => id === run['task_id']);
      if (!task || typeof run['run_id'] !== 'string' || typeof run['base_commit'] !== 'string')
        continue;
      for (const result of results) {
        const row = record(result);
        const { provider, model_id, quota_pool_id, verdict, cost_usd } = row;
        if (
          row['outcome'] !== 'COMPLETED' ||
          row['identity_verified'] !== true ||
          typeof provider !== 'string' ||
          typeof model_id !== 'string' ||
          typeof quota_pool_id !== 'string' ||
          (verdict !== 'APPROVED' && verdict !== 'REJECTED_WITH_EVIDENCE' && verdict !== 'CONCERNS')
        )
          continue;
        replaySamples.push({
          role: 'checker',
          taskClass: routingTaskClass(task),
          modelKey: affinityModelKey({ model_provider: provider, model_id, quota_pool_id }),
          completedAt,
          replayCase: JSON.stringify([digest, run['base_commit'], run['run_id']]),
          firstPass:
            run['kind'] === 'clean' ? verdict === 'APPROVED' : verdict === 'REJECTED_WITH_EVIDENCE',
          costUsd:
            typeof cost_usd === 'number' && Number.isFinite(cost_usd) && cost_usd > 0
              ? cost_usd
              : null,
        });
      }
    }
  }
  return { enabled, replaySamples };
}

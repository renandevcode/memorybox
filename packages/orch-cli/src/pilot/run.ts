import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import type { PlanSpec, PrepareContextResponse } from '@memorybox/contracts';
import {
  ClaudeMakerAdapter,
  CodexCheckerAdapter,
  FakeAdapter,
  FakeCheckerAdapter,
} from '@memorybox/orch-adapters';
import { extendGateCatalog, lintPlanSpec, type GateCatalog } from '@memorybox/orch-core';
import { OrchestratorRepository, openOrchestratorDb } from '@memorybox/orch-persistence';
import {
  buildExecutorSandboxCommand,
  buildOfflineFallbackContext,
  ContextCompilerClient,
  OrchestratorRunner,
  ProcessSupervisor,
  probeBwrapAvailability,
  resolveSandboxEmptyDir,
  runGit,
  type ContextCompilerPort,
  type MakerExecutor,
  type SupervisedProcessSpec,
} from '@memorybox/orch-runtime';
import { locked, persist, progress } from './checkpoint.js';
import type { Slot, Task } from './manifest.js';
import {
  assertReferenceAbsent,
  command,
  installOfflineDependencies,
  isolatedRepo,
  resolvePnpmCommand,
  version,
  type estimate,
  type PilotPolicy,
  type PnpmCommand,
} from './preflight.js';
import { markdown, report, type Observation } from './report.js';
import { verifierGateSandbox, type Fixture } from './verifiers.js';

type Estimate = Awaited<ReturnType<typeof estimate>>;

function catalogFor(task: Task, pnpmCmd: PnpmCommand): GateCatalog {
  return extendGateCatalog(
    Object.fromEntries(
      task.gates.map((g) => [
        g.id,
        {
          id: g.id,
          kind: 'command',
          description: g.argv.join(' '),
          defaultTimeoutMs: 180_000,
          buildCommand: () => ({
            executable: pnpmCmd.executable,
            argv: [...pnpmCmd.prefixArgs, ...g.argv],
          }),
        },
      ]),
    ),
  );
}
function gitRepo(output: string, task: Task): string {
  return path.join(output, 'repos', task.id);
}
function makePlan(slot: Slot, repoPath: string, workItemId: string, offline: boolean): PlanSpec {
  return {
    schema_version: 1,
    plan_id: slot.key,
    version: 1,
    work_item_id: workItemId,
    repo_path: repoPath,
    base_ref: 'HEAD',
    base_sha: slot.task.base,
    constraints: [],
    authorized_effects: [],
    tasks: [
      {
        id: slot.task.id,
        title: slot.task.id,
        objective: slot.task.objective,
        touches_paths: offline ? ['pilot-fixture.ts'] : [...slot.task.paths],
        forbidden_paths: [],
        depends_on: [],
        non_goals: [],
        acceptance: offline
          ? [{ cmd: 'file_exists', required: true, args: { path: 'pilot-fixture.ts' } }]
          : slot.task.gates.map((g) => ({
              cmd: g.id,
              required: true,
              description: `Run ${g.argv.join(' ')}`,
            })),
        authorized_effects: [],
        max_idle_minutes: 3,
        max_wall_minutes: 15,
        max_model_calls: 4,
        max_repair_attempts: 1,
      },
    ],
  };
}

interface Corpus {
  readonly revision: string;
  readonly richSocket: string;
  readonly continuitySocket: string;
  readonly workItems: Readonly<Record<string, string>>;
}

async function loadCorpus(file: string, output: string, tasks: readonly Task[]): Promise<Corpus> {
  const corpus = JSON.parse(await readFile(file, 'utf8')) as Corpus;
  if (
    typeof corpus.revision !== 'string' ||
    !corpus.revision ||
    !corpus.workItems ||
    !corpus.richSocket ||
    !corpus.continuitySocket ||
    corpus.richSocket === corpus.continuitySocket
  )
    throw new Error('Configure separate frozen rich and continuity context daemons');
  for (const endpoint of [corpus.richSocket, corpus.continuitySocket]) {
    if (!path.resolve(endpoint).startsWith(output + path.sep))
      throw new Error('Pilot daemon sockets must be inside the isolated output directory');
  }
  for (const task of tasks)
    if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(corpus.workItems[task.id] ?? ''))
      throw new Error(`Missing frozen WorkItem for ${task.id}`);
  return corpus;
}

class PilotGateSupervisor extends ProcessSupervisor {
  constructor(
    private readonly source: string,
    private readonly output: string,
    private readonly empty: string,
    private readonly taskId: string,
    private readonly fixtures: readonly Fixture[],
  ) {
    super();
  }
  override async run(spec: SupervisedProcessSpec) {
    const verifierSandbox = await verifierGateSandbox(
      this.output,
      this.taskId,
      spec.cwd,
      this.fixtures,
    );
    const wrapped = buildExecutorSandboxCommand({
      worktreeDir: spec.cwd,
      command: [spec.executable, ...spec.argv],
      emptyRoDir: this.empty,
      maskDirs: [this.source],
      hideDirs: [this.output],
      networkDisabled: true,
      readonlyFiles: verifierSandbox.readonlyFiles,
      allowlistedEnv: {
        CI: '1',
        COREPACK_ENABLE_NETWORK: '0',
        npm_config_offline: 'true',
        ...verifierSandbox.extraEnv,
      },
    });
    const result = await super.run({ ...spec, ...wrapped });
    // Keep historical verifier output in controller-only artifacts.
    return { ...result, stdout: '', stderr: '', stdoutRedacted: '', stderrRedacted: '' };
  }
}

async function outcomes(
  repository: OrchestratorRepository,
  runId: string,
  slot: Slot,
  wallMs: number,
  context: readonly { role: string; ms: number; response: PrepareContextResponse }[],
  exploration: Observation['exploration'],
  offline: boolean,
): Promise<Observation> {
  const run = repository.getTaskRun(runId)!;
  const rows = repository.listGateRuns(runId);
  const expected = 1 + (offline ? 1 : slot.task.gates.length);
  const attempts = repository.listAttempts(runId).filter((a) => a.role === 'maker');
  const passed = (attemptId: string | undefined) => {
    const checks = rows.filter((row) => row.attempt_id === attemptId);
    return checks.length === expected && checks.every((check) => check.status === 'passed');
  };
  const executions = repository
    .listExecutions(runId)
    .filter(
      (e) =>
        e.provider === 'claude-code' ||
        e.provider === 'codex' ||
        (offline && e.provider === 'fake-provider'),
    );
  const observedUsage =
    executions.length > 0 && executions.every((e) => e.input_tokens + e.output_tokens > 0);
  const verified = repository.listVerifiedOutcomes({ planId: slot.key })[0];
  const sumContext = (role: string) =>
    context.some((r) => r.role === role)
      ? context.filter((r) => r.role === role).reduce((s, r) => s + r.ms, 0)
      : null;
  return {
    key: slot.key,
    status: run.state === 'APPROVED' || run.state === 'FAILED_TERMINAL' ? 'complete' : 'pending',
    exploration,
    tokens: observedUsage
      ? executions.reduce((sum, e) => sum + e.input_tokens + e.output_tokens, 0)
      : null,
    costUsd:
      observedUsage && executions.every((e) => e.cost_usd > 0)
        ? executions.reduce((sum, e) => sum + e.cost_usd, 0)
        : null,
    firstPass: verified?.first_pass_provisional === 1,
    firstGate: passed(attempts[0]?.attempt_id),
    finalGate: passed(attempts.at(-1)?.attempt_id),
    compileMs: sumContext('maker'),
    checkerCompileMs: sumContext('checker'),
    wallMs,
    degradations: [...new Set(context.flatMap((r) => r.response.degradation_reasons))],
  };
}

async function executeSlot(input: {
  slot: Slot;
  output: string;
  source: string;
  repoPath: string;
  offline: boolean;
  workItemId: string;
  corpus?: Corpus;
  fixtures?: readonly Fixture[];
  policy: PilotPolicy;
  pnpmCmd: PnpmCommand;
  resume: boolean;
  confirmRetry: boolean;
}) {
  const { slot, output, source, offline, corpus, policy, pnpmCmd } = input;
  const home = path.join(output, 'runs', slot.key);
  const handle = openOrchestratorDb({ dbPath: path.join(home, 'state.sqlite') });
  try {
    const repository = new OrchestratorRepository(handle.db);
    const plan = makePlan(slot, input.repoPath, input.workItemId, offline);
    const catalog = catalogFor(slot.task, pnpmCmd);
    const lint = lintPlanSpec(plan, { catalog });
    if (!lint.valid || !lint.spec_hash)
      throw new Error(`Invalid pilot PlanSpec for ${slot.task.id}`);
    const run = repository.importPlan(plan, lint.spec_hash, lint.task_risks).runs[0]!;
    if (run.state === 'WAITING_QUOTA' && input.resume) {
      const cooling = repository
        .listProviderHealth()
        .some((p) => p.resume_at && Date.parse(p.resume_at) > Date.now());
      if (!cooling)
        repository.transitionTaskRun({
          runId: run.run_id,
          toState: 'RETRY_QUEUED',
          eventType: 'pilot.quota_resumed',
        });
    }
    if (
      input.resume &&
      !input.confirmRetry &&
      [
        'CLAIMED',
        'PREPARING',
        'EXECUTING',
        'GATE_RUNNING',
        'REVIEWING',
        'INTEGRATING',
        'RECOVERING',
        'BLOCKED_ON_DECISION',
      ].includes(run.state)
    ) {
      throw new Error(
        'Interrupted slot requires --confirm-retry to reconcile an invocation with uncertain usage',
      );
    }

    const context: { role: string; ms: number; response: PrepareContextResponse }[] = [];
    const rich = slot.condition === 'with_briefing';
    const token = process.env['P3C_CONTEXT_TOKEN'];
    if (!offline && (!corpus || !token))
      throw new Error('Live requires a read-only P3C_CONTEXT_TOKEN and frozen corpus');
    const baseline =
      corpus && token
        ? new ContextCompilerClient({ socketPath: corpus.continuitySocket, token })
        : undefined;
    const enriched =
      corpus && token
        ? new ContextCompilerClient({ socketPath: corpus.richSocket, token })
        : undefined;
    const contextClient: ContextCompilerPort = {
      compile: async (request, fallback) => {
        const role = request.execution.role;
        const client = role === 'maker' && rich ? enriched : baseline;
        const start = performance.now();
        const response = client
          ? await client.compile(
              {
                ...request,
                execution: {
                  ...request.execution,
                  model: role === 'checker' ? policy.codexModel : policy.claudeModel,
                },
              },
              fallback,
            )
          : {
              ...buildOfflineFallbackContext(fallback),
              degradation_reasons: [],
              briefing: `Offline ${role === 'maker' && rich ? 'rich' : 'continuity'} fixture`,
            };
        if (
          !offline &&
          (response.degradation_reasons.includes('MEMORY_UNAVAILABLE') ||
            (role === 'maker' &&
              rich &&
              response.degradation_reasons.some(
                (r) => r === 'INDEX_STALE' || r === 'DEADLINE_EXCEEDED' || r === 'PROJECTION_LAG',
              )))
        )
          throw new Error('Pilot context unavailable or stale');
        context.push({
          role,
          ms: offline ? (role === 'checker' ? 2 : rich ? 3 : 1) : performance.now() - start,
          response,
        });
        return response;
      },
    };
    const samples: Observation['exploration'][] = [];
    const claude = new ClaudeMakerAdapter({
      model: policy.claudeModel,
      maskDirs: [source],
      hideDirs: [output],
      allowedTools: ['Read', 'Glob', 'Grep', 'Edit', 'Write'],
      onExploration: (sample) => samples.push(sample ? { ...sample, tokens: null } : null),
    });
    const maker: MakerExecutor = offline
      ? new FakeAdapter({
          handler: () => {
            samples.push({ calls: rich ? 2 : 4, tokens: rich ? 20 : 40, estimatedTokens: null });
            return {
              edits: [{ path: 'pilot-fixture.ts', content: 'pilot fixture\n' }],
              inputTokens: rich ? 30 : 50,
              outputTokens: 20,
            };
          },
        })
      : {
          name: claude.name,
          provider: claude.provider,
          modelIdentity: claude.modelIdentity,
          billingMode: claude.billingMode,
          execute: async (ctx) => {
            const setup = await installOfflineDependencies(ctx.worktreePath, pnpmCmd);
            if (setup.code !== 0) throw new Error('Offline pilot dependency setup failed');
            return claude.execute(ctx);
          },
        };
    const checker = offline
      ? new FakeCheckerAdapter({
          provider: 'fake-checker',
          handler: () => ({
            result: {
              verdict: 'APPROVED',
              scope_compliant: true,
              summary: 'Offline fixture',
              evidence: [],
              concerns: [],
            },
          }),
        })
      : new CodexCheckerAdapter({
          model: policy.codexModel,
          maskDirs: [source],
          hideDirs: [output],
        });
    const emptyRoDir = resolveSandboxEmptyDir(output);
    const runner = new OrchestratorRunner({
      repo: repository,
      orchestratorHome: home,
      emptyRoDir,
      maker,
      checker,
      catalog,
      contextClient,
      repoId: `memorybox-p3c:${slot.task.id}`,
      processingPolicy: {
        allowed_providers: offline ? [maker.provider, checker.provider] : ['claude-code', 'codex'],
        local_only: offline,
        external_transmission_allowed: !offline,
      },
      gateSupervisor: offline
        ? undefined
        : new PilotGateSupervisor(source, output, emptyRoDir, slot.task.id, input.fixtures ?? []),
    });
    const started = performance.now();
    await runner.runAll({ planId: slot.key });
    const final = repository.getTaskRun(run.run_id)!;
    const makerCount = repository
      .listAttempts(run.run_id)
      .filter((attempt) => attempt.role === 'maker').length;
    const sample =
      samples.length > 0 && samples.length === makerCount && samples.every((s) => s !== null)
        ? {
            calls: samples.reduce((n, s) => n + s!.calls, 0),
            tokens: offline ? samples.reduce((n, s) => n + s!.tokens!, 0) : null,
            estimatedTokens: offline ? null : samples.reduce((n, s) => n + s!.estimatedTokens!, 0),
          }
        : null;
    return {
      waiting: final.state === 'WAITING_QUOTA',
      observation: await outcomes(
        repository,
        run.run_id,
        slot,
        offline ? (rich ? 10 : 20) : performance.now() - started,
        context,
        sample,
        offline,
      ),
    };
  } finally {
    handle.close();
  }
}

export async function runPilot(input: {
  source: string;
  output: string;
  slots: readonly Slot[];
  offline: boolean;
  resume: boolean;
  confirmRetry: boolean;
  policy: PilotPolicy;
  corpusPath?: string;
}) {
  const { source, output, slots, offline, policy } = input;
  return locked(output, async () => {
    const tasks = [...new Map(slots.map((slot) => [slot.task.id, slot.task])).values()];
    let corpus: Corpus | undefined;
    let estimateReceipt: Estimate | undefined;
    let pnpmCmd: PnpmCommand = { executable: 'pnpm', prefixArgs: [] };
    if (!offline) {
      const resolvedPnpm = await resolvePnpmCommand(output);
      if (!resolvedPnpm) throw new Error('Live requires pnpm or corepack pnpm on PATH');
      pnpmCmd = resolvedPnpm;
      estimateReceipt = JSON.parse(
        await readFile(path.join(output, 'estimate.json'), 'utf8'),
      ) as Estimate;
      if (
        estimateReceipt.mode !== 'estimate' ||
        estimateReceipt.isolated !== 20 ||
        estimateReceipt.calibrated !== 20 ||
        estimateReceipt.transmission !== 'configured' ||
        !policy.externalAllowed ||
        !probeBwrapAvailability().available ||
        estimateReceipt.providers[0]?.model !== policy.claudeModel ||
        estimateReceipt.providers[1]?.model !== policy.codexModel
      )
        throw new Error(
          'Live requires a successful estimate with the same providers and all 20 historical verifiers calibrated',
        );
      if (
        tasks.some(
          (task) =>
            !estimateReceipt?.tasks.some(
              (row) =>
                row.calibrated &&
                row.baseSha === task.base &&
                row.referenceSha === task.reference &&
                row.id === task.id &&
                row.fixtures?.length,
            ),
        )
      )
        throw new Error('Estimate does not match the frozen task revisions');
      const versions = await Promise.all([version('claude', output), version('codex', output)]);
      if (versions.some((v, index) => !v || estimateReceipt?.providers[index]?.version !== v))
        throw new Error('Provider version changed since estimate');
      if (!input.corpusPath) throw new Error('Provide a frozen --corpus file');
      corpus = await loadCorpus(input.corpusPath, output, tasks);
    }
    const harnessRevision = (await runGit(source, ['rev-parse', 'HEAD'])).stdout.trim();
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          source,
          slots,
          offline,
          policy,
          corpus,
          estimateReceipt,
          harnessRevision,
        }),
      )
      .digest('hex');
    const checkpoint = path.join(
      output,
      offline ? 'offline-checkpoint.json' : 'live-checkpoint.json',
    );
    const state = await progress(checkpoint, fingerprint, input.resume);
    for (const slot of slots) {
      if (state.observations.some((row) => row.key === slot.key && row.status === 'complete'))
        continue;
      const repoPath = gitRepo(output, slot.task);
      await mkdir(path.dirname(repoPath), { recursive: true, mode: 0o700 });
      let present = true;
      try {
        await access(path.join(repoPath, '.git'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        present = false;
      }
      if (!present) await isolatedRepo(source, repoPath, slot.task.base, slot.task.reference);
      else {
        const head = await command('git', ['rev-parse', 'HEAD'], repoPath);
        if (head.code !== 0 || head.stdout.trim() !== slot.task.base)
          throw new Error('Existing pilot repository does not match the frozen base');
        await assertReferenceAbsent(repoPath, slot.task.reference);
      }
      state.active = { key: slot.key, state: 'RUNNING' };
      await persist(checkpoint, state);
      const { observation, waiting } = await executeSlot({
        ...input,
        slot,
        repoPath,
        workItemId: corpus?.workItems[slot.task.id] ?? '01ARZ3NDEKTSV4RRFFQ69G5FAV',
        corpus,
        pnpmCmd,
        fixtures: estimateReceipt?.tasks.find((t) => t.id === slot.task.id)?.fixtures,
      });
      state.observations = state.observations.filter((row) => row.key !== slot.key);
      state.observations.push(observation);
      state.active = waiting
        ? { key: slot.key, state: 'WAITING_QUOTA' }
        : observation.status === 'pending'
          ? { key: slot.key, state: 'RUNNING' }
          : undefined;
      await persist(checkpoint, state);
      if (observation.status === 'pending') break;
      if (!offline && state.observations.length === 4) {
        state.active = { key: slot.key, state: 'CALIBRATION' };
        await persist(checkpoint, state);
        break;
      }
    }
    const result = report(slots, state.observations, offline ? 'offline' : 'live', true);
    await persist(path.join(output, offline ? 'offline-report.json' : 'live-report.json'), result);
    await writeFile(
      path.join(output, offline ? 'offline-report.md' : 'live-report.md'),
      markdown(result),
      { mode: 0o600 },
    );
    return result;
  });
}

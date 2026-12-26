import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { PlanSpecSchema, type PlanSpec } from '@memorybox/contracts';
import { AgyCheckerAdapter, CodexCheckerAdapter } from '@memorybox/orch-adapters';
import { generateUlid, type WorktreeFileChange } from '@memorybox/orch-core';
import {
  ContextCompilerClient,
  ProcessSupervisor,
  prepareSkillGuidance,
  resolveMemoryBoxContextConfig,
  resolveSandboxEmptyDir,
  runGit,
  type CheckerExecutor,
  type GateCheckOutcome,
} from '@memorybox/orch-runtime';
import { redactText } from '@memorybox/redaction';
import type { OrchCliIO } from './cli.js';

interface ReplayRun {
  readonly run_id: string;
  readonly base_commit: string;
  readonly context_snapshot: unknown;
  readonly policy_version: string;
  readonly skill_version: string;
  readonly acceptance: readonly { readonly id: string; readonly evidence: string }[];
  readonly repo_path?: string;
  readonly task_id?: string;
  readonly plan?: unknown;
  readonly diff?: string;
  readonly changes?: readonly WorktreeFileChange[];
  readonly gate_runs?: readonly GateCheckOutcome[];
  readonly replay_digest?: string;
  readonly checker_results?: readonly unknown[];
  readonly [key: string]: unknown;
}
interface ReplayFile {
  readonly format: 'memorybox-replay-v1';
  readonly source_digest: string;
  readonly runs: readonly ReplayRun[];
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Replay artifact must be an object');
  return value as Record<string, unknown>;
}
function changesFromGit(raw: string): WorktreeFileChange[] {
  const fields = raw.split('\0');
  const changes: WorktreeFileChange[] = [];
  for (let index = 0; index < fields.length && fields[index];) {
    const status = fields[index++]!;
    if (status.startsWith('R')) {
      const oldPath = fields[index++];
      const newPath = fields[index++];
      if (oldPath && newPath) changes.push({ status: 'renamed', oldPath, path: newPath });
      continue;
    }
    const file = fields[index++];
    if (!file) continue;
    changes.push({
      path: file,
      status: status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'modified',
    });
  }
  return changes;
}
function snapshot(value: unknown): { readonly snapshotId?: string; readonly briefing: string } {
  if (typeof value === 'string') return { briefing: redactText(value).redacted };
  if (typeof value === 'object' && value !== null) {
    const row = value as Record<string, unknown>;
    return {
      snapshotId: typeof row['snapshot_id'] === 'string' ? row['snapshot_id'] : undefined,
      briefing: redactText(typeof row['briefing'] === 'string' ? row['briefing'] : '').redacted,
    };
  }
  return { briefing: '' };
}

async function reviewOne(input: {
  readonly run: ReplayRun;
  readonly checker: CheckerExecutor;
  readonly skillClient?: ContextCompilerClient;
}) {
  if (
    !input.run.repo_path ||
    !input.run.task_id ||
    !input.run.plan ||
    input.run.diff === undefined
  ) {
    throw new Error(`Run ${input.run.run_id} is missing repo_path, task_id, plan, or frozen diff`);
  }
  const plan = PlanSpecSchema.parse(input.run.plan) as PlanSpec;
  if (plan.base_sha !== input.run.base_commit)
    throw new Error(`Run ${input.run.run_id} plan base does not match frozen base_commit`);
  const task = plan.tasks.find((candidate) => candidate.id === input.run.task_id);
  if (!task) throw new Error(`Task ${input.run.task_id} is not in the frozen PlanSpec`);
  const repoPath = await fs.realpath(input.run.repo_path);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-eval-replay-'));
  const worktree = path.join(root, 'worktree');
  const artifactDir = path.join(root, 'artifacts');
  const patch = path.join(root, 'candidate.patch');
  let worktreeAdded = false;
  try {
    await fs.mkdir(artifactDir, { mode: 0o700 });
    await runGit(repoPath, [
      '-c',
      'core.hooksPath=/dev/null',
      'worktree',
      'add',
      '--detach',
      worktree,
      input.run.base_commit,
    ]);
    worktreeAdded = true;
    const safeDiff = redactText(input.run.diff).redacted;
    if (safeDiff !== input.run.diff)
      throw new Error('Frozen diff contains sensitive data and cannot be replayed verbatim.');
    await fs.writeFile(patch, safeDiff, { mode: 0o600 });
    await runGit(worktree, ['apply', '--check', '--index', patch]);
    await runGit(worktree, ['apply', '--index', patch]);
    const diff = redactText(
      (await runGit(worktree, ['diff', '--cached', '--binary', input.run.base_commit])).stdout,
    ).redacted;
    const changes = changesFromGit(
      (
        await runGit(worktree, [
          'diff',
          '--cached',
          '--name-status',
          '-z',
          '--find-renames',
          input.run.base_commit,
        ])
      ).stdout,
    );
    const context = snapshot(input.run.context_snapshot);
    const acceptance = input.run.acceptance.map(({ id, evidence }) => `- [${id}] ${evidence}`);
    const briefing =
      acceptance.length === 0
        ? context.briefing
        : redactText([context.briefing, 'Frozen acceptance criteria', ...acceptance].join('\n'))
            .redacted;
    const frozenPlan = { ...plan, repo_path: repoPath };
    const skills =
      input.skillClient === undefined
        ? undefined
        : await prepareSkillGuidance({
            plan: frozenPlan,
            adapter: input.checker.modelIdentity.adapter,
            contextClient: input.skillClient,
            directory: path.join(root, 'skill-guidance'),
          });
    if (input.skillClient !== undefined && skills === undefined) {
      throw new Error('Replay requires an eligible Skill Pack pinned in the frozen base commit');
    }
    const result = await input.checker.review({
      plan: frozenPlan,
      skillGuidanceDir: skills?.directory,
      validationGuidance: skills?.validationGuidance,
      task,
      runId: input.run.run_id,
      attemptId: `replay_${generateUlid()}`,
      worktreePath: worktree,
      artifactDir,
      emptyRoDir: resolveSandboxEmptyDir(root),
      baseSha: input.run.base_commit,
      compiledBriefing: briefing,
      snapshotId: context.snapshotId,
      changes,
      diffRedacted: diff,
      gateRuns: input.run.gate_runs ?? [],
      wallTimeoutMs: 180_000,
      idleTimeoutMs: 180_000,
      supervisor: new ProcessSupervisor(),
      onSpawned: () => undefined,
    });
    return {
      provider: input.checker.modelIdentity.model_provider,
      model_id: input.checker.modelIdentity.model_id,
      quota_pool_id: input.checker.modelIdentity.quota_pool_id,
      cost_usd: result.costUsd,
      identity_verified: input.checker.modelIdentity.identity_verified,
      outcome: result.outcome,
      verdict: result.result?.verdict ?? null,
      result: result.result
        ? (JSON.parse(redactText(JSON.stringify(result.result)).redacted) as unknown)
        : null,
      summary: redactText(result.summary).redacted,
      duration_ms: result.durationMs,
      skill_pack_digests: skills?.digests ?? [],
      input_tokens: result.inputTokens,
      output_tokens: result.outputTokens,
    };
  } finally {
    if (worktreeAdded)
      await runGit(repoPath, [
        '-c',
        'core.hooksPath=/dev/null',
        'worktree',
        'remove',
        '--force',
        worktree,
      ]);
    await fs.rm(root, { recursive: true, force: true });
  }
}

export async function runOrchEvalCommand(
  args: readonly string[],
  io: OrchCliIO,
  createChecker: (name: 'codex' | 'agy') => CheckerExecutor = (name) =>
    name === 'codex'
      ? new CodexCheckerAdapter({ model: process.env['ORCH_COUNCIL_CODEX_MODEL'] })
      : new AgyCheckerAdapter({ credentialHome: process.env['ORCH_COUNCIL_AGY_CREDENTIAL_HOME'] }),
): Promise<number> {
  if (args[0] !== 'replay') return 2;
  try {
    const { values } = parseArgs({
      args: [...args.slice(1)],
      options: {
        input: { type: 'string' },
        corpus: { type: 'string' },
        repo: { type: 'string' },
        'base-commit': { type: 'string' },
        output: { type: 'string' },
        checker: { type: 'string' },
        'with-skills': { type: 'boolean' },
      },
      strict: true,
    });
    if (
      Boolean(values.input) === Boolean(values.corpus) ||
      !values.output ||
      (values.corpus && !values.repo)
    )
      throw new Error(
        'Usage: orch eval replay (--input <artifact.json> | --corpus <defects.json> --repo <repository> [--base-commit <sha>]) --output <candidate.json> [--checker auto|codex|agy]',
      );
    const inputPath = path.resolve(values.input ?? values.corpus!);
    if (inputPath === path.resolve(values.output))
      throw new Error('Replay input and output must be different files.');
    let input: ReplayFile;
    if (values.corpus) {
      const corpus = object(JSON.parse(await fs.readFile(values.corpus, 'utf8')));
      const cases = corpus['cases'];
      if (!Array.isArray(cases)) throw new Error('Checker corpus must contain cases');
      const repoPath = await fs.realpath(values.repo!);
      const baseCommit =
        values['base-commit'] ?? (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
      if (!/^[0-9a-f]{40,64}$/i.test(baseCommit))
        throw new Error('Corpus replay base commit must be a full Git object id');
      const runs: ReplayRun[] = cases.map((rawCase, index) => {
        const defect = object(rawCase);
        if (
          typeof defect['id'] !== 'string' ||
          typeof defect['diff'] !== 'string' ||
          !['defect', 'clean'].includes(String(defect['kind']))
        )
          throw new Error(`Invalid checker corpus case at index ${index}`);
        const taskId = 'checker-corpus';
        const criteria =
          typeof defect['acceptance'] === 'string'
            ? defect['acceptance']
            : 'Check the patch against the frozen requirements and report reproducible defects.';

        const plan: PlanSpec = {
          schema_version: 1,
          plan_id: 'replay-corpus',
          version: 1,
          repo_path: repoPath,
          base_ref: baseCommit,
          base_sha: baseCommit,
          constraints: [],
          authorized_effects: [],
          tasks: [
            {
              id: taskId,
              title: 'Review fixture patch',
              objective: 'Review this frozen checker corpus patch.',
              non_goals: [],
              depends_on: [],
              touches_paths: ['**'],
              forbidden_paths: [],
              acceptance: [
                { id: 'AC-01', cmd: 'review.corpus', description: criteria, required: true },
              ],
              authorized_effects: [],
              max_repair_attempts: 0,
              max_wall_minutes: 1,
              max_idle_minutes: 1,
              max_model_calls: 1,
            },
          ],
        };
        return {
          run_id: `corpus-${index + 1}`,
          base_commit: baseCommit,
          context_snapshot: {
            snapshot_id: `corpus-${index + 1}`,
            briefing: 'Versioned Checker defect corpus; assess only the supplied patch.',
          },
          policy_version: 'corpus-v1',
          skill_version: 'corpus-v1',
          acceptance: [{ id: 'AC-01', evidence: criteria }],
          repo_path: repoPath,
          task_id: taskId,
          plan,
          diff: defect['diff'],
          kind: defect['kind'] as 'defect' | 'clean',
          expected_defects: Array.isArray(defect['expected_findings'])
            ? defect['expected_findings']
            : [],
          tokens: 0,
        };
      });
      input = {
        format: 'memorybox-replay-v1',
        source_digest: createHash('sha256').update(JSON.stringify(corpus)).digest('hex'),
        runs,
      };
    } else
      input = object(JSON.parse(await fs.readFile(values.input!, 'utf8'))) as unknown as ReplayFile;
    if (input.format !== 'memorybox-replay-v1' || !Array.isArray(input.runs))
      throw new Error('Unsupported Replay artifact');
    const checkerName = values.checker ?? 'auto';
    if (checkerName !== 'auto' && checkerName !== 'codex' && checkerName !== 'agy')
      throw new Error('Checker must be auto, codex, or agy');
    const contextConfig = resolveMemoryBoxContextConfig(process.env);
    const contextToken = values['with-skills'] ? contextConfig.token : undefined;
    if (values['with-skills'] && !contextToken) {
      throw new Error('Replay with Skill Packs requires ORCH_CONTEXT_TOKEN or MEMORYBOX_TOKEN');
    }
    const skillClient = contextToken
      ? new ContextCompilerClient({
          token: contextToken,
          socketPath: contextConfig.socketPath,
        })
      : undefined;
    const checkerNames: readonly ('codex' | 'agy')[] =
      checkerName === 'auto' ? ['codex', 'agy'] : [checkerName];
    const checkers = checkerNames.map(createChecker);
    const runs: ReplayRun[] = [];
    let completed = 0;
    for (const run of input.runs) {
      const checkerResults: unknown[] = [];
      let tokens = 0;
      for (const checker of checkers) {
        try {
          const result = await reviewOne({ run, checker, skillClient });
          checkerResults.push(result);
          tokens += result.input_tokens + result.output_tokens;
          if (result.verdict && result.verdict !== 'UNAVAILABLE') {
            completed++;
            break;
          }
        } catch (error) {
          checkerResults.push({
            provider: checker.modelIdentity.model_provider,
            outcome: 'UNAVAILABLE',
            summary: redactText(error instanceof Error ? error.message : String(error)).redacted,
          });
        }
      }
      runs.push({ ...run, tokens, checker_results: checkerResults });
    }
    await fs.writeFile(values.output, `${JSON.stringify({ ...input, runs }, null, 2)}\n`, {
      mode: 0o600,
    });
    io.stdout(
      JSON.stringify({ status: 'replayed', runs: runs.length, checker: checkerName, completed }) +
        '\n',
    );
    return completed === runs.length && completed > 0 ? 0 : 1;
  } catch (error) {
    io.stderr(
      `[orch eval] ${redactText(error instanceof Error ? error.message : String(error)).redacted}\n`,
    );
    return 1;
  }
}

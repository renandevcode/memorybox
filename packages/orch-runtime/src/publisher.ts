import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { AcceptanceCheck, CheckerVerdict, PlanSpec } from '@memorybox/contracts';
import {
  buildPlanBranchName,
  buildPlanBranchRef,
  detectZeroTestsExecuted,
  extractHandoffMemoryCandidates,
  generateUlid,
  normalizeRepoRelativePath,
  renderCardsBoardMarkdown,
  validateExogenousChecker,
  type GateCatalog,
  type WorktreeFileChange,
} from '@memorybox/orch-core';
import type {
  OrchestratorRepository,
  PlanCardRecord,
  PlanPublicationRecord,
} from '@memorybox/orch-persistence';
import { redactText } from '@memorybox/redaction';
import {
  collectCommitRangeDiff,
  ensureDisposableWorktree,
  hasGitRemote,
  pushOrchBranch,
  removeDisposableWorktree,
  resolveRefSha,
  resolveWorktreesRoot,
} from './git-worktree.js';
import { resolveGateCatalogAtCommit } from './repo-stack.js';
import { resolveSandboxEmptyDir } from './sandbox.js';
import type { CheckerExecutor } from './runner.js';
import type { ProcessSupervisor } from './supervisor.js';
import { ensureWorkspaceDependenciesBuilt } from './worktree-deps.js';

const execFileAsync = promisify(execFile);

export interface PullRequestInfo {
  readonly number: number;
  readonly url: string;
  readonly headBranch: string;
  readonly baseBranch: string;
}

/**
 * Daemon-only PR publication port.
 * By design, this interface has NO merge operation — the Orchestrator NEVER merges PRs.
 */
export interface PullRequestProvider {
  findOpenPullRequest(input: {
    readonly repoPath: string;
    readonly headBranch: string;
    readonly baseBranch: string;
  }): Promise<PullRequestInfo | null>;
  createPullRequest(input: {
    readonly repoPath: string;
    readonly headBranch: string;
    readonly baseBranch: string;
    readonly title: string;
    readonly body: string;
  }): Promise<PullRequestInfo>;
}

/**
 * Production PR provider backed by GitHub CLI (`gh`), strictly limited to listing open PRs
 * for idempotent reconciliation and creating 1 PR per completed branch group (never merging).
 */
export class GhCliPullRequestProvider implements PullRequestProvider {
  private readonly ghBinary: string;

  constructor(options?: { readonly ghBinary?: string }) {
    this.ghBinary = options?.ghBinary ?? 'gh';
  }

  async findOpenPullRequest(input: {
    readonly repoPath: string;
    readonly headBranch: string;
    readonly baseBranch: string;
  }): Promise<PullRequestInfo | null> {
    const res = await execFileAsync(
      this.ghBinary,
      [
        'pr',
        'list',
        '--head',
        input.headBranch,
        '--base',
        input.baseBranch,
        '--state',
        'open',
        '--json',
        'number,url,headRefName,baseRefName',
      ],
      { cwd: input.repoPath, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
    );
    const parsed = JSON.parse(res.stdout || '[]') as Array<{
      readonly number?: unknown;
      readonly url?: unknown;
      readonly headRefName?: unknown;
      readonly baseRefName?: unknown;
    }>;
    const match = parsed.find(
      (item) =>
        typeof item.number === 'number' &&
        typeof item.url === 'string' &&
        item.headRefName === input.headBranch &&
        item.baseRefName === input.baseBranch,
    );
    if (!match) return null;
    return {
      number: match.number as number,
      url: match.url as string,
      headBranch: input.headBranch,
      baseBranch: input.baseBranch,
    };
  }

  async createPullRequest(input: {
    readonly repoPath: string;
    readonly headBranch: string;
    readonly baseBranch: string;
    readonly title: string;
    readonly body: string;
  }): Promise<PullRequestInfo> {
    const res = await execFileAsync(
      this.ghBinary,
      [
        'pr',
        'create',
        '--head',
        input.headBranch,
        '--base',
        input.baseBranch,
        '--title',
        redactText(input.title).redacted,
        '--body',
        redactText(input.body).redacted,
      ],
      { cwd: input.repoPath, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
    );
    const urlLine = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /^https?:\/\//i.test(line));
    const existing = await this.findOpenPullRequest({
      repoPath: input.repoPath,
      headBranch: input.headBranch,
      baseBranch: input.baseBranch,
    });
    if (existing !== null) return existing;
    const numberMatch = urlLine ? /\/pull\/(\d+)/.exec(urlLine) : null;
    return {
      number: numberMatch?.[1] ? Number(numberMatch[1]) : 0,
      url: urlLine ?? '',
      headBranch: input.headBranch,
      baseBranch: input.baseBranch,
    };
  }
}

export interface ConsolidatedReviewInput {
  readonly plan: PlanSpec;
  readonly branchName: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly worktreePath: string;
  readonly cards: readonly PlanCardRecord[];
  readonly changes: readonly WorktreeFileChange[];
  readonly diffRedacted: string;
  readonly diffAuthors: readonly (string | null)[];
}

export interface ConsolidatedReviewOutcome {
  readonly passed: boolean;
  readonly summaryRedacted: string;
  readonly failedGates?: readonly string[];
  readonly checkerVerdict?: CheckerVerdict;
}

export type ConsolidatedReviewHook = (
  input: ConsolidatedReviewInput,
) => Promise<ConsolidatedReviewOutcome> | ConsolidatedReviewOutcome;

export interface PlanPublicationOptions {
  readonly enabled?: boolean;
  readonly remoteName?: string;
  readonly prProvider?: PullRequestProvider;
  readonly gitPusher?: (input: {
    readonly repoPath: string;
    readonly branchName: string;
    readonly remoteName: string;
  }) => Promise<void>;
  readonly onConsolidatedReview?: ConsolidatedReviewHook;
  readonly consolidatedChecker?: CheckerExecutor;
}

export interface BranchPublicationResult {
  readonly planId: string;
  readonly branchName: string;
  readonly status:
    | 'INCOMPLETE'
    | 'ALREADY_PUBLISHED'
    | 'CONSOLIDATED_REVIEW_FAILED'
    | 'PUBLISHED_LOCAL_ONLY'
    | 'PUSHED_NO_PR_PROVIDER'
    | 'PR_CREATED'
    | 'PR_RECONCILED'
    | 'PUBLISH_FAILED';
  readonly headSha: string | null;
  readonly publication: PlanPublicationRecord | null;
  readonly handoffProposalsEmitted: number;
  readonly summary: string;
}

/**
 * Generates and writes the read-only Markdown card board projection (`0o444`) inside
 * `orchestratorHome/boards/` (never inside the repository checkout or committed per card).
 */
export async function writeCardsBoardProjection(input: {
  readonly orchestratorHome: string;
  readonly repo: OrchestratorRepository;
  readonly planId: string;
}): Promise<string | null> {
  const plan = input.repo.getPlan(input.planId);
  if (plan === null) return null;
  const cards = input.repo.listPlanCards(input.planId);
  if (cards.length === 0) return null;

  const runs = input.repo.listTaskRuns(input.planId);
  const publications = input.repo.listPlanPublications(input.planId);
  const runByTaskId = new Map(runs.map((r) => [r.task_id, r]));

  const markdown = renderCardsBoardMarkdown({
    planId: plan.plan_id,
    planStatus: plan.status,
    branchName: publications[0]?.branch_name ?? cards[0]?.branch_name ?? null,
    prUrl: publications.find((p) => p.pr_url !== null)?.pr_url ?? null,
    cards: cards.map((card) => ({
      card_number: card.card_number,
      task_id: card.task_id,
      title: card.title,
      status: card.status,
      depends_on: JSON.parse(card.depends_on_json) as string[],
      commit_sha: card.commit_sha,
      branch_name: card.branch_name,
      blocked_reason: runByTaskId.get(card.task_id)?.blocked_reason ?? null,
    })),
  });

  const boardsDir = path.join(input.orchestratorHome, 'boards');
  await fs.mkdir(boardsDir, { recursive: true, mode: 0o700 });
  const safePlan = plan.plan_id.replace(/[^A-Za-z0-9._-]/g, '_');
  const targetPath = path.join(boardsDir, `${safePlan}.md`);
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;

  try {
    await fs.chmod(targetPath, 0o600);
  } catch {
    // File may not exist yet
  }
  await fs.writeFile(tmpPath, markdown, { encoding: 'utf8', mode: 0o444 });
  await fs.rename(tmpPath, targetPath);
  await fs.chmod(targetPath, 0o444);
  return targetPath;
}

async function runConsolidatedDeterministicGates(input: {
  readonly plan: PlanSpec;
  readonly cards: readonly PlanCardRecord[];
  readonly worktreePath: string;
  readonly artifactDir: string;
  readonly supervisor: ProcessSupervisor;
  readonly catalog?: GateCatalog;
}): Promise<ConsolidatedReviewOutcome> {
  const effectiveCatalog =
    input.catalog ??
    resolveGateCatalogAtCommit(input.plan.repo_path, input.plan.base_sha, {
      mode: 'runtime',
    }).catalog;

  const uniqueChecks: AcceptanceCheck[] = [];
  const seenKeys = new Set<string>();
  for (const card of input.cards) {
    const checks = JSON.parse(card.done_when_json) as AcceptanceCheck[];
    for (const check of checks) {
      if (check.required === false) continue;
      const key = JSON.stringify([check.cmd, check.args ?? {}]);
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        uniqueChecks.push(check);
      }
    }
  }

  const failedGates: string[] = [];
  const feedbackLines: string[] = [];

  const buildSafeGateEnv = (): Record<string, string> => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (
        /TELEGRAM/i.test(k) ||
        k === 'ORCH_EVENTS_TOKEN' ||
        k === 'ORCH_CONTEXT_TOKEN' ||
        k === 'ORCH_REVIEW_TOKEN' ||
        k === 'MEMORYBOX_TOKEN' ||
        k === 'MEMORYBOX_WRITE_TOKEN' ||
        k === 'MEMORYBOX_ADMIN_TOKEN'
      ) {
        continue;
      }
      env[k] = v;
    }
    env['CI'] = '1';
    env['MEMORYBOX_ROLE'] = 'executor';
    env['PYTHONDONTWRITEBYTECODE'] = '1';
    env['GOCACHE'] = '/tmp/go-build-cache';
    return env;
  };

  const plannedCommandChecks = uniqueChecks
    .filter((check) => effectiveCatalog[check.cmd]?.kind === 'command')
    .map((check) => ({ gateId: check.cmd, args: check.args }));

  if (plannedCommandChecks.length > 0) {
    const wsBuild = await ensureWorkspaceDependenciesBuilt({
      worktreePath: input.worktreePath,
      commandChecks: plannedCommandChecks,
      supervisor: input.supervisor,
      env: buildSafeGateEnv(),
    });
    if (wsBuild.ran && !wsBuild.passed) {
      return {
        passed: false,
        failedGates: ['workspace_build'],
        summaryRedacted: redactText(
          `Consolidated final gates failed (workspace_build, exit=${String(wsBuild.exitCode)}): ${wsBuild.outputRedacted}`,
        ).redacted.slice(0, 1200),
      };
    }
  }

  for (const check of uniqueChecks) {
    const def = effectiveCatalog[check.cmd];
    if (def === undefined) {
      continue;
    }
    if (def.kind === 'builtin') {
      const rawPath = check.args?.['path'];
      const rel = typeof rawPath === 'string' ? normalizeRepoRelativePath(rawPath) : null;
      if (rel === null) {
        failedGates.push(check.cmd);
        feedbackLines.push(`[${check.cmd}] invalid path argument`);
        continue;
      }
      const absPath = path.join(input.worktreePath, rel);
      try {
        const content = await fs.readFile(absPath, 'utf8');
        if (check.cmd === 'grep') {
          const pattern = String(check.args?.['pattern'] ?? '');
          if (!new RegExp(pattern, 'm').test(content)) {
            failedGates.push(`${check.cmd}:${rel}`);
            feedbackLines.push(`[${check.cmd}] pattern not found in ${rel}`);
          }
        } else if (check.cmd === 'json_valid') {
          JSON.parse(content);
        }
      } catch (err) {
        failedGates.push(`${check.cmd}:${rel}`);
        feedbackLines.push(
          `[${check.cmd}] ${redactText(err instanceof Error ? err.message : String(err)).redacted}`,
        );
      }
      continue;
    }

    const cmd = def.buildCommand(check.args);
    const safeGateEnv = buildSafeGateEnv();

    const res = await input.supervisor.run({
      executable: cmd.executable,
      argv: [...cmd.argv],
      cwd: input.worktreePath,
      env: safeGateEnv,
      wallTimeoutMs: def.defaultTimeoutMs,
      idleTimeoutMs: def.defaultTimeoutMs,
      artifactDir: path.join(input.artifactDir, check.cmd),
    });
    const combinedOutput = [res.stdoutRedacted, res.stderrRedacted]
      .filter((s) => s.trim().length > 0)
      .join('\n');
    const zeroTestsReason =
      res.exitReason === 'EXITED' && res.exitCode === 0
        ? detectZeroTestsExecuted(check.cmd, cmd.executable, cmd.argv, combinedOutput)
        : null;
    if (res.exitReason !== 'EXITED' || res.exitCode !== 0 || zeroTestsReason !== null) {
      failedGates.push(check.cmd);
      const excerpt = [combinedOutput, zeroTestsReason ?? '']
        .filter((s) => s.trim().length > 0)
        .join('\n')
        .slice(0, 600);
      feedbackLines.push(
        `[${check.cmd}] failed (${res.exitReason}, exit=${String(zeroTestsReason !== null ? 5 : res.exitCode)}): ${excerpt}`,
      );
    }
  }

  if (failedGates.length > 0) {
    return {
      passed: false,
      failedGates,
      summaryRedacted: redactText(
        `Consolidated final gates failed (${failedGates.join(', ')}): ${feedbackLines.join(' | ')}`,
      ).redacted.slice(0, 1200),
    };
  }

  return {
    passed: true,
    summaryRedacted: `Consolidated final gates passed (${uniqueChecks.length} check(s) verified on combined tree).`,
  };
}

function buildPullRequestTitleAndBody(input: {
  readonly plan: PlanSpec;
  readonly branchName: string;
  readonly cards: readonly PlanCardRecord[];
  readonly consolidatedSummary: string;
}): { readonly title: string; readonly body: string } {
  const sorted = [...input.cards].sort((a, b) => a.card_number - b.card_number);
  const firstTitle = sorted[0]?.title ?? input.plan.plan_id;
  const title = redactText(
    sorted.length === 1
      ? `orch: ${firstTitle}`
      : `orch(${input.plan.plan_id}): ${sorted.length} cards — ${firstTitle}`,
  )
    .redacted.replace(/\s+/g, ' ')
    .slice(0, 110);

  const cardLines = sorted.map((card) => {
    const sha = card.commit_sha ? ` (\`${card.commit_sha.slice(0, 8)}\`)` : '';
    return `- [x] **#${card.card_number}** ${redactText(card.title).redacted}${sha}`;
  });

  const body = redactText(
    [
      `## Resumo do Plano \`${input.plan.plan_id}\``,
      '',
      `- Branch: \`${input.branchName}\``,
      `- Cards concluídos: ${sorted.length}/${sorted.length}`,
      `- Revisão consolidada: ${input.consolidatedSummary}`,
      '',
      '## Cards incluídos',
      ...cardLines,
      '',
      '_Publicado automaticamente pelo daemon do Orquestrador (sem auto-merge)._',
    ].join('\n'),
  ).redacted;

  return { title, body };
}

/**
 * Runs consolidated final review, emits up to 3 handoff memory candidates to quarantine,
 * pushes `orch/*` (never `--force`, with `core.hooksPath=/dev/null`), and creates/reconciles
 * 1 PR per completed branch group (idempotent on reboot; NEVER merges).
 */
export async function publishCompletedPlanBranches(input: {
  readonly planId: string;
  readonly repo: OrchestratorRepository;
  readonly orchestratorHome: string;
  readonly supervisor: ProcessSupervisor;
  readonly catalog?: GateCatalog;
  readonly sourceId?: string;
  readonly options?: PlanPublicationOptions;
}): Promise<readonly BranchPublicationResult[]> {
  const {
    planId,
    repo,
    orchestratorHome,
    supervisor,
    catalog,
    sourceId = 'orchestrator',
    options,
  } = input;
  const plan = repo.getPlanSpec(planId);
  const cards = repo.listPlanCards(planId);
  if (cards.length === 0) return [];

  // Group cards by their assigned branch (`orch/<plan_id>` by default, or independent groups).
  const byBranch = new Map<string, PlanCardRecord[]>();
  for (const card of cards) {
    const branch = card.branch_name ?? buildPlanBranchName(planId);
    const bucket = byBranch.get(branch) ?? [];
    bucket.push(card);
    byBranch.set(branch, bucket);
  }

  const results: BranchPublicationResult[] = [];
  const remoteName = options?.remoteName ?? 'origin';

  for (const [branchName, groupCards] of byBranch.entries()) {
    const sortedCards = [...groupCards].sort((a, b) => a.card_number - b.card_number);
    const allDone = sortedCards.every((c) => c.status === 'done' && c.commit_sha !== null);
    if (!allDone) {
      results.push({
        planId,
        branchName,
        status: 'INCOMPLETE',
        headSha: null,
        publication: repo.getPlanPublication(planId, branchName),
        handoffProposalsEmitted: 0,
        summary: `Branch ${branchName} still has incomplete cards; keeping commits local.`,
      });
      continue;
    }

    const branchRef = buildPlanBranchRef(branchName);
    const headSha = await resolveRefSha(plan.repo_path, branchRef);
    if (headSha === null) {
      results.push({
        planId,
        branchName,
        status: 'INCOMPLETE',
        headSha: null,
        publication: repo.getPlanPublication(planId, branchName),
        handoffProposalsEmitted: 0,
        summary: `Local branch ref ${branchRef} not found yet.`,
      });
      continue;
    }

    const existingPub = repo.getPlanPublication(planId, branchName);
    if (
      existingPub !== null &&
      existingPub.head_sha === headSha &&
      existingPub.consolidated_review_status === 'PASSED' &&
      (existingPub.pr_status === 'CREATED' || existingPub.pr_status === 'RECONCILED')
    ) {
      results.push({
        planId,
        branchName,
        status: 'ALREADY_PUBLISHED',
        headSha,
        publication: existingPub,
        handoffProposalsEmitted: 0,
        summary: `Branch ${branchName} already published (${existingPub.pr_url ?? 'PR recorded'}).`,
      });
      continue;
    }

    // 1. Record durable publication intent BEFORE any side effect (push / PR)
    let pub = repo.upsertPlanPublicationIntent({
      planId,
      branchName,
      baseRef: plan.base_ref,
      baseSha: plan.base_sha,
      cardNumbers: sortedCards.map((c) => c.card_number),
    });

    // 2. Consolidated final review over combined diff (baseSha..headSha)
    if (pub.consolidated_review_status !== 'PASSED' || pub.head_sha !== headSha) {
      const needsFullConsolidatedWorktree =
        sortedCards.length > 1 ||
        options?.onConsolidatedReview !== undefined ||
        options?.consolidatedChecker !== undefined;

      let reviewOutcome: ConsolidatedReviewOutcome;
      if (!needsFullConsolidatedWorktree) {
        reviewOutcome = {
          passed: true,
          summaryRedacted:
            'Single-card branch already verified by deterministic gates on final commit.',
        };
      } else {
        const reviewWorktree = path.join(
          resolveWorktreesRoot(orchestratorHome),
          `consolidated-${planId.replace(/[^A-Za-z0-9._-]/g, '_')}-${generateUlid().slice(-8)}`,
        );
        const reviewArtifactDir = path.join(
          orchestratorHome,
          'artifacts',
          `consolidated-${planId}`,
          pub.publication_id,
        );

        try {
          await ensureDisposableWorktree({
            repoPath: plan.repo_path,
            worktreePath: reviewWorktree,
            baseSha: headSha,
          });

          const rangeDiff = await collectCommitRangeDiff(plan.repo_path, plan.base_sha, headSha);
          const gateOutcome = await runConsolidatedDeterministicGates({
            plan,
            cards: sortedCards,
            worktreePath: reviewWorktree,
            artifactDir: reviewArtifactDir,
            supervisor,
            catalog,
          });

          if (!gateOutcome.passed) {
            reviewOutcome = gateOutcome;
          } else {
            const allRuns = repo.listTaskRuns(planId);
            const groupTaskIds = new Set(sortedCards.map((c) => c.task_id));
            const diffAuthors = Array.from(
              new Set(
                allRuns
                  .filter((r) => groupTaskIds.has(r.task_id))
                  .flatMap((r) => repo.listDiffAuthors(r.run_id)),
              ),
            );

            if (options?.onConsolidatedReview !== undefined) {
              reviewOutcome = await options.onConsolidatedReview({
                plan,
                branchName,
                baseSha: plan.base_sha,
                headSha,
                worktreePath: reviewWorktree,
                cards: sortedCards,
                changes: rangeDiff.changes,
                diffRedacted: rangeDiff.diffRedacted,
                diffAuthors,
              });
            } else if (options?.consolidatedChecker !== undefined) {
              const checker = options.consolidatedChecker;
              const exo = validateExogenousChecker({
                candidate: checker.modelIdentity,
                diffAuthors,
                checkerMode: plan.checker_mode ?? 'exogenous',
              });
              if (!exo.eligible) {
                reviewOutcome = {
                  passed: false,
                  summaryRedacted: `Consolidated Checker rejected by SEC-006 exogeneity: ${exo.reason ?? 'same provider as diff author'}`,
                };
              } else {
                const firstTask = plan.tasks[0]!;
                const reviewRes = await checker.review({
                  orchestratorHome,
                  plan,
                  task: {
                    ...firstTask,
                    id: `consolidated-${branchName}`,
                    title: `Consolidated final review (${sortedCards.length} cards)`,
                    objective: `Verify combined diff of cards ${sortedCards.map((c) => `#${c.card_number}`).join(', ')} has no cross-card regressions.`,
                    touches_paths: Array.from(
                      new Set(
                        sortedCards.flatMap(
                          (c) => JSON.parse(c.touches_paths_json) as readonly string[],
                        ),
                      ),
                    ),
                  },
                  runId: pub.publication_id,
                  attemptId: `att_${pub.publication_id}`,
                  worktreePath: reviewWorktree,
                  artifactDir: reviewArtifactDir,
                  emptyRoDir: resolveSandboxEmptyDir(orchestratorHome),
                  baseSha: plan.base_sha,
                  changes: rangeDiff.changes,
                  diffRedacted: rangeDiff.diffRedacted,
                  gateRuns: [],
                  wallTimeoutMs: 5 * 60_000,
                  idleTimeoutMs: 2 * 60_000,
                  supervisor,
                  onSpawned: () => undefined,
                });
                const verdict = reviewRes.result?.verdict ?? 'UNAVAILABLE';
                const ok =
                  reviewRes.outcome === 'COMPLETED' &&
                  (verdict === 'APPROVED' || verdict === 'CONCERNS');
                reviewOutcome = {
                  passed: ok,
                  checkerVerdict: verdict,
                  summaryRedacted: redactText(
                    reviewRes.result?.summary ?? reviewRes.summary,
                  ).redacted.slice(0, 1200),
                };
              }
            } else {
              reviewOutcome = gateOutcome;
            }
          }
        } finally {
          await removeDisposableWorktree(plan.repo_path, reviewWorktree).catch(() => undefined);
        }
      }

      if (!reviewOutcome.passed) {
        pub = repo.updatePlanPublication({
          publicationId: pub.publication_id,
          headSha,
          consolidatedReviewStatus: 'FAILED',
          consolidatedReviewSummary: reviewOutcome.summaryRedacted,
          lastError: reviewOutcome.summaryRedacted,
          eventType: 'plan.consolidated_review_failed',
          eventPayload: {
            head_sha: headSha,
            failed_gates: reviewOutcome.failedGates ?? [],
            summary: reviewOutcome.summaryRedacted,
          },
        });
        results.push({
          planId,
          branchName,
          status: 'CONSOLIDATED_REVIEW_FAILED',
          headSha,
          publication: pub,
          handoffProposalsEmitted: 0,
          summary: reviewOutcome.summaryRedacted,
        });
        continue;
      }

      pub = repo.updatePlanPublication({
        publicationId: pub.publication_id,
        headSha,
        consolidatedReviewStatus: 'PASSED',
        consolidatedReviewSummary: reviewOutcome.summaryRedacted,
        lastError: null,
        eventType: 'plan.consolidated_review_passed',
        eventPayload: {
          head_sha: headSha,
          summary: reviewOutcome.summaryRedacted,
        },
      });
    }

    // 3. Emit at most 3 curated memory proposals from ephemeral handoff notes (quarantine only!)
    const candidates = extractHandoffMemoryCandidates({
      planId,
      cards: sortedCards.map((c) => ({
        cardNumber: c.card_number,
        title: c.title,
        handoffNote: c.handoff_note,
        touchesPaths: JSON.parse(c.touches_paths_json) as string[],
      })),
    });
    const emittedProposalIds = repo.emitHandoffMemoryProposalsCas({
      planId,
      branchName,
      candidates,
      sourceId,
    });

    // 4. Safe git push (only `orch/*`, never `--force`) & idempotent PR creation (never merge)
    if (options?.enabled === false) {
      pub = repo.updatePlanPublication({
        publicationId: pub.publication_id,
        pushStatus: 'SKIPPED',
        prStatus: 'SKIPPED',
      });
      results.push({
        planId,
        branchName,
        status: 'PUBLISHED_LOCAL_ONLY',
        headSha,
        publication: pub,
        handoffProposalsEmitted: emittedProposalIds.length,
        summary: `Consolidated review passed; publication disabled so branch ${branchName} stays local.`,
      });
      continue;
    }

    const remoteAvailable =
      options?.gitPusher !== undefined || (await hasGitRemote(plan.repo_path, remoteName));
    if (!remoteAvailable) {
      pub = repo.updatePlanPublication({
        publicationId: pub.publication_id,
        pushStatus: 'SKIPPED',
        prStatus: 'SKIPPED',
      });
      results.push({
        planId,
        branchName,
        status: 'PUBLISHED_LOCAL_ONLY',
        headSha,
        publication: pub,
        handoffProposalsEmitted: emittedProposalIds.length,
        summary: `Consolidated review passed; no git remote "${remoteName}" configured, branch ${branchName} preserved locally.`,
      });
      continue;
    }

    try {
      if (pub.push_status !== 'PUSHED' || pub.head_sha !== headSha) {
        if (options?.gitPusher !== undefined) {
          if (!branchName.startsWith('orch/')) {
            throw new Error(`Refusing to push non-orchestrator branch "${branchName}"`);
          }
          await options.gitPusher({ repoPath: plan.repo_path, branchName, remoteName });
        } else {
          await pushOrchBranch({ repoPath: plan.repo_path, branchName, remoteName });
        }
        pub = repo.updatePlanPublication({
          publicationId: pub.publication_id,
          headSha,
          pushStatus: 'PUSHED',
          lastError: null,
          eventType: 'plan.branch_pushed',
          eventPayload: { remote: remoteName, head_sha: headSha },
        });
      }

      const prProvider = options?.prProvider;
      if (prProvider === undefined) {
        pub = repo.updatePlanPublication({
          publicationId: pub.publication_id,
          prStatus: 'SKIPPED',
        });
        results.push({
          planId,
          branchName,
          status: 'PUSHED_NO_PR_PROVIDER',
          headSha,
          publication: pub,
          handoffProposalsEmitted: emittedProposalIds.length,
          summary: `Pushed ${branchName} to ${remoteName}; no PR provider configured.`,
        });
        continue;
      }

      const rawBase = plan.base_ref.replace(/^refs\/heads\//, '').trim();
      const baseBranch = rawBase.length > 0 && rawBase !== 'HEAD' ? rawBase : 'main';

      // Idempotency / crash reconciliation: ALWAYS check for an existing open PR for (head, base) first!
      const existingPr = await prProvider.findOpenPullRequest({
        repoPath: plan.repo_path,
        headBranch: branchName,
        baseBranch,
      });

      if (existingPr !== null) {
        pub = repo.updatePlanPublication({
          publicationId: pub.publication_id,
          headSha,
          prStatus: 'RECONCILED',
          prNumber: existingPr.number,
          prUrl: redactText(existingPr.url).redacted,
          lastError: null,
          eventType: 'plan.pr_reconciled',
          eventPayload: {
            pr_number: existingPr.number,
            pr_url: redactText(existingPr.url).redacted,
          },
        });
        results.push({
          planId,
          branchName,
          status: 'PR_RECONCILED',
          headSha,
          publication: pub,
          handoffProposalsEmitted: emittedProposalIds.length,
          summary: `Reconciled existing open PR #${existingPr.number} (${existingPr.url}) for ${branchName}.`,
        });
      } else {
        const { title, body } = buildPullRequestTitleAndBody({
          plan,
          branchName,
          cards: sortedCards,
          consolidatedSummary: pub.consolidated_review_summary ?? 'Passed',
        });
        const createdPr = await prProvider.createPullRequest({
          repoPath: plan.repo_path,
          headBranch: branchName,
          baseBranch,
          title,
          body,
        });
        pub = repo.updatePlanPublication({
          publicationId: pub.publication_id,
          headSha,
          prStatus: 'CREATED',
          prNumber: createdPr.number,
          prUrl: redactText(createdPr.url).redacted,
          lastError: null,
          eventType: 'plan.pr_created',
          eventPayload: {
            pr_number: createdPr.number,
            pr_url: redactText(createdPr.url).redacted,
          },
        });
        results.push({
          planId,
          branchName,
          status: 'PR_CREATED',
          headSha,
          publication: pub,
          handoffProposalsEmitted: emittedProposalIds.length,
          summary: `Created PR #${createdPr.number} (${createdPr.url}) for ${branchName}.`,
        });
      }
    } catch (err) {
      const errorMsg = redactText(err instanceof Error ? err.message : String(err)).redacted.slice(
        0,
        800,
      );
      pub = repo.updatePlanPublication({
        publicationId: pub.publication_id,
        pushStatus: pub.push_status === 'PUSHED' ? 'PUSHED' : 'FAILED',
        prStatus: pub.push_status === 'PUSHED' ? 'FAILED' : pub.pr_status,
        lastError: errorMsg,
        eventType: 'plan.publication_failed',
        eventPayload: { error: errorMsg },
      });
      results.push({
        planId,
        branchName,
        status: 'PUBLISH_FAILED',
        headSha,
        publication: pub,
        handoffProposalsEmitted: emittedProposalIds.length,
        summary: `Publication failed for ${branchName}: ${errorMsg}`,
      });
    }
  }

  const allGroupsCompleted =
    results.length > 0 &&
    results.every(
      (r) =>
        r.status === 'ALREADY_PUBLISHED' ||
        r.status === 'PUBLISHED_LOCAL_ONLY' ||
        r.status === 'PUSHED_NO_PR_PROVIDER' ||
        r.status === 'PR_CREATED' ||
        r.status === 'PR_RECONCILED',
    );
  if (allGroupsCompleted) {
    repo.markPlanCompleted(planId);
  }

  await writeCardsBoardProjection({ orchestratorHome, repo, planId }).catch(() => undefined);
  return results;
}

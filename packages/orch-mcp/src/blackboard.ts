import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { PlanSpecSchema, type PlanSpec } from '@memorybox/contracts';
import { renderCardsBoardMarkdown } from '@memorybox/orch-core';
import type { OrchestratorRepository } from '@memorybox/orch-persistence';
import { redactText } from '@memorybox/redaction';

export interface CompiledBlackboardPlan {
  readonly plan: PlanSpec;
  readonly planDigest: string;
  readonly specDigest: string;
  readonly specId: string;
  readonly specDirectory: string;
  readonly criteria: readonly string[];
}

export interface SpecCheckResult {
  readonly spec_id: string;
  readonly plan_id: string;
  readonly valid: boolean;
  readonly drift: readonly string[];
  readonly criteria: readonly string[];
  readonly evidence: readonly unknown[];
}

function digest(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

function validateSpecId(specId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(specId) || specId === '.' || specId === '..') {
    throw new Error('Invalid spec id');
  }
}

export function compilePlanMarkdown(markdown: string): PlanSpec {
  const blocks = [...markdown.matchAll(/```json\s*([\s\S]*?)```/g)];
  if (blocks.length !== 1 || blocks[0]?.[1] === undefined) {
    throw new Error('PLAN.md must contain exactly one fenced JSON block.');
  }
  const parsed: unknown = JSON.parse(blocks[0][1].trim());
  return deepFreeze(PlanSpecSchema.parse(parsed));
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

export async function loadBlackboardPlan(
  repoPath: string,
  specId: string,
): Promise<CompiledBlackboardPlan> {
  validateSpecId(specId);
  const specDirectory = path.join(repoPath, '.memorybox', 'specs', specId);
  const [specMarkdown, planMarkdown] = await Promise.all([
    fs.readFile(path.join(specDirectory, 'SPEC.md'), 'utf8'),
    fs.readFile(path.join(specDirectory, 'PLAN.md'), 'utf8'),
  ]);
  const criteria = [...new Set(specMarkdown.match(/\bAC-\d{2,}\b/g) ?? [])].sort();
  if (criteria.length === 0)
    throw new Error('SPEC.md must define at least one AC-XX acceptance criterion.');
  const plan = compilePlanMarkdown(planMarkdown);
  const mentioned = new Set(
    plan.tasks.flatMap((task) =>
      task.acceptance
        .map((a) => a.description ?? '')
        .flatMap((text) => text.match(/\bAC-\d{2,}\b/g) ?? []),
    ),
  );
  const missing = criteria.filter((criterion) => !mentioned.has(criterion));
  if (missing.length > 0) throw new Error(`PLAN.md tasks do not reference: ${missing.join(', ')}`);
  return {
    plan,
    planDigest: digest(planMarkdown),
    specDigest: digest(specMarkdown),
    specId,
    specDirectory,
    criteria,
  };
}

export function policyDigest(repo: OrchestratorRepository): string {
  const policy = repo.getProviderPolicy();
  return digest(
    JSON.stringify({
      allowed_providers: policy.allowed_providers,
      excluded_providers: policy.excluded_providers,
      preferred_order: policy.preferred_order,
    }),
  );
}

export function factsDigest(plan: PlanSpec): string {
  return digest(JSON.stringify(plan.constraints));
}

export async function writeStatusProjection(
  repo: OrchestratorRepository,
  specDirectory: string,
  planId: string,
): Promise<void> {
  const plan = repo.getPlan(planId);
  const runs = repo.listTaskRuns(planId);
  const cards = repo.listPlanCards(planId);
  const publications = repo.listPlanPublications(planId);
  const evidence = repo.listAcceptanceEvidence(planId);
  const runByTaskId = new Map(runs.map((r) => [r.task_id, r]));
  const boardSection =
    cards.length > 0
      ? [
          '',
          renderCardsBoardMarkdown({
            planId: plan?.plan_id ?? planId,
            planStatus: plan?.status ?? 'not submitted',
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
          }).trimEnd(),
        ]
      : [];
  const lines = [
    '# Status (generated; do not edit)',
    '',
    `Plan: ${plan?.plan_id ?? planId}`,
    `State: ${plan?.status ?? 'not submitted'}`,
    '',
    '## Tasks',
    ...runs.map(
      (run) =>
        `- ${run.task_id}: ${run.state}${run.blocked_reason ? ` — ${redactText(run.blocked_reason).redacted}` : ''}`,
    ),
    ...boardSection,
    '',
    '## Acceptance evidence',
    ...(evidence.length
      ? evidence.map(
          (entry) =>
            `- ${entry.criterion_id}: ${entry.evidence_type} ${entry.verified ? 'verified' : 'pending'} (${entry.task_id})`,
        )
      : ['- No verified evidence recorded yet.']),
  ];
  const target = path.join(specDirectory, 'STATUS.md');
  const temporary = `${target}.${process.pid}.tmp`;
  await fs.writeFile(temporary, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o444 });
  await fs.rename(temporary, target);
  await fs.chmod(target, 0o444);
}

export async function checkBlackboardSpec(
  repo: OrchestratorRepository,
  repoPath: string,
  specId: string,
): Promise<SpecCheckResult> {
  const current = await loadBlackboardPlan(repoPath, specId);
  const snapshot = repo.getApprovedPlanSnapshotByPlan(current.plan.plan_id, specId);
  const drift: string[] = [];
  if (!snapshot) drift.push('No Telegram-approved snapshot exists for this spec.');
  else {
    if (snapshot.plan_digest !== current.planDigest) drift.push('PLAN.md changed after approval.');
    if (snapshot.spec_digest !== current.specDigest) drift.push('SPEC.md changed after approval.');
    if (snapshot.base_commit !== current.plan.base_sha)
      drift.push('base_commit changed after approval.');
    if (snapshot.facts_digest !== factsDigest(current.plan))
      drift.push('Referenced facts changed after approval.');
    if (snapshot.policy_digest !== policyDigest(repo))
      drift.push('Provider policy changed after approval.');
  }
  const runs = repo.listTaskRuns(current.plan.plan_id);
  for (const criterion of current.criteria) {
    const task = current.plan.tasks.find((candidate) =>
      candidate.acceptance.some((item) => item.description?.includes(criterion)),
    );
    if (!task) continue;
    const run = runs.find((candidate) => candidate.task_id === task.id);
    const gateRuns = run ? repo.listGateRuns(run.run_id) : [];
    const testVerified =
      run?.state === 'APPROVED' &&
      gateRuns.length > 0 &&
      gateRuns.every((gate) => gate.status === 'passed');
    repo.upsertAcceptanceEvidence({
      plan_id: current.plan.plan_id,
      criterion_id: criterion,
      task_id: task.id,
      evidence_type: 'test',
      verified: testVerified,
      source_ref: run?.run_id ?? 'not-run',
      details: testVerified
        ? 'Required deterministic gates passed.'
        : 'Required deterministic gates are not yet fully passed.',
    });
    repo.upsertAcceptanceEvidence({
      plan_id: current.plan.plan_id,
      criterion_id: criterion,
      task_id: task.id,
      evidence_type: 'review',
      verified: run?.state === 'APPROVED',
      source_ref: run?.run_id ?? 'not-reviewed',
      details:
        run?.state === 'APPROVED'
          ? 'The task completed the exogenous review and integration flow.'
          : 'Exogenous review is pending.',
    });
    for (const evidenceType of ['lint', 'contract'] as const) {
      const matchingGates = gateRuns.filter((gate) =>
        gate.gate_id.toLowerCase().includes(evidenceType),
      );
      if (matchingGates.length > 0) {
        repo.upsertAcceptanceEvidence({
          plan_id: current.plan.plan_id,
          criterion_id: criterion,
          task_id: task.id,
          evidence_type: evidenceType,
          verified: matchingGates.every((gate) => gate.status === 'passed'),
          source_ref: matchingGates.map((gate) => gate.gate_run_id).join(','),
          details: `${matchingGates.length} matching deterministic gate(s) recorded.`,
        });
      }
    }
    const approval = snapshot ? repo.getPlanApprovalChallenge(snapshot.challenge_id) : null;
    if (approval) {
      repo.upsertAcceptanceEvidence({
        plan_id: current.plan.plan_id,
        criterion_id: criterion,
        task_id: task.id,
        evidence_type: 'human',
        verified: approval.status === 'APPROVED',
        source_ref: approval.challenge_id,
        details:
          approval.status === 'APPROVED'
            ? 'Explicit Telegram approval was recorded.'
            : 'Explicit Telegram approval is pending.',
      });
    }
  }
  await writeStatusProjection(repo, current.specDirectory, current.plan.plan_id);
  return {
    spec_id: specId,
    plan_id: current.plan.plan_id,
    valid: drift.length === 0,
    drift,
    criteria: current.criteria,
    evidence: repo.listAcceptanceEvidence(current.plan.plan_id),
  };
}

import { createHash } from 'node:crypto';
import { isFixConfirmed, type Correlation } from './correlate.js';
import {
  renderAnchoredFactProposal,
  renderLintTestRecommendation,
  renderSkillDraft,
} from './render.js';
import type {
  AncestryChecker,
  Evidence,
  FactReviewRef,
  FailureOccurrence,
  LearningThresholds,
  ObservationalNoWorkItem,
  ReportFinding,
} from './types.js';

function hashOf(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex');
}

function uniqSorted(values: Iterable<string | null>): string[] {
  return [...new Set([...values].filter((v): v is string => v !== null))].sort();
}

function evidenceOf(occs: readonly FailureOccurrence[]): Evidence {
  return {
    runIds: uniqSorted(occs.map((o) => o.runId)).slice(0, 20),
    gateRunIds: uniqSorted(occs.map((o) => o.gateRunId)).slice(0, 20),
    executionIds: uniqSorted(occs.map((o) => o.executionId)).slice(0, 20),
    workItemIds: uniqSorted(occs.map((o) => o.workItemId)).slice(0, 20),
  };
}

export interface ClassificationResult {
  readonly findings: ReportFinding[];
  readonly observationalNoWorkItem: ObservationalNoWorkItem[];
}

/**
 * Strict distillation hierarchy (first true rule wins per fingerprint+anchor):
 *   1) Test/Lint (mechanically verifiable)  2) Anchored Fact (`rule.proposed`)  3) SKILL.md candidate.
 * Plus human `review_flag`s (recommendation only; nothing is ever downgraded or activated).
 */
export function classify(
  corr: Correlation,
  thresholds: LearningThresholds,
  ancestry?: AncestryChecker,
): ClassificationResult {
  const groups = new Map<string, FailureOccurrence[]>();
  for (const occ of corr.occurrences) {
    const key = `${occ.fingerprint}\u0000${occ.anchor}`;
    const list = groups.get(key) ?? [];
    list.push(occ);
    groups.set(key, list);
  }

  const findings: ReportFinding[] = [];
  const mechanicalFingerprints = new Set<string>();
  const observational: ObservationalNoWorkItem[] = [];

  for (const occs of groups.values()) {
    const first = occs[0]!;
    const withoutWi = occs.filter((o) => o.workItemId === null);
    if (withoutWi.length > 0) {
      observational.push({
        fingerprint: first.fingerprint,
        anchor: first.anchor,
        occurrences: withoutWi.length,
      });
    }

    const confirmedWi = new Set<string>();
    const confirmedOccs: FailureOccurrence[] = [];
    for (const occ of occs) {
      if (occ.workItemId !== null && isFixConfirmed(occ, corr, ancestry)) {
        confirmedWi.add(occ.workItemId);
        confirmedOccs.push(occ);
      }
    }

    if (confirmedWi.size >= thresholds.minDistinctWorkItems) {
      const mech = confirmedOccs.find((o) => o.mechanical !== null);
      const base = {
        fingerprint: first.fingerprint,
        anchor: first.anchor,
        distinctWorkItems: confirmedWi.size,
        occurrences: occs.length,
        evidence: evidenceOf(confirmedOccs),
      };
      if (mech?.mechanical != null && mech.gateId !== null) {
        mechanicalFingerprints.add(first.fingerprint);
        findings.push({
          ...base,
          contentHash: hashOf(['lint_test', first.fingerprint, first.anchor]),
          kind: 'lint_test',
          mechanical: mech.mechanical,
          gateId: mech.gateId,
          recommendation: renderLintTestRecommendation(mech.mechanical, mech.gateId, first.anchor),
        });
      } else {
        const proposal = renderAnchoredFactProposal(first.fingerprint, first.anchor, base);
        findings.push({
          ...base,
          contentHash: hashOf(['anchored_fact', first.fingerprint, first.anchor]),
          kind: 'anchored_fact',
          recommendation:
            'Anchored Fact proposal (quarantine, human review). Emitted as rule.proposed only with --emit-proposals.',
          proposalTitle: proposal.title,
          proposalBodyMd: proposal.bodyMd,
        });
      }
    }

    if (occs.length >= thresholds.reviewOccurrences) {
      const factCounts = new Map<string, Set<string>>();
      for (const occ of occs) {
        for (const e of corr.exposuresByRun.get(occ.runId) ?? []) {
          const set = factCounts.get(e.factId) ?? new Set();
          set.add(occ.runId);
          factCounts.set(e.factId, set);
        }
      }
      if (factCounts.size > 0) {
        const facts: FactReviewRef[] = [...factCounts.entries()]
          .map(([factId, runs]) => ({
            factId,
            authority: 'unknown' as const,
            exposures: runs.size,
          }))
          .sort((a, b) => a.factId.localeCompare(b.factId));
        findings.push({
          contentHash: hashOf(['review_flag', first.fingerprint, first.anchor]),
          kind: 'review_flag',
          fingerprint: first.fingerprint,
          anchor: first.anchor,
          distinctWorkItems: new Set(occs.map((o) => o.workItemId).filter((w) => w !== null)).size,
          occurrences: occs.length,
          evidence: evidenceOf(occs),
          facts,
          recommendation:
            'Recurring failure on the same anchor while these facts were exposed: HUMAN review recommended in the Memory Box (authority unknown to the orchestrator). Nothing is downgraded automatically.',
        });
      }
    }
  }

  findings.push(...detectSkillCandidates(corr, thresholds, ancestry, mechanicalFingerprints));
  findings.sort((a, b) => a.contentHash.localeCompare(b.contentHash));
  observational.sort(
    (a, b) => a.fingerprint.localeCompare(b.fingerprint) || a.anchor.localeCompare(b.anchor),
  );
  return { findings, observationalNoWorkItem: observational };
}

function detectSkillCandidates(
  corr: Correlation,
  thresholds: LearningThresholds,
  ancestry: AncestryChecker | undefined,
  mechanicalFingerprints: ReadonlySet<string>,
): ReportFinding[] {
  const byWi = new Map<string, FailureOccurrence[]>();
  for (const occ of corr.occurrences) {
    if (occ.workItemId === null) continue;
    const list = byWi.get(occ.workItemId) ?? [];
    list.push(occ);
    byWi.set(occ.workItemId, list);
  }
  const bySequence = new Map<string, Array<{ wi: string; occs: FailureOccurrence[] }>>();
  for (const [wi, occs] of byWi) {
    const collapsed: FailureOccurrence[] = [];
    for (const occ of occs) {
      if (collapsed[collapsed.length - 1]?.fingerprint !== occ.fingerprint) collapsed.push(occ);
    }
    const distinctSteps = new Set(collapsed.map((c) => c.fingerprint));
    if (
      collapsed.length < thresholds.skillMinSteps ||
      distinctSteps.size < thresholds.skillMinSteps
    ) {
      continue;
    }
    if (!isFixConfirmed(collapsed[collapsed.length - 1]!, corr, ancestry)) continue;
    const key = collapsed.map((c) => c.fingerprint).join('>');
    const list = bySequence.get(key) ?? [];
    list.push({ wi, occs: collapsed });
    bySequence.set(key, list);
  }

  const out: ReportFinding[] = [];
  for (const [key, entries] of bySequence) {
    if (entries.length < thresholds.skillMinWorkItems) continue;
    const steps = key.split('>');
    // Tier precedence: a mechanically verifiable step belongs in a Test/Lint, not in a skill.
    if (steps.some((s) => mechanicalFingerprints.has(s))) continue;
    const allOccs = entries.flatMap((e) => e.occs);
    const anchorCounts = new Map<string, number>();
    for (const o of allOccs) anchorCounts.set(o.anchor, (anchorCounts.get(o.anchor) ?? 0) + 1);
    const anchor = [...anchorCounts.entries()].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    )[0]![0];
    const evidence = evidenceOf(allOccs);
    out.push({
      contentHash: hashOf(['skill_candidate', key, anchor]),
      kind: 'skill_candidate',
      fingerprint: key,
      anchor,
      distinctWorkItems: entries.length,
      occurrences: allOccs.length,
      evidence,
      steps,
      recommendation:
        'SKILL.md candidate (DRAFT for human review; never installed automatically; no skills.lock change).',
      skillDraftMd: renderSkillDraft(steps, anchor, evidence),
    });
  }
  return out;
}

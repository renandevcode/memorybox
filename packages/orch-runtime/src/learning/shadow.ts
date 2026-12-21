import { execFileSync } from 'node:child_process';
import type { OrchestratorRepository } from '@memorybox/orch-persistence';
import { classify } from './classify.js';
import { correlate } from './correlate.js';
import { redactDeep, redactString } from './redact.js';
import { computeReportHash, renderReportMarkdown } from './render.js';
import { computeUtilitySignals } from './signals.js';
import {
  resolveLearningThresholds,
  type AncestryChecker,
  type LearningThresholds,
  type ReportFinding,
  type ShadowReport,
} from './types.js';

/** Local git ancestry check; `null` (graceful degradation) when repo/ref/commit is unavailable. */
export const gitAncestryChecker: AncestryChecker = ({ repoPath, targetRef, commit }) => {
  try {
    execFileSync('git', ['-C', repoPath, 'merge-base', '--is-ancestor', commit, targetRef], {
      stdio: 'ignore',
      timeout: 5_000,
    });
    return true;
  } catch (err) {
    const status = (err as { status?: number }).status;
    return status === 1 ? false : null;
  }
};

export interface RunShadowLearningOptions {
  readonly repo: OrchestratorRepository;
  readonly thresholds?: Partial<LearningThresholds>;
  readonly sinceIso?: string;
  /** Emits ONLY tier-2 `rule.proposed` (quarantine) events. Default: report only. */
  readonly emitProposals?: boolean;
  readonly ancestry?: AncestryChecker;
  readonly nowIso?: string;
}

/**
 * P4 shadow-mode pipeline. Pure read of the orchestrator's own `state.sqlite` + an idempotent
 * finding ledger. The only possible outbound effect is `rule.proposed` with `target_state:
 * 'proposed'` (SEC-001/SEC-002); there is no code path that mutates, demotes or activates facts.
 */
export function runShadowLearning(options: RunShadowLearningOptions): ShadowReport {
  const { repo } = options;
  const thresholds = resolveLearningThresholds(options.thresholds);
  const corr = correlate({
    runs: repo.listLearningRuns(options.sinceIso),
    gateFailures: repo.listLearningGateFailures(options.sinceIso),
    exposures: repo.listMemoryExposures(),
    intents: repo.listIntegrationIntentsAll(),
  });
  const classified = classify(corr, thresholds, options.ancestry);
  const findings: ReportFinding[] = redactDeep(classified.findings);
  const utilitySignals = redactDeep(computeUtilitySignals(corr, thresholds));
  const observationalNoWorkItem = redactDeep(classified.observationalNoWorkItem);

  const base = {
    mode: 'shadow' as const,
    thresholds,
    sinceIso: options.sinceIso ?? null,
    findings,
    utilitySignals,
    observationalNoWorkItem,
  };
  const reportHash = computeReportHash(base);

  const emitted: string[] = [];
  for (const f of findings) {
    const record = repo.upsertLearningFinding({
      contentHash: f.contentHash,
      kind: f.kind,
      fingerprint: f.fingerprint,
      anchor: f.anchor,
      distinctWorkItems: f.distinctWorkItems,
      occurrences: f.occurrences,
      evidenceJson: JSON.stringify(
        redactDeep({ evidence: f.evidence, facts: f.facts, steps: f.steps }),
      ),
      nowIso: options.nowIso,
    });
    if (
      options.emitProposals === true &&
      f.kind === 'anchored_fact' &&
      f.proposalTitle !== undefined &&
      f.proposalBodyMd !== undefined &&
      record.status === 'shadow'
    ) {
      const res = repo.emitAnchoredFactProposalCas({
        findingId: record.finding_id,
        title: redactString(f.proposalTitle),
        bodyMd: redactString(f.proposalBodyMd),
        relatedPaths: f.anchor === 'unanchored' ? [] : [f.anchor],
        nowIso: options.nowIso,
      });
      if (res.applied) emitted.push(res.proposalId);
    }
  }

  repo.recordLearningRun({
    windowJson: JSON.stringify({ sinceIso: options.sinceIso ?? null }),
    thresholdsJson: JSON.stringify(thresholds),
    reportHash,
    findingsCount: findings.length,
    nowIso: options.nowIso,
  });

  return { ...base, reportHash, emittedProposalIds: emitted };
}

export { renderReportMarkdown };

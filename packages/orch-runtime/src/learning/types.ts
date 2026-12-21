import type { LearningFindingKind } from '@memorybox/orch-persistence';

/**
 * P4 shadow-mode learning thresholds (MEMORYBOX_V2_SPEC §4). Values below these defaults are
 * clamped upward: callers may only make the filters stricter, never looser.
 */
export interface LearningThresholds {
  /** Distinct WorkItems with the same failure_fingerprint required to propose anything. */
  readonly minDistinctWorkItems: number;
  /** Occurrences of the same fingerprint on the same anchor that raise a human review flag. */
  readonly reviewOccurrences: number;
  /** Minimum distinct steps of a recurring procedural sequence (SKILL.md candidate). */
  readonly skillMinSteps: number;
  /** Distinct WorkItems that must repeat the same sequence (SKILL.md candidate). */
  readonly skillMinWorkItems: number;
  /** Exposures per (fact, model) before a utility signal is reported. */
  readonly utilityMinN: number;
}

export const DEFAULT_LEARNING_THRESHOLDS: LearningThresholds = {
  minDistinctWorkItems: 2,
  reviewOccurrences: 3,
  skillMinSteps: 3,
  skillMinWorkItems: 3,
  utilityMinN: 20,
};

export function resolveLearningThresholds(
  override?: Partial<LearningThresholds>,
): LearningThresholds {
  const pick = (key: keyof LearningThresholds): number => {
    const base = DEFAULT_LEARNING_THRESHOLDS[key];
    const value = override?.[key];
    return value === undefined || !Number.isFinite(value)
      ? base
      : Math.max(base, Math.floor(value));
  };
  return {
    minDistinctWorkItems: pick('minDistinctWorkItems'),
    reviewOccurrences: pick('reviewOccurrences'),
    skillMinSteps: pick('skillMinSteps'),
    skillMinWorkItems: pick('skillMinWorkItems'),
    utilityMinN: pick('utilityMinN'),
  };
}

export type GateKind = 'lint' | 'typecheck' | 'test';

export interface MechanicalId {
  readonly kind: GateKind;
  readonly id: string;
}

export interface FailureOccurrence {
  readonly fingerprint: string;
  readonly gateRunId: string | null;
  readonly runId: string;
  readonly executionId: string | null;
  readonly gateId: string | null;
  readonly anchor: string;
  readonly workItemId: string | null;
  readonly createdAt: string;
  readonly mechanical: MechanicalId | null;
}

export interface RunView {
  readonly runId: string;
  readonly planId: string;
  readonly taskId: string;
  readonly workItemId: string | null;
  readonly repoPath: string;
  readonly targetRef: string;
  readonly integratedCommit: string | null;
  readonly createdAt: string;
  readonly touches: readonly string[];
  readonly executionId: string | null;
  readonly gatePassed: boolean;
  readonly integrated: boolean;
  readonly firstPass: boolean | null;
  readonly repairCount: number | null;
}

export interface ExposureView {
  readonly runId: string;
  readonly factId: string;
  readonly model: string;
}

export interface IntentView {
  readonly runId: string;
  readonly status: string;
  readonly candidateCommit: string;
  readonly createdAt: string;
}

/** `true` = reachable, `false` = reverted/unreachable, `null` = repo/HEAD unavailable (degrade). */
export type AncestryChecker = (input: {
  readonly repoPath: string;
  readonly targetRef: string;
  readonly commit: string;
}) => boolean | null;

export interface Evidence {
  readonly runIds: readonly string[];
  readonly gateRunIds: readonly string[];
  readonly executionIds: readonly string[];
  readonly workItemIds: readonly string[];
}

export interface FactReviewRef {
  readonly factId: string;
  /** Orchestrator never reads fact authority (ADR-001); humans verify in the Memory Box. */
  readonly authority: 'unknown';
  readonly exposures: number;
}

export interface ReportFinding {
  readonly contentHash: string;
  readonly kind: LearningFindingKind;
  readonly fingerprint: string;
  readonly anchor: string;
  readonly distinctWorkItems: number;
  readonly occurrences: number;
  readonly evidence: Evidence;
  readonly recommendation: string;
  readonly mechanical?: MechanicalId;
  readonly gateId?: string;
  readonly steps?: readonly string[];
  readonly facts?: readonly FactReviewRef[];
  readonly proposalTitle?: string;
  readonly proposalBodyMd?: string;
  readonly skillDraftMd?: string;
}

export interface UtilitySignal {
  readonly factId: string;
  readonly model: string;
  readonly authority: 'unknown';
  readonly exposedRuns: number;
  readonly firstPassRateExposed: number;
  readonly firstPassRateBaseline: number;
  readonly delta: number;
  readonly recommendation: 'keep' | 'review_ranking' | 'review_regression';
}

export interface ObservationalNoWorkItem {
  readonly fingerprint: string;
  readonly anchor: string;
  readonly occurrences: number;
}

export interface ShadowReport {
  readonly mode: 'shadow';
  readonly thresholds: LearningThresholds;
  readonly sinceIso: string | null;
  readonly findings: readonly ReportFinding[];
  readonly utilitySignals: readonly UtilitySignal[];
  readonly observationalNoWorkItem: readonly ObservationalNoWorkItem[];
  readonly reportHash: string;
  readonly emittedProposalIds: readonly string[];
}

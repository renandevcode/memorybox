import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PlanSpec, PlanTask, RiskLevel, WorkerQuestion } from '@memorybox/contracts';
import {
  validateShadowResolutionOutput,
  type ApprovedDecisionSnapshot,
} from '@memorybox/orch-core';
import type { OrchestratorRepository, ShadowResolutionRecord } from '@memorybox/orch-persistence';
import { redactText } from '@memorybox/redaction';

export interface ShadowArchitectInput {
  readonly plan: PlanSpec;
  readonly task: PlanTask;
  readonly runId: string;
  readonly decisionId: string;
  readonly question: WorkerQuestion;
  readonly riskLevel: RiskLevel;
  readonly worktreePath: string | null;
  readonly approvedDecisions: readonly ApprovedDecisionSnapshot[];
}

export interface ShadowArchitectResponse {
  readonly provider: string;
  readonly model: string;
  readonly recommendedOptionId: string | null;
  readonly recommendedRiskLevel?: RiskLevel | null;
  readonly abstained: boolean;
  readonly rationale: string;
  readonly citations: readonly string[];
  readonly latencyMs?: number;
}

/**
 * Read-only shadow LLM Architect port (ORCHESTRATOR_SPEC §6):
 * Invoked exclusively in shadow mode for unresolved Level 2 questions escalating to
 * `BLOCKED_ON_HUMAN`. Its output is audited against the real human answer and NEVER
 * alters the human escalation path or approves actions.
 */
export interface ShadowArchitectPort {
  readonly name: string;
  readonly provider: string;
  readonly model: string;
  consult(input: ShadowArchitectInput): Promise<ShadowArchitectResponse>;
}

export interface RunShadowConsultationInput {
  readonly repo: OrchestratorRepository;
  readonly architect: ShadowArchitectPort;
  readonly plan: PlanSpec;
  readonly task: PlanTask;
  readonly runId: string;
  readonly decisionId: string;
  readonly question: WorkerQuestion;
  readonly riskLevel: RiskLevel;
  readonly worktreePath: string | null;
  readonly approvedDecisions: readonly ApprovedDecisionSnapshot[];
  readonly verifyFileExistence?: boolean;
}

/**
 * Executes a single read-only shadow consultation for an unresolved Level 2 question,
 * validates citations deterministically (`fact:<id>` or `<file>:<line>`, zero self-citation,
 * zero risk downgrade), redacts the rationale (`SEC-008`), and persists to `shadow_resolutions`.
 * Never throws or blocks the human escalation path.
 */
export async function runShadowConsultation(
  input: RunShadowConsultationInput,
): Promise<ShadowResolutionRecord | null> {
  // Strictly Level 2 only (ORCHESTRATOR_SPEC §6: Level 3 is always human-only)
  if (input.riskLevel !== 2) {
    return null;
  }

  const startedMs = Date.now();
  try {
    const response = await input.architect.consult({
      plan: input.plan,
      task: input.task,
      runId: input.runId,
      decisionId: input.decisionId,
      question: input.question,
      riskLevel: input.riskLevel,
      worktreePath: input.worktreePath,
      approvedDecisions: input.approvedDecisions,
    });

    const latencyMs = response.latencyMs ?? Math.max(0, Date.now() - startedMs);
    const validOptionIds = input.question.options.map((o) => o.id);
    const validation = validateShadowResolutionOutput({
      currentRiskLevel: input.riskLevel,
      abstained: response.abstained,
      recommendedOptionId: response.recommendedOptionId,
      recommendedRiskLevel: response.recommendedRiskLevel,
      validOptionIds,
      citations: response.citations,
    });

    const allErrors = [...validation.errors];
    let citationsValid = validation.citationsValid;

    if (
      input.verifyFileExistence !== false &&
      input.worktreePath !== null &&
      fs.existsSync(input.worktreePath)
    ) {
      for (const parsed of validation.parsedCitations) {
        if (parsed.kind === 'file_line' && parsed.filePath !== undefined) {
          const targetPath = path.join(input.worktreePath, parsed.filePath);
          if (!fs.existsSync(targetPath)) {
            citationsValid = false;
            allErrors.push(`Cited file "${parsed.filePath}" does not exist in worktree`);
          }
        }
      }
    }

    const sanitizedRationale = redactText(response.rationale).redacted;

    return input.repo.recordShadowResolution({
      decisionId: input.decisionId,
      runId: input.runId,
      questionId: input.question.question_id,
      provider: response.provider || input.architect.provider,
      model: response.model || input.architect.model,
      recommendedOptionId: response.recommendedOptionId,
      recommendedRiskLevel: response.recommendedRiskLevel ?? null,
      abstained: response.abstained,
      rationaleRedacted: sanitizedRationale,
      citations: response.citations,
      citationsValid: citationsValid && allErrors.length === 0,
      citationErrors: allErrors,
      latencyMs,
    });
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedMs);
    const errMsg = redactText(err instanceof Error ? err.message : String(err)).redacted;
    return input.repo.recordShadowResolution({
      decisionId: input.decisionId,
      runId: input.runId,
      questionId: input.question.question_id,
      provider: input.architect.provider,
      model: input.architect.model,
      recommendedOptionId: null,
      recommendedRiskLevel: null,
      abstained: true,
      rationaleRedacted: `Shadow consultation failed: ${errMsg}`,
      citations: [],
      citationsValid: false,
      citationErrors: [`Shadow consultation error: ${errMsg}`],
      latencyMs,
    });
  }
}

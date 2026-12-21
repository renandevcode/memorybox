import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PlanSpec, PlanTask, RiskLevel, WorkerQuestion } from '@memorybox/contracts';
import {
  MAX_ACTIVE_L2_RESOLUTIONS_PER_WORK_ITEM,
  evaluateLevel2ActivationGate,
  validateShadowResolutionOutput,
  type ApprovedDecisionSnapshot,
  type Level2ActivationAssessment,
  type Level2ActivationGateOptions,
  type ParsedShadowCitation,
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
 * Read-only LLM Architect port (`ORCHESTRATOR_SPEC §6`):
 * Used in shadow mode (default until `>= 20` audited shadow doubts with `0` severe errors)
 * and conditionally in active Level 2 mode with mandatory deterministic citation validation,
 * max 2 resolutions per WorkItem, and fail-closed fallback to Telegram HITL.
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

export interface RunConditionalLevel2Input {
  readonly repo: OrchestratorRepository;
  readonly architect: ShadowArchitectPort;
  readonly plan: PlanSpec;
  readonly task: PlanTask;
  readonly runId: string;
  readonly question: WorkerQuestion;
  readonly riskLevel: RiskLevel;
  readonly worktreePath: string | null;
  readonly approvedDecisions: readonly ApprovedDecisionSnapshot[];
  readonly gateOptions?: Level2ActivationGateOptions;
  readonly maxActivePerWorkItem?: number;
  readonly timeoutMs?: number;
}

export type ConditionalLevel2Result =
  | {
      readonly outcome: 'RESOLVED_ACTIVE';
      readonly gate: Level2ActivationAssessment;
      readonly chosenOptionId: string;
      readonly chosenOptionLabel: string;
      readonly provider: string;
      readonly model: string;
      readonly rationaleRedacted: string;
      readonly citations: readonly string[];
      readonly latencyMs: number;
    }
  | {
      readonly outcome: 'ELEVATED_TO_LEVEL_3';
      readonly citationsValid: boolean;
      readonly citationErrors: readonly string[];
      readonly gate: Level2ActivationAssessment;
      readonly provider: string;
      readonly model: string;
      readonly rationaleRedacted: string;
      readonly citations: readonly string[];
      readonly latencyMs: number;
    }
  | {
      readonly outcome: 'FALLBACK_TO_SHADOW';
      readonly gate: Level2ActivationAssessment;
      readonly reason: string;
    }
  | {
      readonly outcome: 'FALLBACK_CAP_REACHED';
      readonly gate: Level2ActivationAssessment;
      readonly activeUsed: number;
      readonly maxAllowed: number;
      readonly reason: string;
    }
  | {
      readonly outcome: 'FALLBACK_INVALID_OR_ABSTAINED';
      readonly gate: Level2ActivationAssessment;
      readonly provider: string;
      readonly model: string;
      readonly abstained: boolean;
      readonly recommendedOptionId: string | null;
      readonly recommendedRiskLevel: RiskLevel | null;
      readonly rationaleRedacted: string;
      readonly citations: readonly string[];
      readonly citationsValid: boolean;
      readonly citationErrors: readonly string[];
      readonly latencyMs: number;
      readonly reason: string;
    };

function verifyFileLineCitationsInWorktree(
  parsedCitations: readonly ParsedShadowCitation[],
  worktreePath: string | null,
): string[] {
  const errors: string[] = [];
  if (worktreePath === null || !fs.existsSync(worktreePath)) {
    return parsedCitations.some((c) => c.kind === 'file_line')
      ? ['Cannot verify file without a worktree']
      : [];
  }

  for (const parsed of parsedCitations) {
    if (parsed.kind !== 'file_line' || parsed.filePath === undefined) {
      continue;
    }
    const targetPath = path.join(worktreePath, parsed.filePath);
    if (!fs.existsSync(targetPath)) {
      errors.push(`Cited file "${parsed.filePath}" does not exist in worktree`);
      continue;
    }
    if (parsed.line !== undefined) {
      try {
        const root = fs.realpathSync(worktreePath);
        const file = fs.realpathSync(targetPath);
        if (file !== path.join(root, parsed.filePath) || !fs.statSync(file).isFile()) {
          errors.push('Cited path must be a regular file inside the worktree');
          continue;
        }
        const content = fs.readFileSync(file, 'utf8');
        const lineCount =
          content.length === 0 ? 0 : content.replace(/\n$/, '').split(/\r?\n/).length;
        if (parsed.line > lineCount) {
          errors.push(
            `Cited line ${parsed.line} in "${parsed.filePath}" exceeds file length (${lineCount} lines)`,
          );
        }
      } catch {
        errors.push(`Cited file "${parsed.filePath}" could not be read in worktree`);
      }
    }
  }
  return errors;
}

/**
 * Evaluates the objective Level 2 activation gate against all persisted `shadow_resolutions`
 * (shadow rows count toward `>= 20` qualification; both shadow and active rows are scanned by the
 * severe-error circuit-breaker).
 */
export function evaluateRepositoryLevel2Gate(
  repo: OrchestratorRepository,
  options?: Level2ActivationGateOptions,
): Level2ActivationAssessment {
  return evaluateLevel2ActivationGate(repo.listShadowResolutions(), options);
}

async function consultArchitect(
  input: RunShadowConsultationInput | RunConditionalLevel2Input,
  decisionId: string,
  timeoutMs = 30_000,
): Promise<ShadowArchitectResponse> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const response = await Promise.race([
      input.architect.consult({
        plan: input.plan,
        task: input.task,
        runId: input.runId,
        decisionId,
        question: input.question,
        riskLevel: input.riskLevel,
        worktreePath: input.worktreePath,
        approvedDecisions: input.approvedDecisions,
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Level 2 consultation timed out')), timeoutMs);
      }),
    ]);
    if (
      typeof response.abstained !== 'boolean' ||
      (response.recommendedRiskLevel != null &&
        ![0, 1, 2, 3].includes(response.recommendedRiskLevel))
    ) {
      throw new Error('Malformed architect response');
    }

    return response;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Executes a single read-only shadow consultation for an unresolved Level 2 question,
 * validates citations deterministically (`fact:<id>` or `<file>:<line>`, zero self-citation,
 * zero risk downgrade), redacts the rationale (`SEC-008`), and persists to `shadow_resolutions`.
 * Consultation failures are audited as abstentions. Persistence errors propagate.
 */
export async function runShadowConsultation(
  input: RunShadowConsultationInput,
): Promise<ShadowResolutionRecord | null> {
  // Strictly Level 2 only (ORCHESTRATOR_SPEC §6: Level 3 is always human-only)
  if (input.riskLevel !== 2) {
    return null;
  }

  const startedMs = Date.now();
  let audit: Parameters<OrchestratorRepository['recordShadowResolution']>[0];
  try {
    const response = await consultArchitect(input, input.decisionId);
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

    if (input.verifyFileExistence !== false) {
      const fsErrors = verifyFileLineCitationsInWorktree(
        validation.parsedCitations,
        input.worktreePath,
      );
      if (fsErrors.length > 0) {
        citationsValid = false;
        allErrors.push(...fsErrors);
      }
    }

    const sanitizedRationale = redactText(response.rationale).redacted;

    audit = {
      decisionId: input.decisionId,
      runId: input.runId,
      questionId: input.question.question_id,
      provider: response.provider || input.architect.provider,
      model: response.model || input.architect.model,
      resolutionMode: 'shadow',
      recommendedOptionId: response.recommendedOptionId,
      recommendedRiskLevel: response.recommendedRiskLevel ?? null,
      abstained: response.abstained,
      rationaleRedacted: sanitizedRationale,
      citations: response.citations,
      citationsValid: citationsValid && allErrors.length === 0,
      citationErrors: allErrors,
      latencyMs,
      workItemId: input.plan.work_item_id ?? null,
      planId: input.plan.plan_id,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedMs);
    const errMsg = redactText(err instanceof Error ? err.message : String(err)).redacted;
    audit = {
      decisionId: input.decisionId,
      runId: input.runId,
      questionId: input.question.question_id,
      provider: input.architect.provider,
      model: input.architect.model,
      resolutionMode: 'shadow',
      recommendedOptionId: null,
      recommendedRiskLevel: null,
      abstained: true,
      rationaleRedacted: `Shadow consultation failed: ${errMsg}`,
      citations: [],
      citationsValid: false,
      citationErrors: [`Shadow consultation error: ${errMsg}`],
      latencyMs,
      workItemId: input.plan.work_item_id ?? null,
      planId: input.plan.plan_id,
    };
  }
  return input.repo.recordShadowResolution(audit);
}

/**
 * Conditional Level 2 LLM Resolver (`EXECUTION_PLAN.md` P3B / `ORCHESTRATOR_SPEC §6`):
 * - Strictly Level 2 only (Level 3 never enters).
 * - Evaluates the objective activation gate (`>= 20` audited shadow doubts AND `0` severe errors
 *   across all shadow + active history). If not met, fails closed to shadow + HITL.
 * - Enforces max 2 active resolutions per WorkItem/Plan.
 * - Executes 1 read-only consultation and validates citations deterministically via
 *   `validateShadowResolutionOutput` + worktree file/line verification.
 * - Respects risk elevation to Level 3 (escalates immediately to Level 3 HITL).
 * - Any abstention, invalid citation, self-citation, downgrade attempt, or error falls back
 *   fail-closed to Telegram HITL.
 */
export async function runConditionalLevel2Resolution(
  input: RunConditionalLevel2Input,
): Promise<ConditionalLevel2Result> {
  const gate = evaluateRepositoryLevel2Gate(input.repo, input.gateOptions);

  if (input.riskLevel !== 2) {
    return {
      outcome: 'FALLBACK_TO_SHADOW',
      gate,
      reason: `Level ${input.riskLevel} is ineligible for conditional Level 2 LLM resolution`,
    };
  }

  if (!gate.eligible) {
    return {
      outcome: 'FALLBACK_TO_SHADOW',
      gate,
      reason: gate.reasons.join('; '),
    };
  }

  const maxAllowed = Math.min(
    MAX_ACTIVE_L2_RESOLUTIONS_PER_WORK_ITEM,
    Math.floor(input.maxActivePerWorkItem ?? MAX_ACTIVE_L2_RESOLUTIONS_PER_WORK_ITEM),
  );
  const activeUsed = input.repo.countActiveLevel2ResolutionsForScope({
    workItemId: input.plan.work_item_id ?? null,
    planId: input.plan.plan_id,
  });

  if (!(activeUsed < maxAllowed)) {
    return {
      outcome: 'FALLBACK_CAP_REACHED',
      gate,
      activeUsed,
      maxAllowed,
      reason: `Active Level 2 LLM resolution cap reached (${activeUsed}/${maxAllowed} for scope)`,
    };
  }

  const knownFacts = new Set([
    ...input.plan.constraints.map((c) => c.id),
    ...input.repo.listMemoryExposures({ runId: input.runId }).map((e) => e.fact_id),
  ]);
  const startedMs = Date.now();
  try {
    const response = await consultArchitect(
      input,
      `pending_l2_${input.question.question_id}`,
      input.timeoutMs,
    );
    const latencyMs = response.latencyMs ?? Math.max(0, Date.now() - startedMs);
    const provider = response.provider || input.architect.provider;
    const model = response.model || input.architect.model;
    const sanitizedRationale = redactText(response.rationale).redacted;

    const validOptionIds = input.question.options.map((o) => o.id);
    const validation = validateShadowResolutionOutput({
      currentRiskLevel: input.riskLevel,
      abstained: response.abstained,
      recommendedOptionId: response.recommendedOptionId,
      recommendedRiskLevel: response.recommendedRiskLevel,
      validOptionIds,
      citations: response.citations,
    });

    const allErrors = [
      ...validation.errors,
      ...verifyFileLineCitationsInWorktree(validation.parsedCitations, input.worktreePath),
    ];
    for (const citation of validation.parsedCitations) {
      if (citation.kind === 'fact_id' && (!citation.factId || !knownFacts.has(citation.factId))) {
        allErrors.push('Fact citation absent from the approved constraints and run context');
      }
    }
    const citationsValid = validation.citationsValid && allErrors.length === 0;
    // Respect risk elevation to Level 3 (can elevate, never downgrade — ORCHESTRATOR_SPEC §6)
    if (response.recommendedRiskLevel === 3) {
      return {
        outcome: 'ELEVATED_TO_LEVEL_3',
        gate,
        provider,
        model,
        rationaleRedacted: sanitizedRationale,
        citations: response.citations,
        citationsValid,
        citationErrors: allErrors,
        latencyMs,
      };
    }

    if (response.abstained || !validation.valid || !citationsValid) {
      const reason = response.abstained
        ? 'Level 2 LLM architect abstained; escalating fail-closed to Telegram HITL'
        : `Level 2 LLM architect validation failed (${allErrors.join('; ')}); escalating fail-closed to Telegram HITL`;
      return {
        outcome: 'FALLBACK_INVALID_OR_ABSTAINED',
        gate,
        provider,
        model,
        abstained: response.abstained,
        recommendedOptionId: response.recommendedOptionId,
        recommendedRiskLevel: response.recommendedRiskLevel ?? null,
        rationaleRedacted: sanitizedRationale,
        citations: response.citations,
        citationsValid,
        citationErrors: allErrors,
        latencyMs,
        reason,
      };
    }

    const chosenOpt = input.question.options.find((o) => o.id === response.recommendedOptionId)!;
    return {
      outcome: 'RESOLVED_ACTIVE',
      gate,
      chosenOptionId: chosenOpt.id,
      chosenOptionLabel: chosenOpt.label,
      provider,
      model,
      rationaleRedacted: sanitizedRationale,
      citations: validation.parsedCitations.map((c) => c.raw),
      latencyMs,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedMs);
    const errMsg = redactText(err instanceof Error ? err.message : String(err)).redacted;
    return {
      outcome: 'FALLBACK_INVALID_OR_ABSTAINED',
      gate,
      provider: input.architect.provider,
      model: input.architect.model,
      abstained: true,
      recommendedOptionId: null,
      recommendedRiskLevel: null,
      rationaleRedacted: `Active Level 2 consultation failed: ${errMsg}`,
      citations: [],
      citationsValid: true,
      citationErrors: [`Consultation error: ${errMsg}`],
      latencyMs,
      reason: `Active Level 2 consultation error (${errMsg}); escalating fail-closed to Telegram HITL`,
    };
  }
}

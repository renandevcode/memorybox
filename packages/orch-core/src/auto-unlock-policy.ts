/**
 * Auto-destrave técnico (F3.4): política PURA decidida antes de qualquer HOLD_FOR_HUMAN.
 *
 * Regras (fail-closed; silêncio nunca aprova):
 * - Dúvida técnica dentro de um card: no máximo 1 consulta exógena (Conselho técnico),
 *   com teto de custo de US$ 0,25, antes de escalar para HOLD_FOR_HUMAN.
 * - Dúvida de produto, contrato público ou qualquer item SEC-* vai DIRETO para HOLD_FOR_HUMAN.
 * - Categoria ausente/desconhecida = tratada como não técnica (HOLD).
 */

export const AUTO_UNLOCK_MAX_EXOGENOUS_CONSULTS = 1;
export const AUTO_UNLOCK_COST_CAP_USD = 0.25;

export type { AmbiguityCategory } from '@memorybox/contracts';
import type { AmbiguityCategory } from '@memorybox/contracts';

export interface AutoUnlockInput {
  /** Categoria declarada da ambiguidade; ausente = desconhecida (HOLD). */
  readonly category?: AmbiguityCategory | null;
  /** Identificadores de regra/tema afetados; qualquer `SEC-*` força HOLD. */
  readonly referencedRuleIds?: readonly string[];
  /** Consultas exógenas já realizadas neste card. */
  readonly exogenousConsultsUsed: number;
  /** Custo estimado da consulta técnica proposta, em USD. */
  readonly estimatedConsultCostUsd: number;
}

export type AutoUnlockDecision =
  | { readonly action: 'CONSULT_TECHNICAL_ONCE'; readonly capUsd: number }
  | {
      readonly action: 'HOLD_FOR_HUMAN';
      readonly reason:
        | 'NOT_TECHNICAL'
        | 'SECURITY_RULE_REFERENCED'
        | 'CONSULT_BUDGET_EXHAUSTED'
        | 'CONSULT_COST_ABOVE_CAP';
    };

export function decideAutoUnlock(input: AutoUnlockInput): AutoUnlockDecision {
  if ((input.referencedRuleIds ?? []).some((id) => id.startsWith('SEC-'))) {
    return { action: 'HOLD_FOR_HUMAN', reason: 'SECURITY_RULE_REFERENCED' };
  }
  if (input.category !== 'technical_implementation') {
    return { action: 'HOLD_FOR_HUMAN', reason: 'NOT_TECHNICAL' };
  }
  if (input.exogenousConsultsUsed >= AUTO_UNLOCK_MAX_EXOGENOUS_CONSULTS) {
    return { action: 'HOLD_FOR_HUMAN', reason: 'CONSULT_BUDGET_EXHAUSTED' };
  }
  if (
    !Number.isFinite(input.estimatedConsultCostUsd) ||
    input.estimatedConsultCostUsd > AUTO_UNLOCK_COST_CAP_USD
  ) {
    return { action: 'HOLD_FOR_HUMAN', reason: 'CONSULT_COST_ABOVE_CAP' };
  }
  return { action: 'CONSULT_TECHNICAL_ONCE', capUsd: AUTO_UNLOCK_COST_CAP_USD };
}

/**
 * Triagem do resultado do Checker para o HOLD de Nível 3 (F3.4).
 *
 * CLAUDE.md (Never): nenhuma chamada de modelo aprova ação de Nível 3. Por isso a decisão
 * abaixo é só REGISTRO: ela vai no evento de HOLD para o humano decidir com mais contexto.
 * A consulta exógena, quando existir, é consultiva e nunca destrava sozinha.
 *
 * O custo da consulta ainda não é medido: usa o teto como estimativa conservadora.
 */
export interface AutoUnlockTriageSource {
  readonly ambiguity_category?: AmbiguityCategory | undefined;
  readonly summary: string;
  readonly concerns: readonly string[];
  readonly evidence?: readonly { readonly violation: string }[];
}

const SEC_RULE_PATTERN = /\bSEC-\d+\b/g;

export function triageAutoUnlockForCheckerResult(
  result: AutoUnlockTriageSource,
): AutoUnlockDecision {
  const texts = [
    result.summary,
    ...result.concerns,
    ...(result.evidence ?? []).map((e) => e.violation),
  ];
  const referencedRuleIds = texts.flatMap((text) => text.match(SEC_RULE_PATTERN) ?? []);
  return decideAutoUnlock({
    category: result.ambiguity_category ?? null,
    referencedRuleIds,
    exogenousConsultsUsed: 0,
    estimatedConsultCostUsd: AUTO_UNLOCK_COST_CAP_USD,
  });
}

/** Limite rígido do payload enviado à consulta exógena (caracteres do diff + gates). */
export const CONSULT_MAX_PAYLOAD_CHARS = 24_000;
/** Sobrecarga fixa do prompt da consulta (instruções), em caracteres. */
export const CONSULT_PROMPT_OVERHEAD_CHARS = 4_000;
/** Teto de saída assumido na estimativa (tokens). */
export const CONSULT_MAX_OUTPUT_TOKENS = 1_024;
/** Conversão conservadora caracteres -> tokens (menos caracteres por token = estimativa maior). */
export const CONSULT_CHARS_PER_TOKEN = 3;

export type ConsultPreflightDecision =
  | { readonly action: 'PROCEED'; readonly estimateUsd: number }
  | {
      readonly action: 'SKIP';
      readonly reason:
        | 'CONSULT_COST_ABOVE_CAP'
        | 'PAYLOAD_TOO_LARGE'
        | 'ESTIMATE_UNAVAILABLE'
        | 'PRECHECK_COST_ABOVE_CAP';
      readonly estimateUsd?: number;
    };

/**
 * Pré-check conservador ANTES da chamada da consulta (fail-closed).
 * - Custo da revisão original acima do teto: não consulta.
 * - Payload acima do limite rígido: não consulta (sem diff parcial).
 * - Sem tokens medidos na revisão original: a taxa é desconhecida, então não consulta.
 * - Estimativa = (tokens de entrada estimados + teto de saída) x taxa medida (custo/tokens).
 *   A taxa é combinada (entrada e saída juntas), limitação registrada no relatório.
 */
export function evaluateConsultPreflight(input: {
  readonly capUsd: number;
  readonly firstCheckerCostUsd: number;
  readonly firstCheckerTokens: number;
  readonly payloadChars: number;
}): ConsultPreflightDecision {
  if (!Number.isFinite(input.firstCheckerCostUsd) || input.firstCheckerCostUsd < 0) {
    return { action: 'SKIP', reason: 'ESTIMATE_UNAVAILABLE' };
  }
  if (input.firstCheckerCostUsd > input.capUsd) {
    return { action: 'SKIP', reason: 'CONSULT_COST_ABOVE_CAP' };
  }
  if (input.payloadChars > CONSULT_MAX_PAYLOAD_CHARS) {
    return { action: 'SKIP', reason: 'PAYLOAD_TOO_LARGE' };
  }
  if (!Number.isFinite(input.firstCheckerTokens) || input.firstCheckerTokens <= 0) {
    return { action: 'SKIP', reason: 'ESTIMATE_UNAVAILABLE' };
  }
  const ratePerToken = input.firstCheckerCostUsd / input.firstCheckerTokens;
  const inputTokens = Math.ceil(
    (input.payloadChars + CONSULT_PROMPT_OVERHEAD_CHARS) / CONSULT_CHARS_PER_TOKEN,
  );
  const estimateUsd = (inputTokens + CONSULT_MAX_OUTPUT_TOKENS) * ratePerToken;
  if (estimateUsd > input.capUsd) {
    return { action: 'SKIP', reason: 'PRECHECK_COST_ABOVE_CAP', estimateUsd };
  }
  return { action: 'PROCEED', estimateUsd };
}

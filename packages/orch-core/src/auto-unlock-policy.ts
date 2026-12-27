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

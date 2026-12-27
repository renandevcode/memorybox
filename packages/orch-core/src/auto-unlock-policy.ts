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

export type AmbiguityCategory = 'technical' | 'product' | 'public_contract' | 'security';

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
  if (input.category !== 'technical') {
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

import { DeclarativeGuardrailRuleSchema, type DeclarativeGuardrailRule } from './schema.js';
import { STAGE1_RULE_DATA } from './rules-data.js';

/** Validated once at load (Zod). Runtime consumers that avoid Zod use rules-data.ts directly. */
export const STAGE1_GUARDRAIL_RULES: readonly DeclarativeGuardrailRule[] = Object.freeze(
  STAGE1_RULE_DATA.map((rule) => DeclarativeGuardrailRuleSchema.parse(rule)),
);

export function validateDeclarativeGuardrailRules(rules: readonly unknown[]):
  | { readonly ok: true; readonly rules: readonly DeclarativeGuardrailRule[] }
  | {
      readonly ok: false;
      readonly errors: readonly string[];
    } {
  const validated: DeclarativeGuardrailRule[] = [];
  const errors: string[] = [];

  for (let i = 0; i < rules.length; i += 1) {
    const parsed = DeclarativeGuardrailRuleSchema.safeParse(rules[i]);
    if (!parsed.success) {
      errors.push(`Rule[${i}]: ${parsed.error.issues.map((iss) => iss.message).join('; ')}`);
    } else {
      validated.push(parsed.data);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, rules: validated };
}

import { z } from 'zod';

/**
 * Closed declarative guardrail kinds (Stage 1 — zero LLM-generated executable code).
 */
export const GuardrailKindSchema = z.enum([
  'forbidden_pattern',
  'protected_path',
  'forbidden_command',
  'pinned_version',
  'zod_semantic_guard',
]);
export type GuardrailKind = z.infer<typeof GuardrailKindSchema>;

/**
 * Stage 1 enforces warn-only mode strictly (never blocks tool calls or turn stops).
 */
export const GuardrailModeSchema = z.enum(['warn']);
export type GuardrailMode = z.infer<typeof GuardrailModeSchema>;

export const GuardrailSurfaceSchema = z.enum(['shell_command', 'git_diff']);
export type GuardrailSurface = z.infer<typeof GuardrailSurfaceSchema>;

export const DeclarativePatternSpecSchema = z
  .object({
    regex: z.string().min(1),
    flags: z
      .string()
      .regex(/^[imsu]*$/)
      .optional(),
  })
  .strict();
export type DeclarativePatternSpec = z.infer<typeof DeclarativePatternSpecSchema>;

/**
 * Strictly declarative guardrail rule data (no scripts, no eval, no shell execution).
 */
export const DeclarativeGuardrailRuleSchema = z
  .object({
    id: z.string().regex(/^[A-Z0-9_]+$/),
    title: z.string().min(1).max(160),
    kind: GuardrailKindSchema,
    mode: GuardrailModeSchema,
    surfaces: z.array(GuardrailSurfaceSchema).min(1),
    path_globs: z.array(z.string().min(1)).optional(),
    forbidden_paths: z.array(DeclarativePatternSpecSchema).optional(),
    command_patterns: z.array(DeclarativePatternSpecSchema).optional(),
    command_allow_patterns: z.array(DeclarativePatternSpecSchema).optional(),
    require_missing_package_json: z.boolean().optional(),
    diff_added_patterns: z.array(DeclarativePatternSpecSchema).optional(),
    diff_line_allow_patterns: z.array(DeclarativePatternSpecSchema).optional(),
    diff_file_allow_patterns: z.array(DeclarativePatternSpecSchema).optional(),
    pinned_min_version: z.string().min(1).optional(),
    message: z.string().min(1).max(320),
    remediation: z.string().min(1).max(320),
    stage0_evidence: z.string().min(1).max(200),
  })
  .strict();
export type DeclarativeGuardrailRule = z.infer<typeof DeclarativeGuardrailRuleSchema>;

export interface GuardrailWarning {
  readonly rule_id: string;
  readonly kind: GuardrailKind;
  readonly mode: GuardrailMode;
  readonly surface: GuardrailSurface;
  readonly file_path: string | null;
  readonly line_number: number | null;
  readonly snippet_redacted: string;
  readonly message: string;
  readonly remediation: string;
}

export interface GuardrailEvaluationResult {
  readonly surface: GuardrailSurface;
  readonly mode: GuardrailMode;
  readonly rules_checked: number;
  readonly warnings: readonly GuardrailWarning[];
}

export const GuardrailStatsRecordSchema = z
  .object({
    schema_version: z.literal(1),
    updated_at: z.string().min(1),
    total_evaluations: z.number().int().nonnegative(),
    total_warnings: z.number().int().nonnegative(),
    by_surface: z.record(z.string(), z.number().int().nonnegative()),
    by_rule: z.record(
      z.string(),
      z.object({
        warnings: z.number().int().nonnegative(),
        last_triggered_at: z.string().min(1),
        last_snippet_redacted: z.string(),
      }),
    ),
  })
  .strict();
export type GuardrailStatsRecord = z.infer<typeof GuardrailStatsRecordSchema>;

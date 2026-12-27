import { z } from 'zod';
import {
  CommitShaSchema,
  IsoUtcDatetimeSchema,
  SchemaVersionSchema,
  UlidSchema,
} from './common.js';
import { AuthoritySchema } from './provenance.js';

/**
 * Named gate catalog identifier (never arbitrary shell syntax).
 */
export const GATE_ID_REGEX = /^[a-z][a-z0-9._:-]{1,63}$/;
export const GateIdSchema = z
  .string()
  .regex(
    GATE_ID_REGEX,
    'Acceptance check cmd must reference a named gate_id from the gate catalog (no spaces or shell syntax)',
  );
export type GateId = z.infer<typeof GateIdSchema>;

export const AcceptanceCheckSchema = z.object({
  id: z.string().min(1).optional(),
  cmd: GateIdSchema,
  description: z.string().min(1).optional(),
  args: z.record(z.string().min(1), z.union([z.string(), z.number(), z.boolean()])).optional(),
  required: z.boolean().default(true),
});
export type AcceptanceCheck = z.infer<typeof AcceptanceCheckSchema>;

export const KNOWN_AUTHORIZED_EFFECTS = [
  'add_dependency',
  'schema_migration',
  'modify_protected_test',
  'modify_gate_config',
  'network_access',
  'env_change',
] as const;
export const KnownAuthorizedEffectSchema = z.enum(KNOWN_AUTHORIZED_EFFECTS);
export type KnownAuthorizedEffect = z.infer<typeof KnownAuthorizedEffectSchema>;

export const AuthorizedEffectSchema = z.union([
  KnownAuthorizedEffectSchema,
  z.string().regex(/^[a-z][a-z0-9_:-]{1,63}$/, 'Invalid authorized_effect identifier'),
]);
export type AuthorizedEffect = z.infer<typeof AuthorizedEffectSchema>;

export const RISK_LEVELS = [0, 1, 2, 3] as const;
export const RiskLevelSchema = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const CHECKER_MODES = ['exogenous', 'same_provider_clean_session'] as const;
export const CheckerModeSchema = z.enum(CHECKER_MODES);
export type CheckerMode = z.infer<typeof CheckerModeSchema>;

export const PlanConstraintSchema = z.object({
  id: z.string().min(1),
  authority: AuthoritySchema,
  text: z.string().min(1),
  source_ref: z.string().min(1).optional(),
});
export type PlanConstraint = z.infer<typeof PlanConstraintSchema>;

export const PlanTaskSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  objective: z.string().min(1),
  non_goals: z.array(z.string().min(1)),
  depends_on: z.array(z.string().min(1)),
  touches_paths: z.array(z.string().min(1)).min(1),
  forbidden_paths: z.array(z.string().min(1)),
  acceptance: z.array(AcceptanceCheckSchema).min(1),
  authorized_effects: z.array(AuthorizedEffectSchema).default([]),
  risk_override: RiskLevelSchema.optional(),
  max_repair_attempts: z.number().int().nonnegative(),
  max_wall_minutes: z.number().int().positive(),
  max_idle_minutes: z.number().int().positive(),
  max_model_calls: z.number().int().positive(),
});
export type PlanTask = z.infer<typeof PlanTaskSchema>;

export const PlanSpecSchema = z
  .object({
    schema_version: SchemaVersionSchema,
    plan_id: z.string().min(1),
    version: z.number().int().min(1),
    work_item_id: UlidSchema.optional(),
    repo_path: z.string().min(1),
    base_ref: z.string().min(1),
    base_sha: CommitShaSchema,
    checker_mode: CheckerModeSchema.optional(),
    constraints: z.array(PlanConstraintSchema),
    authorized_effects: z.array(AuthorizedEffectSchema).default([]),
    tasks: z.array(PlanTaskSchema).min(1),
  })
  .superRefine((plan, ctx) => {
    const taskIds = new Set<string>();
    for (let i = 0; i < plan.tasks.length; i += 1) {
      const task = plan.tasks[i]!;
      if (taskIds.has(task.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate task id "${task.id}"`,
          path: ['tasks', i, 'id'],
        });
      }
      taskIds.add(task.id);
    }

    for (let i = 0; i < plan.tasks.length; i += 1) {
      const task = plan.tasks[i]!;
      for (let j = 0; j < task.depends_on.length; j += 1) {
        const dep = task.depends_on[j]!;
        if (dep === task.id) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Task "${task.id}" cannot depend on itself`,
            path: ['tasks', i, 'depends_on', j],
          });
        } else if (!taskIds.has(dep)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Task "${task.id}" depends on unknown task "${dep}"`,
            path: ['tasks', i, 'depends_on', j],
          });
        }
      }
    }
  });
export type PlanSpec = z.infer<typeof PlanSpecSchema>;

export const WORKER_QUESTION_CATEGORIES = [
  'implementation',
  'architecture',
  'product',
  'permission',
  'risk',
] as const;
export const WorkerQuestionCategorySchema = z.enum(WORKER_QUESTION_CATEGORIES);
export type WorkerQuestionCategory = z.infer<typeof WorkerQuestionCategorySchema>;

export const WorkerQuestionOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1).optional(),
});
export type WorkerQuestionOption = z.infer<typeof WorkerQuestionOptionSchema>;

export const WorkerQuestionSchema = z
  .object({
    question_id: z.string().min(1),
    execution_id: z.string().min(1),
    category: WorkerQuestionCategorySchema,
    question: z.string().min(1),
    options: z.array(WorkerQuestionOptionSchema).min(2).max(3),
    affected_paths: z.array(z.string().min(1)),
    evidence_refs: z.array(z.string().min(1)),
  })
  .superRefine((q, ctx) => {
    const ids = new Set<string>();
    for (let i = 0; i < q.options.length; i += 1) {
      const opt = q.options[i]!;
      if (ids.has(opt.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate option id "${opt.id}"`,
          path: ['options', i, 'id'],
        });
      }
      ids.add(opt.id);
    }
  });
export type WorkerQuestion = z.infer<typeof WorkerQuestionSchema>;

export const DecisionRequestSchema = WorkerQuestionSchema;
export type DecisionRequest = WorkerQuestion;

export const CHECKER_VERDICTS = [
  'APPROVED',
  'REJECTED_WITH_EVIDENCE',
  'CONCERNS',
  'UNAVAILABLE',
] as const;
export const CheckerVerdictSchema = z.enum(CHECKER_VERDICTS);
export type CheckerVerdict = z.infer<typeof CheckerVerdictSchema>;

export const CheckerEvidenceSchema = z
  .object({
    file: z.string().min(1).optional(),
    line: z.number().int().positive().optional(),
    command_or_test: z.string().min(1).optional(),
    violation: z.string().min(1),
  })
  .refine((ev) => ev.file !== undefined || ev.command_or_test !== undefined, {
    message: 'Checker evidence must anchor at least a file path or a reproducible command_or_test',
    path: ['file'],
  });
export type CheckerEvidence = z.infer<typeof CheckerEvidenceSchema>;

/**
 * Categoria da ambiguidade apontada pelo Checker (auto-destrave, F3.4).
 * Ausente/inválida = fail-closed: nunca aciona auto-destrave.
 */
export const AmbiguityCategorySchema = z.enum([
  'technical_implementation',
  'product',
  'public_contract',
  'security',
]);
export type AmbiguityCategory = z.infer<typeof AmbiguityCategorySchema>;

export const CheckerResultSchema = z
  .object({
    verdict: CheckerVerdictSchema,
    scope_compliant: z.boolean(),
    summary: z.string().min(1),
    evidence: z.array(CheckerEvidenceSchema).default([]),
    concerns: z.array(z.string().min(1)).default([]),
    unavailable_reason: z.string().min(1).optional(),
    ambiguity_category: AmbiguityCategorySchema.optional(),
  })
  .superRefine((result, ctx) => {
    if (result.verdict === 'REJECTED_WITH_EVIDENCE' && result.evidence.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'REJECTED_WITH_EVIDENCE requires at least one reproducible evidence item',
        path: ['evidence'],
      });
    }
    if (result.verdict === 'APPROVED' && !result.scope_compliant) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'APPROVED verdict requires scope_compliant === true',
        path: ['scope_compliant'],
      });
    }
    if (result.verdict === 'UNAVAILABLE' && result.unavailable_reason === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'UNAVAILABLE verdict requires unavailable_reason',
        path: ['unavailable_reason'],
      });
    }
  });
export type CheckerResult = z.infer<typeof CheckerResultSchema>;

export const APPROVAL_TARGET_TYPES = ['plan', 'decision', 'quarantine'] as const;
export const ApprovalTargetTypeSchema = z.enum(APPROVAL_TARGET_TYPES);
export type ApprovalTargetType = z.infer<typeof ApprovalTargetTypeSchema>;

export const APPROVAL_CHANNELS = ['telegram', 'interactive_verified'] as const;
export const ApprovalChannelSchema = z.enum(APPROVAL_CHANNELS);
export type ApprovalChannel = z.infer<typeof ApprovalChannelSchema>;

export const APPROVAL_STATUSES = ['OPEN', 'APPROVED', 'DENIED', 'EXPIRED'] as const;
export const ApprovalStatusSchema = z.enum(APPROVAL_STATUSES);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalChallengeSchema = z.object({
  challenge_id: z.string().min(1),
  target_type: ApprovalTargetTypeSchema,
  content_hash: z.string().min(1),
  nonce: z.string().min(16),
  required_channel: ApprovalChannelSchema,
  expires_at: IsoUtcDatetimeSchema,
  status: ApprovalStatusSchema,
});
export type ApprovalChallenge = z.infer<typeof ApprovalChallengeSchema>;

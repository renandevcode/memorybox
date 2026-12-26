import { z } from 'zod';
import {
  AcceptanceCheckSchema,
  AuthorizedEffectSchema,
  CheckerModeSchema,
  CommitShaSchema,
  ContentHashSchema,
  IsoUtcDatetimeSchema,
  PlanConstraintSchema,
  PlanTaskSchema,
  RiskLevelSchema,
  UlidSchema,
} from '@memorybox/contracts';

const id = z.string().min(1);

const CardDraftInputSchema = z
  .object({
    card_number: z.number().int().positive().optional(),
    id: id.optional(),
    title: id,
    goal: id,
    done_when: z.array(AcceptanceCheckSchema).optional(),
    depends_on: z.array(z.union([id, z.number().int().positive()])).optional(),
    touches_paths: z.array(id).min(1),
    out_of_scope: z.union([z.string(), z.array(z.string())]).optional(),
    forbidden_paths: z.array(id).optional(),
    authorized_effects: z.array(AuthorizedEffectSchema).optional(),
    risk_override: RiskLevelSchema.optional(),
    budget: z
      .object({
        max_minutes: z.number().int().positive().optional(),
        max_attempts: z.number().int().nonnegative().optional(),
      })
      .strict()
      .optional(),
    max_idle_minutes: z.number().int().positive().optional(),
    max_model_calls: z.number().int().positive().optional(),
  })
  .strict();

const AnticipatedQuestionInputSchema = z
  .object({
    question: z.string().min(1),
    suggested_default: z.string().min(1),
    answer: z.string().optional(),
  })
  .strict();

export const PlanDraftInputSchema = z
  .object({
    plan_id: id.optional(),
    version: z.number().int().positive().optional(),
    work_item_id: UlidSchema.optional(),
    repo_path: id,
    base_ref: id.optional(),
    base_sha: CommitShaSchema.optional(),
    checker_mode: CheckerModeSchema.optional(),
    constraints: z.array(PlanConstraintSchema).optional(),
    authorized_effects: z.array(AuthorizedEffectSchema).optional(),
    fetch_memory_constraints: z.boolean().optional(),
    create_initial_commit: z.boolean().optional(),
    anticipated_questions: z.array(AnticipatedQuestionInputSchema).optional(),
    tasks: z
      .array(
        PlanTaskSchema.partial()
          .required({
            id: true,
            title: true,
            objective: true,
            touches_paths: true,
          })
          .strict(),
      )
      .min(1)
      .optional(),
    cards: z.array(CardDraftInputSchema).min(1).optional(),
  })
  .strict()
  .refine(
    (input) =>
      (input.tasks !== undefined && input.tasks.length > 0) ||
      (input.cards !== undefined && input.cards.length > 0),
    'Provide either tasks or sequential cards (#1..#N)',
  );

// Leave PlanSpec diagnostics (including DAG errors) to the shared linter.
const PlanInputBaseSchema = z
  .object({
    plan: z.record(z.unknown()).optional(),
    repo_path: id.optional(),
    spec_id: id.optional(),
  })
  .strict();
const hasPlanOrSpec = (input: { plan?: unknown; repo_path?: string; spec_id?: string }) =>
  input.plan !== undefined || (input.repo_path !== undefined && input.spec_id !== undefined);
export const PlanValidateInputSchema = PlanInputBaseSchema.refine(
  hasPlanOrSpec,
  'Provide a plan or a repository and spec id',
);
export const PlanSubmitInputSchema = PlanInputBaseSchema.extend({
  challenge_id: id.optional(),
  acknowledge_uncommitted: z.boolean().optional(),
})
  .strict()
  .refine(hasPlanOrSpec, 'Provide a plan or a repository and spec id');
export const PlanStatusInputSchema = z
  .object({
    plan_id: id.optional(),
    challenge_id: id.optional(),
    spec_hash: ContentHashSchema.optional(),
  })
  .strict();

export const RunTargetInputSchema = z
  .object({ run_id: id.optional(), plan_id: id.optional() })
  .strict()
  .refine(
    (input) => input.run_id !== undefined || input.plan_id !== undefined,
    'Provide a run or plan to operate on',
  );

export const RunWatchStatusInputSchema = z
  .object({
    plan_id: id.optional(),
    short: z.boolean().optional(),
  })
  .strict();

export const OrchDoctorInputSchema = z
  .object({
    repo_path: id.optional(),
    socket_path: id.optional(),
    include_text: z.boolean().optional(),
  })
  .strict();

export const OrchDigestInputSchema = z
  .object({
    plan_id: id.optional(),
    since: IsoUtcDatetimeSchema.optional(),
    include_text: z.boolean().optional(),
  })
  .strict();
export const ProviderPolicyInputSchema = z
  .object({
    allowed_providers: z.array(id).default([]),
    excluded_providers: z.array(id).default([]),
    preferred_order: z.array(id).default([]),
  })
  .strict();

export const CouncilTriggerInputSchema = z
  .object({
    paths: z.array(z.string().max(300)).max(100).default([]),
    text: z.string().max(4_000).default(''),
    domains: z.array(z.string().max(120)).max(20).default([]),
  })
  .strict();

export const CouncilConveneInputSchema = z
  .object({
    explicit_user_request: z.literal(true),
    brief: z
      .object({
        problem: z.string().min(1).max(4_000),
        expected_results: z.array(z.string().max(500)).max(12),
        constraints: z.array(z.string().max(500)).max(20),
        invariants: z.array(z.string().max(500)).max(20),
        evidence: z.array(z.string().max(1_000)).max(20),
      })
      .strict(),
  })
  .strict();

export const CouncilStatusInputSchema = z.object({ session_id: id }).strict();

export const CouncilResolveInputSchema = z
  .object({
    explicit_user_choice: z.literal(true),
    session_id: id,
    choice: z.string().trim().min(1).max(1_000),
    justification: z.string().trim().min(1).max(2_000),
    memorybox_rule: z
      .object({
        title: z.string().trim().min(1).max(200),
        body_md: z.string().trim().min(1).max(2_000),
        related_paths: z.array(z.string().min(1).max(300)).max(50).default([]),
      })
      .strict()
      .optional(),
  })
  .strict();

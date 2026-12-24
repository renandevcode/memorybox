import { z } from 'zod';
import {
  AuthorizedEffectSchema,
  CommitShaSchema,
  ContentHashSchema,
  PlanConstraintSchema,
  PlanTaskSchema,
  UlidSchema,
} from '@memorybox/contracts';

const id = z.string().min(1);
export const PlanDraftInputSchema = z
  .object({
    plan_id: id.optional(),
    version: z.number().int().positive().optional(),
    work_item_id: UlidSchema.optional(),
    repo_path: id,
    base_ref: id.optional(),
    base_sha: CommitShaSchema.optional(),
    constraints: z.array(PlanConstraintSchema).optional(),
    authorized_effects: z.array(AuthorizedEffectSchema).optional(),
    fetch_memory_constraints: z.boolean().optional(),
    create_initial_commit: z.boolean().optional(),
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
      .min(1),
  })
  .strict();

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

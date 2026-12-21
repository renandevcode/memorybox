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
export const PlanValidateInputSchema = z.object({ plan: z.record(z.unknown()) }).strict();
export const PlanSubmitInputSchema = PlanValidateInputSchema.extend({
  challenge_id: id.optional(),
}).strict();
export const PlanStatusInputSchema = z
  .object({
    plan_id: id.optional(),
    challenge_id: id.optional(),
    spec_hash: ContentHashSchema.optional(),
  })
  .strict();

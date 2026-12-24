import { z } from 'zod';
import { CommitShaSchema, SchemaVersionSchema } from './common.js';
import { ExecutionIdentitySchema, PrincipalSchema, ProcessingPolicySchema } from './identity.js';
import { WorkItemRefSchema } from './work-item.js';

export const CONTEXT_DEGRADATION_REASONS = [
  'MEMORY_UNAVAILABLE',
  'INDEX_STALE',
  'PROJECTION_LAG',
  'TOKEN_BUDGET_EXCEEDED',
  'DEADLINE_EXCEEDED',
  'AUTHORIZATION_UNAVAILABLE',
  'MANDATORY_POLICY_MISSING',
] as const;
export const ContextDegradationSchema = z.enum(CONTEXT_DEGRADATION_REASONS);
export type ContextDegradation = z.infer<typeof ContextDegradationSchema>;

export const BLOCKING_AUTONOMOUS_DEGRADATIONS = [
  'AUTHORIZATION_UNAVAILABLE',
  'MANDATORY_POLICY_MISSING',
] as const satisfies readonly ContextDegradation[];

export function isBlockingAutonomousDegradation(reason: ContextDegradation): boolean {
  return reason === 'AUTHORIZATION_UNAVAILABLE' || reason === 'MANDATORY_POLICY_MISSING';
}

export const CONTEXT_ABSTENTION_REASONS = ['NO_APPLICABLE_CONTEXT'] as const;
export const ContextAbstentionReasonSchema = z.enum(CONTEXT_ABSTENTION_REASONS);
export type ContextAbstentionReason = z.infer<typeof ContextAbstentionReasonSchema>;

export const ObservedSequenceMapSchema = z.record(
  z.string().min(1),
  z.number().int().nonnegative(),
);
export type ObservedSequenceMap = z.infer<typeof ObservedSequenceMapSchema>;

export const PrepareContextRepositorySchema = z.object({
  base_sha: CommitShaSchema,
  workspace_digest: z.string().min(1).optional(),
  touches_paths: z.array(z.string().min(1)),
});
export type PrepareContextRepository = z.infer<typeof PrepareContextRepositorySchema>;

export const PrepareContextRequestSchema = z.object({
  schema_version: SchemaVersionSchema,
  principal: PrincipalSchema,
  execution: ExecutionIdentitySchema,
  work_item: WorkItemRefSchema,
  objective: z.string().min(1),
  acceptance_criteria: z.array(z.string().min(1)),
  repository: PrepareContextRepositorySchema,
  token_budget: z.number().int().positive(),
  deadline_ms: z.number().int().positive().default(300),
  min_observed_sequence: ObservedSequenceMapSchema.optional(),
  processing_policy: ProcessingPolicySchema,
});
export type PrepareContextRequest = z.infer<typeof PrepareContextRequestSchema>;

export const PrepareContextResponseSchema = z.object({
  schema_version: SchemaVersionSchema,
  snapshot_id: z.string().min(1),
  briefing: z.string(),
  briefing_hash: z.string().min(1),
  knowledge_revision: z.string().min(1),
  policy_revision: z.string().min(1),
  code_index_revision: z.string().min(1).optional(),
  observed_sequence: ObservedSequenceMapSchema,
  fact_ids: z.array(z.string().min(1)),
  symbols: z.array(z.string().min(1)),
  degradation_reasons: z.array(ContextDegradationSchema),
  warnings: z.array(z.string()),
  abstained: z.boolean().optional(),
  abstention_reason: ContextAbstentionReasonSchema.optional(),
});
export type PrepareContextResponse = z.infer<typeof PrepareContextResponseSchema>;

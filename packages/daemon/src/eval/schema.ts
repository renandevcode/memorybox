import {
  AGENT_KINDS,
  BOOTSTRAP_MAX_TOKENS,
  CLIENT_KINDS,
  CommitShaSchema,
  EPISTEMIC_TYPES,
  IsoUtcDatetimeSchema,
  LIFECYCLE_STATES,
  ORIGINS,
  SCOPES,
} from '@memorybox/core';
import { z } from 'zod';

export const EVAL_CATEGORIES = [
  'search_positive',
  'negative_guardrails',
  'bootstrap_delta',
] as const;

export type EvalCategory = (typeof EVAL_CATEGORIES)[number];

export const EvalCategorySchema = z.enum(EVAL_CATEGORIES);

export const ALERT_PREFIXES = ['[CONTESTED]', '[SUPERSEDED]', '[EXPIRED]', '[REJECTED]'] as const;
export type AlertPrefix = (typeof ALERT_PREFIXES)[number];
export const AlertPrefixSchema = z.enum(ALERT_PREFIXES);

export const EvalRepoFixtureSchema = z.object({
  key: z.string().min(1).max(64),
  repo_path: z.string().min(1).max(256),
});

export type EvalRepoFixture = z.infer<typeof EvalRepoFixtureSchema>;

export const EvalSessionFixtureSchema = z.object({
  key: z.string().min(1).max(64),
  client_kind: z.enum(CLIENT_KINDS),
  user_id: z.string().min(1).max(128),
  tenant_id: z.string().min(1).max(128).nullable(),
  allowed_scopes: z.array(z.enum(SCOPES)).min(1),
  allowed_repo_keys: z.array(z.string().min(1)).nullable(),
});

export type EvalSessionFixture = z.infer<typeof EvalSessionFixtureSchema>;

export const EvalCorpusItemSchema = z.object({
  key: z.string().min(1).max(80),
  scope: z.enum(SCOPES),
  tenant_id: z.string().min(1).max(128).nullable(),
  repo_key: z.string().min(1).max(64).nullable(),
  epistemic_type: z.enum(EPISTEMIC_TYPES),
  lifecycle: z.enum(LIFECYCLE_STATES),
  origin: z.enum(ORIGINS),
  title: z.string().min(1).max(240),
  summary: z.string().min(1).max(280),
  body_md: z.string().min(1),
  valid_from: IsoUtcDatetimeSchema,
  valid_to: IsoUtcDatetimeSchema.nullable().default(null),
  replaces_key: z.string().min(1).max(80).nullable().default(null),
  related_paths: z.array(z.string().min(1)).default([]),
  commit_sha: CommitShaSchema.nullable().default(null),
  provenance: z.object({
    author_id: z.string().min(1),
    source_ref: z.string().min(1),
    reviewed_by: z.string().min(1).optional(),
  }),
  updated_at: IsoUtcDatetimeSchema,
});

export type EvalCorpusItem = z.infer<typeof EvalCorpusItemSchema>;

export const EvalHandoffFixtureSchema = z.object({
  key: z.string().min(1).max(80),
  repo_key: z.string().min(1).max(64),
  agent_from: z.enum(AGENT_KINDS),
  branch: z.string().min(1).max(120),
  head_sha: CommitShaSchema,
  diff_stat: z.string(),
  modified_files: z.array(z.string()).default([]),
  failing_checks: z.array(z.string()).default([]),
  summary: z.string().min(1),
  next_steps: z.array(z.string()).default([]),
  open_questions: z.array(z.string()).default([]),
  blockers: z.array(z.string()).default([]),
  created_at: IsoUtcDatetimeSchema,
});

export type EvalHandoffFixture = z.infer<typeof EvalHandoffFixtureSchema>;

export const EvalSearchExpectationSchema = z.object({
  required_keys: z.array(z.string().min(1)).default([]),
  expected_top_key: z.string().min(1).optional(),
  forbidden_keys: z.array(z.string().min(1)).default([]),
  expected_epistemic_types: z.record(z.string().min(1), z.enum(EPISTEMIC_TYPES)).default({}),
  forbidden_epistemic_types: z.array(z.enum(EPISTEMIC_TYPES)).default([]),
  expected_scopes: z.record(z.string().min(1), z.enum(SCOPES)).default({}),
  min_results: z.number().int().nonnegative().optional(),
  max_results: z.number().int().nonnegative().optional(),
  expect_empty: z.boolean().optional(),
});

export type EvalSearchExpectation = z.infer<typeof EvalSearchExpectationSchema>;

export const EvalSearchCaseSchema = z.object({
  id: z.string().min(1).max(32),
  title: z.string().min(1).max(200),
  category: EvalCategorySchema,
  critical: z.boolean().default(false),
  kind: z.literal('memory_search'),
  session_key: z.string().min(1).max(64),
  repo_key: z.string().min(1).max(64).optional(),
  query: z.string().min(1).max(500),
  scope: z.enum(SCOPES).optional(),
  epistemic_types: z.array(z.enum(EPISTEMIC_TYPES)).min(1).optional(),
  limit: z.number().int().min(1).max(20).optional(),
  expect: EvalSearchExpectationSchema,
});

export type EvalSearchCase = z.infer<typeof EvalSearchCaseSchema>;

export const EvalBootstrapMutationSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('add_item'),
    item: EvalCorpusItemSchema,
  }),
  z.object({
    type: z.literal('transition_lifecycle'),
    target_key: z.string().min(1).max(80),
    new_lifecycle: z.enum(LIFECYCLE_STATES),
    updated_at: IsoUtcDatetimeSchema,
    valid_to: IsoUtcDatetimeSchema.nullable().optional(),
  }),
  z.object({
    type: z.literal('supersede_item'),
    target_key: z.string().min(1).max(80),
    replacement_item: EvalCorpusItemSchema,
    updated_at: IsoUtcDatetimeSchema,
  }),
  z.object({
    type: z.literal('expire_valid_to'),
    target_key: z.string().min(1).max(80),
    valid_to: IsoUtcDatetimeSchema,
    updated_at: IsoUtcDatetimeSchema.optional(),
  }),
  z.object({
    type: z.literal('advance_clock'),
    to_iso: IsoUtcDatetimeSchema,
  }),
  z.object({
    type: z.literal('add_stress_items'),
    repo_key: z.string().min(1).max(64),
    tenant_id: z.string().min(1).max(128).nullable(),
    count: z.number().int().min(1).max(100),
    updated_at: IsoUtcDatetimeSchema,
    large_handoff: z.boolean().default(false),
  }),
]);

export type EvalBootstrapMutation = z.infer<typeof EvalBootstrapMutationSchema>;

export const EvalBootstrapStepSchema = z.object({
  agent: z.enum(AGENT_KINDS),
  session_key: z.string().min(1).max(64),
  repo_key: z.string().min(1).max(64),
  since_receipt_ref: z.enum(['previous', 'step_0', 'other_repo', 'nonexistent']).optional(),
  other_repo_key: z.string().min(1).max(64).optional(),
  mutations_before: z.array(EvalBootstrapMutationSchema).default([]),
});

export type EvalBootstrapStep = z.infer<typeof EvalBootstrapStepSchema>;

export const EvalBootstrapExpectationSchema = z.object({
  max_tokens: z.number().int().min(1).max(BOOTSTRAP_MAX_TOKENS).default(BOOTSTRAP_MAX_TOKENS),
  max_tokens_ratio_vs_first: z.number().positive().max(1).optional(),
  required_delta_keys: z.array(z.string().min(1)).default([]),
  forbidden_delta_keys: z.array(z.string().min(1)).default([]),
  expect_delta_empty: z.boolean().optional(),
  min_delta_count: z.number().int().nonnegative().optional(),
  max_delta_count: z.number().int().nonnegative().optional(),
  expect_handoff_present: z.boolean().optional(),
  strict_epistemic_order: z.boolean().default(false),
  required_alert_prefixes: z.array(AlertPrefixSchema).default([]),
  required_alert_keys: z.array(z.string().min(1)).default([]),
  forbidden_alert_keys: z.array(z.string().min(1)).default([]),
  expect_receipt_recorded: z.boolean().default(true),
});

export type EvalBootstrapExpectation = z.infer<typeof EvalBootstrapExpectationSchema>;

export const EvalBootstrapCaseSchema = z.object({
  id: z.string().min(1).max(32),
  title: z.string().min(1).max(200),
  category: EvalCategorySchema,
  critical: z.boolean().default(false),
  kind: z.literal('context_bootstrap'),
  steps: z.array(EvalBootstrapStepSchema).min(1),
  expect: EvalBootstrapExpectationSchema,
});

export type EvalBootstrapCase = z.infer<typeof EvalBootstrapCaseSchema>;

export const EvalCaseSchema = z.discriminatedUnion('kind', [
  EvalSearchCaseSchema,
  EvalBootstrapCaseSchema,
]);

export type EvalCase = z.infer<typeof EvalCaseSchema>;

export const GoldenEvalDatasetSchema = z
  .object({
    schema_version: z.literal('1.0'),
    name: z.string().min(1).max(120),
    description: z.string().min(1).max(500),
    as_of: IsoUtcDatetimeSchema,
    repos: z.array(EvalRepoFixtureSchema).min(1),
    sessions: z.array(EvalSessionFixtureSchema).min(1),
    corpus: z.array(EvalCorpusItemSchema).min(1),
    handoffs: z.array(EvalHandoffFixtureSchema).default([]),
    cases: z.array(EvalCaseSchema).min(1),
  })
  .superRefine((data, ctx) => {
    const checkUnique = (keys: readonly string[], fieldPath: string): Set<string> => {
      const seen = new Set<string>();
      for (const [idx, key] of keys.entries()) {
        if (seen.has(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Duplicate key "${key}" in ${fieldPath}`,
            path: [fieldPath, idx],
          });
        }
        seen.add(key);
      }
      return seen;
    };

    const repoKeys = checkUnique(
      data.repos.map((r) => r.key),
      'repos',
    );
    const sessionKeys = checkUnique(
      data.sessions.map((s) => s.key),
      'sessions',
    );
    checkUnique(
      data.corpus.map((c) => c.key),
      'corpus',
    );
    checkUnique(
      data.cases.map((c) => c.id),
      'cases',
    );

    for (const [idx, session] of data.sessions.entries()) {
      if (session.allowed_repo_keys !== null) {
        for (const repoKey of session.allowed_repo_keys) {
          if (!repoKeys.has(repoKey)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `Unknown repo_key "${repoKey}" in session "${session.key}"`,
              path: ['sessions', idx, 'allowed_repo_keys'],
            });
          }
        }
      }
    }

    for (const [idx, item] of data.corpus.entries()) {
      if (item.repo_key !== null && !repoKeys.has(item.repo_key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Unknown repo_key "${item.repo_key}" in corpus item "${item.key}"`,
          path: ['corpus', idx, 'repo_key'],
        });
      }
      if (item.scope === 'personal' && item.tenant_id !== null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Personal corpus item "${item.key}" must have tenant_id = null`,
          path: ['corpus', idx, 'tenant_id'],
        });
      }
    }

    for (const [idx, handoff] of data.handoffs.entries()) {
      if (!repoKeys.has(handoff.repo_key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Unknown repo_key "${handoff.repo_key}" in handoff "${handoff.key}"`,
          path: ['handoffs', idx, 'repo_key'],
        });
      }
    }

    for (const [idx, evalCase] of data.cases.entries()) {
      if (evalCase.kind === 'memory_search') {
        if (!sessionKeys.has(evalCase.session_key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Unknown session_key "${evalCase.session_key}" in case "${evalCase.id}"`,
            path: ['cases', idx, 'session_key'],
          });
        }
        if (evalCase.repo_key !== undefined && !repoKeys.has(evalCase.repo_key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Unknown repo_key "${evalCase.repo_key}" in case "${evalCase.id}"`,
            path: ['cases', idx, 'repo_key'],
          });
        }
      } else {
        for (const [stepIdx, step] of evalCase.steps.entries()) {
          if (!sessionKeys.has(step.session_key)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `Unknown session_key "${step.session_key}" in case "${evalCase.id}" step ${stepIdx}`,
              path: ['cases', idx, 'steps', stepIdx, 'session_key'],
            });
          }
          if (!repoKeys.has(step.repo_key)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `Unknown repo_key "${step.repo_key}" in case "${evalCase.id}" step ${stepIdx}`,
              path: ['cases', idx, 'steps', stepIdx, 'repo_key'],
            });
          }
          if (step.other_repo_key !== undefined && !repoKeys.has(step.other_repo_key)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `Unknown other_repo_key "${step.other_repo_key}" in case "${evalCase.id}" step ${stepIdx}`,
              path: ['cases', idx, 'steps', stepIdx, 'other_repo_key'],
            });
          }
        }
      }
    }
  });

export type GoldenEvalDataset = z.infer<typeof GoldenEvalDatasetSchema>;

export const EvalCaseResultSchema = z.object({
  id: z.string(),
  title: z.string(),
  category: EvalCategorySchema,
  kind: z.enum(['memory_search', 'context_bootstrap']),
  critical: z.boolean(),
  passed: z.boolean(),
  duration_ms: z.number().nonnegative(),
  failures: z.array(z.string()),
  observed: z.record(z.string(), z.unknown()),
});

export type EvalCaseResult = z.infer<typeof EvalCaseResultSchema>;

export const EvalCategorySummarySchema = z.object({
  category: EvalCategorySchema,
  total: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  accuracy: z.number().min(0).max(1),
});

export type EvalCategorySummary = z.infer<typeof EvalCategorySummarySchema>;

export const EvalLatencyStatsSchema = z.object({
  total_ms: z.number().nonnegative(),
  mean_ms: z.number().nonnegative(),
  p50_ms: z.number().nonnegative(),
  p95_ms: z.number().nonnegative(),
  max_ms: z.number().nonnegative(),
});

export type EvalLatencyStats = z.infer<typeof EvalLatencyStatsSchema>;

export const EvalReportSchema = z.object({
  dataset_name: z.string(),
  dataset_path: z.string().nullable(),
  as_of: IsoUtcDatetimeSchema,
  min_accuracy: z.number().min(0).max(1),
  total: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  accuracy: z.number().min(0).max(1),
  critical_total: z.number().int().nonnegative(),
  critical_failed: z.number().int().nonnegative(),
  gate_passed: z.boolean(),
  gate_failure_reasons: z.array(z.string()),
  categories: z.array(EvalCategorySummarySchema),
  latency: EvalLatencyStatsSchema,
  results: z.array(EvalCaseResultSchema),
});

export type EvalReport = z.infer<typeof EvalReportSchema>;

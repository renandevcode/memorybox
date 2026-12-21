import { z } from 'zod';

export const PRINCIPAL_TYPES = ['human', 'orchestrator', 'agent'] as const;
export const PrincipalTypeSchema = z.enum(PRINCIPAL_TYPES);
export type PrincipalType = z.infer<typeof PrincipalTypeSchema>;

export const PrincipalSchema = z.object({
  principal_type: PrincipalTypeSchema,
  principal_id: z.string().min(1),
  tenant_id: z.string().min(1).optional(),
  workspace_id: z.string().min(1).optional(),
  grant_id: z.string().min(1).optional(),
});
export type Principal = z.infer<typeof PrincipalSchema>;

export const EXECUTION_ROLES = [
  'interactive',
  'planner',
  'architect',
  'maker',
  'checker',
  'integrator',
  'worker',
] as const;
export const ExecutionRoleSchema = z.enum(EXECUTION_ROLES);
export type ExecutionRole = z.infer<typeof ExecutionRoleSchema>;

export const KNOWN_PROVIDERS = ['claude-code', 'codex', 'antigravity'] as const;
export const KnownProviderSchema = z.enum(KNOWN_PROVIDERS);
export type KnownProvider = z.infer<typeof KnownProviderSchema>;

export const ProviderSchema = z.union([KnownProviderSchema, z.string().min(1)]);
export type Provider = z.infer<typeof ProviderSchema>;

export const ExecutionIdentitySchema = z.object({
  orchestrator_id: z.string().min(1).optional(),
  plan_id: z.string().min(1).optional(),
  task_id: z.string().min(1).optional(),
  run_id: z.string().min(1),
  attempt_id: z.string().min(1),
  execution_id: z.string().min(1),
  role: ExecutionRoleSchema,
  provider: ProviderSchema,
  model: z.string().min(1).optional(),
  cli_version: z.string().min(1).optional(),
});
export type ExecutionIdentity = z.infer<typeof ExecutionIdentitySchema>;

export const ProcessingPolicySchema = z
  .object({
    allowed_providers: z.array(z.string().min(1)),
    allowed_models: z.array(z.string().min(1)).optional(),
    local_only: z.boolean(),
    external_transmission_allowed: z.boolean(),
  })
  .refine((policy) => !(policy.local_only && policy.external_transmission_allowed), {
    message: 'local_only processing policy cannot allow external transmission',
    path: ['external_transmission_allowed'],
  });
export type ProcessingPolicy = z.infer<typeof ProcessingPolicySchema>;

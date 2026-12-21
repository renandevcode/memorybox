import { z } from 'zod';
import { GateStatusSchema } from './common.js';
import { CheckerVerdictSchema } from './plan.js';

export const MEMORY_EXPOSURE_MODES = ['injected', 'retrieved'] as const;
export const MemoryExposureModeSchema = z.enum(MEMORY_EXPOSURE_MODES);
export type MemoryExposureMode = z.infer<typeof MemoryExposureModeSchema>;

export const MemoryExposureSchema = z.object({
  execution_id: z.string().min(1),
  snapshot_id: z.string().min(1),
  fact_id: z.string().min(1),
  fact_version: z.number().int().positive(),
  reason: z.string().min(1),
  estimated_tokens: z.number().int().nonnegative(),
  model: z.string().min(1),
  exposure: MemoryExposureModeSchema,
});
export type MemoryExposure = z.infer<typeof MemoryExposureSchema>;

export const VerifiedOutcomeSchema = z.object({
  execution_id: z.string().min(1),
  gate_status: GateStatusSchema,
  failure_fingerprints: z.array(z.string().min(1)),
  checker_verdict: CheckerVerdictSchema,
  repair_count: z.number().int().nonnegative(),
  integrated: z.boolean(),
  input_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
  duration_ms: z.number().int().nonnegative(),
  first_pass_provisional: z.boolean(),
  first_pass_confirmed_7d: z.boolean().optional(),
});
export type VerifiedOutcome = z.infer<typeof VerifiedOutcomeSchema>;

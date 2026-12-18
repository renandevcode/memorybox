import { z } from 'zod';

export const IsoUtcDatetimeSchema = z.string().datetime({ offset: true });

export const CommitShaSchema = z
  .string()
  .regex(/^[0-9a-f]{7,40}$/i, 'Commit SHA must be 7 to 40 hexadecimal characters');

export const ProvenanceSchema = z.object({
  author_id: z.string().min(1),
  source_ref: z.string().min(1),
  session_id: z.string().min(1).nullable().optional(),
});

export type Provenance = z.infer<typeof ProvenanceSchema>;

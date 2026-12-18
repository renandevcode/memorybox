import { z } from 'zod';
import { AgentKindSchema } from '../enums.js';
import { ContentHashSchema } from '../hash.js';
import { UlidSchema } from '../ulid.js';
import { CommitShaSchema, IsoUtcDatetimeSchema } from './provenance.js';

export const HandoffPacketSchema = z.object({
  id: UlidSchema,
  repo_id: z.string().min(1),
  agent_from: AgentKindSchema,
  branch: z.string().min(1),
  head_sha: CommitShaSchema,
  diff_stat: z.string(),
  modified_files: z.array(z.string().min(1)).default([]),
  failing_checks: z.array(z.string().min(1)).default([]),
  summary: z.string().trim().min(1),
  next_steps: z.array(z.string().min(1)).default([]),
  open_questions: z.array(z.string().min(1)).default([]),
  blockers: z.array(z.string().min(1)).default([]),
  checksum: ContentHashSchema,
  created_at: IsoUtcDatetimeSchema,
});

export type HandoffPacket = z.infer<typeof HandoffPacketSchema>;

import { z } from 'zod';
import { AgentKindSchema } from '../enums.js';
import { ContentHashSchema } from '../hash.js';
import { UlidSchema } from '../ulid.js';
import { IsoUtcDatetimeSchema } from './provenance.js';

export const BOOTSTRAP_MAX_TOKENS = 1500;

export const MemoryReceiptSchema = z.object({
  id: UlidSchema,
  session_id: z.string().min(1),
  agent: AgentKindSchema,
  repo_id: z.string().min(1),
  handoff_id: UlidSchema.nullable().default(null),
  injected_item_ids: z.array(UlidSchema),
  token_count: z.number().int().min(0).max(BOOTSTRAP_MAX_TOKENS),
  bootstrap_hash: ContentHashSchema,
  created_at: IsoUtcDatetimeSchema,
});

export type MemoryReceipt = z.infer<typeof MemoryReceiptSchema>;

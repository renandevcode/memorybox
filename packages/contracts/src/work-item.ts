import { z } from 'zod';
import { UlidSchema } from './common.js';

export const WorkItemRefSchema = z.object({
  work_item_id: UlidSchema,
  workspace_id: z.string().min(1),
  repo_id: z.string().min(1),
  epoch: z.number().int().nonnegative().nullable(),
  title: z.string().min(1).optional(),
  touches_paths: z.array(z.string().min(1)).optional(),
});
export type WorkItemRef = z.infer<typeof WorkItemRefSchema>;

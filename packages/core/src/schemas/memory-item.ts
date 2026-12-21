import { AuthoritySchema } from '@memorybox/contracts';
import { z } from 'zod';
import { EpistemicTypeSchema, LifecycleSchema, OriginSchema, ScopeSchema } from '../enums.js';
import { ContentHashSchema } from '../hash.js';
import { PERSONAL_DISALLOWED_LIFECYCLES } from '../lifecycle.js';
import { UlidSchema } from '../ulid.js';
import { CommitShaSchema, IsoUtcDatetimeSchema, ProvenanceSchema } from './provenance.js';

export const MemoryItemSchema = z
  .object({
    id: UlidSchema,
    tenant_id: z.string().min(1).nullable(),
    project_id: z.string().min(1).nullable(),
    scope: ScopeSchema,
    epistemic_type: EpistemicTypeSchema,
    lifecycle: LifecycleSchema,
    origin: OriginSchema,
    title: z.string().trim().min(1).max(200),
    summary: z.string().trim().min(1).max(280),
    body_md: z.string().min(1),
    valid_from: IsoUtcDatetimeSchema,
    valid_to: IsoUtcDatetimeSchema.nullable(),
    replaces_id: UlidSchema.nullable(),
    supersedes: UlidSchema.nullable().optional(),
    authority: AuthoritySchema.optional(),
    anchor: z.string().trim().min(1).max(240).nullable().optional(),
    audience: z.array(z.string().trim().min(1).max(64)).optional(),
    related_paths: z.array(z.string().min(1)).default([]),
    commit_sha: CommitShaSchema.nullable(),
    provenance: ProvenanceSchema,
    version: z.number().int().min(1),
    content_hash: ContentHashSchema,
    updated_at: IsoUtcDatetimeSchema,
  })
  .superRefine((item, ctx) => {
    if (item.scope === 'personal' && item.tenant_id !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['tenant_id'],
        message: 'Personal scope items must have tenant_id set to null (Invariant 3)',
      });
    }

    if (item.scope === 'personal' && PERSONAL_DISALLOWED_LIFECYCLES.has(item.lifecycle)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['lifecycle'],
        message: `Personal scope items cannot have lifecycle '${item.lifecycle}'`,
      });
    }

    if (item.valid_to !== null && Date.parse(item.valid_to) < Date.parse(item.valid_from)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['valid_to'],
        message: 'valid_to must be greater than or equal to valid_from',
      });
    }

    if (item.replaces_id !== null && item.replaces_id === item.id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['replaces_id'],
        message: 'A MemoryItem cannot replace itself',
      });
    }

    if (item.supersedes !== undefined && item.supersedes !== null) {
      if (item.supersedes === item.id) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['supersedes'],
          message: 'A MemoryItem cannot supersede itself',
        });
      }
      if (item.replaces_id !== null && item.replaces_id !== item.supersedes) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['supersedes'],
          message: 'supersedes must match replaces_id when both are specified',
        });
      }
    }
  });

export type MemoryItem = z.infer<typeof MemoryItemSchema>;

export const MemoryCardSchema = z.object({
  id: UlidSchema,
  scope: ScopeSchema,
  epistemic_type: EpistemicTypeSchema,
  lifecycle: LifecycleSchema,
  origin: OriginSchema,
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(280),
  valid_from: IsoUtcDatetimeSchema,
  provenance: ProvenanceSchema,
});

export type MemoryCard = z.infer<typeof MemoryCardSchema>;

export function toMemoryCard(item: MemoryItem): MemoryCard {
  return {
    id: item.id,
    scope: item.scope,
    epistemic_type: item.epistemic_type,
    lifecycle: item.lifecycle,
    origin: item.origin,
    title: item.title,
    summary: item.summary,
    valid_from: item.valid_from,
    provenance: item.provenance,
  };
}

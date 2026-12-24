import { z } from 'zod';
import { ContentHashSchema, IsoUtcDatetimeSchema, SchemaVersionSchema } from './common.js';

export const SKILL_TEXT_MAX_BYTES = 3072;
const MAX_PACK_SKILLS = 16;
const MAX_LOCK_PACKS = 16;

export const SKILL_SCOPE_ORDER = ['repo', 'project', 'team', 'corporate'] as const;
export const SkillScopeSchema = z.enum(SKILL_SCOPE_ORDER);
export const SkillAgentSchema = z.enum(['claude', 'codex', 'agy']);
export const SkillIdentifierSchema = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const numeric = '(?:0|[1-9][0-9]*)';
const pre = '(?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)';
const build = '[0-9a-zA-Z-]+';
const semver = new RegExp(
  '^' +
    numeric +
    '\\.' +
    numeric +
    '\\.' +
    numeric +
    '(?:-' +
    pre +
    '(?:\\.' +
    pre +
    ')*)?(?:\\+' +
    build +
    '(?:\\.' +
    build +
    ')*)?$',
);
const SkillVersionSchema = z.string().max(128).regex(semver);
const SkillFileSchema = z
  .object({
    id: SkillIdentifierSchema,
    path: z
      .string()
      .max(192)
      .regex(/^skills\/[a-z0-9-]+\.(?:md|txt)$/),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export const SKILL_FRONTMATTER_ALLOWED_KEYS = [
  'name',
  'description',
  'tags',
  'category',
  'applies_to',
] as const;

export const SkillFrontmatterSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().min(1).max(280),
    tags: z.array(SkillIdentifierSchema).max(16).optional(),
    category: SkillIdentifierSchema.optional(),
    applies_to: z.array(z.string().trim().min(1).max(120)).max(16).optional(),
  })
  .strict();

export const SkillCatalogEntrySchema = z
  .object({
    id: SkillIdentifierSchema,
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().min(1).max(280),
    scope: SkillScopeSchema,
    version: SkillVersionSchema,
    pack_id: SkillIdentifierSchema,
    tags: z.array(SkillIdentifierSchema).max(16).optional(),
  })
  .strict();

function isUnique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

export const SkillPackManifestSchema = z
  .object({
    schema_version: SchemaVersionSchema,
    pack_id: SkillIdentifierSchema,
    version: SkillVersionSchema,
    release_sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    scope: SkillScopeSchema,
    compatible_agents: z.array(SkillAgentSchema).min(1).max(3).refine(isUnique),
    skills: z.array(SkillFileSchema).min(1).max(MAX_PACK_SKILLS),
    expires_at: IsoUtcDatetimeSchema,
    signing_key_id: SkillIdentifierSchema,
    revoked_versions: z.array(SkillVersionSchema).max(256).refine(isUnique),
  })
  .strict()
  .refine(
    (pack) =>
      isUnique(pack.skills.map((skill) => skill.id)) &&
      isUnique(pack.skills.map((skill) => skill.path)) &&
      !pack.revoked_versions.includes(pack.version),
    'Skill IDs and paths must be unique and the release version must be eligible',
  );

export const SkillPackPinSchema = z
  .object({
    pack_id: SkillIdentifierSchema,
    scope: SkillScopeSchema,
    version: SkillVersionSchema,
    digest: ContentHashSchema,
  })
  .strict();

export const SKILL_LOCK_FILENAME = 'memorybox.skills.lock.json';
export const SkillLockSchema = z
  .object({
    schema_version: SchemaVersionSchema,
    packs: z.array(SkillPackPinSchema).max(MAX_LOCK_PACKS),
  })
  .strict()
  .refine(
    (lock) => isUnique(lock.packs.map((pack) => pack.scope + '/' + pack.pack_id)),
    'Skill pack pins must be unique',
  );

export const SkillResolveRequestSchema = z
  .object({
    lock: SkillLockSchema,
    agent: SkillAgentSchema,
  })
  .strict();

export const SkillResolveResponseSchema = z
  .object({
    skills: z
      .array(
        z
          .object({
            id: SkillIdentifierSchema,
            pack: SkillPackPinSchema,
            text: z.string().max(SKILL_TEXT_MAX_BYTES),
          })
          .strict(),
      )
      .max(MAX_PACK_SKILLS * MAX_LOCK_PACKS)
      .refine((skills) => isUnique(skills.map((skill) => skill.id))),
  })
  .strict();

export type SkillPackManifest = z.infer<typeof SkillPackManifestSchema>;
export type SkillPackPin = z.infer<typeof SkillPackPinSchema>;
export type SkillLock = z.infer<typeof SkillLockSchema>;
export type SkillAgent = z.infer<typeof SkillAgentSchema>;
export type SkillScope = z.infer<typeof SkillScopeSchema>;
export type SkillFrontmatter = z.infer<typeof SkillFrontmatterSchema>;
export type SkillCatalogEntry = z.infer<typeof SkillCatalogEntrySchema>;
export type SkillResolveResponse = z.infer<typeof SkillResolveResponseSchema>;

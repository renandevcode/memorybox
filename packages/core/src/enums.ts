import { z } from 'zod';

export const SCOPES = ['personal', 'project', 'org'] as const;
export const ScopeSchema = z.enum(SCOPES);
export type Scope = z.infer<typeof ScopeSchema>;

export const EPISTEMIC_TYPES = [
  'observation',
  'proposal',
  'decision',
  'constraint',
  'gotcha',
] as const;
export const EpistemicTypeSchema = z.enum(EPISTEMIC_TYPES);
export type EpistemicType = z.infer<typeof EpistemicTypeSchema>;

export const LIFECYCLE_STATES = [
  'proposed',
  'active',
  'superseded',
  'expired',
  'contested',
  'rejected',
] as const;
export const LifecycleSchema = z.enum(LIFECYCLE_STATES);
export type Lifecycle = z.infer<typeof LifecycleSchema>;

export const ORIGINS = ['human', 'agent'] as const;
export const OriginSchema = z.enum(ORIGINS);
export type Origin = z.infer<typeof OriginSchema>;

export const AGENT_KINDS = ['claude-code', 'codex'] as const;
export const AgentKindSchema = z.enum(AGENT_KINDS);
export type AgentKind = z.infer<typeof AgentKindSchema>;

export const ACTOR_KINDS = ['human', 'agent', 'system'] as const;
export const ActorKindSchema = z.enum(ACTOR_KINDS);
export type ActorKind = z.infer<typeof ActorKindSchema>;

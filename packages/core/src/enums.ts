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

/**
 * Bootstrap priority tier for epistemic types:
 * Tier 1: constraint / gotcha (highest operational urgency)
 * Tier 2: decision
 * Tier 3: proposal / observation
 */
export function getEpistemicPriorityTier(type: EpistemicType): 1 | 2 | 3 {
  switch (type) {
    case 'constraint':
    case 'gotcha':
      return 1;
    case 'decision':
      return 2;
    case 'proposal':
    case 'observation':
      return 3;
  }
}

/**
 * Deterministic tie-break order within the same epistemic tier and timestamp.
 */
export function getEpistemicTieBreakOrder(type: EpistemicType): 1 | 2 | 3 | 4 | 5 {
  switch (type) {
    case 'constraint':
      return 1;
    case 'gotcha':
      return 2;
    case 'decision':
      return 3;
    case 'proposal':
      return 4;
    case 'observation':
      return 5;
  }
}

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

export const AGENT_KINDS = ['claude-code', 'codex', 'antigravity'] as const;
export const AgentKindSchema = z.enum(AGENT_KINDS);
export type AgentKind = z.infer<typeof AgentKindSchema>;

export const ACTOR_KINDS = ['human', 'agent', 'system'] as const;
export const ActorKindSchema = z.enum(ACTOR_KINDS);
export type ActorKind = z.infer<typeof ActorKindSchema>;

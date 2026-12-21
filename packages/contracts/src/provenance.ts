import { z } from 'zod';

export const PROVENANCE_ORIGINS = ['human', 'agent', 'gate', 'system', 'external'] as const;
export const ProvenanceOriginSchema = z.enum(PROVENANCE_ORIGINS);
export type ProvenanceOrigin = z.infer<typeof ProvenanceOriginSchema>;

export const PROVENANCE_INTEGRITIES = ['verified', 'unverified'] as const;
export const ProvenanceIntegritySchema = z.enum(PROVENANCE_INTEGRITIES);
export type ProvenanceIntegrity = z.infer<typeof ProvenanceIntegritySchema>;

export const PROVENANCE_TAINTS = ['clean', 'tainted', 'unknown'] as const;
export const ProvenanceTaintSchema = z.enum(PROVENANCE_TAINTS);
export type ProvenanceTaint = z.infer<typeof ProvenanceTaintSchema>;

export const PROVENANCE_REVIEWS = ['unreviewed', 'approved', 'rejected'] as const;
export const ProvenanceReviewSchema = z.enum(PROVENANCE_REVIEWS);
export type ProvenanceReview = z.infer<typeof ProvenanceReviewSchema>;

export const ProvenanceSchema = z
  .object({
    origin: ProvenanceOriginSchema,
    integrity: ProvenanceIntegritySchema,
    taint: ProvenanceTaintSchema,
    review: ProvenanceReviewSchema,
    channel: z.string().min(1).optional(),
    human_message_id: z.string().min(1).optional(),
    raw_text: z.string().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.origin === 'human') {
      if (value.human_message_id === undefined || value.human_message_id.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'human origin requires human_message_id from an authenticated human channel',
          path: ['human_message_id'],
        });
      }
      if (value.raw_text === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'human origin requires preserved raw_text',
          path: ['raw_text'],
        });
      }
    }
  });
export type Provenance = z.infer<typeof ProvenanceSchema>;

export const AUTHORITY_LEVELS = ['observation', 'convention', 'decision', 'policy'] as const;
export const AuthoritySchema = z.enum(AUTHORITY_LEVELS);
export type Authority = z.infer<typeof AuthoritySchema>;

export const AUTHORITY_RANK: Readonly<Record<Authority, number>> = {
  observation: 0,
  convention: 1,
  decision: 2,
  policy: 3,
};

export function compareAuthority(a: Authority, b: Authority): number {
  return AUTHORITY_RANK[a] - AUTHORITY_RANK[b];
}

export const AUTHENTICATED_CHANNELS = [
  'telegram',
  'interactive_verified',
  'control_plane_gate',
  'uds_orchestrator',
  'agent_runtime',
  'external',
] as const;
export const AuthenticatedChannelSchema = z.enum(AUTHENTICATED_CHANNELS);
export type AuthenticatedChannel = z.infer<typeof AuthenticatedChannelSchema>;

export interface AuthenticatedCredential {
  readonly principal_type: 'human' | 'orchestrator' | 'agent';
  readonly channel: AuthenticatedChannel;
  readonly human_message_id?: string;
  readonly raw_text?: string;
}

export interface ClaimedProvenanceInput {
  readonly origin?: unknown;
  readonly trust?: unknown;
  readonly taint?: ProvenanceTaint;
  readonly review?: ProvenanceReview;
}

export interface DerivedProvenanceResult {
  readonly provenance: Provenance;
  readonly rejected_self_declared_human: boolean;
  readonly ignored_self_declared_trust: boolean;
}

/**
 * Derives verifiable provenance exclusively from the authenticated credential and channel (SEC-003).
 * Self-declared `trust` or `origin: 'human'` fields supplied by non-human payloads are never trusted.
 */
export function deriveProvenanceFromCredential(
  credential: AuthenticatedCredential,
  claimed?: ClaimedProvenanceInput,
): DerivedProvenanceResult {
  const ignoredSelfDeclaredTrust = claimed?.trust !== undefined;
  const claimedHuman = claimed?.origin === 'human';

  if (
    credential.principal_type === 'human' &&
    (credential.channel === 'telegram' || credential.channel === 'interactive_verified') &&
    credential.human_message_id !== undefined &&
    credential.human_message_id.length > 0 &&
    credential.raw_text !== undefined
  ) {
    return {
      provenance: {
        origin: 'human',
        integrity: 'verified',
        // Human origin does not automatically sanitize pasted external content (CONTRACTS_SPEC §3).
        taint: claimed?.taint ?? 'unknown',
        review: claimed?.review ?? 'unreviewed',
        channel: credential.channel,
        human_message_id: credential.human_message_id,
        raw_text: credential.raw_text,
      },
      rejected_self_declared_human: false,
      ignored_self_declared_trust: ignoredSelfDeclaredTrust,
    };
  }

  if (credential.principal_type === 'orchestrator') {
    const origin: ProvenanceOrigin =
      credential.channel === 'control_plane_gate' ? 'gate' : 'system';
    return {
      provenance: {
        origin,
        integrity: 'verified',
        taint: claimed?.taint ?? 'clean',
        review: 'unreviewed',
        channel: credential.channel,
      },
      rejected_self_declared_human: claimedHuman,
      ignored_self_declared_trust: ignoredSelfDeclaredTrust,
    };
  }

  if (credential.channel === 'external') {
    return {
      provenance: {
        origin: 'external',
        integrity: 'unverified',
        taint: 'tainted',
        review: 'unreviewed',
        channel: credential.channel,
      },
      rejected_self_declared_human: claimedHuman,
      ignored_self_declared_trust: ignoredSelfDeclaredTrust,
    };
  }

  return {
    provenance: {
      origin: 'agent',
      integrity: 'unverified',
      taint: claimed?.taint ?? 'unknown',
      review: 'unreviewed',
      channel: credential.channel,
    },
    rejected_self_declared_human: claimedHuman,
    ignored_self_declared_trust: ignoredSelfDeclaredTrust,
  };
}

export function assertNoSelfDeclaredHumanOrigin(
  credential: AuthenticatedCredential,
  payload: Readonly<Record<string, unknown>>,
): { readonly ok: true } | { readonly ok: false; readonly code: 'SELF_DECLARED_HUMAN_ORIGIN' } {
  if (credential.principal_type === 'human') {
    return { ok: true };
  }

  if (payload['origin'] === 'human') {
    return { ok: false, code: 'SELF_DECLARED_HUMAN_ORIGIN' };
  }

  const nested = payload['provenance'];
  if (
    typeof nested === 'object' &&
    nested !== null &&
    !Array.isArray(nested) &&
    (nested as Record<string, unknown>)['origin'] === 'human'
  ) {
    return { ok: false, code: 'SELF_DECLARED_HUMAN_ORIGIN' };
  }

  return { ok: true };
}

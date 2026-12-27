import { redactText } from '@memorybox/redaction';
import type { ModelIdentity } from '@memorybox/orch-core';

/** Redacts identity fields and downgrades `identity_verified` when redaction altered them. */
export function sanitizeModelIdentity(identity: ModelIdentity): ModelIdentity {
  const modelProvider = redactText(identity.model_provider).redacted;
  const modelId = redactText(identity.model_id).redacted;
  const quotaPoolId = redactText(identity.quota_pool_id).redacted;
  return {
    adapter: identity.adapter,
    model_provider: modelProvider,
    model_id: modelId,
    quota_pool_id: quotaPoolId,
    identity_verified:
      identity.identity_verified &&
      modelProvider === identity.model_provider &&
      modelId === identity.model_id &&
      quotaPoolId === identity.quota_pool_id,
  };
}

/**
 * SEC-006: the Checker must exclude every provider that authored the diff, including the
 * CURRENT Maker after a failover. A pending review keeps the recorded authors unchanged.
 * An unverified Maker identity contributes `null` (unknown), never a guessed provider.
 */
export function prospectiveDiffAuthorsFor(input: {
  readonly authors: readonly (string | null)[];
  readonly pendingReviewHash: string | null;
  readonly makerIdentity: ModelIdentity;
}): (string | null)[] {
  if (input.pendingReviewHash !== null) return [...input.authors];
  const makerIdentity = sanitizeModelIdentity(input.makerIdentity);
  return [...input.authors, makerIdentity.identity_verified ? makerIdentity.model_provider : null];
}

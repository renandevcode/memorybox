import { describe, expect, it } from 'vitest';
import type { ModelIdentity } from '@memorybox/orch-core';
import { prospectiveDiffAuthorsFor } from '../src/prospective-authors.js';

// SEC-006: after a failover the prospective diff authors must include the CURRENT Maker's
// provider (so the exogenous Checker excludes it) and must never guess an unverified identity.

function identity(provider: string, verified = true): ModelIdentity {
  return {
    adapter: 'test-adapter',
    model_provider: provider,
    model_id: `${provider}-model`,
    quota_pool_id: `${provider}-pool`,
    identity_verified: verified,
  } as unknown as ModelIdentity;
}

describe('SEC-006: prospectiveDiffAuthors after failover', () => {
  it('includes the failed-over Maker provider alongside the recorded authors', () => {
    // First Maker (openai) authored an attempt; failover switched the Maker to google.
    const result = prospectiveDiffAuthorsFor({
      authors: ['openai'],
      pendingReviewHash: null,
      makerIdentity: identity('google'),
    });
    expect(result).toEqual(['openai', 'google']);
  });

  it('contributes null (unknown) for an unverified Maker identity, never a guessed provider', () => {
    const result = prospectiveDiffAuthorsFor({
      authors: ['openai'],
      pendingReviewHash: null,
      makerIdentity: identity('google', false),
    });
    expect(result).toEqual(['openai', null]);
  });

  it('keeps recorded authors unchanged while a review is pending', () => {
    const result = prospectiveDiffAuthorsFor({
      authors: ['openai'],
      pendingReviewHash: 'sha256:' + 'b'.repeat(64),
      makerIdentity: identity('google'),
    });
    expect(result).toEqual(['openai']);
  });

  it('treats an identity altered by redaction as unverified', () => {
    const result = prospectiveDiffAuthorsFor({
      authors: [],
      pendingReviewHash: null,
      makerIdentity: identity('google sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
    });
    expect(result).toEqual([null]);
  });
});

import { describe, expect, it } from 'vitest';
import {
  SYNC_EVENT_TYPES,
  SyncEventTypeSchema,
  TEAM_REVIEW_DEFAULT_LIMIT,
  TeamReviewApproveBodySchema,
  TeamReviewQueueQuerySchema,
  TeamReviewRejectBodySchema,
  generateUlid,
} from '../src/index.js';

describe('Team review governance schemas (@memorybox/core)', () => {
  it('includes governance events in SYNC_EVENT_TYPES', () => {
    expect(SYNC_EVENT_TYPES).toContain('APPROVE_ITEM');
    expect(SYNC_EVENT_TYPES).toContain('REJECT_ITEM');
    expect(SYNC_EVENT_TYPES).toContain('RESOLVE_CONTESTED');
    expect(SyncEventTypeSchema.safeParse('APPROVE_ITEM').success).toBe(true);
    expect(SyncEventTypeSchema.safeParse('REJECT_ITEM').success).toBe(true);
    expect(SyncEventTypeSchema.safeParse('RESOLVE_CONTESTED').success).toBe(true);
  });

  it('parses and coerces TeamReviewQueueQuerySchema with defaults and bounds', () => {
    expect(TeamReviewQueueQuerySchema.parse({})).toEqual({
      project_id: undefined,
      scope: 'all',
      status: 'all',
      limit: TEAM_REVIEW_DEFAULT_LIMIT,
      tenant_id: undefined,
    });

    expect(
      TeamReviewQueueQuerySchema.parse({
        project_id: 'prj_alpha',
        scope: 'project',
        status: 'contested',
        limit: '25',
      }),
    ).toEqual({
      project_id: 'prj_alpha',
      scope: 'project',
      status: 'contested',
      limit: 25,
      tenant_id: undefined,
    });

    expect(TeamReviewQueueQuerySchema.safeParse({ limit: '500' }).success).toBe(false);
    expect(TeamReviewQueueQuerySchema.safeParse({ status: 'active' }).success).toBe(false);
  });

  it('enforces expected_version and explicit resolution_strategy rules in TeamReviewApproveBodySchema', () => {
    expect(TeamReviewApproveBodySchema.safeParse({}).success).toBe(false);
    expect(TeamReviewApproveBodySchema.safeParse({ expected_version: 0 }).success).toBe(false);

    const plainApprove = TeamReviewApproveBodySchema.parse({
      expected_version: 1,
      reason: 'Reviewed with team',
    });
    expect(plainApprove.resolve_conflict).toBe(false);
    expect(plainApprove.resolution_strategy).toBeUndefined();

    // resolve_conflict: true requires resolution_strategy
    expect(
      TeamReviewApproveBodySchema.safeParse({
        expected_version: 2,
        resolve_conflict: true,
      }).success,
    ).toBe(false);

    // resolution_strategy disallowed when resolve_conflict is false
    expect(
      TeamReviewApproveBodySchema.safeParse({
        expected_version: 2,
        resolution_strategy: 'keep_current',
      }).success,
    ).toBe(false);

    // keep_current valid
    expect(
      TeamReviewApproveBodySchema.parse({
        expected_version: 2,
        resolve_conflict: true,
        resolution_strategy: 'keep_current',
        operation_id: generateUlid(),
      }),
    ).toMatchObject({
      expected_version: 2,
      resolve_conflict: true,
      resolution_strategy: 'keep_current',
    });

    // apply_conflict_event requires conflict_event_seq and forbids override
    expect(
      TeamReviewApproveBodySchema.safeParse({
        expected_version: 2,
        resolve_conflict: true,
        resolution_strategy: 'apply_conflict_event',
      }).success,
    ).toBe(false);
    expect(
      TeamReviewApproveBodySchema.safeParse({
        expected_version: 2,
        resolve_conflict: true,
        resolution_strategy: 'apply_conflict_event',
        conflict_event_seq: 42,
      }).success,
    ).toBe(true);

    // replace_content requires override and forbids conflict_event_seq
    expect(
      TeamReviewApproveBodySchema.safeParse({
        expected_version: 2,
        resolve_conflict: true,
        resolution_strategy: 'replace_content',
      }).success,
    ).toBe(false);
    expect(
      TeamReviewApproveBodySchema.safeParse({
        expected_version: 2,
        resolve_conflict: true,
        resolution_strategy: 'replace_content',
        override: {
          title: 'Merged decision',
          summary: 'Combined both approaches cleanly.',
          body_md: 'Use Postgres advisory locks with deterministic ordering.',
        },
      }).success,
    ).toBe(true);
    expect(
      TeamReviewApproveBodySchema.safeParse({
        expected_version: 2,
        resolve_conflict: true,
        resolution_strategy: 'replace_content',
        conflict_event_seq: 42,
        override: {
          title: 'Merged decision',
          summary: 'Combined both approaches cleanly.',
          body_md: 'Body',
        },
      }).success,
    ).toBe(false);
  });

  it('requires expected_version on TeamReviewRejectBodySchema', () => {
    expect(TeamReviewRejectBodySchema.safeParse({}).success).toBe(false);
    expect(
      TeamReviewRejectBodySchema.parse({
        expected_version: 1,
        reason: 'Outdated approach',
      }),
    ).toEqual({
      expected_version: 1,
      reason: 'Outdated approach',
    });
  });
});

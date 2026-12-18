import { describe, expect, it } from 'vitest';
import {
  TeamSummaryQuerySchema,
  parseSummaryDateBoundary,
  resolveSummaryWindow,
} from '../src/index.js';

const FIXED_NOW = new Date('2026-12-18T15:00:00.000Z');

describe('Summary window date parser & schemas', () => {
  it('parses YYYY-MM-DD, ISO-8601 UTC/offset, and relative windows deterministically', () => {
    const sinceDate = parseSummaryDateBoundary('2026-12-01', 'since', FIXED_NOW);
    expect(sinceDate.ok).toBe(true);
    if (sinceDate.ok) {
      expect(sinceDate.value).toBe('2026-12-01T00:00:00.000Z');
    }

    const untilDate = parseSummaryDateBoundary('2026-12-14', 'until', FIXED_NOW);
    expect(untilDate.ok).toBe(true);
    if (untilDate.ok) {
      expect(untilDate.value).toBe('2026-12-14T23:59:59.999Z');
    }

    const isoOffset = parseSummaryDateBoundary('2026-12-10T09:00:00-03:00', 'since', FIXED_NOW);
    expect(isoOffset.ok).toBe(true);
    if (isoOffset.ok) {
      expect(isoOffset.value).toBe('2026-12-10T12:00:00.000Z');
    }

    const relDays = parseSummaryDateBoundary('14d', 'since', FIXED_NOW);
    expect(relDays.ok).toBe(true);
    if (relDays.ok) {
      expect(relDays.value).toBe('2026-12-04T15:00:00.000Z');
    }

    const relHours = parseSummaryDateBoundary('24h', 'since', FIXED_NOW);
    expect(relHours.ok).toBe(true);
    if (relHours.ok) {
      expect(relHours.value).toBe('2026-12-17T15:00:00.000Z');
    }

    const relWeeks = parseSummaryDateBoundary('2w', 'since', FIXED_NOW);
    expect(relWeeks.ok).toBe(true);
    if (relWeeks.ok) {
      expect(relWeeks.value).toBe('2026-12-04T15:00:00.000Z');
    }
  });

  it('rejects invalid calendar dates, out-of-range relative durations, flag injection, and inverted windows', () => {
    expect(parseSummaryDateBoundary('', 'since', FIXED_NOW).ok).toBe(false);
    expect(parseSummaryDateBoundary('2026-02-31', 'since', FIXED_NOW).ok).toBe(false);
    expect(parseSummaryDateBoundary('2026-13-01', 'since', FIXED_NOW).ok).toBe(false);
    expect(parseSummaryDateBoundary('yesterday', 'since', FIXED_NOW).ok).toBe(false);
    expect(parseSummaryDateBoundary('0d', 'since', FIXED_NOW).ok).toBe(false);
    expect(parseSummaryDateBoundary('--exec=evil', 'since', FIXED_NOW).ok).toBe(false);

    const inverted = resolveSummaryWindow({
      since: '2026-12-15',
      until: '2026-12-10',
      now: FIXED_NOW,
    });
    expect(inverted.ok).toBe(false);
  });

  it('validates TeamSummaryQuerySchema strictly', () => {
    const valid = TeamSummaryQuerySchema.safeParse({
      since: '14d',
      project_id: 'proj_api',
      limit: '50',
    });
    expect(valid.success).toBe(true);
    if (valid.success) {
      expect(valid.data.limit).toBe(50);
    }

    expect(TeamSummaryQuerySchema.safeParse({}).success).toBe(false);
    expect(TeamSummaryQuerySchema.safeParse({ since: '7d', extra: 'nope' }).success).toBe(false);
    expect(TeamSummaryQuerySchema.safeParse({ since: '7d', limit: 9999 }).success).toBe(false);
  });
});

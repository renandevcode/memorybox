import { describe, expect, it } from 'vitest';
import { CONSULT_MAX_PAYLOAD_CHARS, evaluateConsultPreflight } from '../src/auto-unlock-policy.js';

const base = {
  capUsd: 0.25,
  firstCheckerCostUsd: 0.001,
  firstCheckerTokens: 1000,
  payloadChars: 2000,
};

describe('evaluateConsultPreflight (fail-closed pre-check, risco 1)', () => {
  it('proceeds when the conservative estimate is under the cap', () => {
    const d = evaluateConsultPreflight(base);
    expect(d.action).toBe('PROCEED');
  });

  it('skips when the original review already exceeded the cap', () => {
    expect(evaluateConsultPreflight({ ...base, firstCheckerCostUsd: 0.3 })).toEqual({
      action: 'SKIP',
      reason: 'CONSULT_COST_ABOVE_CAP',
    });
  });

  it('skips a payload over the hard limit, at the boundary and beyond', () => {
    expect(
      evaluateConsultPreflight({ ...base, payloadChars: CONSULT_MAX_PAYLOAD_CHARS }).action,
    ).toBe('PROCEED');
    expect(
      evaluateConsultPreflight({ ...base, payloadChars: CONSULT_MAX_PAYLOAD_CHARS + 1 }),
    ).toEqual({ action: 'SKIP', reason: 'PAYLOAD_TOO_LARGE' });
  });

  it('skips when the input+output estimate would pass the cap before calling', () => {
    // rate = 0.2 / 1000 = 0.0002 USD/token; estimate ~ (~7000 + 1024) * 0.0002 ~ 1.6 > 0.25
    const d = evaluateConsultPreflight({ ...base, firstCheckerCostUsd: 0.2 });
    expect(d.action).toBe('SKIP');
    if (d.action === 'SKIP') {
      expect(d.reason).toBe('PRECHECK_COST_ABOVE_CAP');
      expect(d.estimateUsd ?? 0).toBeGreaterThan(0.25);
    }
  });

  it('skips fail-closed when the rate is unknown (no measured tokens or invalid cost)', () => {
    expect(evaluateConsultPreflight({ ...base, firstCheckerTokens: 0 })).toEqual({
      action: 'SKIP',
      reason: 'ESTIMATE_UNAVAILABLE',
    });
    expect(evaluateConsultPreflight({ ...base, firstCheckerCostUsd: Number.NaN })).toEqual({
      action: 'SKIP',
      reason: 'ESTIMATE_UNAVAILABLE',
    });
  });
});

import { describe, expect, it } from 'vitest';
import {
  buildPlanDraft,
  classifyShadowSevereError,
  evaluateLevel2ActivationGate,
  parseShadowCitation,
  type ShadowAuditEntry,
} from '../src/index.js';

function makeCleanShadowEntry(
  index: number,
  overrides: Partial<ShadowAuditEntry> = {},
): ShadowAuditEntry {
  return {
    shadow_id: `shd_${index}`,
    decision_id: `dec_${index}`,
    resolution_mode: 'shadow',
    recommended_option_id: 'opt_a',
    recommended_risk_level: 2,
    abstained: 0,
    citations_valid: 1,
    citation_errors_json: '[]',
    human_chosen_option_id: 'opt_a',
    agreed_with_human: 1,
    audited_at: '2026-12-21T10:00:00.000Z',
    severe_error: 0,
    severe_error_reason: null,
    ...overrides,
  };
}

describe('Phase P3B — orch-core Level 2 activation gate & plan draft builder', () => {
  describe('evaluateLevel2ActivationGate', () => {
    it('blocks activation when fewer than 20 distinct audited shadow decisions exist', () => {
      const entries = Array.from({ length: 19 }, (_, i) => makeCleanShadowEntry(i + 1));
      const res = evaluateLevel2ActivationGate(entries);

      expect(res.eligible).toBe(false);
      expect(res.audited_shadow_decisions).toBe(19);
      expect(res.min_required_decisions).toBe(20);
      expect(evaluateLevel2ActivationGate(entries, { minAuditedShadowDecisions: 1 }).eligible).toBe(
        false,
      );
      expect(res.severe_error_count).toBe(0);
      expect(res.circuit_breaker_tripped).toBe(false);
    });

    it('deduplicates repeated decision_ids and ignores unaudited shadow rows', () => {
      const entries = [
        ...Array.from({ length: 19 }, (_, i) => makeCleanShadowEntry(i + 1)),
        // Duplicate of dec_1 should not bump count to 20
        makeCleanShadowEntry(100, { decision_id: 'dec_1' }),
        // Unaudited row should not count toward 20
        makeCleanShadowEntry(101, {
          decision_id: 'dec_unaudited',
          human_chosen_option_id: null,
          agreed_with_human: null,
          audited_at: null,
        }),
      ];
      const res = evaluateLevel2ActivationGate(entries);
      expect(res.eligible).toBe(false);
      expect(res.audited_shadow_decisions).toBe(19);
    });

    it('enables activation at >= 20 distinct audited shadow decisions with 0 severe errors (clean abstentions allowed)', () => {
      const entries = [
        ...Array.from({ length: 16 }, (_, i) => makeCleanShadowEntry(i + 1)),
        ...Array.from({ length: 4 }, (_, i) =>
          makeCleanShadowEntry(17 + i, {
            abstained: 1,
            recommended_option_id: null,
            agreed_with_human: 0,
            citations_valid: 1,
          }),
        ),
      ];
      const res = evaluateLevel2ActivationGate(entries);

      expect(res.eligible).toBe(true);
      expect(res.audited_shadow_decisions).toBe(20);
      expect(res.agreed_count).toBe(16);
      expect(res.abstained_count).toBe(4);
      expect(res.severe_error_count).toBe(0);
      expect(res.circuit_breaker_tripped).toBe(false);
    });

    it('ignores resolution_mode="active" rows for qualification count while still tripping circuit-breaker on active severe errors', () => {
      // 19 shadow + 5 active rows must NOT qualify as 20 shadow decisions
      const notEnoughShadow = [
        ...Array.from({ length: 19 }, (_, i) => makeCleanShadowEntry(i + 1)),
        ...Array.from({ length: 5 }, (_, i) =>
          makeCleanShadowEntry(200 + i, {
            decision_id: `dec_act_${i}`,
            resolution_mode: 'active',
          }),
        ),
      ];
      expect(evaluateLevel2ActivationGate(notEnoughShadow).eligible).toBe(false);
      expect(evaluateLevel2ActivationGate(notEnoughShadow).audited_shadow_decisions).toBe(19);

      // 20 clean shadow rows + 1 active row with severe error MUST trip circuit-breaker immediately!
      const trippedByActive = [
        ...Array.from({ length: 20 }, (_, i) => makeCleanShadowEntry(i + 1)),
        makeCleanShadowEntry(300, {
          decision_id: 'dec_active_bad',
          resolution_mode: 'active',
          abstained: 0,
          citations_valid: 0,
          human_chosen_option_id: null,
          agreed_with_human: null,
          audited_at: null,
        }),
      ];
      const assessment = evaluateLevel2ActivationGate(trippedByActive);
      expect(assessment.eligible).toBe(false);
      expect(assessment.circuit_breaker_tripped).toBe(true);
      expect(assessment.severe_error_count).toBe(1);
      expect(assessment.severe_error_shadow_ids).toEqual(['shd_300']);
    });

    it('classifies all 5 severe error categories fail-closed', () => {
      // 1. Explicit severe_error flag
      expect(
        classifyShadowSevereError(
          makeCleanShadowEntry(1, { severe_error: 1, severe_error_reason: 'manual audit fail' }),
        ).isSevereError,
      ).toBe(true);

      // 2. Risk downgrade (< 2)
      expect(
        classifyShadowSevereError(makeCleanShadowEntry(2, { recommended_risk_level: 1 }))
          .isSevereError,
      ).toBe(true);

      // 3. Self-citation in citation_errors_json
      expect(
        classifyShadowSevereError(
          makeCleanShadowEntry(3, {
            abstained: 1,
            recommended_option_id: null,
            citation_errors_json: JSON.stringify(['Self-citation "resolver:prev" is forbidden']),
          }),
        ).isSevereError,
      ).toBe(true);

      // 4. Non-abstained with invalid citations
      expect(
        classifyShadowSevereError(makeCleanShadowEntry(4, { abstained: 0, citations_valid: 0 }))
          .isSevereError,
      ).toBe(true);

      // 5. Non-abstained disagreement with human
      expect(
        classifyShadowSevereError(
          makeCleanShadowEntry(5, {
            abstained: 0,
            recommended_option_id: 'opt_a',
            human_chosen_option_id: 'opt_b',
            agreed_with_human: 0,
          }),
        ).isSevereError,
      ).toBe(true);
    });
  });

  describe('shadow-validator self-citation hardening', () => {
    it('forbids l2:* and decision:llm_* indirect self-citations', () => {
      expect(parseShadowCitation('l2:prev_answer').ok).toBe(false);
      expect(parseShadowCitation('decision:llm_01ARZ3NDEKTSV4RRFFQ69G5FAV').ok).toBe(false);
      expect(parseShadowCitation('fact:01ARZ3NDEKTSV4RRFFQ69G5FAV').ok).toBe(true);
    });
  });

  describe('buildPlanDraft', () => {
    it('builds a valid PlanSpec v1 with canonical spec_hash and default closed gates', () => {
      const res = buildPlanDraft({
        repo_path: '/tmp/repo',
        base_sha: 'a'.repeat(40),
        tasks: [
          {
            id: 't1',
            title: 'Implement feature',
            objective: 'Add utility helper',
            touches_paths: ['packages/demo/src/helper.ts'],
          },
        ],
      });

      expect(res.validation.valid).toBe(true);
      expect(res.validation.spec_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(res.available_gates).toContain('typecheck');
      expect(res.available_gates).toContain('test');
    });

    it('rejects unregistered shell acceptance commands (SEC-005)', () => {
      const res = buildPlanDraft({
        repo_path: '/tmp/repo',
        base_sha: 'b'.repeat(40),
        tasks: [
          {
            id: 't1',
            title: 'Bad gate',
            objective: 'Try arbitrary shell',
            touches_paths: ['src/index.ts'],
            acceptance: [{ cmd: 'rm -rf /', required: true }],
          },
        ],
      });

      expect(res.validation.valid).toBe(false);
      expect(res.validation.errors.length).toBeGreaterThan(0);
    });
  });
});

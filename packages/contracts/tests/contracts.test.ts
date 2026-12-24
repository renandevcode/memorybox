import { describe, expect, it } from 'vitest';
import {
  ApprovalChallengeSchema,
  CheckerResultSchema,
  ContextDegradationSchema,
  DecisionAnsweredPayloadSchema,
  EventReceiptSchema,
  ExecutionIdentitySchema,
  MemoryExposureSchema,
  OUTBOX_EVENT_TYPES,
  OutboxEventEnvelopeSchema,
  PlanSpecSchema,
  PrepareContextRequestSchema,
  PrepareContextResponseSchema,
  PrincipalSchema,
  ProcessingPolicySchema,
  ProvenanceSchema,
  RuleProposedPayloadSchema,
  VerifiedOutcomeSchema,
  WorkItemRefSchema,
  WorkerQuestionSchema,
  assertNoSelfDeclaredHumanOrigin,
  compareAuthority,
  deriveProvenanceFromCredential,
  isBlockingAutonomousDegradation,
} from '../src/index.js';
import {
  SAMPLE_SHA,
  SAMPLE_TIMESTAMP,
  SAMPLE_ULID,
  SAMPLE_ULID_2,
  VALID_APPROVAL_CHALLENGE,
  VALID_CHECKER_APPROVED,
  VALID_CHECKER_REJECTED,
  VALID_EVENT_RECEIPT,
  VALID_EXECUTION_IDENTITY,
  VALID_HUMAN_PROVENANCE,
  VALID_MEMORY_EXPOSURE,
  VALID_OUTBOX_ENVELOPES,
  VALID_PLAN_SPEC,
  VALID_PREPARE_CONTEXT_REQUEST,
  VALID_PREPARE_CONTEXT_RESPONSE,
  VALID_PRINCIPAL,
  VALID_PROCESSING_POLICY,
  VALID_SYSTEM_PROVENANCE,
  VALID_VERIFIED_OUTCOME,
  VALID_WORK_ITEM_REF,
  VALID_WORKER_QUESTION,
} from './fixtures.js';

describe('@memorybox/contracts — identity & processing policy', () => {
  it('validates Principal, ExecutionIdentity (known + extensible providers), and ProcessingPolicy', () => {
    expect(PrincipalSchema.parse(VALID_PRINCIPAL)).toEqual(VALID_PRINCIPAL);
    expect(ExecutionIdentitySchema.parse(VALID_EXECUTION_IDENTITY)).toEqual(
      VALID_EXECUTION_IDENTITY,
    );
    expect(
      ExecutionIdentitySchema.parse({
        ...VALID_EXECUTION_IDENTITY,
        provider: 'custom-local-llm',
      }).provider,
    ).toBe('custom-local-llm');
    expect(ProcessingPolicySchema.parse(VALID_PROCESSING_POLICY)).toEqual(VALID_PROCESSING_POLICY);
  });

  it('rejects contradictory local_only + external_transmission_allowed policy', () => {
    const parsed = ProcessingPolicySchema.safeParse({
      allowed_providers: ['local-ollama'],
      local_only: true,
      external_transmission_allowed: true,
    });
    expect(parsed.success).toBe(false);
  });
});

describe('@memorybox/contracts — provenance, authority & SEC-003', () => {
  it('enforces authority ordering observation < convention < decision < policy', () => {
    expect(compareAuthority('observation', 'convention')).toBeLessThan(0);
    expect(compareAuthority('convention', 'decision')).toBeLessThan(0);
    expect(compareAuthority('decision', 'policy')).toBeLessThan(0);
    expect(compareAuthority('policy', 'observation')).toBeGreaterThan(0);
    expect(compareAuthority('decision', 'decision')).toBe(0);
  });

  it('requires human_message_id and raw_text when origin is human', () => {
    expect(ProvenanceSchema.parse(VALID_HUMAN_PROVENANCE)).toEqual(VALID_HUMAN_PROVENANCE);
    expect(ProvenanceSchema.parse(VALID_SYSTEM_PROVENANCE)).toEqual(VALID_SYSTEM_PROVENANCE);

    const missingMsgId = ProvenanceSchema.safeParse({
      origin: 'human',
      integrity: 'verified',
      taint: 'clean',
      review: 'approved',
      raw_text: 'ok',
    });
    expect(missingMsgId.success).toBe(false);

    const missingRawText = ProvenanceSchema.safeParse({
      origin: 'human',
      integrity: 'verified',
      taint: 'clean',
      review: 'approved',
      human_message_id: 'tg-1',
    });
    expect(missingRawText.success).toBe(false);
  });

  it('SEC-003: rejects/demotes self-declared origin=human and ignores self-declared trust from non-human credentials', () => {
    const agentCred = {
      principal_type: 'agent' as const,
      channel: 'agent_runtime' as const,
    };

    const guard = assertNoSelfDeclaredHumanOrigin(agentCred, {
      provenance: { origin: 'human' },
    });
    expect(guard).toEqual({ ok: false, code: 'SELF_DECLARED_HUMAN_ORIGIN' });

    const derived = deriveProvenanceFromCredential(agentCred, {
      origin: 'human',
      trust: 'high',
      review: 'approved',
    });
    expect(derived.rejected_self_declared_human).toBe(true);
    expect(derived.ignored_self_declared_trust).toBe(true);
    expect(derived.provenance.origin).toBe('agent');
    expect(derived.provenance.integrity).toBe('unverified');
    expect(derived.provenance.review).toBe('unreviewed');

    const humanCred = {
      principal_type: 'human' as const,
      channel: 'telegram' as const,
      human_message_id: 'tg-msg-99',
      raw_text: 'Pasted text from external issue',
    };
    const humanDerived = deriveProvenanceFromCredential(humanCred);
    expect(humanDerived.rejected_self_declared_human).toBe(false);
    expect(humanDerived.provenance.origin).toBe('human');
    expect(humanDerived.provenance.integrity).toBe('verified');
    // Human origin never automatically marks unknown content as clean
    expect(humanDerived.provenance.taint).toBe('unknown');
  });
});

describe('@memorybox/contracts — WorkItemRef & Outbox envelopes', () => {
  it('validates WorkItemRef online (int >= 0) and offline (null epoch) and rejects invalid ULID/epoch', () => {
    expect(WorkItemRefSchema.parse(VALID_WORK_ITEM_REF)).toEqual(VALID_WORK_ITEM_REF);
    expect(
      WorkItemRefSchema.parse({
        ...VALID_WORK_ITEM_REF,
        epoch: null,
      }).epoch,
    ).toBeNull();

    expect(
      WorkItemRefSchema.safeParse({
        ...VALID_WORK_ITEM_REF,
        work_item_id: 'not-a-ulid',
      }).success,
    ).toBe(false);
    expect(
      WorkItemRefSchema.safeParse({
        ...VALID_WORK_ITEM_REF,
        epoch: -1,
      }).success,
    ).toBe(false);
  });

  it('validates all 10 v1 outbox event types and EventReceipt', () => {
    const coveredTypes = new Set<string>();
    for (const envelope of VALID_OUTBOX_ENVELOPES) {
      const parsed = OutboxEventEnvelopeSchema.parse(envelope);
      coveredTypes.add(parsed.event_type);
    }
    expect(coveredTypes).toEqual(new Set(OUTBOX_EVENT_TYPES));
    expect(EventReceiptSchema.parse(VALID_EVENT_RECEIPT)).toEqual(VALID_EVENT_RECEIPT);
  });

  it('applies defaults scope=work_item and reusable=false on decision.answered', () => {
    const parsed = DecisionAnsweredPayloadSchema.parse({
      decision_id: 'dec-100',
      chosen_option_id: 'opt-a',
      answered_by: 'tg:123',
      human_message_id: 'tg-msg-77',
    });
    expect(parsed.scope).toBe('work_item');
    expect(parsed.reusable).toBe(false);
  });

  it('forces rule.proposed to target_state=proposed (never active)', () => {
    const okRule = RuleProposedPayloadSchema.parse({
      proposal_id: SAMPLE_ULID_2,
      title: 'Regra candidata',
      body_md: 'Nunca commitar .md de spec.',
    });
    expect(okRule.target_state).toBe('proposed');

    const badRule = RuleProposedPayloadSchema.safeParse({
      proposal_id: SAMPLE_ULID_2,
      title: 'Tentativa direta',
      body_md: 'Tentando pular quarentena.',
      target_state: 'active',
    });
    expect(badRule.success).toBe(false);
  });

  it('enforces seq >= 1, rejects unsupported schema_version, and ignores unknown optional fields within v1', () => {
    const baseEnvelope = VALID_OUTBOX_ENVELOPES[0]!;

    // Unknown extra field inside schema_version 1 is tolerated (stripped, not rejected)
    const withUnknownField = OutboxEventEnvelopeSchema.safeParse({
      ...baseEnvelope,
      future_optional_hint: 'forward-compatible-v1',
    });
    expect(withUnknownField.success).toBe(true);

    // Unsupported schema_version must be explicitly rejected
    for (const badVersion of [0, 2, '1', null]) {
      const res = OutboxEventEnvelopeSchema.safeParse({
        ...baseEnvelope,
        schema_version: badVersion,
      });
      expect(res.success).toBe(false);
    }

    // seq must be int >= 1
    for (const badSeq of [0, -1, 1.5]) {
      const res = OutboxEventEnvelopeSchema.safeParse({
        ...baseEnvelope,
        seq: badSeq,
      });
      expect(res.success).toBe(false);
    }
  });
});

describe('@memorybox/contracts — PrepareContext, PlanSpec, CheckerResult, Approval & Outcomes', () => {
  it('validates PrepareContextRequest (default deadline_ms=300), PrepareContextResponse & degradations', () => {
    const { deadline_ms: _omit, ...reqWithoutDeadline } = VALID_PREPARE_CONTEXT_REQUEST;
    const parsedReq = PrepareContextRequestSchema.parse(reqWithoutDeadline);
    expect(parsedReq.deadline_ms).toBe(300);

    expect(PrepareContextResponseSchema.parse(VALID_PREPARE_CONTEXT_RESPONSE)).toEqual(
      VALID_PREPARE_CONTEXT_RESPONSE,
    );

    expect(ContextDegradationSchema.parse('DEADLINE_EXCEEDED')).toBe('DEADLINE_EXCEEDED');
    expect(ContextDegradationSchema.parse('MANDATORY_POLICY_MISSING')).toBe(
      'MANDATORY_POLICY_MISSING',
    );
    expect(isBlockingAutonomousDegradation('AUTHORIZATION_UNAVAILABLE')).toBe(true);
    expect(isBlockingAutonomousDegradation('MANDATORY_POLICY_MISSING')).toBe(true);
    expect(isBlockingAutonomousDegradation('MEMORY_UNAVAILABLE')).toBe(false);

    // Schema v1 retrocompatibility: fail-closed zeroed response with MANDATORY_POLICY_MISSING
    const zeroedBlockedResp = PrepareContextResponseSchema.parse({
      ...VALID_PREPARE_CONTEXT_RESPONSE,
      briefing: '',
      fact_ids: [],
      symbols: [],
      degradation_reasons: ['TOKEN_BUDGET_EXCEEDED', 'MANDATORY_POLICY_MISSING'],
      warnings: [
        'Mandatory policy item(s) could not fit within token_budget. Split the task or increase token_budget.',
      ],
    });
    expect(zeroedBlockedResp.schema_version).toBe(1);
    expect(zeroedBlockedResp.briefing).toBe('');
    expect(zeroedBlockedResp.fact_ids).toEqual([]);
    expect(zeroedBlockedResp.symbols).toEqual([]);
    expect(zeroedBlockedResp.degradation_reasons).toContain('MANDATORY_POLICY_MISSING');
  });

  it('validates PlanSpec and rejects arbitrary shell commands in acceptance.cmd or broken task DAGs', () => {
    expect(PlanSpecSchema.parse(VALID_PLAN_SPEC)).toEqual(VALID_PLAN_SPEC);

    // Reject shell syntax in acceptance.cmd
    for (const badCmd of ['pnpm test', 'vitest && rm -rf /', 'sh -c "true"', 'echo $(whoami)']) {
      const res = PlanSpecSchema.safeParse({
        ...VALID_PLAN_SPEC,
        tasks: [
          {
            ...VALID_PLAN_SPEC.tasks[0]!,
            acceptance: [{ cmd: badCmd }],
          },
        ],
      });
      expect(res.success, `cmd "${badCmd}" should be rejected`).toBe(false);
    }

    // Reject self-dependency and unknown dependency
    const selfDep = PlanSpecSchema.safeParse({
      ...VALID_PLAN_SPEC,
      tasks: [{ ...VALID_PLAN_SPEC.tasks[0]!, depends_on: ['task-1'] }],
    });
    expect(selfDep.success).toBe(false);

    const unknownDep = PlanSpecSchema.safeParse({
      ...VALID_PLAN_SPEC,
      tasks: [{ ...VALID_PLAN_SPEC.tasks[0]!, depends_on: ['task-missing'] }],
    });
    expect(unknownDep.success).toBe(false);

    // Reject unsupported schema_version on PlanSpec
    expect(
      PlanSpecSchema.safeParse({
        ...VALID_PLAN_SPEC,
        schema_version: 2,
      }).success,
    ).toBe(false);
  });

  it('validates WorkerQuestion (2-3 unique options) and ApprovalChallenge', () => {
    expect(WorkerQuestionSchema.parse(VALID_WORKER_QUESTION)).toEqual(VALID_WORKER_QUESTION);

    expect(
      WorkerQuestionSchema.safeParse({
        ...VALID_WORKER_QUESTION,
        options: [{ id: 'only-one', label: 'Única' }],
      }).success,
    ).toBe(false);

    expect(
      WorkerQuestionSchema.safeParse({
        ...VALID_WORKER_QUESTION,
        options: [
          { id: '1', label: 'A' },
          { id: '2', label: 'B' },
          { id: '3', label: 'C' },
          { id: '4', label: 'D' },
        ],
      }).success,
    ).toBe(false);

    expect(ApprovalChallengeSchema.parse(VALID_APPROVAL_CHALLENGE)).toEqual(
      VALID_APPROVAL_CHALLENGE,
    );
    expect(
      ApprovalChallengeSchema.safeParse({
        ...VALID_APPROVAL_CHALLENGE,
        nonce: 'too-short',
      }).success,
    ).toBe(false);
  });

  it('enforces all 4 CheckerResult verdicts including mandatory evidence on REJECTED_WITH_EVIDENCE', () => {
    expect(CheckerResultSchema.parse(VALID_CHECKER_APPROVED)).toEqual(VALID_CHECKER_APPROVED);
    expect(CheckerResultSchema.parse(VALID_CHECKER_REJECTED)).toEqual(VALID_CHECKER_REJECTED);
    expect(
      CheckerResultSchema.parse({
        verdict: 'CONCERNS',
        scope_compliant: true,
        summary: 'Pequena dúvida de performance sem contraexemplo.',
        concerns: ['Monitorar alocação em listas grandes'],
      }).verdict,
    ).toBe('CONCERNS');
    expect(
      CheckerResultSchema.parse({
        verdict: 'UNAVAILABLE',
        scope_compliant: true,
        summary: 'Codex timeout de rede.',
        unavailable_reason: 'PROVIDER_TIMEOUT',
      }).verdict,
    ).toBe('UNAVAILABLE');

    // Negative: REJECTED_WITH_EVIDENCE without evidence must fail
    const rejectedWithoutEvidence = CheckerResultSchema.safeParse({
      verdict: 'REJECTED_WITH_EVIDENCE',
      scope_compliant: true,
      summary: 'Acho que não ficou bom.',
      evidence: [],
    });
    expect(rejectedWithoutEvidence.success).toBe(false);

    // Negative: evidence without file or command_or_test must fail
    const unanchoredEvidence = CheckerResultSchema.safeParse({
      verdict: 'REJECTED_WITH_EVIDENCE',
      scope_compliant: true,
      summary: 'Erro vago.',
      evidence: [{ violation: 'Algo parece estranho' }],
    });
    expect(unanchoredEvidence.success).toBe(false);

    // Negative: APPROVED with scope_compliant: false must fail
    const approvedOutOfScope = CheckerResultSchema.safeParse({
      verdict: 'APPROVED',
      scope_compliant: false,
      summary: 'Aprovado fora de escopo.',
    });
    expect(approvedOutOfScope.success).toBe(false);

    // Negative: UNAVAILABLE without unavailable_reason must fail
    const unavailableNoReason = CheckerResultSchema.safeParse({
      verdict: 'UNAVAILABLE',
      scope_compliant: true,
      summary: 'Indisponível.',
    });
    expect(unavailableNoReason.success).toBe(false);
  });

  it('validates MemoryExposure and VerifiedOutcome contracts', () => {
    expect(MemoryExposureSchema.parse(VALID_MEMORY_EXPOSURE)).toEqual(VALID_MEMORY_EXPOSURE);
    expect(VerifiedOutcomeSchema.parse(VALID_VERIFIED_OUTCOME)).toEqual(VALID_VERIFIED_OUTCOME);

    expect(
      MemoryExposureSchema.safeParse({
        ...VALID_MEMORY_EXPOSURE,
        exposure: 'leaked',
      }).success,
    ).toBe(false);

    expect(
      VerifiedOutcomeSchema.safeParse({
        ...VALID_VERIFIED_OUTCOME,
        repair_count: -1,
      }).success,
    ).toBe(false);

    // Ensure fixtures keep valid SHA/ULID/timestamp references
    expect(SAMPLE_ULID).toHaveLength(26);
    expect(SAMPLE_SHA).toHaveLength(40);
    expect(SAMPLE_TIMESTAMP.endsWith('Z')).toBe(true);
  });
});

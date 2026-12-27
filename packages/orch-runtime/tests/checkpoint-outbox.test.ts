import { describe, expect, it } from 'vitest';
import { OutboxEventEnvelopeSchema, type ProcessingPolicy } from '@memorybox/contracts';
import { buildCheckpointRecordedEnvelope, isCheckpointEligible } from '../src/checkpoint-outbox.js';

const openPolicy: ProcessingPolicy = {
  allowed_providers: ['anthropic', 'openai'],
  local_only: false,
  external_transmission_allowed: true,
};

const base = {
  sourceId: 'orchestrator',
  runId: 'run_01',
  workItemId: '01HZZZZZZZZZZZZZZZZZZZZZZZ',
  checkpointId: '01HYYYYYYYYYYYYYYYYYYYYYYY',
  seq: 1,
  fencingToken: 3,
  occurredAt: '2026-12-26T12:00:00.000Z',
  summary: 'Parou em WAITING_QUOTA no checker',
  nextSteps: ['retomar após cota'],
};

describe('checkpoint.recorded producer (F3.2, fail-closed)', () => {
  it('is not eligible without an explicit processing policy', () => {
    expect(isCheckpointEligible({ policy: undefined, classification: 'project' })).toBe(false);
  });

  it('never emits personal or restricted data, even with an open policy', () => {
    expect(isCheckpointEligible({ policy: openPolicy, classification: 'personal' })).toBe(false);
    expect(isCheckpointEligible({ policy: openPolicy, classification: 'restricted' })).toBe(false);
  });

  it('requires external transmission to be explicitly allowed and not local-only', () => {
    expect(
      isCheckpointEligible({
        policy: { ...openPolicy, external_transmission_allowed: false },
        classification: 'project',
      }),
    ).toBe(false);
    expect(
      isCheckpointEligible({
        policy: { ...openPolicy, local_only: true, external_transmission_allowed: true },
        classification: 'project',
      }),
    ).toBe(false);
    expect(isCheckpointEligible({ policy: openPolicy, classification: 'project' })).toBe(true);
  });

  it('builds a schema-valid envelope with redacted text and an unverified agent provenance', () => {
    const secret = 'AKIAIOSFODNN7EXAMPLE';
    const envelope = buildCheckpointRecordedEnvelope({
      ...base,
      summary: `Bloqueado com chave ${secret} no log`,
      nextSteps: [`usar credencial ${secret}`, '   '],
      headSha: 'a'.repeat(40),
      branch: 'feat/x',
    });
    expect(() => OutboxEventEnvelopeSchema.parse(envelope)).not.toThrow();
    expect(envelope.event_type).toBe('checkpoint.recorded');
    expect(envelope.stream).toBe('run:run_01');
    expect(envelope.provenance.integrity).toBe('unverified');
    const serialized = JSON.stringify(envelope);
    expect(serialized.includes(secret)).toBe(false);
    if (envelope.event_type === 'checkpoint.recorded') {
      expect(envelope.payload.next_steps).toHaveLength(1);
      expect(envelope.payload.head_sha).toBe('a'.repeat(40));
    }
  });

  it('drops an invalid head sha instead of forwarding it', () => {
    const envelope = buildCheckpointRecordedEnvelope({ ...base, headSha: 'not-a-sha' });
    if (envelope.event_type === 'checkpoint.recorded') {
      expect(envelope.payload.head_sha).toBeUndefined();
    }
  });
});

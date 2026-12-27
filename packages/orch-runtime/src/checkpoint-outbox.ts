import {
  CommitShaSchema,
  OutboxEventEnvelopeSchema,
  type OutboxEventEnvelope,
  type ProcessingPolicy,
} from '@memorybox/contracts';
import { redactText } from '@memorybox/redaction';

/**
 * F3.2 — produtor de `checkpoint.recorded` para o outbox (ADR-005 / SEC-010).
 *
 * Fail-closed por padrão: sem `ProcessingPolicy` explícita que permita transmissão externa,
 * nenhum checkpoint é emitido. Dados `personal`/`restricted` nunca são emitidos. Todo texto
 * livre passa por `@memorybox/redaction` e é truncado antes de entrar no envelope.
 */

export type CheckpointClassification = 'project' | 'org' | 'personal' | 'restricted';

export interface CheckpointEligibilityInput {
  readonly policy: ProcessingPolicy | undefined;
  readonly classification: CheckpointClassification;
}

export function isCheckpointEligible(input: CheckpointEligibilityInput): boolean {
  if (input.policy === undefined) return false;
  if (input.classification === 'personal' || input.classification === 'restricted') return false;
  if (input.policy.local_only) return false;
  return input.policy.external_transmission_allowed === true;
}

export interface BuildCheckpointEnvelopeInput {
  readonly sourceId: string;
  readonly runId: string;
  readonly workItemId: string;
  readonly checkpointId: string;
  readonly seq: number;
  readonly fencingToken?: number;
  readonly occurredAt: string;
  readonly summary: string;
  readonly nextSteps: readonly string[];
  readonly headSha?: string | null;
  readonly branch?: string | null;
}

const SUMMARY_MAX = 600;
const STEP_MAX = 240;
const STEPS_MAX = 8;

function truncate(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

export function buildCheckpointRecordedEnvelope(
  input: BuildCheckpointEnvelopeInput,
): OutboxEventEnvelope {
  const summary = truncate(redactText(input.summary.trim()).redacted, SUMMARY_MAX);
  const nextSteps = input.nextSteps
    .map((step) => truncate(redactText(step.trim()).redacted, STEP_MAX))
    .filter((step) => step.length > 0)
    .slice(0, STEPS_MAX);
  const headShaParsed =
    input.headSha !== undefined && input.headSha !== null
      ? CommitShaSchema.safeParse(input.headSha)
      : null;
  const branch =
    input.branch !== undefined && input.branch !== null && input.branch.trim().length > 0
      ? truncate(redactText(input.branch.trim()).redacted, 120)
      : undefined;

  return OutboxEventEnvelopeSchema.parse({
    schema_version: 1,
    event_id: input.checkpointId,
    source_id: input.sourceId,
    stream: `run:${input.runId}`,
    seq: input.seq,
    epoch: null,
    occurred_at: input.occurredAt,
    fencing_token: input.fencingToken,
    provenance: {
      origin: 'agent',
      integrity: 'unverified',
      taint: 'clean',
      review: 'unreviewed',
      channel: 'uds_orchestrator',
    },
    event_type: 'checkpoint.recorded',
    payload: {
      work_item_id: input.workItemId,
      checkpoint_id: input.checkpointId,
      summary: summary.length > 0 ? summary : 'checkpoint',
      ...(branch !== undefined ? { branch } : {}),
      ...(headShaParsed?.success ? { head_sha: headShaParsed.data } : {}),
      next_steps: nextSteps,
    },
  });
}

import type {
  ApprovalChallenge,
  CheckerResult,
  EventReceipt,
  ExecutionIdentity,
  MemoryExposure,
  OutboxEventEnvelope,
  PlanSpec,
  PrepareContextRequest,
  PrepareContextResponse,
  Principal,
  ProcessingPolicy,
  Provenance,
  VerifiedOutcome,
  WorkItemRef,
  WorkerQuestion,
} from '../src/index.js';

export const SAMPLE_ULID = '01JFA1B2C3D4E5F6G7H8J9K0M1';
export const SAMPLE_ULID_2 = '01JFA1B2C3D4E5F6G7H8J9K0M2';
export const SAMPLE_UUID_V7 = '0193a8b4-7c2d-7e1f-9a2b-3c4d5e6f7081';
export const SAMPLE_SHA = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0';
export const SAMPLE_SHA_2 = 'b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1';
export const SAMPLE_HASH =
  'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
export const SAMPLE_TIMESTAMP = '2026-12-21T15:30:00Z';

export const VALID_PRINCIPAL: Principal = {
  principal_type: 'orchestrator',
  principal_id: 'orch-main-01',
  tenant_id: 'tenant-local',
  workspace_id: 'ws-memorybox',
  grant_id: 'grant-01',
};

export const VALID_EXECUTION_IDENTITY: ExecutionIdentity = {
  orchestrator_id: 'orch-main-01',
  plan_id: 'plan-p01',
  task_id: 'task-contracts',
  run_id: 'run-01',
  attempt_id: 'att-01',
  execution_id: 'exec-01',
  role: 'maker',
  provider: 'claude-code',
  model: 'claude-sonnet-4',
  cli_version: '1.0.0',
};

export const VALID_PROCESSING_POLICY: ProcessingPolicy = {
  allowed_providers: ['claude-code', 'codex'],
  allowed_models: ['claude-sonnet-4', 'gpt-5-codex'],
  local_only: false,
  external_transmission_allowed: true,
};

export const VALID_SYSTEM_PROVENANCE: Provenance = {
  origin: 'system',
  integrity: 'verified',
  taint: 'clean',
  review: 'unreviewed',
  channel: 'uds_orchestrator',
};

export const VALID_HUMAN_PROVENANCE: Provenance = {
  origin: 'human',
  integrity: 'verified',
  taint: 'unknown',
  review: 'approved',
  channel: 'telegram',
  human_message_id: 'tg-msg-42',
  raw_text: 'Aprovado para este work item.',
};

export const VALID_WORK_ITEM_REF: WorkItemRef = {
  work_item_id: SAMPLE_ULID,
  workspace_id: 'ws-memorybox',
  repo_id: 'repo-memorybox',
  epoch: 3,
  title: 'Implementar @memorybox/contracts',
  touches_paths: ['packages/contracts/src/index.ts'],
};

export const VALID_WORKER_QUESTION: WorkerQuestion = {
  question_id: 'q-001',
  execution_id: 'exec-01',
  category: 'architecture',
  question: 'Devemos aceitar epoch null no envelope da outbox em modo offline?',
  options: [
    { id: 'opt-null', label: 'Sim, aceitar epoch int >= 0 | null' },
    { id: 'opt-zero', label: 'Usar sempre 0 como sentinela offline' },
  ],
  affected_paths: ['packages/contracts/src/events.ts'],
  evidence_refs: ['docs/v2/CONTRACTS_SPEC.md#4'],
};

export const VALID_CHECKER_APPROVED: CheckerResult = {
  verdict: 'APPROVED',
  scope_compliant: true,
  summary: 'Todos os schemas e testes batem com a especificação.',
  evidence: [],
  concerns: [],
};

export const VALID_CHECKER_REJECTED: CheckerResult = {
  verdict: 'REJECTED_WITH_EVIDENCE',
  scope_compliant: true,
  summary: 'Schema aceitou comando shell arbitrário em acceptance.cmd.',
  evidence: [
    {
      file: 'packages/contracts/src/plan.ts',
      line: 10,
      command_or_test: 'pnpm test packages/contracts/tests/contracts.test.ts',
      violation: 'cmd aceitou espaços e operador &&',
    },
  ],
  concerns: [],
};

export const VALID_PLAN_SPEC: PlanSpec = {
  schema_version: 1,
  plan_id: 'plan-p01',
  version: 1,
  work_item_id: SAMPLE_ULID,
  repo_path: '/home/renan/memorybox',
  base_ref: 'refs/heads/main',
  base_sha: SAMPLE_SHA,
  constraints: [
    {
      id: 'c-sec-001',
      authority: 'policy',
      text: 'Executores nunca escrevem na Memory Box.',
      source_ref: 'SEC-001',
    },
  ],
  authorized_effects: ['add_dependency'],
  tasks: [
    {
      id: 'task-1',
      title: 'Criar pacote @memorybox/contracts',
      objective: 'Publicar schemas Zod normativos da v2',
      non_goals: ['Não alterar schema SQLite v1'],
      depends_on: [],
      touches_paths: ['packages/contracts/src/index.ts'],
      forbidden_paths: ['packages/sync-hub/**'],
      acceptance: [
        {
          id: 'gate-test',
          cmd: 'vitest:unit',
          required: true,
        },
      ],
      authorized_effects: [],
      risk_override: 1,
      max_repair_attempts: 2,
      max_wall_minutes: 15,
      max_idle_minutes: 5,
      max_model_calls: 20,
    },
  ],
};

export const VALID_APPROVAL_CHALLENGE: ApprovalChallenge = {
  challenge_id: 'chal-001',
  target_type: 'plan',
  content_hash: SAMPLE_HASH,
  nonce: '0123456789abcdef0123456789abcdef',
  required_channel: 'telegram',
  expires_at: SAMPLE_TIMESTAMP,
  status: 'OPEN',
};

export const VALID_PREPARE_CONTEXT_REQUEST: PrepareContextRequest = {
  schema_version: 1,
  principal: VALID_PRINCIPAL,
  execution: VALID_EXECUTION_IDENTITY,
  work_item: VALID_WORK_ITEM_REF,
  objective: 'Validar contratos da fase P0.1',
  acceptance_criteria: ['Todos os schemas validam fixtures positivas e negativas'],
  repository: {
    base_sha: SAMPLE_SHA,
    workspace_digest: SAMPLE_HASH,
    touches_paths: ['packages/contracts/src/index.ts'],
  },
  token_budget: 1500,
  deadline_ms: 300,
  min_observed_sequence: { 'run:run-01': 1 },
  processing_policy: VALID_PROCESSING_POLICY,
};

export const VALID_PREPARE_CONTEXT_RESPONSE: PrepareContextResponse = {
  schema_version: 1,
  snapshot_id: 'snap-001',
  briefing: '# Context Briefing\n- Keep @memorybox/contracts pure.',
  briefing_hash: SAMPLE_HASH,
  knowledge_revision: 'rev-10',
  policy_revision: 'pol-3',
  code_index_revision: 'idx-5',
  observed_sequence: { 'run:run-01': 2 },
  fact_ids: [SAMPLE_ULID],
  symbols: ['packages/contracts/src/events.ts:OutboxEventEnvelopeSchema'],
  degradation_reasons: [],
  warnings: [],
};

export const VALID_EVENT_RECEIPT: EventReceipt = {
  schema_version: 1,
  event_id: SAMPLE_ULID,
  status: 'accepted',
  persisted_sequence: 12,
  projected_sequence: 11,
};

export const VALID_MEMORY_EXPOSURE: MemoryExposure = {
  execution_id: 'exec-01',
  snapshot_id: 'snap-001',
  fact_id: SAMPLE_ULID,
  fact_version: 2,
  reason: 'touches_paths match',
  estimated_tokens: 180,
  model: 'claude-sonnet-4',
  exposure: 'injected',
};

export const VALID_VERIFIED_OUTCOME: VerifiedOutcome = {
  execution_id: 'exec-01',
  gate_status: 'passed',
  failure_fingerprints: [],
  checker_verdict: 'APPROVED',
  repair_count: 0,
  integrated: true,
  input_tokens: 4200,
  output_tokens: 1100,
  duration_ms: 14500,
  first_pass_provisional: true,
  first_pass_confirmed_7d: true,
};

export const VALID_OUTBOX_ENVELOPES: readonly OutboxEventEnvelope[] = [
  {
    schema_version: 1,
    event_id: SAMPLE_ULID,
    source_id: 'orch-main-01',
    stream: 'run:run-01',
    seq: 1,
    epoch: null,
    occurred_at: SAMPLE_TIMESTAMP,
    provenance: VALID_SYSTEM_PROVENANCE,
    event_type: 'work.linked',
    payload: {
      work_item: { ...VALID_WORK_ITEM_REF, epoch: null },
      plan_id: 'plan-p01',
    },
  },
  {
    schema_version: 1,
    event_id: SAMPLE_UUID_V7,
    source_id: 'orch-main-01',
    stream: 'run:run-01',
    seq: 2,
    epoch: 1,
    occurred_at: SAMPLE_TIMESTAMP,
    fencing_token: 4,
    snapshot_id: 'snap-001',
    provenance: VALID_SYSTEM_PROVENANCE,
    event_type: 'run.started',
    payload: {
      plan_id: 'plan-p01',
      task_id: 'task-1',
      run_id: 'run-01',
      base_sha: SAMPLE_SHA,
      work_item_id: SAMPLE_ULID,
    },
  },
  {
    schema_version: 1,
    event_id: SAMPLE_ULID,
    source_id: 'orch-main-01',
    stream: 'run:run-01',
    seq: 3,
    epoch: 1,
    occurred_at: SAMPLE_TIMESTAMP,
    fencing_token: 4,
    provenance: VALID_SYSTEM_PROVENANCE,
    event_type: 'attempt.finished',
    payload: {
      task_id: 'task-1',
      run_id: 'run-01',
      attempt_id: 'att-01',
      execution_id: 'exec-01',
      outcome: 'completed',
      exit_code: 0,
      duration_ms: 3200,
    },
  },
  {
    schema_version: 1,
    event_id: SAMPLE_ULID,
    source_id: 'orch-main-01',
    stream: 'run:run-01',
    seq: 4,
    epoch: 1,
    occurred_at: SAMPLE_TIMESTAMP,
    provenance: {
      origin: 'gate',
      integrity: 'verified',
      taint: 'clean',
      review: 'unreviewed',
    },
    event_type: 'gate.finished',
    payload: {
      gate_id: 'vitest:unit',
      execution_id: 'exec-01',
      status: 'passed',
      exit_code: 0,
      duration_ms: 820,
      failure_fingerprints: [],
    },
  },
  {
    schema_version: 1,
    event_id: SAMPLE_ULID,
    source_id: 'orch-main-01',
    stream: 'run:run-01',
    seq: 5,
    epoch: 1,
    occurred_at: SAMPLE_TIMESTAMP,
    provenance: VALID_SYSTEM_PROVENANCE,
    event_type: 'checker.finished',
    payload: {
      execution_id: 'exec-01',
      checker_provider: 'codex',
      checker_model: 'gpt-5-codex',
      result: VALID_CHECKER_APPROVED,
    },
  },
  {
    schema_version: 1,
    event_id: SAMPLE_ULID,
    source_id: 'orch-main-01',
    stream: 'run:run-01',
    seq: 6,
    epoch: 1,
    occurred_at: SAMPLE_TIMESTAMP,
    provenance: VALID_SYSTEM_PROVENANCE,
    event_type: 'decision.requested',
    payload: {
      decision_id: 'dec-001',
      question: VALID_WORKER_QUESTION,
      risk_level: 2,
      expires_at: SAMPLE_TIMESTAMP,
    },
  },
  {
    schema_version: 1,
    event_id: SAMPLE_ULID,
    source_id: 'orch-main-01',
    stream: 'run:run-01',
    seq: 7,
    epoch: 1,
    occurred_at: SAMPLE_TIMESTAMP,
    provenance: VALID_HUMAN_PROVENANCE,
    event_type: 'decision.answered',
    payload: {
      decision_id: 'dec-001',
      chosen_option_id: 'opt-null',
      answered_by: 'tg:123456',
      human_message_id: 'tg-msg-42',
      scope: 'work_item',
      reusable: false,
    },
  },
  {
    schema_version: 1,
    event_id: SAMPLE_ULID,
    source_id: 'orch-main-01',
    stream: 'run:run-01',
    seq: 8,
    epoch: 1,
    occurred_at: SAMPLE_TIMESTAMP,
    provenance: VALID_HUMAN_PROVENANCE,
    event_type: 'rule.proposed',
    payload: {
      proposal_id: SAMPLE_ULID_2,
      source_decision_id: 'dec-001',
      title: 'Sempre aceitar epoch null offline',
      body_md: 'WorkItems reservados offline trafegam com epoch: null.',
      scope: 'project',
      authority: 'decision',
      related_paths: ['packages/contracts/src/events.ts'],
      target_state: 'proposed',
      human_message_id: 'tg-msg-43',
    },
  },
  {
    schema_version: 1,
    event_id: SAMPLE_ULID,
    source_id: 'orch-main-01',
    stream: 'run:run-01',
    seq: 9,
    epoch: 1,
    occurred_at: SAMPLE_TIMESTAMP,
    fencing_token: 4,
    provenance: VALID_SYSTEM_PROVENANCE,
    event_type: 'integration.finished',
    payload: {
      integration_id: 'int-001',
      expected_head: SAMPLE_SHA,
      candidate_commit: SAMPLE_SHA_2,
      target_ref: 'refs/heads/main',
      status: 'integrated',
    },
  },
  {
    schema_version: 1,
    event_id: SAMPLE_ULID,
    source_id: 'orch-main-01',
    stream: 'run:run-01',
    seq: 10,
    epoch: 2,
    occurred_at: SAMPLE_TIMESTAMP,
    provenance: VALID_SYSTEM_PROVENANCE,
    event_type: 'checkpoint.recorded',
    payload: {
      work_item_id: SAMPLE_ULID,
      checkpoint_id: SAMPLE_ULID_2,
      summary: 'Contratos P0.1 implementados e validados.',
      branch: 'main',
      head_sha: SAMPLE_SHA_2,
      next_steps: ['Iniciar P0.2'],
    },
  },
];

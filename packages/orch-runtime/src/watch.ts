import * as path from 'node:path';
import type { CardStatus, TaskRunState } from '@memorybox/orch-core';
import type {
  ExecutionRecord,
  OrchestratorRepository,
  PlanCardRecord,
  TaskRunRecord,
} from '@memorybox/orch-persistence';
import { redactText } from '@memorybox/redaction';

export const HUMAN_CARD_STATUSES = [
  'a fazer',
  'fazendo',
  'verificando',
  'pronto',
  'esperando',
  'precisa de você',
] as const;
export type HumanCardStatus = (typeof HUMAN_CARD_STATUSES)[number];

export interface WatchCardEntry {
  readonly card_number: number;
  readonly task_id: string;
  readonly title: string;
  readonly status: CardStatus;
  readonly human_status: HumanCardStatus;
  readonly glyph: string;
  readonly run_id: string | null;
  readonly run_state: TaskRunState | null;
  readonly commit_sha: string | null;
  readonly blocked_reason_human: string | null;
}

export interface WatchActiveCardSummary {
  readonly card_number: number;
  readonly task_id: string;
  readonly title: string;
  readonly status: CardStatus;
  readonly human_status: HumanCardStatus;
  readonly run_state: TaskRunState;
  readonly role: 'maker' | 'checker' | 'gate' | null;
  readonly actor_label: string;
  readonly provider: string | null;
  readonly model: string | null;
  readonly stage_elapsed_seconds: number;
  readonly last_signal_seconds_ago: number;
  readonly stale_warning: boolean;
  readonly attempt_number: number;
  readonly max_attempts: number;
  readonly failed_attempts: number;
  readonly last_error_kind: string | null;
  readonly retrying_after_failure: boolean;
}

export interface WatchSnapshot {
  readonly generated_at: string;
  readonly has_plan: boolean;
  readonly plan_id: string | null;
  readonly plan_title: string | null;
  readonly plan_status: string | null;
  readonly branch_name: string | null;
  readonly pr_url: string | null;
  readonly progress: {
    readonly done: number;
    readonly total: number;
    readonly percent: number;
    readonly bar: string;
  };
  readonly active_card: WatchActiveCardSummary | null;
  readonly loop_alert: string | null;
  readonly quota_resume_at: string | null;
  readonly cards: readonly WatchCardEntry[];
  readonly cards_strip: string;
  readonly action_line: string;
  readonly short_line: string;
  readonly text: string;
}

export interface BuildWatchSnapshotOptions {
  readonly planId?: string;
  readonly nowMs?: number;
  readonly staleThresholdSeconds?: number;
  readonly timeZone?: string;
}

export function cardStatusToHumanPtBr(status: CardStatus): HumanCardStatus {
  switch (status) {
    case 'todo':
      return 'a fazer';
    case 'running':
      return 'fazendo';
    case 'verifying':
      return 'verificando';
    case 'done':
      return 'pronto';
    case 'waiting':
      return 'esperando';
    case 'blocked':
      return 'precisa de você';
  }
}

function cardStatusGlyph(status: CardStatus): string {
  switch (status) {
    case 'done':
      return '✓';
    case 'running':
      return '▶';
    case 'verifying':
      return '◎';
    case 'waiting':
      return '⏳';
    case 'blocked':
      return '!';
    case 'todo':
      return '·';
  }
}

export function formatProgressBar(
  done: number,
  total: number,
): {
  readonly percent: number;
  readonly bar: string;
} {
  if (total <= 0) {
    return { percent: 0, bar: '[░░░░░] 0/0 cards (0%)' };
  }
  const safeDone = Math.max(0, Math.min(done, total));
  const percent = Math.round((safeDone / total) * 100);
  const width = total <= 10 ? total : 10;
  const filled = Math.round((safeDone / total) * width);
  const barInner = `${'█'.repeat(filled)}${'░'.repeat(Math.max(0, width - filled))}`;
  const cardWord = total === 1 ? 'card' : 'cards';
  return {
    percent,
    bar: `[${barInner}] ${safeDone}/${total} ${cardWord} (${percent}%)`,
  };
}

function formatSecondsShort(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  const rem = safe % 60;
  if (mins < 60) {
    return rem === 0 ? `${mins}m` : `${mins}m${String(rem).padStart(2, '0')}s`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h${String(remMins).padStart(2, '0')}m`;
}

function formatTimeHHMM(iso: string, timeZone?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'em breve';
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      ...(timeZone ? { timeZone } : {}),
    }).format(date);
  } catch {
    return iso.slice(11, 16);
  }
}

function humanizeProviderName(provider: string | null | undefined): string {
  if (!provider) return 'automático';
  const lower = provider.toLowerCase();
  if (lower.includes('openai') || lower.includes('codex')) return 'Codex';
  if (lower.includes('google') || lower.includes('agy') || lower.includes('gemini')) return 'agy';
  if (lower.includes('anthropic') || lower.includes('claude')) return 'Claude';
  return redactText(provider).redacted;
}

export function humanizeWatchReason(raw: string | null | undefined): string {
  if (!raw || raw.trim().length === 0) return 'precisa da sua revisão para continuar';
  const lower = raw.toLocaleLowerCase('en-US');
  if (/card pulado pelo usu[aá]rio/i.test(raw)) {
    return 'card pulado pelo usuário';
  }
  if (/environment_error:enoent_binary|\benoent\b|command not found/.test(lower)) {
    return 'ferramenta ausente no ambiente do daemon (rode orch doctor)';
  }
  if (/environment_error:bwrap_sandbox_failure|sandbox_violation|bwrap/.test(lower)) {
    return 'falha no isolamento bwrap do ambiente';
  }
  if (
    /environment_error:model_or_version_incompatible|unsupported model|model not found/.test(lower)
  ) {
    return 'modelo ou versão da ferramenta incompatível';
  }
  if (/auth_error|authentication failure|unauthorized|\b401\b|login expirado/.test(lower)) {
    return 'login expirado na ferramenta de IA';
  }
  if (
    /loop|repeated_failure_fingerprint|identical_diff_loop|repeated_error_and_diff_loop/.test(lower)
  ) {
    return 'mesma falha repetida nas tentativas (loop detectado)';
  }
  if (/checker unavailable|revisor indispon[ií]vel/.test(lower)) {
    return 'revisor independente indisponível';
  }
  if (/repeated identical cli_error|repeated_cli_error/.test(lower)) {
    return 'falha repetida na execução da ferramenta';
  }
  if (/quota_exhausted|quota exhausted|aguardando cota/.test(lower)) {
    return 'cota temporariamente esgotada';
  }
  if (/repair_budget|model_budget|budget exhausted/.test(lower)) {
    return 'limite de tentativas atingido';
  }
  if (/repository or worktree|repo_unavailable|worktree unavailable/.test(lower)) {
    return 'repositório ou worktree indisponível';
  }
  if (/setup_script|unauthorized_setup_script/.test(lower)) {
    return 'tentativa de alterar script protegido de setup sem aprovação';
  }
  if (/scope_guard|forbidden_path|out_of_scope|touches_paths|gate_config_modified/.test(lower)) {
    return 'alteração fora do escopo autorizado';
  }
  if (/sec-006|ineligible|exogenous/.test(lower)) {
    return 'sem revisor independente disponível';
  }
  if (/rebase|diverged|conflict/.test(lower)) {
    return 'conflito ao integrar alterações na branch';
  }
  if (/stack_gate|gate/.test(lower)) {
    return 'falha nas verificações automáticas';
  }
  if (/needs_decision|decision|blocked_on_human/.test(lower)) {
    return 'aguardando sua decisão';
  }
  const cleaned = redactText(
    raw
      .replace(/\[[A-Z0-9_:-]{3,}\]/g, '')
      .replace(/\b(?:BLOCKED_ON_HUMAN|FAILED_TERMINAL|CLI_ERROR|INFRA_FAILURE)\b/g, '')
      .replace(/\bsha256:[a-f0-9]{16,}\b/gi, '')
      .replace(/\b[a-f0-9]{40}\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim(),
  ).redacted;
  return cleaned.length > 0 ? cleaned.slice(0, 140) : 'precisa da sua atenção';
}

function selectTargetPlan(repo: OrchestratorRepository, planId?: string) {
  if (planId !== undefined) {
    return repo.getPlan(planId);
  }
  const plans = repo.listPlans();
  if (plans.length === 0) return null;

  const sortedByUpdated = [...plans].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  // Prefer the most recently updated plan that still has non-terminal work
  for (const plan of sortedByUpdated) {
    const runs = repo.listTaskRuns(plan.plan_id);
    if (
      runs.some(
        (r) => r.state !== 'APPROVED' && r.state !== 'CANCELLED' && r.state !== 'FAILED_TERMINAL',
      )
    ) {
      return plan;
    }
  }
  return sortedByUpdated[0] ?? null;
}

function computeRunSignalAndStage(
  repo: OrchestratorRepository,
  run: TaskRunRecord,
  nowMs: number,
): {
  readonly stageElapsedSeconds: number;
  readonly lastSignalSecondsAgo: number;
  readonly latestExecution: ExecutionRecord | null;
  readonly attemptNumber: number;
  readonly maxAttempts: number;
  readonly failedAttempts: number;
  readonly lastErrorKind: string | null;
  readonly retryingAfterFailure: boolean;
} {
  const lease = repo.getLease(run.run_id);
  const events = repo.listEvents(run.run_id);
  const executions = repo.listExecutions(run.run_id);
  const attempts = repo.listAttempts(run.run_id);
  const gateRuns = repo.listGateRuns(run.run_id);
  const task = repo.getTask(run.plan_id, run.task_id);

  let lastResumeAt: string | null = null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.event_type === 'run.resume_requested') {
      lastResumeAt = events[i]!.created_at;
      break;
    }
  }
  const recentAttempts = attempts.filter(
    (att) => lastResumeAt === null || att.started_at >= lastResumeAt,
  );
  const recentExecutions = executions.filter(
    (exec) => lastResumeAt === null || exec.started_at >= lastResumeAt,
  );
  const recentEvents = events.filter(
    (ev) => lastResumeAt === null || ev.created_at >= lastResumeAt,
  );
  const attemptNumber = Math.max(recentAttempts.at(-1)?.attempt_number ?? 0, run.model_calls_used);
  const maxAttempts = task?.max_model_calls ?? 12;
  const failedAttempts = recentAttempts.filter((att) => att.status === 'FAILED').length;
  const lastFailedExec = [...recentExecutions]
    .reverse()
    .find(
      (exec) =>
        exec.status === 'INFRA_FAILURE' ||
        exec.status === 'TIMED_OUT' ||
        (typeof exec.invocation_outcome === 'string' &&
          [
            'CLI_ERROR',
            'INFRA_FAILURE',
            'AUTH_ERROR',
            'INVALID_FLAG',
            'TIMEOUT_IDLE',
            'TIMEOUT_WALL',
            'QUOTA_EXHAUSTED',
          ].includes(exec.invocation_outcome)),
    );
  const lastErrorKind =
    lastFailedExec?.invocation_outcome ??
    (lastFailedExec?.status === 'TIMED_OUT'
      ? 'TIMEOUT'
      : lastFailedExec?.status === 'INFRA_FAILURE'
        ? 'INFRA_FAILURE'
        : null);
  const hasRecentInfraRetryEvent = recentEvents.some(
    (ev) =>
      ev.event_type === 'attempt.infra_requeued' ||
      ev.event_type === 'attempt.maker_cli_error_failover',
  );
  const isRetryingState =
    run.state === 'EXECUTING' ||
    run.state === 'PREPARING' ||
    run.state === 'CLAIMED' ||
    run.state === 'RETRY_QUEUED' ||
    run.state === 'RECOVERING' ||
    run.state === 'GATE_RUNNING' ||
    run.state === 'REVIEWING';
  const retryingAfterFailure = isRetryingState && (failedAttempts > 0 || hasRecentInfraRetryEvent);

  const signalTimestamps: number[] = [];
  const parseTs = (iso: string | null | undefined): number | null => {
    if (!iso) return null;
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t : null;
  };

  const runUpdated = parseTs(run.updated_at);
  if (runUpdated !== null) signalTimestamps.push(runUpdated);
  const leaseHb = parseTs(lease?.heartbeat_at);
  if (leaseHb !== null) signalTimestamps.push(leaseHb);

  const lastEvent = events.at(-1);
  const lastEventTs = parseTs(lastEvent?.created_at);
  if (lastEventTs !== null) signalTimestamps.push(lastEventTs);

  const latestExec = executions.at(-1) ?? null;
  const execStartTs = parseTs(latestExec?.started_at);
  const execEndTs = parseTs(latestExec?.finished_at);
  if (execStartTs !== null) signalTimestamps.push(execStartTs);
  if (execEndTs !== null) signalTimestamps.push(execEndTs);

  const lastGate = gateRuns.at(-1);
  const lastGateTs = parseTs(lastGate?.created_at);
  if (lastGateTs !== null) signalTimestamps.push(lastGateTs);

  const latestSignalMs = signalTimestamps.length > 0 ? Math.max(...signalTimestamps) : nowMs;
  const lastSignalSecondsAgo = Math.max(0, Math.floor((nowMs - latestSignalMs) / 1000));

  // Find when the run entered its current state
  let stageStartMs = runUpdated ?? nowMs;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    try {
      const payload = JSON.parse(ev.payload_json) as { readonly to_state?: unknown };
      if (payload.to_state === run.state) {
        const ts = parseTs(ev.created_at);
        if (ts !== null) {
          stageStartMs = ts;
          break;
        }
      }
    } catch {
      // Ignore unparseable payloads
    }
  }
  const stageElapsedSeconds = Math.max(0, Math.floor((nowMs - stageStartMs) / 1000));

  return {
    stageElapsedSeconds,
    lastSignalSecondsAgo,
    latestExecution: latestExec,
    attemptNumber,
    maxAttempts,
    failedAttempts,
    lastErrorKind,
    retryingAfterFailure,
  };
}

function buildFallbackCardsFromRuns(
  repo: OrchestratorRepository,
  planId: string,
  runs: readonly TaskRunRecord[],
): readonly PlanCardRecord[] {
  const now = new Date().toISOString();
  return runs.map((run, idx) => {
    const task = repo.getTask(planId, run.task_id);
    const status: CardStatus =
      run.state === 'APPROVED'
        ? 'done'
        : run.state === 'CLAIMED' ||
            run.state === 'PREPARING' ||
            run.state === 'EXECUTING' ||
            run.state === 'RECOVERING'
          ? 'running'
          : run.state === 'GATE_RUNNING' || run.state === 'REVIEWING' || run.state === 'INTEGRATING'
            ? 'verifying'
            : run.state === 'WAITING_CAPACITY' || run.state === 'WAITING_QUOTA'
              ? 'waiting'
              : run.state === 'BLOCKED_ON_HUMAN' ||
                  run.state === 'BLOCKED_ON_DECISION' ||
                  run.state === 'FAILED_TERMINAL' ||
                  run.state === 'CANCELLED'
                ? 'blocked'
                : 'todo';
    return {
      plan_id: planId,
      card_number: idx + 1,
      task_id: run.task_id,
      title: task?.title ?? run.task_id,
      goal: task?.objective ?? '',
      done_when_json: task?.acceptance_json ?? '[]',
      depends_on_json: task?.depends_on_json ?? '[]',
      touches_paths_json: task?.touches_paths_json ?? '[]',
      out_of_scope: '',
      max_minutes: task?.max_wall_minutes ?? 30,
      max_attempts: task?.max_repair_attempts ?? 3,
      status,
      handoff_note: null,
      commit_sha: run.integrated_commit,
      branch_name: `orch/${planId}`,
      created_at: run.created_at,
      updated_at: run.updated_at || now,
    };
  });
}

/**
 * Builds a deterministic, read-only SQLite watch snapshot rendered with fixed PT-BR templates
 * (zero LLM, zero `inotify`). Shared by `orch watch`, `orch status --short`, and MCP `run_watch_status`.
 */
export function buildWatchSnapshot(
  repo: OrchestratorRepository,
  options?: BuildWatchSnapshotOptions,
): WatchSnapshot {
  const nowMs = options?.nowMs ?? Date.now();
  const generatedAt = new Date(nowMs).toISOString();
  const staleThresholdSeconds = options?.staleThresholdSeconds ?? 180;

  const plan = selectTargetPlan(repo, options?.planId);
  if (plan === null) {
    const emptyBar = formatProgressBar(0, 0);
    const actionLine = 'Você não precisa fazer nada.';
    const shortLine = 'Nenhum plano encontrado. Você não precisa fazer nada.';
    return {
      generated_at: generatedAt,
      has_plan: false,
      plan_id: null,
      plan_title: null,
      plan_status: null,
      branch_name: null,
      pr_url: null,
      progress: { done: 0, total: 0, percent: 0, bar: emptyBar.bar },
      active_card: null,
      loop_alert: null,
      quota_resume_at: null,
      cards: [],
      cards_strip: '',
      action_line: actionLine,
      short_line: shortLine,
      text: `Orquestrador · nenhum plano ativo.\nAção: ${actionLine}`,
    };
  }

  const runs = repo.listTaskRuns(plan.plan_id);
  const runByTask = new Map(runs.map((r) => [r.task_id, r]));
  const storedCards = repo.listPlanCards(plan.plan_id);
  const cardsRaw =
    storedCards.length > 0 ? storedCards : buildFallbackCardsFromRuns(repo, plan.plan_id, runs);
  const publications = repo.listPlanPublications(plan.plan_id);

  const branchName = publications[0]?.branch_name ?? cardsRaw[0]?.branch_name ?? null;
  const prUrl = publications.find((p) => p.pr_url !== null)?.pr_url ?? null;

  const cardEntries: WatchCardEntry[] = cardsRaw.map((card) => {
    const run = runByTask.get(card.task_id) ?? null;
    const isSkipped =
      run?.state === 'CANCELLED' &&
      run.blocked_reason !== null &&
      /pulado/i.test(run.blocked_reason);
    const effectiveStatus: CardStatus = card.status;
    return {
      card_number: card.card_number,
      task_id: card.task_id,
      title: redactText(card.title).redacted,
      status: effectiveStatus,
      human_status: cardStatusToHumanPtBr(effectiveStatus),
      glyph: isSkipped ? '⊘' : cardStatusGlyph(effectiveStatus),
      run_id: run?.run_id ?? null,
      run_state: run?.state ?? null,
      commit_sha: card.commit_sha ?? run?.integrated_commit ?? null,
      blocked_reason_human:
        run?.blocked_reason && effectiveStatus === 'blocked'
          ? humanizeWatchReason(run.blocked_reason)
          : null,
    };
  });

  const doneCount = cardEntries.filter((c) => c.status === 'done').length;
  const totalCount = cardEntries.length;
  const progressInfo = formatProgressBar(doneCount, totalCount);
  const cardsStrip = cardEntries.map((c) => `${c.glyph} #${c.card_number}`).join('  ');

  // Detect todo cards whose direct or transitive dependency is terminally unapproved
  // (CANCELLED or FAILED_TERMINAL), since runner.ts requires APPROVED dependencies.
  const depsByTask = new Map<string, readonly string[]>();
  for (const card of cardsRaw) {
    let parsedDeps: readonly string[] = [];
    try {
      const raw = JSON.parse(card.depends_on_json) as unknown;
      if (Array.isArray(raw)) {
        parsedDeps = raw.filter((d): d is string => typeof d === 'string');
      }
    } catch {
      parsedDeps = [];
    }
    depsByTask.set(card.task_id, parsedDeps);
  }
  const cardNumberByTask = new Map(cardEntries.map((c) => [c.task_id, c.card_number]));
  const findTerminalBlockerCards = (taskId: string): number[] => {
    const blockers = new Set<number>();
    const visited = new Set<string>();
    const visit = (currentTaskId: string): void => {
      if (visited.has(currentTaskId)) return;
      visited.add(currentTaskId);
      for (const depId of depsByTask.get(currentTaskId) ?? []) {
        const depRun = runByTask.get(depId);
        if (depRun?.state === 'CANCELLED' || depRun?.state === 'FAILED_TERMINAL') {
          const depCardNum = cardNumberByTask.get(depId);
          if (depCardNum !== undefined) blockers.add(depCardNum);
        } else {
          visit(depId);
        }
      }
    };
    visit(taskId);
    return [...blockers].sort((a, b) => a - b);
  };

  const deadlockedTodoCards: WatchCardEntry[] = [];
  const runnableTodoCards: WatchCardEntry[] = [];
  const deadlockRootSet = new Set<number>();
  for (const entry of cardEntries) {
    if (entry.status !== 'todo') continue;
    const blockers = findTerminalBlockerCards(entry.task_id);
    if (blockers.length > 0) {
      deadlockedTodoCards.push(entry);
      for (const b of blockers) deadlockRootSet.add(b);
    } else {
      runnableTodoCards.push(entry);
    }
  }
  const deadlockRootCards = [...deadlockRootSet].sort((a, b) => a - b);

  // Identify active card (priority: running/verifying -> waiting -> blocked -> first runnable todo)
  const focusEntry =
    cardEntries.find((c) => c.status === 'running' || c.status === 'verifying') ??
    cardEntries.find((c) => c.status === 'waiting') ??
    cardEntries.find((c) => c.status === 'blocked' && c.run_state !== 'CANCELLED') ??
    runnableTodoCards[0] ??
    null;

  let activeCard: WatchActiveCardSummary | null = null;
  if (focusEntry !== null && focusEntry.run_id !== null) {
    const run = runByTask.get(focusEntry.task_id)!;
    const {
      stageElapsedSeconds,
      lastSignalSecondsAgo,
      latestExecution,
      attemptNumber,
      maxAttempts,
      failedAttempts,
      lastErrorKind,
      retryingAfterFailure,
    } = computeRunSignalAndStage(repo, run, nowMs);
    const role: 'maker' | 'checker' | 'gate' | null =
      run.state === 'REVIEWING'
        ? 'checker'
        : run.state === 'GATE_RUNNING'
          ? 'gate'
          : run.state === 'EXECUTING' ||
              run.state === 'PREPARING' ||
              run.state === 'CLAIMED' ||
              run.state === 'INTEGRATING'
            ? 'maker'
            : null;
    const provider = latestExecution?.model_provider ?? latestExecution?.provider ?? null;
    const model = latestExecution?.model_id ?? latestExecution?.model ?? null;
    const actorLabel =
      role === 'checker'
        ? `Checker: ${humanizeProviderName(provider)}${model ? ` (${redactText(model).redacted})` : ''}`
        : role === 'gate'
          ? 'Gate determinístico'
          : role === 'maker'
            ? `Maker: ${humanizeProviderName(provider)}${model ? ` (${redactText(model).redacted})` : ''}`
            : `Etapa: ${focusEntry.human_status}`;

    const isActivelyWorking = focusEntry.status === 'running' || focusEntry.status === 'verifying';
    activeCard = {
      card_number: focusEntry.card_number,
      task_id: focusEntry.task_id,
      title: focusEntry.title,
      status: focusEntry.status,
      human_status: focusEntry.human_status,
      run_state: run.state,
      role,
      actor_label: actorLabel,
      provider,
      model,
      stage_elapsed_seconds: stageElapsedSeconds,
      last_signal_seconds_ago: lastSignalSecondsAgo,
      stale_warning: isActivelyWorking && lastSignalSecondsAgo >= staleThresholdSeconds,
      attempt_number: attemptNumber,
      max_attempts: maxAttempts,
      failed_attempts: failedAttempts,
      last_error_kind: lastErrorKind,
      retrying_after_failure: retryingAfterFailure,
    };
  }

  // Detect loop alerts across plan runs
  let loopAlert: string | null = null;
  for (const run of runs) {
    if (
      run.blocked_reason &&
      /loop|repeated_failure_fingerprint|identical_diff_loop|repeated_error_and_diff_loop/i.test(
        run.blocked_reason,
      )
    ) {
      const card = cardEntries.find((c) => c.task_id === run.task_id);
      loopAlert = `Card #${card?.card_number ?? '?'} pausado por repetição idêntica de erro/diff (loop detector).`;
      break;
    }
    const lastEv = repo.listEvents(run.run_id).at(-1);
    if (lastEv?.event_type === 'loop.detected') {
      const card = cardEntries.find((c) => c.task_id === run.task_id);
      loopAlert = `Loop detectado no card #${card?.card_number ?? '?'} — execução pausada para evitar gasto em círculo.`;
      break;
    }
  }

  // Detect active cooldown resume time when waiting on capacity/quota, distinguishing real quota
  // cooldowns from failure-driven cooldowns (INFRA_FAILURE / CLI_ERROR / etc.).
  const hasWaiting = cardEntries.some((c) => c.status === 'waiting');
  const isWaitingQuotaState = cardEntries.some((c) => c.run_state === 'WAITING_QUOTA');
  let quotaResumeAt: string | null = null;
  let failureCooldown: { readonly resumeAt: string; readonly errorKind: string } | null = null;
  if (hasWaiting) {
    const activeCooldowns = repo
      .listProviderHealth()
      .filter((p) => p.resume_at !== null && Date.parse(p.resume_at) > nowMs)
      .sort((a, b) => Date.parse(a.resume_at!) - Date.parse(b.resume_at!));
    const quotaCooldowns = activeCooldowns.filter(
      (p) => p.last_error_kind === 'QUOTA_EXHAUSTED' || p.last_error_kind === 'RATE_LIMIT',
    );
    const nonQuotaCooldowns = activeCooldowns.filter(
      (p) =>
        p.last_error_kind !== null &&
        p.last_error_kind !== 'QUOTA_EXHAUSTED' &&
        p.last_error_kind !== 'RATE_LIMIT',
    );
    if (quotaCooldowns.length > 0) {
      quotaResumeAt = quotaCooldowns[0]!.resume_at;
    } else if (nonQuotaCooldowns.length > 0 && !isWaitingQuotaState) {
      failureCooldown = {
        resumeAt: nonQuotaCooldowns[0]!.resume_at!,
        errorKind: nonQuotaCooldowns[0]!.last_error_kind!,
      };
    } else if (activeCooldowns.length > 0) {
      quotaResumeAt = activeCooldowns[0]!.resume_at;
    }
  }

  // Build the clear final action line
  const blockedNeedingHuman = cardEntries.find(
    (c) =>
      c.status === 'blocked' &&
      c.run_state !== 'CANCELLED' &&
      (c.run_state === 'BLOCKED_ON_HUMAN' ||
        c.run_state === 'BLOCKED_ON_DECISION' ||
        c.run_state === 'FAILED_TERMINAL'),
  );
  const hasActivelyRunning = cardEntries.some(
    (c) => c.status === 'running' || c.status === 'verifying',
  );
  const allFinished =
    totalCount > 0 && cardEntries.every((c) => c.status === 'done' || c.run_state === 'CANCELLED');
  const dagDeadlocked =
    !hasActivelyRunning &&
    !hasWaiting &&
    blockedNeedingHuman === undefined &&
    runnableTodoCards.length === 0 &&
    deadlockedTodoCards.length > 0;

  let actionLine: string;
  if (blockedNeedingHuman !== undefined) {
    const reason = blockedNeedingHuman.blocked_reason_human ?? 'precisa da sua atenção';
    actionLine = `Preciso de você: card #${blockedNeedingHuman.card_number} — ${reason}.`;
  } else if (dagDeadlocked) {
    const blockedList = deadlockedTodoCards.map((c) => `#${c.card_number}`).join(', ');
    const rootList = deadlockRootCards.map((n) => `#${n}`).join(', ');
    const depPhrase =
      deadlockedTodoCards.length === 1
        ? `card ${blockedList} depende`
        : `cards ${blockedList} dependem`;
    actionLine = `Preciso de você: plano travado por dependência — ${depPhrase} de ${rootList} (pulado/encerrado). Retome ou aborte o plano.`;
  } else if (hasWaiting && !hasActivelyRunning) {
    if (failureCooldown !== null) {
      const failCount =
        activeCard !== null && activeCard.failed_attempts > 0
          ? ` — ${activeCard.failed_attempts} falha(s) recente(s)`
          : '';
      actionLine = `Atenção: aguardando cooldown após falha (${failureCooldown.errorKind}) até ${formatTimeHHMM(failureCooldown.resumeAt, options?.timeZone)}${failCount}.`;
    } else if (quotaResumeAt !== null) {
      actionLine = `Esperando cota até ${formatTimeHHMM(quotaResumeAt, options?.timeZone)}.`;
    } else if (activeCard?.retrying_after_failure) {
      const errTag = activeCard.last_error_kind ? ` (${activeCard.last_error_kind})` : '';
      actionLine = `Atenção: aguardando retomada após falha${errTag} — ${activeCard.failed_attempts} falha(s) recente(s).`;
    } else {
      actionLine = 'Esperando cota voltar para retomar automaticamente.';
    }
  } else if (allFinished) {
    if (prUrl) {
      actionLine = `Concluído! PR pronto para revisão: ${redactText(prUrl).redacted}`;
    } else if (branchName) {
      actionLine = `Concluído na branch local ${branchName}. Você não precisa fazer nada.`;
    } else {
      actionLine = 'Concluído! Você não precisa fazer nada.';
    }
  } else if (activeCard?.retrying_after_failure) {
    const errTag = activeCard.last_error_kind ? ` (${activeCard.last_error_kind})` : '';
    const attemptInfo =
      activeCard.attempt_number > 0
        ? `, tentativa ${activeCard.attempt_number}/${activeCard.max_attempts}`
        : '';
    actionLine = `Atenção: card #${activeCard.card_number} em retry${errTag} — ${activeCard.failed_attempts} falha(s) recente(s)${attemptInfo}.`;
  } else {
    actionLine = 'Você não precisa fazer nada.';
  }

  const projectName = path.basename(plan.repo_path);
  const header = `Plano: ${redactText(projectName).redacted} (${plan.plan_id})${branchName ? ` · Branch: ${branchName}` : ''}`;

  const lines: string[] = [header, progressInfo.bar];

  if (activeCard !== null) {
    const attemptTag =
      activeCard.attempt_number > 0
        ? ` · tentativa ${activeCard.attempt_number}/${activeCard.max_attempts}`
        : '';
    const retryTag = activeCard.retrying_after_failure
      ? ` · ⚠ retry em andamento (${activeCard.failed_attempts} falha(s)${activeCard.last_error_kind ? `: ${activeCard.last_error_kind}` : ''})`
      : '';
    const staleTag = activeCard.stale_warning ? ' ⚠ sem sinal recente' : '';
    lines.push(
      `Atual: ▶ #${activeCard.card_number} ${activeCard.title} (${activeCard.human_status}) · ${activeCard.actor_label}${attemptTag}${retryTag} · etapa há ${formatSecondsShort(activeCard.stage_elapsed_seconds)} · último sinal há ${formatSecondsShort(activeCard.last_signal_seconds_ago)}${staleTag}`,
    );
  } else if (allFinished && prUrl) {
    lines.push(`PR: ${redactText(prUrl).redacted}`);
  }

  if (loopAlert !== null) {
    lines.push(`⚠ Alerta de loop: ${loopAlert}`);
  }

  if (cardsStrip.length > 0) {
    lines.push(`Cards: ${cardsStrip}`);
  }

  lines.push(`Ação: ${actionLine}`);

  const shortMiddle =
    activeCard !== null
      ? ` · ▶ #${activeCard.card_number} ${activeCard.title} (${activeCard.human_status}, último sinal há ${formatSecondsShort(activeCard.last_signal_seconds_ago)})`
      : '';
  const shortLine = redactText(`${progressInfo.bar}${shortMiddle} · ${actionLine}`).redacted;
  const text = redactText(lines.join('\n')).redacted;

  return {
    generated_at: generatedAt,
    has_plan: true,
    plan_id: plan.plan_id,
    plan_title: redactText(projectName).redacted,
    plan_status: plan.status,
    branch_name: branchName,
    pr_url: prUrl !== null ? redactText(prUrl).redacted : null,
    progress: {
      done: doneCount,
      total: totalCount,
      percent: progressInfo.percent,
      bar: progressInfo.bar,
    },
    active_card: activeCard,
    loop_alert: loopAlert,
    quota_resume_at: quotaResumeAt,
    cards: cardEntries,
    cards_strip: cardsStrip,
    action_line: redactText(actionLine).redacted,
    short_line: shortLine,
    text,
  };
}

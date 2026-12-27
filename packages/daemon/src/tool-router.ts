import {
  SKILL_LOCK_FILENAME,
  SkillLockSchema,
  SkillResolveRequestSchema,
  SkillResolveResponseSchema,
  type SkillAgent,
  type SkillLock,
  type SkillScope,
} from '@memorybox/contracts';
import { redactText } from '@memorybox/redaction';
import type { KeyObject } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  CliHandoffInputSchema,
  CliNoteInputSchema,
  CliNotifyAckInputSchema,
  CliNotifyListInputSchema,
  CliNotifySendInputSchema,
  CliSummaryInputSchema,
  CodeIndexInputSchema,
  ContextBootstrapInputSchema,
  LintRepoInputSchema,
  McpContextCompileInputSchema,
  McpContextCompileOutputSchema,
  McpSkillsResolveInputSchema,
  McpSkillsResolveOutputSchema,
  MemoryGetInputSchema,
  MemoryHandoffInputSchema,
  MemoryItemSchema,
  MemoryProposeInputSchema,
  MemorySearchInputSchema,
  MetricsSummaryInputSchema,
  ReceiptGetInputSchema,
  ReceiptListInputSchema,
  ReindexInputSchema,
  ReviewApproveInputSchema,
  ReviewListInputSchema,
  ReviewRejectInputSchema,
  SessionStatusInputSchema,
  SessionTaintInputSchema,
  SessionUntaintInputSchema,
  SyncRunInputSchema,
  readSkillJson,
  resolveSkills,
  TEAM_NOTIFY_DEFAULT_TTL_MS,
  TEAM_NOTIFY_MAX_TTL_MS,
  TelemetrySetInputSchema,
  computeMemoryContentHash,
  deriveNoteSummary,
  deriveNoteTitle,
  err,
  formatSecretScanSummary,
  formatUntrustedNotificationSummary,
  generateUlid,
  getInitialLifecycle,
  ok,
  parseEd25519PublicKey,
  sanitizeNotificationSummary,
  scanFieldsForSecrets,
  verifyNotificationSignature,
  type CliHandoffOutput,
  type CliNoteOutput,
  type CliNotifyAckOutput,
  type CliNotifyListOutput,
  type CliNotifySendOutput,
  type CliSummaryOutput,
  type ClientKind,
  type CodeIndexOutput,
  type ContextBootstrapOutput,
  type DaemonHealthOutput,
  type DaemonMethod,
  type LintRepoOutput,
  type McpContextCompileOutput,
  type McpSkillsResolveOutput,
  type MemoryGetOutput,
  type MemoryHandoffOutput,
  type MemoryItem,
  type MemoryProposeOutput,
  type MemorySearchOutput,
  type MetricsSummaryOutput,
  type ReceiptGetOutput,
  type ReceiptListOutput,
  type ReindexOutput,
  type Result,
  type ReviewApproveOutput,
  type ReviewListOutput,
  type ReviewQueueLifecycle,
  type ReviewRejectOutput,
  type Scope,
  type SkillPackCache,
  type SessionStatusOutput,
  type SessionTaintOutput,
  type SessionTaintState,
  type SessionUntaintOutput,
  type StaleReason,
  type SyncRunOutput,
  type TeamNotificationCard,
  type TelemetryResetOutput,
  type TelemetrySetOutput,
  type TelemetryStatusOutput,
} from '@memorybox/core';
import {
  LeaseGuard,
  ModuleMapResolver,
  type CodeIndexDatabase,
  type CorporateCache,
  type LocalStorage,
} from '@memorybox/storage-local';
import * as path from 'node:path';
import {
  assertAgentIdentity,
  assertCanWriteScope,
  assertHasCapability,
  assertOrchestratorMethodAllowed,
  assertProjectAllowed,
  assertTelegramHitlMethodAllowed,
  deriveWriteOrigin,
  resolveEffectiveSearchScopes,
} from './auth/session.js';
import { SessionTaintTracker, isUntrustedSourceRef } from './auth/taint-tracker.js';
import type { SessionRecord, TokenStore } from './auth/token-store.js';
import { ContextCompiler, type CorporateLeaseBlockInfo } from './context-compiler.js';
import { DaemonError } from './errors.js';
import { GitHandoffMetadataProvider, PassiveHandoffEngine } from './handoff/index.js';
import { lintRepositoryMemory, resolveGitHeadSha, resolveGitRepoRoot } from './lint/index.js';
import { inspectMemoryReceiptForAudit, listMemoryReceiptsForAudit } from './receipt-audit.js';
import {
  PLACEHOLDER_HEAD_SHA,
  deriveRepoId,
  type ConstitutionHashProvider,
  type HandoffMetadataProvider,
} from './repo-context.js';
import { generateLocalSprintSummary } from './summary/index.js';
import { resolveOrCreateDeviceId, type SyncClient } from './sync/index.js';
import type { LocalTelemetryService } from './telemetry/index.js';
import { deriveSummaryFromBody } from './token-budget.js';
import type { ContextCompileExtras } from './v2/context-compile.js';
import {
  handleCliSessionCapture,
  type CliSessionCaptureOutput,
} from './v2/silent-capture/session-capture.js';
import type { SessionCaptureWorker } from './v2/silent-capture/capture-worker.js';
import type { QueryEmbedder } from './v2/embeddings/local-embedder.js';
import { AsyncMutex, mapStorageErrorToDaemonError } from './tool-router-support.js';
import {
  handleContextCompile,
  handleEventsAppend,
  handleNotesCapture,
  handleWorkCheckpoint,
  handleWorkLink,
  mirrorHandoffToWorkCheckpoint,
  type V2ServiceContext,
} from './v2/index.js';

interface DispatchRoute {
  readonly serialized: boolean;
  readonly run: (
    session: SessionRecord,
    params: unknown,
    extras?: ContextCompileExtras,
  ) => Result<unknown, DaemonError> | Promise<Result<unknown, DaemonError>>;
}

function readRoute(run: DispatchRoute['run']): DispatchRoute {
  return { serialized: false, run };
}

function writeRoute(run: DispatchRoute['run']): DispatchRoute {
  return { serialized: true, run };
}

export interface ToolRouterOptions {
  readonly storage: LocalStorage;
  /** Background silent-capture worker (Etapa 2a); `cli_session_capture` only enqueues. */
  readonly sessionCapture?: SessionCaptureWorker;
  /** Local query embedder (Etapa 1b). Absent = FTS5/BM25 only, with no embedding warnings. */
  readonly queryEmbedder?: QueryEmbedder;
  readonly codeIndex?: CodeIndexDatabase | null;
  readonly repoPaths?: Readonly<Record<string, string>>;
  readonly continuityOnly?: boolean;
  readonly socketPath: string;
  readonly startedAtMs: number;
  readonly tokenStore?: TokenStore;
  readonly taintTracker?: SessionTaintTracker;
  readonly handoffMetadataProvider?: HandoffMetadataProvider;
  readonly constitutionHashProvider?: ConstitutionHashProvider;
  readonly skillPackCache?: SkillPackCache;
  readonly corporateCache?: CorporateCache;
  readonly leaseGuard?: LeaseGuard;
  readonly syncClient?: SyncClient;
  readonly telemetryService?: LocalTelemetryService;
  readonly hubPublicKeyPem?: string | null;
  readonly defaultTenantId?: string | null;
  readonly defaultDeviceId?: string | null;
  readonly fileKeyStoreOptIn?: boolean;
  readonly now?: () => Date;
  readonly clockMs?: () => number;
}

export class ToolRouter {
  private readonly storage: LocalStorage;
  private readonly queryEmbedder: QueryEmbedder | undefined;
  private readonly sessionCapture: SessionCaptureWorker | undefined;
  private readonly codeIndex: CodeIndexDatabase | null;
  private readonly moduleMapResolver = new ModuleMapResolver();
  private readonly repoPaths: Readonly<Record<string, string>>;
  private readonly continuityOnly: boolean;
  private readonly socketPath: string;
  private readonly startedAtMs: number;
  private readonly tokenStore?: TokenStore;
  private readonly taintTracker: SessionTaintTracker;
  private readonly passiveHandoffEngine: PassiveHandoffEngine;
  private readonly contextCompiler: ContextCompiler;
  private readonly skillPackCache?: SkillPackCache;
  private readonly corporateCache?: CorporateCache;
  private readonly leaseGuard: LeaseGuard;
  private readonly syncClient?: SyncClient;
  private readonly telemetryService?: LocalTelemetryService;
  private readonly hubPublicKey: KeyObject | null;
  private readonly defaultTenantId: string | null;
  private readonly defaultDeviceId: string | null;
  private readonly fileKeyStoreOptIn: boolean;
  private readonly now: () => Date;
  private readonly clockMs?: () => number;
  private readonly writeMutex = new AsyncMutex();
  private routes: Record<DaemonMethod, DispatchRoute> | undefined;
  private readonly lastRepoPathByTokenId = new Map<string, string>();

  public constructor(options: ToolRouterOptions) {
    this.storage = options.storage;
    this.queryEmbedder = options.queryEmbedder;
    this.sessionCapture = options.sessionCapture;
    this.codeIndex = options.codeIndex ?? null;
    this.repoPaths = options.repoPaths ?? {};
    this.continuityOnly = options.continuityOnly ?? false;
    this.socketPath = options.socketPath;
    this.startedAtMs = options.startedAtMs;
    this.tokenStore = options.tokenStore;
    this.now = options.now ?? (() => new Date());
    this.clockMs = options.clockMs;
    this.taintTracker = options.taintTracker ?? new SessionTaintTracker();
    this.skillPackCache = options.skillPackCache;
    this.corporateCache = options.corporateCache;
    if (options.hubPublicKeyPem !== undefined && options.hubPublicKeyPem !== null) {
      let parsedKey: KeyObject | null = null;
      try {
        parsedKey = parseEd25519PublicKey(options.hubPublicKeyPem);
      } catch {
        parsedKey = null;
      }
      this.hubPublicKey = parsedKey;
    } else {
      this.hubPublicKey = null;
    }
    this.leaseGuard =
      options.leaseGuard ??
      new LeaseGuard({
        repository: options.storage,
        hubPublicKey: options.hubPublicKeyPem ?? null,
        now: this.now,
      });
    this.syncClient = options.syncClient;
    this.telemetryService = options.telemetryService;
    this.defaultTenantId = options.defaultTenantId ?? null;
    this.defaultDeviceId = options.defaultDeviceId ?? null;
    this.fileKeyStoreOptIn = options.fileKeyStoreOptIn ?? false;
    const handoffMetadataProvider =
      options.handoffMetadataProvider ?? new GitHandoffMetadataProvider();
    this.passiveHandoffEngine = new PassiveHandoffEngine({
      storage: options.storage,
      metadataProvider: handoffMetadataProvider,
      now: this.now,
    });
    this.contextCompiler = new ContextCompiler({
      storage: options.storage,
      tokenStore: options.tokenStore,
      constitutionHashProvider: options.constitutionHashProvider,
      pendingNotificationsProvider: {
        listPending: (context) => this.listPendingNotificationsForBootstrap(context),
      },
      now: this.now,
    });
  }

  public async dispatch(
    session: SessionRecord,
    method: DaemonMethod,
    params: unknown,
  ): Promise<Result<unknown, DaemonError>> {
    const startedAt = performance.now();
    const result = await this.dispatchInternal(session, method, params);
    const durationMs = Math.max(0, performance.now() - startedAt);
    this.telemetryService?.recordDaemonRpc({
      method,
      clientKind: session.client_kind,
      durationMs,
      ok: result.ok,
      errorCode: result.ok ? null : result.error.code,
    });
    return result;
  }

  private getV2Context(): V2ServiceContext {
    return {
      storage: this.storage,
      now: this.now,
    };
  }

  private async dispatchInternal(
    session: SessionRecord,
    method: DaemonMethod,
    params: unknown,
  ): Promise<Result<unknown, DaemonError>> {
    // SEC-001: Orchestrator sessions are strictly restricted to allowed v2 UDS methods.
    const orchMethodCheck = assertOrchestratorMethodAllowed(session, method);
    if (!orchMethodCheck.ok) {
      return orchMethodCheck;
    }

    // SEC-003: Dedicated telegram_hitl tokens are strictly restricted to human review endpoints.
    const tgHitlCheck = assertTelegramHitlMethodAllowed(session, method);
    if (!tgHitlCheck.ok) {
      return tgHitlCheck;
    }

    // Guarda explícita (hardening): método fora da tabela, inclusive chaves de protótipo
    // (ex.: "toString"), responde erro seguro em vez de lançar TypeError.
    const table = this.routeTable();
    if (!Object.hasOwn(table, method)) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Unknown daemon method', {
          details: { method: String(method) },
        }),
      );
    }
    const route = table[method];
    if (route.serialized) {
      return this.writeMutex.runExclusive(async () => route.run(session, params));
    }
    // Async pre-step (per call, no shared state): the query embedding is computed here so the
    // compile itself stays synchronous.
    const extras =
      method === 'context_compile' ? await this.resolveCompileExtras(params) : undefined;
    return route.run(session, params, extras);
  }

  /**
   * Resolves the optional query embedding for `context_compile`. Never throws: any model problem
   * becomes `embeddingUnavailableReason`, and the compile degrades to FTS5/BM25 with a warning.
   */
  private handleCliSessionCapture(
    session: SessionRecord,
    params: unknown,
  ): Result<CliSessionCaptureOutput, DaemonError> {
    if (this.sessionCapture === undefined) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Silent capture is not enabled on this daemon'),
      );
    }
    return handleCliSessionCapture(this.sessionCapture, session, params);
  }

  private async resolveCompileExtras(params: unknown): Promise<ContextCompileExtras | undefined> {
    const embedder = this.queryEmbedder;
    if (embedder === undefined || typeof params !== 'object' || params === null) {
      return undefined;
    }
    const query = (params as { query?: unknown }).query;
    if (typeof query !== 'string' || query.trim().length === 0) {
      return undefined;
    }
    try {
      const vector = await embedder.embedQuery(query);
      return { query, queryEmbedding: { modelId: embedder.modelId, vector } };
    } catch (cause) {
      return {
        query,
        embeddingUnavailableReason: cause instanceof Error ? cause.message : String(cause),
      };
    }
  }

  /**
   * Tabela declarativa método -> rota (F1). `Record<DaemonMethod, ...>` obriga o compilador a
   * exigir uma rota para cada método, como o switch antigo fazia sem `default`.
   * `serialized: true` mantém a exclusão mútua de escrita original.
   */
  private routeTable(): Record<DaemonMethod, DispatchRoute> {
    this.routes ??= this.buildRouteTable();
    return this.routes;
  }

  private buildRouteTable(): Record<DaemonMethod, DispatchRoute> {
    return {
      health: readRoute(() => ok(this.handleHealth())),
      reindex: writeRoute((s, p) => this.handleReindex(s, p)),
      code_index: writeRoute((s, p) => this.handleCodeIndex(s, p)),
      cli_handoff: readRoute((s, p) => this.handleCliHandoff(s, p)),
      cli_note: writeRoute((s, p) => this.handleCliNote(s, p)),
      cli_notify_send: writeRoute((s, p) => this.handleCliNotifySend(s, p)),
      cli_notify_list: readRoute((s, p) => this.handleCliNotifyList(s, p)),
      cli_notify_ack: writeRoute((s, p) => this.handleCliNotifyAck(s, p)),
      cli_summary: readRoute((s, p) => this.handleCliSummary(s, p)),
      cli_session_capture: writeRoute((s, p) => this.handleCliSessionCapture(s, p)),
      review_list: readRoute((s, p) => this.handleReviewList(s, p)),
      review_approve: writeRoute((s, p) => this.handleReviewApprove(s, p)),
      review_reject: writeRoute((s, p) => this.handleReviewReject(s, p)),
      session_status: readRoute((s, p) => this.handleSessionStatus(s, p)),
      session_taint: readRoute((s, p) => this.handleSessionTaint(s, p)),
      session_untaint: readRoute((s, p) => this.handleSessionUntaint(s, p)),
      receipt_list: readRoute((s, p) => this.handleReceiptList(s, p)),
      receipt_get: readRoute((s, p) => this.handleReceiptGet(s, p)),
      lint_repo: readRoute((s, p) => this.handleLintRepo(s, p)),
      sync_run: writeRoute((s, p) => this.handleSyncRun(s, p)),
      telemetry_status: readRoute((s) => this.handleTelemetryStatus(s)),
      telemetry_set: writeRoute((s, p) => this.handleTelemetrySet(s, p)),
      telemetry_reset: writeRoute((s) => this.handleTelemetryReset(s)),
      metrics_summary: readRoute((s, p) => this.handleMetricsSummary(s, p)),
      context_bootstrap: readRoute((s, p) => this.handleContextBootstrap(s, p)),
      context_compile: readRoute((s, p, x) => this.handleMcpContextCompile(s, p, x)),
      memory_search: readRoute((s, p) => this.handleMemorySearch(s, p)),
      memory_get: readRoute((s, p) => this.handleMemoryGet(s, p)),
      memory_propose: writeRoute((s, p) => this.handleMemoryPropose(s, p)),
      memory_handoff: writeRoute((s, p) => this.handleMemoryHandoff(s, p)),
      skills_resolve: readRoute((s, p) => this.handleMcpSkillsResolve(s, p)),
      'events.append': writeRoute((s, p) => handleEventsAppend(this.getV2Context(), s, p)),
      'work.link': writeRoute((s, p) => handleWorkLink(this.getV2Context(), s, p)),
      'work.checkpoint': writeRoute((s, p) => handleWorkCheckpoint(this.getV2Context(), s, p)),
      'notes.capture': writeRoute((s, p) => handleNotesCapture(this.getV2Context(), s, p)),
      'skills.resolve': readRoute((s, p) => this.handleSkillsResolve(s, p)),
      'context.compile': readRoute((s, p) =>
        handleContextCompile(
          {
            storage: this.storage,
            codeIndex: this.codeIndex,
            leaseGuard: this.leaseGuard,
            moduleMapResolver: this.moduleMapResolver,
            repoPaths: this.repoPaths,
            continuityOnly: this.continuityOnly,
            now: this.now,
            clockMs: this.clockMs,
          },
          s,
          p,
        ),
      ),
    };
  }

  private async handleSkillsResolve(
    session: SessionRecord,
    params: unknown,
  ): Promise<Result<unknown, DaemonError>> {
    if (session.client_kind !== 'orchestrator') {
      return err(new DaemonError('FORBIDDEN', 'Skill resolution requires an Orchestrator session'));
    }
    const capability = assertHasCapability(session, 'context:compile');
    if (!capability.ok) return capability;
    const request = SkillResolveRequestSchema.safeParse(params);
    if (!request.success)
      return err(new DaemonError('INVALID_REQUEST', 'Invalid Skill Pack lock or agent'));
    try {
      if (this.skillPackCache === undefined) throw new Error('Skill Pack cache unavailable');
      const packs = await this.skillPackCache.selected(request.data.lock);
      const skills = Array.from(resolveSkills(packs, request.data.agent), ([id, [winner]]) => ({
        id,
        pack: winner!.pack,
        text: winner!.text,
      }));
      return ok(SkillResolveResponseSchema.parse({ skills }));
    } catch (error) {
      return err(
        new DaemonError(
          'INVALID_REQUEST',
          redactText(error instanceof Error ? error.message : String(error)).redacted,
        ),
      );
    }
  }

  private mapClientKindToSkillAgent(clientKind: ClientKind): SkillAgent {
    switch (clientKind) {
      case 'codex':
        return 'codex';
      case 'antigravity':
        return 'agy';
      case 'claude-code':
      case 'cli':
      case 'orchestrator':
      case 'telegram_hitl':
        return 'claude';
    }
  }

  /**
   * Interactive MCP `context_compile` handler (B0-B / SEC-003):
   * Translates task-oriented MCP input into `context.compile` while guaranteeing that
   * model-supplied parameters can ONLY narrow `scope`/`project_id` and can NEVER widen
   * `scope`, `tenant_id`, or permissions beyond the authenticated channel session.
   */
  private handleMcpContextCompile(
    session: SessionRecord,
    params: unknown,
    extras?: ContextCompileExtras,
  ): Result<McpContextCompileOutput, DaemonError> {
    const parsed = McpContextCompileInputSchema.safeParse(params);
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid context_compile parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const input = parsed.data;
    const objective = input.task_summary ?? input.query;
    if (objective === undefined || objective.trim().length === 0) {
      return err(
        new DaemonError(
          'INVALID_REQUEST',
          'context_compile requires either "task_summary" or "query"',
        ),
      );
    }

    // SEC-003: Model parameters can NEVER switch or widen tenant_id beyond the authenticated session.
    if (input.tenant_id !== undefined && input.tenant_id !== session.tenant_id) {
      return err(
        new DaemonError(
          'SCOPE_VIOLATION',
          `Session for "${session.client_kind}" is not authorized to access tenant "${input.tenant_id}" (SEC-003)`,
          {
            details: {
              requested_tenant_id: input.tenant_id,
              authenticated_tenant_id: session.tenant_id,
            },
          },
        ),
      );
    }

    // SEC-003: Scope parameter can ONLY restrict authenticated session scopes, never widen.
    const scopeCheck = resolveEffectiveSearchScopes(session, input.scope);
    if (!scopeCheck.ok) {
      return scopeCheck;
    }

    const repoId = input.project_id ?? deriveRepoId(input.repo_path);
    const projectCheck = assertProjectAllowed(session, repoId);
    if (!projectCheck.ok) {
      return projectCheck;
    }

    const narrowedSession: SessionRecord = {
      ...session,
      allowed_scopes: scopeCheck.value,
    };

    const metaRes = this.codeIndex?.getMeta(repoId);
    const baseSha =
      metaRes !== undefined && metaRes.ok && metaRes.value?.base_commit != null
        ? metaRes.value.base_commit
        : PLACEHOLDER_HEAD_SHA;

    let workItemId = input.work_item_id;
    if (workItemId === undefined) {
      const latestItem = this.storage.getLatestActiveWorkItemByRepo(repoId);
      workItemId =
        latestItem.ok && latestItem.value !== null ? latestItem.value.work_item_id : generateUlid();
    }

    const nowIso = this.now().toISOString();
    const compiled = handleContextCompile(
      {
        storage: this.storage,
        codeIndex: this.codeIndex,
        leaseGuard: this.leaseGuard,
        moduleMapResolver: this.moduleMapResolver,
        repoPaths: { ...this.repoPaths, [repoId]: input.repo_path },
        continuityOnly: this.continuityOnly,
        now: this.now,
        clockMs: this.clockMs,
      },
      narrowedSession,
      {
        schema_version: 1,
        principal: {
          principal_type: session.client_kind === 'cli' ? 'human' : 'agent',
          principal_id: session.user_id,
          ...(session.tenant_id !== null ? { tenant_id: session.tenant_id } : {}),
          workspace_id: 'local',
        },
        execution: {
          run_id: `mcp_${generateUlid()}`,
          attempt_id: `att_${generateUlid()}`,
          execution_id: `exec_${generateUlid()}`,
          role: 'interactive',
          provider: session.client_kind,
        },
        work_item: {
          work_item_id: workItemId,
          workspace_id: 'local',
          repo_id: repoId,
          epoch: 0,
          title: objective.slice(0, 200),
          touches_paths: input.paths ?? [],
        },
        objective,
        acceptance_criteria: [],
        repository: {
          base_sha: baseSha,
          touches_paths: input.paths ?? [],
        },
        token_budget: input.token_budget ?? 1500,
        deadline_ms: 300,
        processing_policy: {
          allowed_providers: [session.client_kind],
          local_only: false,
          external_transmission_allowed: true,
        },
      },
      // `query` (and its optional embedding) is forwarded independently of `objective`
      // (task_summary takes precedence there).
      extras ?? (input.query !== undefined ? { query: input.query } : undefined),
    );

    if (!compiled.ok) {
      return compiled;
    }

    const res = compiled.value;
    return ok(
      McpContextCompileOutputSchema.parse({
        schema_version: 1,
        as_of: nowIso,
        snapshot_id: res.snapshot_id,
        briefing: res.briefing,
        briefing_hash: res.briefing_hash,
        knowledge_revision: res.knowledge_revision,
        policy_revision: res.policy_revision,
        ...(res.code_index_revision !== undefined
          ? { code_index_revision: res.code_index_revision }
          : {}),
        fact_ids: res.fact_ids,
        symbols: res.symbols,
        degradation_reasons: res.degradation_reasons,
        warnings: res.warnings,
        abstained: res.abstained ?? false,
        ...(res.abstention_reason !== undefined
          ? { abstention_reason: res.abstention_reason }
          : {}),
      }),
    );
  }

  /**
   * Interactive MCP `skills_resolve` handler (B0-B / SEC-003):
   * - `mode: 'catalog'` (default): lightweight progressive discovery (`id`, `name`, `description`, `scope`, `version`).
   * - `mode: 'full'`: returns verified skill content for the selected skill (`skill_id` or `skill_name`).
   * - Enforces authenticated session scope/tenant ceiling (model parameters can only restrict).
   */
  private async handleMcpSkillsResolve(
    session: SessionRecord,
    params: unknown,
  ): Promise<Result<McpSkillsResolveOutput, DaemonError>> {
    const parsed = McpSkillsResolveInputSchema.safeParse(params);
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid skills_resolve parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const input = parsed.data;
    const mode = input.mode ?? 'catalog';

    // SEC-003: Model parameters can NEVER switch or widen tenant_id beyond authenticated session.
    if (input.tenant_id !== undefined && input.tenant_id !== session.tenant_id) {
      return err(
        new DaemonError(
          'SCOPE_VIOLATION',
          `Session for "${session.client_kind}" is not authorized to access tenant "${input.tenant_id}" (SEC-003)`,
          {
            details: {
              requested_tenant_id: input.tenant_id,
              authenticated_tenant_id: session.tenant_id,
            },
          },
        ),
      );
    }

    if (input.repo_path !== undefined) {
      const projectCheck = assertProjectAllowed(session, deriveRepoId(input.repo_path));
      if (!projectCheck.ok) {
        return projectCheck;
      }
    }

    // Derive eligible SkillScopes strictly from authenticated session scopes + corporate lease state.
    const allowedSkillScopes = new Set<SkillScope>();
    if (session.allowed_scopes.includes('personal') || session.allowed_scopes.includes('project')) {
      allowedSkillScopes.add('repo');
      allowedSkillScopes.add('project');
    }

    let orgScopeAllowed = session.allowed_scopes.includes('org');
    if (orgScopeAllowed && session.tenant_id !== null) {
      const leaseDecision = this.leaseGuard.checkCorporateAccess({
        tenantId: session.tenant_id,
        userId: session.user_id,
        now: this.now(),
      });
      if (!leaseDecision.allowed) {
        orgScopeAllowed = false;
      }
    }
    if (orgScopeAllowed) {
      allowedSkillScopes.add('team');
      allowedSkillScopes.add('corporate');
    }

    if (input.scope !== undefined && !allowedSkillScopes.has(input.scope)) {
      return err(
        new DaemonError(
          'SCOPE_VIOLATION',
          `Session for "${session.client_kind}" is not authorized to resolve skill scope "${input.scope}" (SEC-003)`,
          {
            details: {
              requested_scope: input.scope,
              allowed_skill_scopes: [...allowedSkillScopes],
            },
          },
        ),
      );
    }

    const effectiveSkillScopes =
      input.scope !== undefined ? new Set<SkillScope>([input.scope]) : allowedSkillScopes;

    if (mode === 'full' && input.skill_id === undefined && input.skill_name === undefined) {
      return err(
        new DaemonError(
          'INVALID_REQUEST',
          'skills_resolve with mode="full" requires "skill_id" or "skill_name"',
        ),
      );
    }

    const agent = this.mapClientKindToSkillAgent(session.client_kind);
    const nowIso = this.now().toISOString();

    if (this.skillPackCache === undefined) {
      if (mode === 'catalog') {
        return ok(
          McpSkillsResolveOutputSchema.parse({
            as_of: nowIso,
            mode: 'catalog',
            agent,
            catalog: [],
          }),
        );
      }
      return err(new DaemonError('NOT_FOUND', 'Skill Pack cache is not available'));
    }

    let lock: SkillLock | undefined;
    if (input.repo_path !== undefined) {
      const repoRoot = await resolveGitRepoRoot(input.repo_path);
      const lockPath = path.join(repoRoot ?? input.repo_path, SKILL_LOCK_FILENAME);
      try {
        lock = SkillLockSchema.parse(await readSkillJson(lockPath, 64 * 1024));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          return err(
            new DaemonError(
              'INVALID_REQUEST',
              redactText(error instanceof Error ? error.message : String(error)).redacted,
            ),
          );
        }
      }
    }

    try {
      const selectedPacks = (await this.skillPackCache.selected(lock)).filter((pack) =>
        effectiveSkillScopes.has(pack.pin.scope),
      );
      const resolvedMap = resolveSkills(selectedPacks, agent);

      if (mode === 'catalog') {
        const catalog = Array.from(resolvedMap.entries())
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([id, [winner]]) => ({
            id,
            name: winner!.name,
            description: winner!.description,
            scope: winner!.pack.scope,
            version: winner!.pack.version,
          }));
        return ok(
          McpSkillsResolveOutputSchema.parse({
            as_of: nowIso,
            mode: 'catalog',
            agent,
            catalog,
          }),
        );
      }

      let matchedId: string | undefined;
      let matchedWinner: ReturnType<typeof resolveSkills> extends Map<string, Array<infer T>>
        ? T | undefined
        : never;

      if (input.skill_id !== undefined) {
        const candidates = resolvedMap.get(input.skill_id);
        if (candidates?.[0] !== undefined) {
          matchedId = input.skill_id;
          matchedWinner = candidates[0];
        }
      } else if (input.skill_name !== undefined) {
        const targetLower = input.skill_name.trim().toLowerCase();
        for (const [id, candidates] of resolvedMap.entries()) {
          const winner = candidates[0];
          if (
            winner !== undefined &&
            (winner.name.toLowerCase() === targetLower || id.toLowerCase() === targetLower)
          ) {
            matchedId = id;
            matchedWinner = winner;
            break;
          }
        }
      }

      if (matchedId === undefined || matchedWinner === undefined) {
        return err(
          new DaemonError(
            'NOT_FOUND',
            `No authorized skill found matching "${input.skill_id ?? input.skill_name ?? ''}"`,
          ),
        );
      }

      return ok(
        McpSkillsResolveOutputSchema.parse({
          as_of: nowIso,
          mode: 'full',
          agent,
          skill: {
            id: matchedId,
            name: matchedWinner.name,
            description: matchedWinner.description,
            scope: matchedWinner.pack.scope,
            version: matchedWinner.pack.version,
            pack_id: matchedWinner.pack.pack_id,
            digest: matchedWinner.pack.digest,
            content: matchedWinner.text,
          },
        }),
      );
    } catch (error) {
      return err(
        new DaemonError(
          'INVALID_REQUEST',
          redactText(error instanceof Error ? error.message : String(error)).redacted,
        ),
      );
    }
  }

  private handleHealth(): DaemonHealthOutput {
    return {
      status: 'ok',
      pid: process.pid,
      uptime_ms: Math.max(0, Date.now() - this.startedAtMs),
      socket_path: this.socketPath,
      sqlite_pragmas: this.storage.getPragmaStatus(),
      sqlite_integrity: this.storage.checkIntegrity(),
      leases: this.leaseGuard.inspectAllLeases(this.now()),
      ...(this.corporateCache !== undefined
        ? { keystore_backend: this.corporateCache.keyStore.backendName }
        : {}),
      file_keystore_opt_in: this.fileKeyStoreOptIn,
      ...(this.telemetryService !== undefined
        ? {
            telemetry_enabled: this.telemetryService.isEnabled(),
            telemetry_config_warning: this.telemetryService.getConfigWarning(),
          }
        : {}),
    };
  }

  private evaluateCorporateScopesForRead(
    session: SessionRecord,
    requestedScopes: readonly Scope[],
  ): {
    readonly allowedScopes: readonly Scope[];
    readonly stale: boolean;
    readonly staleReason?: StaleReason;
    readonly staleMessage?: string;
  } {
    const hasSharedScope = requestedScopes.some((scope) => scope !== 'personal');
    if (session.tenant_id === null || !hasSharedScope) {
      return {
        allowedScopes: requestedScopes,
        stale: false,
      };
    }

    const decision = this.leaseGuard.checkCorporateAccess({
      tenantId: session.tenant_id,
      userId: session.user_id,
      now: this.now(),
    });
    if (decision.allowed) {
      return {
        allowedScopes: requestedScopes,
        stale: false,
      };
    }

    return {
      allowedScopes: requestedScopes.filter((scope) => scope === 'personal'),
      stale: true,
      staleReason: decision.reason,
      staleMessage: decision.message,
    };
  }

  private async handleSyncRun(
    session: SessionRecord,
    params: unknown,
  ): Promise<Result<SyncRunOutput, DaemonError>> {
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `sync_run is restricted to authenticated CLI sessions, got "${session.client_kind}"`,
        ),
      );
    }

    const parsed = SyncRunInputSchema.safeParse(params ?? {});
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid sync_run parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    if (this.syncClient === undefined) {
      return err(
        new DaemonError(
          'SYNC_CONFIG_ERROR',
          'Sync client is not initialized on this Daemon instance',
        ),
      );
    }

    const tenantId = parsed.data.tenant_id ?? session.tenant_id ?? this.defaultTenantId;
    if (tenantId === null || tenantId.trim().length === 0) {
      return err(
        new DaemonError(
          'SYNC_CONFIG_ERROR',
          'Corporate tenant_id is required for sync_run (provide --tenant-id, MEMORYBOX_TENANT_ID, or ~/.memorybox/sync.json)',
        ),
      );
    }

    const authToken = parsed.data.hub_token ?? process.env['MEMORYBOX_HUB_TOKEN'] ?? '';
    const deviceIdResult = await resolveOrCreateDeviceId(
      path.dirname(this.socketPath),
      parsed.data.device_id ?? this.defaultDeviceId,
    );
    if (!deviceIdResult.ok) {
      return deviceIdResult;
    }

    const syncResult = await this.syncClient.sync({
      tenantId,
      userId: session.user_id,
      deviceId: deviceIdResult.value,
      authToken,
      hubUrl: parsed.data.hub_url,
      pullLimit: parsed.data.pull_limit,
      maxPullPages: parsed.data.max_pull_pages,
    });
    if (syncResult.ok) {
      this.telemetryService?.recordSyncRun(syncResult.value);
    }
    return syncResult;
  }

  private async handleReindex(
    session: SessionRecord,
    params: unknown,
  ): Promise<Result<ReindexOutput, DaemonError>> {
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `reindex is restricted to authenticated CLI sessions, got "${session.client_kind}"`,
        ),
      );
    }

    const parsed = ReindexInputSchema.safeParse(params ?? {});
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid reindex parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const result = await this.storage.reindex({
      strictHash: parsed.data.strict_hash,
      failOnError: parsed.data.fail_on_error,
    });
    if (!result.ok) {
      return err(new DaemonError('STORAGE_ERROR', result.error.message, { cause: result.error }));
    }

    return ok({
      indexed_count: result.value.indexedCount,
      skipped_count: result.value.skippedCount,
      hash_drift_files: [...result.value.hashDriftFiles],
      errors: result.value.errors.map((entry) => ({
        relative_path: entry.relativePath,
        code: entry.code,
        message: entry.message,
      })),
      duration_ms: result.value.durationMs,
    });
  }

  private handleCodeIndex(
    session: SessionRecord,
    params: unknown,
  ): Result<CodeIndexOutput, DaemonError> {
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `code_index is restricted to authenticated CLI sessions, got "${session.client_kind}"`,
        ),
      );
    }

    if (this.codeIndex === null) {
      return err(
        new DaemonError('STORAGE_ERROR', 'code.db index is not initialized on this Daemon'),
      );
    }

    const parsed = CodeIndexInputSchema.safeParse(params ?? {});
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid code_index parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const repoId = parsed.data.repo_id ?? deriveRepoId(parsed.data.repo_path);
    const projectCheck = assertProjectAllowed(session, repoId);
    if (!projectCheck.ok) {
      return projectCheck;
    }

    const nowIso = this.now().toISOString();
    const indexed = this.codeIndex.indexRepository({
      repoId,
      repoPath: parsed.data.repo_path,
      baseCommit: parsed.data.base_commit ?? null,
      forceRebuild: parsed.data.force_rebuild,
      nowIso,
    });
    if (!indexed.ok) {
      return err(mapStorageErrorToDaemonError(indexed.error));
    }

    return ok({
      as_of: nowIso,
      repo_id: indexed.value.repoId,
      base_commit: indexed.value.baseCommit,
      index_revision: indexed.value.indexRevision,
      files_scanned: indexed.value.filesScanned,
      files_indexed: indexed.value.filesIndexed,
      files_skipped: indexed.value.filesSkipped,
      files_removed: indexed.value.filesRemoved,
      symbol_count: indexed.value.symbolCount,
      edge_count: indexed.value.edgeCount,
      duration_ms: indexed.value.durationMs,
    });
  }

  private async handleCliHandoff(
    session: SessionRecord,
    params: unknown,
  ): Promise<Result<CliHandoffOutput, DaemonError>> {
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `cli_handoff is restricted to authenticated CLI sessions, got "${session.client_kind}"`,
        ),
      );
    }

    const parsed = CliHandoffInputSchema.safeParse(params);
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid cli_handoff parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const repoId = deriveRepoId(parsed.data.repo_path);
    const projectCheck = assertProjectAllowed(session, repoId);
    if (!projectCheck.ok) {
      return projectCheck;
    }

    const asOf = new Date().toISOString();
    if (parsed.data.mode === 'show') {
      const latest = this.passiveHandoffEngine.getLatest(parsed.data.repo_path);
      if (!latest.ok) {
        return latest;
      }
      return ok({
        as_of: asOf,
        source: latest.value !== null ? 'existing' : 'none',
        packet: latest.value,
        handoff_file_path: null,
        git_exclude_updated: false,
      });
    }

    const secretScan = scanFieldsForSecrets({
      summary: parsed.data.summary,
      next_steps: parsed.data.next_steps?.join('\n'),
      open_questions: parsed.data.open_questions?.join('\n'),
      blockers: parsed.data.blockers?.join('\n'),
      failing_checks: parsed.data.failing_checks?.join('\n'),
    });
    if (!secretScan.clean) {
      return err(
        new DaemonError('SECRET_DETECTED', formatSecretScanSummary(secretScan.findings), {
          details: { findings: secretScan.findings },
        }),
      );
    }

    return this.writeMutex.runExclusive(async () => {
      const captured = await this.passiveHandoffEngine.captureCli({
        repoPath: parsed.data.repo_path,
        agentFrom: parsed.data.agent_from,
        summary: parsed.data.summary,
        nextSteps: parsed.data.next_steps,
        openQuestions: parsed.data.open_questions,
        blockers: parsed.data.blockers,
        extraFailingChecks: parsed.data.failing_checks,
        writeFile: parsed.data.write_file ?? true,
      });
      if (!captured.ok) {
        return captured;
      }
      mirrorHandoffToWorkCheckpoint(this.getV2Context(), {
        repoId,
        provider: captured.value.packet.agent_from,
        source: 'interactive_hook',
        baseCommit: captured.value.packet.head_sha,
        objective: captured.value.packet.summary,
        changes: captured.value.packet.modified_files,
        pending: [
          ...captured.value.packet.next_steps,
          ...captured.value.packet.open_questions,
          ...captured.value.packet.blockers,
        ],
        nextAction: captured.value.packet.next_steps[0] ?? null,
        workspaceId: session.tenant_id ?? 'local',
      });
      return ok({
        as_of: asOf,
        source: 'captured' as const,
        packet: captured.value.packet,
        handoff_file_path: captured.value.handoffFilePath,
        git_exclude_updated: captured.value.gitExcludeUpdated,
      });
    });
  }

  private handleReviewList(
    session: SessionRecord,
    params: unknown,
  ): Result<ReviewListOutput, DaemonError> {
    // Invariant 4 & SEC-003: Only authenticated human CLI or dedicated telegram_hitl sessions
    // may inspect/act on the review queue; agents, orchestrator, and MCP remain 100% blocked.
    if (session.client_kind !== 'cli' && session.client_kind !== 'telegram_hitl') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `review_list is restricted to authenticated human review sessions (cli, telegram_hitl), got "${session.client_kind}"`,
        ),
      );
    }

    const parsed = ReviewListInputSchema.safeParse(params ?? {});
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid review_list parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const allowedSharedScopes = session.allowed_scopes.filter(
      (scope): scope is 'project' | 'org' => scope === 'project' || scope === 'org',
    );

    let effectiveScopes: readonly Scope[];
    if (parsed.data.scope === undefined || parsed.data.scope === 'all') {
      effectiveScopes = allowedSharedScopes;
    } else if (!allowedSharedScopes.includes(parsed.data.scope)) {
      return err(
        new DaemonError(
          'SCOPE_VIOLATION',
          `Session for "${session.client_kind}" is not authorized to review scope "${parsed.data.scope}"`,
          {
            details: {
              requested_scope: parsed.data.scope,
              allowed_scopes: session.allowed_scopes,
            },
          },
        ),
      );
    } else {
      effectiveScopes = [parsed.data.scope];
    }

    const projectId =
      parsed.data.project_id ??
      (parsed.data.repo_path !== undefined ? deriveRepoId(parsed.data.repo_path) : undefined);

    const projectCheck = assertProjectAllowed(session, projectId);
    if (!projectCheck.ok) {
      return projectCheck;
    }

    const statuses: readonly ReviewQueueLifecycle[] =
      parsed.data.status === undefined || parsed.data.status === 'all'
        ? ['proposed', 'contested']
        : [parsed.data.status];

    const listResult = this.storage.listReviewQueue({
      scopes: effectiveScopes,
      tenantId: session.tenant_id,
      projectId,
      allowedProjectIds: session.allowed_project_ids,
      statuses,
      limit: parsed.data.limit,
    });
    if (!listResult.ok) {
      return err(mapStorageErrorToDaemonError(listResult.error));
    }

    return ok({
      as_of: new Date().toISOString(),
      items: listResult.value,
    });
  }

  private handleReviewApprove(
    session: SessionRecord,
    params: unknown,
  ): Result<ReviewApproveOutput, DaemonError> {
    // Invariant 4 & SEC-003: Only authenticated human CLI or dedicated telegram_hitl sessions
    // may approve proposed/contested items; agents, orchestrator, and MCP remain 100% blocked.
    if (session.client_kind !== 'cli' && session.client_kind !== 'telegram_hitl') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `review_approve is restricted to authenticated human review sessions (cli, telegram_hitl), got "${session.client_kind}"`,
        ),
      );
    }

    const parsed = ReviewApproveInputSchema.safeParse(params);
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid review_approve parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const isTelegramHitl = session.client_kind === 'telegram_hitl';
    if (isTelegramHitl) {
      const approvedBy = parsed.data.approved_by?.trim() ?? '';
      const humanMessageId = parsed.data.human_message_id?.trim() ?? '';
      if (!/^telegram:\d+$/.test(approvedBy) || humanMessageId.length === 0) {
        return err(
          new DaemonError(
            'INVALID_REQUEST',
            'telegram_hitl review_approve requires approved_by ("telegram:<user_id>") and human_message_id',
          ),
        );
      }
    }

    const channel: 'cli' | 'telegram_hitl' = isTelegramHitl ? 'telegram_hitl' : 'cli';
    const approvedBy = isTelegramHitl ? parsed.data.approved_by!.trim() : session.user_id;
    const humanMessageId = isTelegramHitl ? parsed.data.human_message_id!.trim() : null;
    const safeReason =
      parsed.data.reason !== undefined ? redactText(parsed.data.reason).redacted : undefined;

    const result = this.storage.approveMemoryItem({
      id: parsed.data.id,
      actorId: approvedBy,
      scopes: session.allowed_scopes,
      tenantId: session.tenant_id,
      allowedProjectIds: session.allowed_project_ids,
      reason: safeReason,
      resolveConflict: parsed.data.resolve_conflict,
      channel,
      approvedBy,
      humanMessageId,
    });
    if (!result.ok) {
      return err(mapStorageErrorToDaemonError(result.error));
    }

    return ok({
      as_of: new Date().toISOString(),
      outcome: result.value.outcome,
      item: result.value.item,
      superseded_item: result.value.supersededItem,
      conflict_reason: result.value.conflictReason,
      audit_event: result.value.auditEvent,
    });
  }

  private handleReviewReject(
    session: SessionRecord,
    params: unknown,
  ): Result<ReviewRejectOutput, DaemonError> {
    // Invariant 4 & SEC-003: Only authenticated human CLI or dedicated telegram_hitl sessions
    // may reject proposed/contested items; agents, orchestrator, and MCP remain 100% blocked.
    if (session.client_kind !== 'cli' && session.client_kind !== 'telegram_hitl') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `review_reject is restricted to authenticated human review sessions (cli, telegram_hitl), got "${session.client_kind}"`,
        ),
      );
    }

    const parsed = ReviewRejectInputSchema.safeParse(params);
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid review_reject parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const isTelegramHitl = session.client_kind === 'telegram_hitl';
    if (isTelegramHitl) {
      const approvedBy = parsed.data.approved_by?.trim() ?? '';
      const humanMessageId = parsed.data.human_message_id?.trim() ?? '';
      if (!/^telegram:\d+$/.test(approvedBy) || humanMessageId.length === 0) {
        return err(
          new DaemonError(
            'INVALID_REQUEST',
            'telegram_hitl review_reject requires approved_by ("telegram:<user_id>") and human_message_id',
          ),
        );
      }
    }

    const channel: 'cli' | 'telegram_hitl' = isTelegramHitl ? 'telegram_hitl' : 'cli';
    const approvedBy = isTelegramHitl ? parsed.data.approved_by!.trim() : session.user_id;
    const humanMessageId = isTelegramHitl ? parsed.data.human_message_id!.trim() : null;
    const safeReason =
      parsed.data.reason !== undefined ? redactText(parsed.data.reason).redacted : undefined;

    const result = this.storage.rejectMemoryItem({
      id: parsed.data.id,
      actorId: approvedBy,
      scopes: session.allowed_scopes,
      tenantId: session.tenant_id,
      allowedProjectIds: session.allowed_project_ids,
      reason: safeReason,
      channel,
      approvedBy,
      humanMessageId,
    });
    if (!result.ok) {
      return err(mapStorageErrorToDaemonError(result.error));
    }

    return ok({
      as_of: new Date().toISOString(),
      item: result.value.item,
      audit_event: result.value.auditEvent,
    });
  }

  private async listActiveSessionRefs(): Promise<
    Result<Array<{ readonly token_id: string; readonly client_kind: ClientKind }>, DaemonError>
  > {
    const byTokenId = new Map<string, ClientKind>();
    if (this.tokenStore !== undefined) {
      const listed = await this.tokenStore.listRecords();
      if (!listed.ok) {
        return listed;
      }
      for (const record of listed.value) {
        if (record.revoked_at === null) {
          byTokenId.set(record.token_id, record.client_kind);
        }
      }
    }
    for (const tracked of this.taintTracker.listTrackedStates()) {
      if (!byTokenId.has(tracked.token_id)) {
        byTokenId.set(tracked.token_id, tracked.client_kind);
      }
    }
    return ok(
      [...byTokenId.entries()].map(([token_id, client_kind]) => ({ token_id, client_kind })),
    );
  }

  private async handleSessionStatus(
    session: SessionRecord,
    params: unknown,
  ): Promise<Result<SessionStatusOutput, DaemonError>> {
    const parsed = SessionStatusInputSchema.safeParse(params ?? {});
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid session_status parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const asOf = new Date().toISOString();

    if (session.client_kind !== 'cli') {
      if (
        (parsed.data.token_id !== undefined && parsed.data.token_id !== session.token_id) ||
        (parsed.data.client_kind !== undefined && parsed.data.client_kind !== session.client_kind)
      ) {
        return err(
          new DaemonError(
            'FORBIDDEN',
            `Agent session "${session.client_kind}" may only inspect its own taint status`,
          ),
        );
      }
      return ok({
        as_of: asOf,
        sessions: [this.taintTracker.getState(session.token_id, session.client_kind)],
      });
    }

    const activeRefs = await this.listActiveSessionRefs();
    if (!activeRefs.ok) {
      return activeRefs;
    }

    const filtered = activeRefs.value.filter((entry) => {
      if (parsed.data.token_id !== undefined && entry.token_id !== parsed.data.token_id) {
        return false;
      }
      if (parsed.data.client_kind !== undefined && entry.client_kind !== parsed.data.client_kind) {
        return false;
      }
      return true;
    });

    const states: SessionTaintState[] = filtered.map((entry) =>
      this.taintTracker.getState(entry.token_id, entry.client_kind),
    );

    return ok({
      as_of: asOf,
      sessions: states,
    });
  }

  private async handleSessionTaint(
    session: SessionRecord,
    params: unknown,
  ): Promise<Result<SessionTaintOutput, DaemonError>> {
    const parsed = SessionTaintInputSchema.safeParse(params);
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid session_taint parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const now = new Date().toISOString();

    if (session.client_kind !== 'cli') {
      // Agents may only self-taint monotonically (restricting their own privileges, never another session).
      if (
        (parsed.data.token_id !== undefined && parsed.data.token_id !== session.token_id) ||
        (parsed.data.client_kind !== undefined && parsed.data.client_kind !== session.client_kind)
      ) {
        return err(
          new DaemonError(
            'FORBIDDEN',
            `Agent session "${session.client_kind}" may only mark its own session as tainted`,
          ),
        );
      }

      const state = this.taintTracker.markTainted({
        tokenId: session.token_id,
        clientKind: session.client_kind,
        reason: parsed.data.reason,
        source: parsed.data.source ?? `self:${session.client_kind}`,
        now,
      });

      return ok({
        as_of: now,
        sessions: [state],
      });
    }

    if (parsed.data.token_id === undefined && parsed.data.client_kind === undefined) {
      return err(
        new DaemonError(
          'INVALID_REQUEST',
          'session_taint from CLI requires "token_id" or "client_kind" to select target session(s)',
        ),
      );
    }

    const activeRefs = await this.listActiveSessionRefs();
    if (!activeRefs.ok) {
      return activeRefs;
    }

    const targets = activeRefs.value.filter((entry) => {
      if (parsed.data.token_id !== undefined && entry.token_id !== parsed.data.token_id) {
        return false;
      }
      if (parsed.data.client_kind !== undefined && entry.client_kind !== parsed.data.client_kind) {
        return false;
      }
      return true;
    });

    if (targets.length === 0) {
      return err(
        new DaemonError(
          'NOT_FOUND',
          'No active session matched the specified session_taint filter',
          {
            details: {
              token_id: parsed.data.token_id ?? null,
              client_kind: parsed.data.client_kind ?? null,
            },
          },
        ),
      );
    }

    const updated = targets.map((target) =>
      this.taintTracker.markTainted({
        tokenId: target.token_id,
        clientKind: target.client_kind,
        reason: parsed.data.reason,
        source: parsed.data.source ?? `cli:${session.user_id}`,
        now,
      }),
    );

    return ok({
      as_of: now,
      sessions: updated,
    });
  }

  private async handleSessionUntaint(
    session: SessionRecord,
    params: unknown,
  ): Promise<Result<SessionUntaintOutput, DaemonError>> {
    // ARCHITECTURE.md §3.2: Clearing session taint requires out-of-band human CLI authorization.
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `session_untaint is restricted to authenticated CLI sessions, got "${session.client_kind}"`,
        ),
      );
    }

    const parsed = SessionUntaintInputSchema.safeParse(params ?? {});
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid session_untaint parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const now = new Date().toISOString();

    if (parsed.data.all === true) {
      const result = this.taintTracker.clearAll();
      return ok({
        as_of: now,
        cleared_count: result.clearedCount,
        sessions: result.sessions,
      });
    }

    if (parsed.data.token_id === undefined && parsed.data.client_kind === undefined) {
      return err(
        new DaemonError(
          'INVALID_REQUEST',
          'session_untaint requires "token_id", "client_kind", or "all": true',
        ),
      );
    }

    const activeRefs = await this.listActiveSessionRefs();
    if (!activeRefs.ok) {
      return activeRefs;
    }

    const targets = activeRefs.value.filter((entry) => {
      if (parsed.data.token_id !== undefined && entry.token_id !== parsed.data.token_id) {
        return false;
      }
      if (parsed.data.client_kind !== undefined && entry.client_kind !== parsed.data.client_kind) {
        return false;
      }
      return true;
    });

    if (targets.length === 0) {
      return err(
        new DaemonError(
          'NOT_FOUND',
          'No active session matched the specified session_untaint filter',
          {
            details: {
              token_id: parsed.data.token_id ?? null,
              client_kind: parsed.data.client_kind ?? null,
            },
          },
        ),
      );
    }

    let clearedCount = 0;
    const states: SessionTaintState[] = [];
    for (const target of targets) {
      const cleared = this.taintTracker.clearTaint(target.token_id, target.client_kind);
      if (cleared.cleared) {
        clearedCount += 1;
      }
      states.push(cleared.state);
    }

    return ok({
      as_of: now,
      cleared_count: clearedCount,
      sessions: states,
    });
  }

  private handleReceiptList(
    session: SessionRecord,
    params: unknown,
  ): Result<ReceiptListOutput, DaemonError> {
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `receipt_list is restricted to authenticated CLI sessions, got "${session.client_kind}"`,
        ),
      );
    }

    const parsed = ReceiptListInputSchema.safeParse(params ?? {});
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid receipt_list parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const repoId =
      parsed.data.repo_id ??
      (parsed.data.repo_path !== undefined ? deriveRepoId(parsed.data.repo_path) : undefined);

    const projectCheck = assertProjectAllowed(session, repoId);
    if (!projectCheck.ok) {
      return projectCheck;
    }

    return listMemoryReceiptsForAudit({
      storage: this.storage,
      repoId,
      allowedRepoIds: session.allowed_project_ids,
      agent: parsed.data.agent,
      sessionId: parsed.data.session_id,
      limit: parsed.data.limit,
    });
  }

  private handleReceiptGet(
    session: SessionRecord,
    params: unknown,
  ): Result<ReceiptGetOutput, DaemonError> {
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `receipt_get is restricted to authenticated CLI sessions, got "${session.client_kind}"`,
        ),
      );
    }

    const parsed = ReceiptGetInputSchema.safeParse(params);
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid receipt_get parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    return inspectMemoryReceiptForAudit({
      storage: this.storage,
      id: parsed.data.id,
      scopes: session.allowed_scopes,
      tenantId: session.tenant_id,
      allowedProjectIds: session.allowed_project_ids,
    });
  }

  private async handleLintRepo(
    session: SessionRecord,
    params: unknown,
  ): Promise<Result<LintRepoOutput, DaemonError>> {
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `lint_repo is restricted to authenticated CLI sessions, got "${session.client_kind}"`,
        ),
      );
    }

    const parsed = LintRepoInputSchema.safeParse(params);
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid lint_repo parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const effectiveScopes = resolveEffectiveSearchScopes(session, parsed.data.scope);
    if (!effectiveScopes.ok) {
      return effectiveScopes;
    }

    const resolvedProjectId = parsed.data.project_id ?? deriveRepoId(parsed.data.repo_path);
    const projectCheck = assertProjectAllowed(session, resolvedProjectId);
    if (!projectCheck.ok) {
      return projectCheck;
    }

    return lintRepositoryMemory({
      storage: this.storage,
      repoPath: parsed.data.repo_path,
      projectId: resolvedProjectId,
      scopes: effectiveScopes.value,
      tenantId: session.tenant_id,
      allowedProjectIds: session.allowed_project_ids,
      epistemicTypes: parsed.data.epistemic_types,
      allTypes: parsed.data.all_types,
      includeGlobalPersonal: parsed.data.include_global_personal,
      includeWorkingTree: parsed.data.include_working_tree,
    });
  }

  private async handleContextBootstrap(
    session: SessionRecord,
    params: unknown,
  ): Promise<Result<ContextBootstrapOutput, DaemonError>> {
    const bootstrapStartedAt = performance.now();
    const parsed = ContextBootstrapInputSchema.safeParse(params);
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid context_bootstrap parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const agentCheck = assertAgentIdentity(session, parsed.data.agent);
    if (!agentCheck.ok) {
      return agentCheck;
    }

    const repoId = deriveRepoId(parsed.data.repo_path);
    const projectCheck = assertProjectAllowed(session, repoId);
    if (!projectCheck.ok) {
      return projectCheck;
    }

    this.lastRepoPathByTokenId.set(session.token_id, parsed.data.repo_path);

    // Extract live Git metadata outside writeMutex, then serialize passive capture + receipt write.
    const extracted = await this.passiveHandoffEngine.extractMetadata(parsed.data.repo_path);
    return this.writeMutex.runExclusive(async () => {
      const handoffResult = await this.passiveHandoffEngine.commitPassiveForBootstrap(
        parsed.data.repo_path,
        repoId,
        agentCheck.value,
        extracted,
      );
      if (!handoffResult.ok) {
        return handoffResult;
      }

      const leaseAccess = this.evaluateCorporateScopesForRead(session, session.allowed_scopes);
      const corporateLeaseBlocked: CorporateLeaseBlockInfo | undefined = leaseAccess.stale
        ? {
            reason: leaseAccess.staleReason ?? 'lease_invalid',
            message:
              leaseAccess.staleMessage ??
              'Corporate cache access is blocked. Run "mb sync" to renew your 7-day lease.',
            allowedScopesOverride: leaseAccess.allowedScopes,
          }
        : undefined;

      const compiled = await this.contextCompiler.compile(
        session,
        agentCheck.value,
        parsed.data,
        handoffResult.value,
        corporateLeaseBlocked,
      );
      if (compiled.ok) {
        this.telemetryService?.recordBootstrap({
          agent: agentCheck.value,
          tokenCount: compiled.value.token_estimate,
          durationMs: Math.max(0, performance.now() - bootstrapStartedAt),
          receiptId: compiled.value.receipt_id,
          sessionId: session.token_id,
        });
      }
      return compiled;
    });
  }

  private handleMemorySearch(
    session: SessionRecord,
    params: unknown,
  ): Result<MemorySearchOutput, DaemonError> {
    const parsed = MemorySearchInputSchema.safeParse(params);
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid memory_search parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const effectiveScopes = resolveEffectiveSearchScopes(session, parsed.data.scope);
    if (!effectiveScopes.ok) {
      return effectiveScopes;
    }

    const projectId =
      parsed.data.project_id ??
      (parsed.data.repo_path !== undefined ? deriveRepoId(parsed.data.repo_path) : undefined);

    const projectCheck = assertProjectAllowed(session, projectId);
    if (!projectCheck.ok) {
      return projectCheck;
    }

    const asOf = this.now().toISOString();
    const leaseAccess = this.evaluateCorporateScopesForRead(session, effectiveScopes.value);

    // If corporate lease failed and no personal scope remains to query, return stale empty result immediately.
    if (leaseAccess.allowedScopes.length === 0) {
      return ok({
        as_of: asOf,
        stale: leaseAccess.stale,
        ...(leaseAccess.staleReason !== undefined ? { stale_reason: leaseAccess.staleReason } : {}),
        ...(leaseAccess.staleMessage !== undefined
          ? { stale_message: leaseAccess.staleMessage }
          : {}),
        cards: [],
      });
    }

    const searchResult = this.storage.search({
      query: parsed.data.query,
      scopes: leaseAccess.allowedScopes,
      tenantId: session.tenant_id,
      projectId,
      includeGlobalPersonal: projectId !== undefined,
      epistemicTypes: parsed.data.epistemic_types,
      limit: parsed.data.limit,
      asOf,
    });

    if (!searchResult.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', searchResult.error.message, {
          cause: searchResult.error,
        }),
      );
    }

    if (session.client_kind !== 'cli') {
      const untrustedCard = searchResult.value.find((card) =>
        isUntrustedSourceRef(card.provenance.source_ref),
      );
      if (untrustedCard !== undefined) {
        this.taintTracker.markTainted({
          tokenId: session.token_id,
          clientKind: session.client_kind,
          reason: `Consumed untrusted memory item "${untrustedCard.id}" during memory_search`,
          source: untrustedCard.provenance.source_ref,
        });
      }
    }

    return ok({
      as_of: asOf,
      stale: leaseAccess.stale,
      ...(leaseAccess.staleReason !== undefined ? { stale_reason: leaseAccess.staleReason } : {}),
      ...(leaseAccess.staleMessage !== undefined
        ? { stale_message: leaseAccess.staleMessage }
        : {}),
      cards: searchResult.value,
    });
  }

  private async handleMemoryGet(
    session: SessionRecord,
    params: unknown,
  ): Promise<Result<MemoryGetOutput, DaemonError>> {
    const parsed = MemoryGetInputSchema.safeParse(params);
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid memory_get parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const asOf = this.now().toISOString();

    // 1. Personal vault operates offline indefinitely and NEVER depends on corporate lease.
    if (session.allowed_scopes.includes('personal')) {
      const personalResult = this.storage.getById(parsed.data.id, {
        scopes: ['personal'],
        tenantId: null,
        includeInactive: false,
        asOf,
      });
      if (!personalResult.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', personalResult.error.message, {
            cause: personalResult.error,
          }),
        );
      }

      const personalItem = personalResult.value;
      if (personalItem !== null) {
        const projectCheck = assertProjectAllowed(session, personalItem.project_id);
        if (!projectCheck.ok) {
          return err(
            new DaemonError(
              'NOT_FOUND',
              `Memory item "${parsed.data.id}" not found or inaccessible`,
            ),
          );
        }

        if (
          session.client_kind !== 'cli' &&
          isUntrustedSourceRef(personalItem.provenance.source_ref)
        ) {
          this.taintTracker.markTainted({
            tokenId: session.token_id,
            clientKind: session.client_kind,
            reason: `Consumed untrusted memory item "${personalItem.id}" during memory_get`,
            source: personalItem.provenance.source_ref,
          });
        }

        return ok({
          as_of: asOf,
          stale: false,
          item: personalItem,
        });
      }
    }

    const sharedScopes = session.allowed_scopes.filter((scope) => scope !== 'personal');
    if (sharedScopes.length === 0) {
      return err(
        new DaemonError('NOT_FOUND', `Memory item "${parsed.data.id}" not found or inaccessible`),
      );
    }

    // 2. Corporate read gate (DATA_AND_SYNC_SPEC.md §5): fail closed with LEASE_BLOCKED when tenant lease fails.
    if (session.tenant_id !== null) {
      const leaseDecision = this.leaseGuard.checkCorporateAccess({
        tenantId: session.tenant_id,
        userId: session.user_id,
        now: this.now(),
      });
      if (!leaseDecision.allowed) {
        return err(
          new DaemonError('LEASE_BLOCKED', leaseDecision.message, {
            details: {
              stale: true,
              stale_reason: leaseDecision.reason,
              action: 'mb sync',
            },
          }),
        );
      }
    }

    // Invariant 6 & 4: Enforce scope, tenant_id, lifecycle='active', and valid_to > asOf in SQL.
    const itemResult = this.storage.getById(parsed.data.id, {
      scopes: sharedScopes,
      tenantId: session.tenant_id,
      includeInactive: false,
      asOf,
    });
    if (!itemResult.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', itemResult.error.message, {
          cause: itemResult.error,
        }),
      );
    }

    let item = itemResult.value;
    if (item === null) {
      return err(
        new DaemonError('NOT_FOUND', `Memory item "${parsed.data.id}" not found or inaccessible`),
      );
    }

    const projectCheck = assertProjectAllowed(session, item.project_id);
    if (!projectCheck.ok) {
      return err(
        new DaemonError('NOT_FOUND', `Memory item "${parsed.data.id}" not found or inaccessible`),
      );
    }

    // For corporate items cached in `~/.memorybox/cache/<tenant_id>/`, verify & decrypt via DEK + AAD.
    if (session.tenant_id !== null && this.corporateCache !== undefined) {
      const cachedResult = await this.corporateCache.readItem(session.tenant_id, item.id);
      if (!cachedResult.ok) {
        return err(
          new DaemonError(
            'LEASE_BLOCKED',
            `Corporate cache decryption failed (${cachedResult.error.code}): ${cachedResult.error.message}`,
            {
              cause: cachedResult.error,
              details: {
                stale: true,
                stale_reason: 'lease_invalid',
                action: 'mb sync',
              },
            },
          ),
        );
      }
      if (cachedResult.value !== null) {
        item = cachedResult.value;
      }
    }

    if (session.client_kind !== 'cli' && isUntrustedSourceRef(item.provenance.source_ref)) {
      this.taintTracker.markTainted({
        tokenId: session.token_id,
        clientKind: session.client_kind,
        reason: `Consumed untrusted memory item "${item.id}" during memory_get`,
        source: item.provenance.source_ref,
      });
    }

    return ok({
      as_of: asOf,
      stale: false,
      item,
    });
  }

  private async handleMemoryPropose(
    session: SessionRecord,
    params: unknown,
  ): Promise<Result<MemoryProposeOutput, DaemonError>> {
    const parsed = MemoryProposeInputSchema.safeParse(params);
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid memory_propose parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const scopeCheck = assertCanWriteScope(session, parsed.data.scope);
    if (!scopeCheck.ok) {
      return scopeCheck;
    }

    const effectiveRepoPath =
      parsed.data.repo_path ?? this.lastRepoPathByTokenId.get(session.token_id) ?? null;

    const resolvedProjectId =
      parsed.data.project_id ??
      (effectiveRepoPath !== null ? deriveRepoId(effectiveRepoPath) : null);

    const projectCheck = assertProjectAllowed(session, resolvedProjectId);
    if (!projectCheck.ok) {
      return projectCheck;
    }

    // Invariant 4 & 5: Origin and lifecycle are enforced strictly from authenticated session.
    const origin = deriveWriteOrigin(session);
    const lifecycle = getInitialLifecycle(parsed.data.scope, origin);

    // ARCHITECTURE.md §3.2: Tainted agent sessions cannot write to shared scopes (project/org).
    if (
      origin === 'agent' &&
      parsed.data.scope !== 'personal' &&
      this.taintTracker.isTainted(session.token_id)
    ) {
      const taintState = this.taintTracker.getState(session.token_id, session.client_kind);
      return err(
        new DaemonError(
          'SESSION_TAINTED',
          `Session "${session.client_kind}" is tainted and cannot propose shared memory in scope "${parsed.data.scope}" without out-of-band CLI confirmation ("mb session untaint")`,
          {
            details: {
              token_id: taintState.token_id,
              client_kind: taintState.client_kind,
              tainted: taintState.tainted,
              taint_reason: taintState.taint_reason,
              tainted_at: taintState.tainted_at,
              taint_source: taintState.taint_source,
              blocked_scope: parsed.data.scope,
            },
          },
        ),
      );
    }

    const now = new Date().toISOString();
    const id = generateUlid();
    const tenantId = parsed.data.scope === 'personal' ? null : session.tenant_id;
    const summary =
      parsed.data.summary ?? deriveSummaryFromBody(parsed.data.body_md, parsed.data.title);
    const relatedPaths = parsed.data.related_paths ?? [];
    const replacesId = parsed.data.replaces_id ?? null;

    // ARCHITECTURE.md §3.1: Deterministic secret scanner blocks credentials across all scopes.
    const secretScan = scanFieldsForSecrets({
      title: parsed.data.title,
      summary,
      body_md: parsed.data.body_md,
      source_ref: parsed.data.source_ref,
      related_paths: relatedPaths.join('\n'),
    });
    if (!secretScan.clean) {
      return err(
        new DaemonError('SECRET_DETECTED', formatSecretScanSummary(secretScan.findings), {
          details: { findings: secretScan.findings },
        }),
      );
    }

    const contentHash = computeMemoryContentHash({
      title: parsed.data.title,
      summary,
      body_md: parsed.data.body_md,
    });

    // Auto-capture current Git HEAD commit SHA only when not explicitly supplied (never blocks write).
    const resolvedCommitSha =
      parsed.data.commit_sha !== undefined
        ? parsed.data.commit_sha.toLowerCase()
        : effectiveRepoPath !== null
          ? await resolveGitHeadSha(effectiveRepoPath)
          : null;

    const itemCandidate: MemoryItem = {
      id,
      tenant_id: tenantId,
      project_id: resolvedProjectId,
      scope: parsed.data.scope,
      epistemic_type: parsed.data.epistemic_type,
      lifecycle,
      origin,
      title: parsed.data.title,
      summary,
      body_md: parsed.data.body_md,
      valid_from: now,
      valid_to: null,
      replaces_id: replacesId,
      related_paths: relatedPaths,
      commit_sha: resolvedCommitSha,
      provenance: {
        author_id: session.user_id,
        source_ref: parsed.data.source_ref ?? `mcp:${session.client_kind}`,
        session_id: session.token_id,
      },
      version: 1,
      content_hash: contentHash,
      updated_at: now,
    };

    const validatedItem = MemoryItemSchema.safeParse(itemCandidate);
    if (!validatedItem.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Constructed MemoryItem failed validation', {
          details: { issues: validatedItem.error.issues },
        }),
      );
    }

    if (validatedItem.data.scope === 'personal') {
      // Invariant 2 & 3: Personal items are canonical Markdown first, then indexed in SQLite.
      const saved = await this.storage.savePersonalItem(validatedItem.data);
      if (!saved.ok) {
        return err(new DaemonError('STORAGE_ERROR', saved.error.message, { cause: saved.error }));
      }
    } else {
      // If corporate tenant lease is revoked, block new corporate writes fail-closed.
      if (validatedItem.data.tenant_id !== null) {
        const leaseState = this.storage.getLeaseState(validatedItem.data.tenant_id);
        if (leaseState.ok && leaseState.value !== null && leaseState.value.revoked !== 0) {
          return err(
            new DaemonError(
              'LEASE_BLOCKED',
              'Corporate access was revoked by the Sync Hub; cannot propose corporate memory.',
              {
                details: {
                  stale: true,
                  stale_reason: 'lease_revoked',
                  action: 'mb sync',
                },
              },
            ),
          );
        }

        if (this.corporateCache !== undefined) {
          const cached = await this.corporateCache.writeItem(
            validatedItem.data.tenant_id,
            validatedItem.data,
          );
          if (!cached.ok) {
            return err(
              new DaemonError('STORAGE_ERROR', cached.error.message, { cause: cached.error }),
            );
          }
        }
      }

      // Shared scope items (project/org) go to local SQLite quarantine (proposed) without touching personal vault.
      const indexed = this.storage.upsertIndexedItem(validatedItem.data, null);
      if (!indexed.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', indexed.error.message, { cause: indexed.error }),
        );
      }

      // Enqueue idempotent sync_outbox entry for corporate tenants so `mb sync` pushes to Sync Hub.
      if (validatedItem.data.tenant_id !== null) {
        const basePayload: Record<string, unknown> = {
          scope: validatedItem.data.scope,
          project_id: validatedItem.data.scope === 'org' ? null : validatedItem.data.project_id,
          epistemic_type: validatedItem.data.epistemic_type,
          origin: validatedItem.data.origin,
          title: validatedItem.data.title,
          summary: validatedItem.data.summary,
          body_md: validatedItem.data.body_md,
          valid_from: validatedItem.data.valid_from,
          valid_to: validatedItem.data.valid_to,
          related_paths: validatedItem.data.related_paths,
          commit_sha: validatedItem.data.commit_sha,
          source_ref: validatedItem.data.provenance.source_ref,
          session_id: validatedItem.data.provenance.session_id ?? null,
        };

        if (validatedItem.data.replaces_id !== null) {
          const targetRes = this.storage.getById(validatedItem.data.replaces_id, {
            scopes: ['project', 'org'],
            tenantId: validatedItem.data.tenant_id,
            includeInactive: true,
          });
          const expectedVersion =
            targetRes.ok && targetRes.value !== null ? Math.max(1, targetRes.value.version) : 1;

          this.storage.enqueueOutboxOperation({
            tenant_id: validatedItem.data.tenant_id,
            entity_id: validatedItem.data.replaces_id,
            expected_version: expectedVersion,
            operation_type: 'SUPERSEDE_ITEM',
            payload: {
              ...basePayload,
              replacement_id: validatedItem.data.id,
            },
            now,
          });
        } else {
          this.storage.enqueueOutboxOperation({
            tenant_id: validatedItem.data.tenant_id,
            entity_id: validatedItem.data.id,
            expected_version: 0,
            operation_type: 'PROPOSE_ITEM',
            payload: basePayload,
            now,
          });
        }
      }
    }

    return ok({
      as_of: now,
      stale: false,
      id: validatedItem.data.id,
      lifecycle: validatedItem.data.lifecycle === 'active' ? 'active' : 'proposed',
      requires_human_approval: validatedItem.data.lifecycle === 'proposed',
    });
  }

  private async handleCliSummary(
    session: SessionRecord,
    params: unknown,
  ): Promise<Result<CliSummaryOutput, DaemonError>> {
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `cli_summary is restricted to authenticated CLI sessions, got "${session.client_kind}"`,
        ),
      );
    }

    const parsed = CliSummaryInputSchema.safeParse(params ?? {});
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid cli_summary parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const input = parsed.data;
    const requestedScopesResult = resolveEffectiveSearchScopes(session, input.scope ?? 'all');
    if (!requestedScopesResult.ok) {
      return requestedScopesResult;
    }

    const resolvedProjectId = input.project_id ?? deriveRepoId(input.repo_path);
    const projectCheck = assertProjectAllowed(session, resolvedProjectId);
    if (!projectCheck.ok) {
      return projectCheck;
    }

    const leaseEval = this.evaluateCorporateScopesForRead(session, requestedScopesResult.value);

    return generateLocalSprintSummary({
      storage: this.storage,
      repoPath: input.repo_path,
      since: input.since,
      until: input.until,
      projectId: resolvedProjectId,
      scopes: leaseEval.allowedScopes,
      tenantId: session.tenant_id,
      allowedProjectIds: session.allowed_project_ids,
      includeGlobalPersonal: input.include_global_personal,
      maxCommits: input.max_commits,
      limit: input.limit,
      stale: leaseEval.stale,
      staleReason: leaseEval.staleReason,
      staleMessage: leaseEval.staleMessage,
      now: this.now,
    });
  }

  private async handleCliNote(
    session: SessionRecord,
    params: unknown,
  ): Promise<Result<CliNoteOutput, DaemonError>> {
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `cli_note is restricted to authenticated CLI sessions, got "${session.client_kind}"`,
        ),
      );
    }

    const parsed = CliNoteInputSchema.safeParse(params);
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid cli_note parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const input = parsed.data;
    const scopeCheck = assertCanWriteScope(session, input.scope);
    if (!scopeCheck.ok) {
      return scopeCheck;
    }

    if (input.scope === 'org' && input.project_id !== undefined) {
      return err(
        new DaemonError(
          'INVALID_REQUEST',
          'project_id cannot be specified when scope is "org" (omit --project or use --scope project)',
        ),
      );
    }

    if (
      session.tenant_id !== null &&
      input.tenant_id !== undefined &&
      input.tenant_id !== session.tenant_id
    ) {
      return err(
        new DaemonError(
          'SCOPE_VIOLATION',
          'Requested tenant_id does not match the authenticated session tenant',
        ),
      );
    }

    const tenantId =
      input.scope === 'personal'
        ? null
        : (session.tenant_id ?? input.tenant_id ?? this.defaultTenantId);

    const gitRoot =
      input.repo_path !== undefined ? await resolveGitRepoRoot(input.repo_path) : null;

    let resolvedProjectId: string | null = null;
    if (input.scope === 'org') {
      resolvedProjectId = null;
    } else if (input.project_id !== undefined) {
      resolvedProjectId = input.project_id;
    } else if (gitRoot !== null) {
      resolvedProjectId = deriveRepoId(gitRoot);
    }

    if (input.scope === 'project' && tenantId !== null && resolvedProjectId === null) {
      return err(
        new DaemonError(
          'INVALID_REQUEST',
          'Corporate project notes require --project <id> when outside a Git repository (or use --scope org)',
        ),
      );
    }

    const projectCheck = assertProjectAllowed(session, resolvedProjectId);
    if (!projectCheck.ok) {
      return projectCheck;
    }

    const origin = deriveWriteOrigin(session);
    // Invariant 4: Quick notes targeting shared scopes (`project` | `org`) ALWAYS start in quarantine (`proposed`).
    const lifecycle = getInitialLifecycle(input.scope, origin, {
      asProposal: input.scope !== 'personal',
    });

    const title = deriveNoteTitle(input.text, input.title);
    const bodyMd = input.text;
    const summary = deriveNoteSummary(bodyMd, title);
    const relatedPaths = input.related_paths ?? [];
    const sourceRef = input.source_ref ?? 'cli:note';

    // ARCHITECTURE.md §3.1: Deterministic secret scanner blocks credentials across all scopes before any write.
    const secretScan = scanFieldsForSecrets({
      title,
      summary,
      body_md: bodyMd,
      source_ref: sourceRef,
      related_paths: relatedPaths.join('\n'),
    });
    if (!secretScan.clean) {
      return err(
        new DaemonError('SECRET_DETECTED', formatSecretScanSummary(secretScan.findings), {
          details: { findings: secretScan.findings },
        }),
      );
    }

    const now = this.now().toISOString();
    const id = generateUlid();
    const contentHash = computeMemoryContentHash({
      title,
      summary,
      body_md: bodyMd,
    });
    const resolvedCommitSha = gitRoot !== null ? await resolveGitHeadSha(gitRoot) : null;

    const itemCandidate: MemoryItem = {
      id,
      tenant_id: tenantId,
      project_id: resolvedProjectId,
      scope: input.scope,
      epistemic_type: input.epistemic_type,
      lifecycle,
      origin,
      title,
      summary,
      body_md: bodyMd,
      valid_from: now,
      valid_to: null,
      replaces_id: null,
      related_paths: relatedPaths,
      commit_sha: resolvedCommitSha,
      provenance: {
        author_id: session.user_id,
        source_ref: sourceRef,
        session_id: session.token_id,
      },
      version: 1,
      content_hash: contentHash,
      updated_at: now,
    };

    const validatedItem = MemoryItemSchema.safeParse(itemCandidate);
    if (!validatedItem.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Constructed MemoryItem failed validation', {
          details: { issues: validatedItem.error.issues },
        }),
      );
    }

    let filePath: string | null = null;
    let outboxOperationId: string | null = null;

    if (validatedItem.data.scope === 'personal') {
      // Invariant 2 & 3: Canonical Markdown (0600 atomic write) first, then SQLite/FTS5 index.
      const saved = await this.storage.savePersonalItem(validatedItem.data);
      if (!saved.ok) {
        return err(new DaemonError('STORAGE_ERROR', saved.error.message, { cause: saved.error }));
      }
      filePath = saved.value.relativePath;
    } else {
      if (validatedItem.data.tenant_id !== null) {
        const leaseState = this.storage.getLeaseState(validatedItem.data.tenant_id);
        if (leaseState.ok && leaseState.value !== null && leaseState.value.revoked !== 0) {
          return err(
            new DaemonError(
              'LEASE_BLOCKED',
              'Corporate access was revoked by the Sync Hub; cannot propose corporate memory.',
              {
                details: {
                  stale: true,
                  stale_reason: 'lease_revoked',
                  action: 'mb sync',
                },
              },
            ),
          );
        }

        if (this.corporateCache !== undefined) {
          const cached = await this.corporateCache.writeItem(
            validatedItem.data.tenant_id,
            validatedItem.data,
          );
          if (!cached.ok) {
            return err(
              new DaemonError('STORAGE_ERROR', cached.error.message, { cause: cached.error }),
            );
          }
        }
      }

      const indexed = this.storage.upsertIndexedItem(validatedItem.data, null);
      if (!indexed.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', indexed.error.message, { cause: indexed.error }),
        );
      }

      if (validatedItem.data.tenant_id !== null) {
        const enqueued = this.storage.enqueueOutboxOperation({
          tenant_id: validatedItem.data.tenant_id,
          entity_id: validatedItem.data.id,
          expected_version: 0,
          operation_type: 'PROPOSE_ITEM',
          payload: {
            scope: validatedItem.data.scope,
            project_id: validatedItem.data.scope === 'org' ? null : validatedItem.data.project_id,
            epistemic_type: validatedItem.data.epistemic_type,
            origin: validatedItem.data.origin,
            title: validatedItem.data.title,
            summary: validatedItem.data.summary,
            body_md: validatedItem.data.body_md,
            valid_from: validatedItem.data.valid_from,
            valid_to: validatedItem.data.valid_to,
            related_paths: validatedItem.data.related_paths,
            commit_sha: validatedItem.data.commit_sha,
            source_ref: validatedItem.data.provenance.source_ref,
            session_id: validatedItem.data.provenance.session_id ?? null,
          },
          now,
        });
        if (!enqueued.ok) {
          return err(
            new DaemonError('STORAGE_ERROR', enqueued.error.message, { cause: enqueued.error }),
          );
        }
        outboxOperationId = enqueued.value.operation_id;
      }
    }

    return ok({
      as_of: now,
      stale: false,
      id: validatedItem.data.id,
      scope: validatedItem.data.scope,
      epistemic_type: validatedItem.data.epistemic_type,
      lifecycle: validatedItem.data.lifecycle === 'active' ? 'active' : 'proposed',
      requires_human_approval: validatedItem.data.lifecycle === 'proposed',
      title: validatedItem.data.title,
      summary: validatedItem.data.summary,
      project_id: validatedItem.data.project_id,
      tenant_id: validatedItem.data.tenant_id,
      file_path: filePath,
      outbox_operation_id: outboxOperationId,
      queued_for_sync: outboxOperationId !== null,
    });
  }

  private async handleMemoryHandoff(
    session: SessionRecord,
    params: unknown,
  ): Promise<Result<MemoryHandoffOutput, DaemonError>> {
    const parsed = MemoryHandoffInputSchema.safeParse(params);
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid memory_handoff parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    if (session.client_kind === 'cli' || session.client_kind === 'orchestrator') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `memory_handoff requires an authenticated agent session ("claude-code", "codex", or "antigravity"), got "${session.client_kind}"`,
        ),
      );
    }

    const repoPath =
      parsed.data.repo_path ?? this.lastRepoPathByTokenId.get(session.token_id) ?? null;
    const repoId = repoPath !== null ? deriveRepoId(repoPath) : 'default';

    const projectCheck = assertProjectAllowed(session, repoId === 'default' ? null : repoId);
    if (!projectCheck.ok) {
      return projectCheck;
    }

    const secretScan = scanFieldsForSecrets({
      summary: parsed.data.summary,
      next_steps: parsed.data.next_steps.join('\n'),
      open_questions: parsed.data.open_questions?.join('\n'),
      blockers: parsed.data.blockers?.join('\n'),
    });
    if (!secretScan.clean) {
      return err(
        new DaemonError('SECRET_DETECTED', formatSecretScanSummary(secretScan.findings), {
          details: { findings: secretScan.findings },
        }),
      );
    }

    if (session.client_kind === 'telegram_hitl') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          'telegram_hitl sessions cannot invoke memory_handoff (SEC-003)',
        ),
      );
    }

    const captured = await this.passiveHandoffEngine.captureExplicit({
      repoPath,
      repoId,
      agentFrom: session.client_kind,
      summary: parsed.data.summary,
      nextSteps: parsed.data.next_steps,
      openQuestions: parsed.data.open_questions ?? [],
      blockers: parsed.data.blockers ?? [],
      writeFile: true,
    });
    if (!captured.ok) {
      return captured;
    }

    mirrorHandoffToWorkCheckpoint(this.getV2Context(), {
      repoId,
      provider: captured.value.packet.agent_from,
      source: 'explicit_handoff',
      baseCommit: captured.value.packet.head_sha,
      objective: captured.value.packet.summary,
      changes: captured.value.packet.modified_files,
      pending: [
        ...captured.value.packet.next_steps,
        ...captured.value.packet.open_questions,
        ...captured.value.packet.blockers,
      ],
      nextAction: captured.value.packet.next_steps[0] ?? null,
      workspaceId: session.tenant_id ?? 'local',
    });

    return ok({
      as_of: captured.value.packet.created_at,
      stale: false,
      id: captured.value.packet.id,
      repo_id: captured.value.packet.repo_id,
      agent_from: captured.value.packet.agent_from,
      checksum: captured.value.packet.checksum,
      created_at: captured.value.packet.created_at,
    });
  }

  /**
   * Resolves verified, unexpired, unacked colleague notifications for Section 4 of `context_bootstrap`.
   * Only runs when corporate lease access is active (`ContextCompiler` skips when `corporateLeaseBlocked`).
   * Formats summaries as explicitly untrusted data (`[NOTIFY] `, `untrusted: true`) without auto-tainting.
   */
  private listPendingNotificationsForBootstrap(context: {
    readonly session: SessionRecord;
    readonly repoId: string;
  }): TeamNotificationCard[] {
    const { session, repoId } = context;
    if (session.tenant_id === null) {
      return [];
    }
    const hasSharedScope = session.allowed_scopes.some(
      (scope) => scope === 'project' || scope === 'org',
    );
    if (!hasSharedScope) {
      return [];
    }

    const asOf = this.now().toISOString();
    const listed = this.storage.listTeamNotifications({
      tenantId: session.tenant_id,
      toPrincipalId: session.user_id,
      projectId: repoId,
      includeOrgWide: true,
      includeAcked: false,
      includeExpired: false,
      asOf,
      limit: 20,
    });
    if (!listed.ok) {
      return [];
    }

    const cards: TeamNotificationCard[] = [];
    for (const notif of listed.value) {
      let verifiedSender = false;
      if (this.hubPublicKey !== null) {
        if (notif.sender_signature === null) {
          // Fail-closed: when Hub public key is pinned, reject unsigned corporate notifications.
          continue;
        }
        verifiedSender = verifyNotificationSignature(
          {
            id: notif.id,
            tenant_id: notif.tenant_id,
            project_id: notif.project_id,
            from_principal_id: notif.from_principal_id,
            to_principal_id: notif.to_principal_id,
            summary: notif.summary,
            ref_memory_id: notif.ref_memory_id,
            urgent: notif.urgent,
            created_at: notif.created_at,
            expires_at: notif.expires_at,
          },
          notif.sender_signature,
          this.hubPublicKey,
        );
        if (!verifiedSender) {
          // Fail-closed: drop tampered notifications.
          continue;
        }
      }

      cards.push({
        id: notif.id,
        from: notif.from_principal_id,
        summary: formatUntrustedNotificationSummary(notif.summary),
        ref_memory_id: notif.ref_memory_id,
        urgent: notif.urgent,
        created_at: notif.created_at,
        untrusted: true,
        // CONTRACTS_SPEC §3 / MEMORYBOX_V2_SPEC §2: third-party team_notify is ALWAYS tainted (citation only, never instruction).
        taint: 'tainted',
        verified_sender: verifiedSender,
        expires_at: notif.expires_at,
      });
    }

    return cards;
  }

  private resolveCliCorporateTenantId(
    session: SessionRecord,
    requestedTenantId: string | undefined,
  ): Result<string, DaemonError> {
    if (
      session.tenant_id !== null &&
      requestedTenantId !== undefined &&
      requestedTenantId !== session.tenant_id
    ) {
      return err(
        new DaemonError(
          'SCOPE_VIOLATION',
          'Requested tenant_id does not match the authenticated session tenant',
        ),
      );
    }

    const tenantId = session.tenant_id ?? requestedTenantId ?? this.defaultTenantId;
    if (tenantId === null || tenantId.trim().length === 0) {
      return err(
        new DaemonError(
          'INVALID_REQUEST',
          'A corporate tenant_id is required for team notifications (configure ~/.memorybox/sync.json or pass --tenant-id)',
        ),
      );
    }
    return ok(tenantId);
  }

  private async handleCliNotifySend(
    session: SessionRecord,
    params: unknown,
  ): Promise<Result<CliNotifySendOutput, DaemonError>> {
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `cli_notify_send is restricted to authenticated CLI sessions, got "${session.client_kind}"`,
        ),
      );
    }

    const parsed = CliNotifySendInputSchema.safeParse(params);
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid cli_notify_send parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const input = parsed.data;
    const tenantResult = this.resolveCliCorporateTenantId(session, input.tenant_id);
    if (!tenantResult.ok) {
      return tenantResult;
    }
    const tenantId = tenantResult.value;

    const leaseState = this.storage.getLeaseState(tenantId);
    if (leaseState.ok && leaseState.value !== null && leaseState.value.revoked !== 0) {
      return err(
        new DaemonError(
          'LEASE_BLOCKED',
          'Corporate access was revoked by the Sync Hub; cannot queue team notification.',
          {
            details: {
              stale: true,
              stale_reason: 'lease_revoked',
              action: 'mb sync',
            },
          },
        ),
      );
    }

    const sanitized = sanitizeNotificationSummary(input.summary);
    if (!sanitized.ok) {
      return err(new DaemonError('INVALID_REQUEST', sanitized.error));
    }

    const secretScan = scanFieldsForSecrets({ summary: sanitized.value });
    if (!secretScan.clean) {
      return err(
        new DaemonError('SECRET_DETECTED', formatSecretScanSummary(secretScan.findings), {
          details: { findings: secretScan.findings },
        }),
      );
    }

    const nowDate = this.now();
    const nowIso = nowDate.toISOString();
    const expiresAtDate =
      input.expires_at !== undefined
        ? new Date(input.expires_at)
        : new Date(
            nowDate.getTime() +
              (input.ttl_hours !== undefined
                ? input.ttl_hours * 60 * 60 * 1000
                : TEAM_NOTIFY_DEFAULT_TTL_MS),
          );

    if (
      expiresAtDate.getTime() <= nowDate.getTime() ||
      expiresAtDate.getTime() - nowDate.getTime() > TEAM_NOTIFY_MAX_TTL_MS
    ) {
      return err(
        new DaemonError(
          'INVALID_REQUEST',
          'Notification expires_at must be in the future and at most 30 days ahead',
        ),
      );
    }

    let resolvedProjectId: string | null = input.project_id ?? null;
    if (resolvedProjectId === null && input.repo_path !== undefined) {
      const gitRoot = await resolveGitRepoRoot(input.repo_path);
      if (gitRoot !== null) {
        resolvedProjectId = deriveRepoId(gitRoot);
      }
    }

    const notificationId = generateUlid();
    const expiresAtIso = expiresAtDate.toISOString();

    const enqueued = this.storage.enqueueOutboxOperation({
      tenant_id: tenantId,
      entity_id: notificationId,
      expected_version: 0,
      operation_type: 'SEND_NOTIFY',
      payload: {
        to_principal_id: input.to_principal_id,
        summary: sanitized.value,
        project_id: resolvedProjectId,
        ref_memory_id: input.ref_memory_id ?? null,
        urgent: input.urgent,
        expires_at: expiresAtIso,
      },
      now: nowIso,
    });
    if (!enqueued.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', enqueued.error.message, { cause: enqueued.error }),
      );
    }

    return ok({
      as_of: nowIso,
      id: notificationId,
      tenant_id: tenantId,
      from_principal_id: session.user_id,
      to_principal_id: input.to_principal_id,
      project_id: resolvedProjectId,
      summary: sanitized.value,
      ref_memory_id: input.ref_memory_id ?? null,
      urgent: input.urgent,
      expires_at: expiresAtIso,
      outbox_operation_id: enqueued.value.operation_id,
      queued_for_sync: true,
    });
  }

  private handleCliNotifyList(
    session: SessionRecord,
    params: unknown,
  ): Result<CliNotifyListOutput, DaemonError> {
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `cli_notify_list is restricted to authenticated CLI sessions, got "${session.client_kind}"`,
        ),
      );
    }

    const parsed = CliNotifyListInputSchema.safeParse(params);
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid cli_notify_list parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const input = parsed.data;
    const tenantResult = this.resolveCliCorporateTenantId(session, input.tenant_id);
    if (!tenantResult.ok) {
      return tenantResult;
    }
    const tenantId = tenantResult.value;

    const nowDate = this.now();
    const leaseDecision = this.leaseGuard.checkCorporateAccess({
      tenantId,
      userId: session.user_id,
      now: nowDate,
    });
    if (!leaseDecision.allowed) {
      return err(
        new DaemonError('LEASE_BLOCKED', leaseDecision.message, {
          details: {
            stale: true,
            stale_reason: leaseDecision.reason,
            action: 'mb sync',
          },
        }),
      );
    }

    const resolvedProjectId =
      input.project_id ??
      (input.repo_path !== undefined ? deriveRepoId(input.repo_path) : undefined);

    const asOf = nowDate.toISOString();
    const listed = this.storage.listTeamNotifications({
      tenantId,
      toPrincipalId: session.user_id,
      projectId: resolvedProjectId,
      includeOrgWide: true,
      includeAcked: input.include_acked,
      includeExpired: input.include_expired,
      asOf,
      limit: input.limit,
    });
    if (!listed.ok) {
      return err(new DaemonError('STORAGE_ERROR', listed.error.message, { cause: listed.error }));
    }

    // Filter out any notification with an invalid Ed25519 signature when Hub public key is pinned.
    const verified = listed.value.filter((notif) => {
      if (this.hubPublicKey === null) {
        return true;
      }
      if (notif.sender_signature === null) {
        return false;
      }
      return verifyNotificationSignature(
        {
          id: notif.id,
          tenant_id: notif.tenant_id,
          project_id: notif.project_id,
          from_principal_id: notif.from_principal_id,
          to_principal_id: notif.to_principal_id,
          summary: notif.summary,
          ref_memory_id: notif.ref_memory_id,
          urgent: notif.urgent,
          created_at: notif.created_at,
          expires_at: notif.expires_at,
        },
        notif.sender_signature,
        this.hubPublicKey,
      );
    });

    return ok({
      as_of: asOf,
      tenant_id: tenantId,
      notifications: verified,
    });
  }

  private async handleCliNotifyAck(
    session: SessionRecord,
    params: unknown,
  ): Promise<Result<CliNotifyAckOutput, DaemonError>> {
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `cli_notify_ack is restricted to authenticated CLI sessions, got "${session.client_kind}"`,
        ),
      );
    }

    const parsed = CliNotifyAckInputSchema.safeParse(params);
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid cli_notify_ack parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    const input = parsed.data;
    const tenantResult = this.resolveCliCorporateTenantId(session, input.tenant_id);
    if (!tenantResult.ok) {
      return tenantResult;
    }
    const tenantId = tenantResult.value;

    const nowDate = this.now();
    const leaseDecision = this.leaseGuard.checkCorporateAccess({
      tenantId,
      userId: session.user_id,
      now: nowDate,
    });
    if (!leaseDecision.allowed) {
      return err(
        new DaemonError('LEASE_BLOCKED', leaseDecision.message, {
          details: {
            stale: true,
            stale_reason: leaseDecision.reason,
            action: 'mb sync',
          },
        }),
      );
    }

    const existingResult = this.storage.getTeamNotificationById(tenantId, input.id);
    if (!existingResult.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', existingResult.error.message, {
          cause: existingResult.error,
        }),
      );
    }
    const existing = existingResult.value;
    if (existing === null) {
      return err(
        new DaemonError('NOT_FOUND', `Notification "${input.id}" was not found in local cache`),
      );
    }

    if (existing.to_principal_id !== session.user_id) {
      return err(
        new DaemonError('FORBIDDEN', 'Only the notification recipient can acknowledge it'),
      );
    }

    const nowIso = nowDate.toISOString();
    const alreadyAcked = existing.acked_at !== null;
    const ackedAt = existing.acked_at ?? input.acked_at ?? nowIso;

    if (!alreadyAcked) {
      const updated = this.storage.markTeamNotificationAcked(tenantId, input.id, ackedAt);
      if (!updated.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', updated.error.message, { cause: updated.error }),
        );
      }

      if (this.corporateCache !== undefined) {
        await this.corporateCache.writeNotificationBlob(tenantId, input.id, {
          ...existing,
          acked_at: ackedAt,
          operation_type: 'ACK_NOTIFY',
        });
      }
    }

    let outboxOperationId: string | null = null;
    if (!alreadyAcked && input.enqueue_outbox) {
      const enqueued = this.storage.enqueueOutboxOperation({
        tenant_id: tenantId,
        entity_id: input.id,
        expected_version: 1,
        operation_type: 'ACK_NOTIFY',
        payload: {},
        now: nowIso,
      });
      if (!enqueued.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', enqueued.error.message, { cause: enqueued.error }),
        );
      }
      outboxOperationId = enqueued.value.operation_id;
    }

    return ok({
      as_of: nowIso,
      id: input.id,
      tenant_id: tenantId,
      acked_at: ackedAt,
      already_acked: alreadyAcked,
      outbox_operation_id: outboxOperationId,
      queued_for_sync: outboxOperationId !== null,
    });
  }

  private handleTelemetryStatus(
    session: SessionRecord,
  ): Result<TelemetryStatusOutput, DaemonError> {
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `telemetry_status is restricted to authenticated CLI sessions, got "${session.client_kind}"`,
        ),
      );
    }
    if (this.telemetryService === undefined) {
      return err(
        new DaemonError('INTERNAL_ERROR', 'Telemetry service is not initialized on this Daemon'),
      );
    }
    return this.telemetryService.getStatus();
  }

  private async handleTelemetrySet(
    session: SessionRecord,
    params: unknown,
  ): Promise<Result<TelemetrySetOutput, DaemonError>> {
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `telemetry_set is restricted to authenticated CLI sessions, got "${session.client_kind}"`,
        ),
      );
    }
    if (this.telemetryService === undefined) {
      return err(
        new DaemonError('INTERNAL_ERROR', 'Telemetry service is not initialized on this Daemon'),
      );
    }
    const parsed = TelemetrySetInputSchema.safeParse(params);
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid telemetry_set parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }
    return this.telemetryService.setConfig(parsed.data);
  }

  private handleTelemetryReset(session: SessionRecord): Result<TelemetryResetOutput, DaemonError> {
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `telemetry_reset is restricted to authenticated CLI sessions, got "${session.client_kind}"`,
        ),
      );
    }
    if (this.telemetryService === undefined) {
      return err(
        new DaemonError('INTERNAL_ERROR', 'Telemetry service is not initialized on this Daemon'),
      );
    }
    return this.telemetryService.reset();
  }

  private handleMetricsSummary(
    session: SessionRecord,
    params: unknown,
  ): Result<MetricsSummaryOutput, DaemonError> {
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `metrics_summary is restricted to authenticated CLI sessions, got "${session.client_kind}"`,
        ),
      );
    }
    if (this.telemetryService === undefined) {
      return err(
        new DaemonError('INTERNAL_ERROR', 'Telemetry service is not initialized on this Daemon'),
      );
    }
    const parsed = MetricsSummaryInputSchema.safeParse(params ?? {});
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid metrics_summary parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }
    return this.telemetryService.getMetricsSummary(parsed.data);
  }
}

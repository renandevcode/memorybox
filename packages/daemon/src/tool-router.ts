import {
  CliHandoffInputSchema,
  ContextBootstrapInputSchema,
  MemoryGetInputSchema,
  MemoryHandoffInputSchema,
  MemoryItemSchema,
  MemoryProposeInputSchema,
  MemorySearchInputSchema,
  ReindexInputSchema,
  ReviewApproveInputSchema,
  ReviewListInputSchema,
  ReviewRejectInputSchema,
  computeMemoryContentHash,
  err,
  generateUlid,
  getInitialLifecycle,
  ok,
  type CliHandoffOutput,
  type ContextBootstrapOutput,
  type DaemonHealthOutput,
  type DaemonMethod,
  type MemoryGetOutput,
  type MemoryHandoffOutput,
  type MemoryItem,
  type MemoryProposeOutput,
  type MemorySearchOutput,
  type ReindexOutput,
  type Result,
  type ReviewApproveOutput,
  type ReviewListOutput,
  type ReviewQueueLifecycle,
  type ReviewRejectOutput,
  type Scope,
} from '@memorybox/core';
import type { LocalStorage, StorageError } from '@memorybox/storage-local';
import {
  assertAgentIdentity,
  assertCanWriteScope,
  assertProjectAllowed,
  deriveWriteOrigin,
  resolveEffectiveSearchScopes,
} from './auth/session.js';
import type { SessionRecord } from './auth/token-store.js';
import { ContextCompiler } from './context-compiler.js';
import { DaemonError } from './errors.js';
import { GitHandoffMetadataProvider, PassiveHandoffEngine } from './handoff/index.js';
import {
  deriveRepoId,
  type ConstitutionHashProvider,
  type HandoffMetadataProvider,
} from './repo-context.js';
import { deriveSummaryFromBody } from './token-budget.js';

function mapStorageErrorToDaemonError(error: StorageError): DaemonError {
  const details = error.details !== undefined ? { ...error.details } : undefined;
  switch (error.code) {
    case 'NOT_FOUND':
      return new DaemonError('NOT_FOUND', error.message, { cause: error, details });
    case 'SCOPE_VIOLATION':
      return new DaemonError('SCOPE_VIOLATION', error.message, { cause: error, details });
    case 'INVALID_LIFECYCLE_TRANSITION':
      return new DaemonError('INVALID_LIFECYCLE_TRANSITION', error.message, {
        cause: error,
        details,
      });
    case 'CONFLICT_RESOLUTION_REQUIRED':
      return new DaemonError('CONFLICT_RESOLUTION_REQUIRED', error.message, {
        cause: error,
        details,
      });
    case 'INVALID_QUERY':
      return new DaemonError('INVALID_REQUEST', error.message, { cause: error, details });
    default:
      return new DaemonError('STORAGE_ERROR', error.message, { cause: error, details });
  }
}

class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();

  public async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.chain;
    this.chain = prev.then(() => next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export interface ToolRouterOptions {
  readonly storage: LocalStorage;
  readonly socketPath: string;
  readonly startedAtMs: number;
  readonly handoffMetadataProvider?: HandoffMetadataProvider;
  readonly constitutionHashProvider?: ConstitutionHashProvider;
}

export class ToolRouter {
  private readonly storage: LocalStorage;
  private readonly socketPath: string;
  private readonly startedAtMs: number;
  private readonly passiveHandoffEngine: PassiveHandoffEngine;
  private readonly contextCompiler: ContextCompiler;
  private readonly writeMutex = new AsyncMutex();
  private readonly lastRepoPathByTokenId = new Map<string, string>();

  public constructor(options: ToolRouterOptions) {
    this.storage = options.storage;
    this.socketPath = options.socketPath;
    this.startedAtMs = options.startedAtMs;
    const handoffMetadataProvider =
      options.handoffMetadataProvider ?? new GitHandoffMetadataProvider();
    this.passiveHandoffEngine = new PassiveHandoffEngine({
      storage: options.storage,
      metadataProvider: handoffMetadataProvider,
    });
    this.contextCompiler = new ContextCompiler({
      storage: options.storage,
      constitutionHashProvider: options.constitutionHashProvider,
    });
  }

  public async dispatch(
    session: SessionRecord,
    method: DaemonMethod,
    params: unknown,
  ): Promise<Result<unknown, DaemonError>> {
    switch (method) {
      case 'health':
        return ok(this.handleHealth());
      case 'reindex':
        return this.writeMutex.runExclusive(() => this.handleReindex(session, params));
      case 'cli_handoff':
        return this.handleCliHandoff(session, params);
      case 'review_list':
        return this.handleReviewList(session, params);
      case 'review_approve':
        return this.writeMutex.runExclusive(() =>
          Promise.resolve(this.handleReviewApprove(session, params)),
        );
      case 'review_reject':
        return this.writeMutex.runExclusive(() =>
          Promise.resolve(this.handleReviewReject(session, params)),
        );
      case 'context_bootstrap':
        return this.handleContextBootstrap(session, params);
      case 'memory_search':
        return this.handleMemorySearch(session, params);
      case 'memory_get':
        return this.handleMemoryGet(session, params);
      case 'memory_propose':
        return this.writeMutex.runExclusive(() => this.handleMemoryPropose(session, params));
      case 'memory_handoff':
        return this.writeMutex.runExclusive(() => this.handleMemoryHandoff(session, params));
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
    };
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
    // Invariant 4: Only authenticated human CLI sessions may inspect/act on the review queue.
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `review_list is restricted to authenticated CLI sessions, got "${session.client_kind}"`,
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
    // Invariant 4: Only authenticated human CLI sessions may approve proposed/contested items.
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `review_approve is restricted to authenticated CLI sessions, got "${session.client_kind}"`,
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

    const result = this.storage.approveMemoryItem({
      id: parsed.data.id,
      actorId: session.user_id,
      scopes: session.allowed_scopes,
      tenantId: session.tenant_id,
      allowedProjectIds: session.allowed_project_ids,
      reason: parsed.data.reason,
      resolveConflict: parsed.data.resolve_conflict,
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
    // Invariant 4: Only authenticated human CLI sessions may reject proposed/contested items.
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `review_reject is restricted to authenticated CLI sessions, got "${session.client_kind}"`,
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

    const result = this.storage.rejectMemoryItem({
      id: parsed.data.id,
      actorId: session.user_id,
      scopes: session.allowed_scopes,
      tenantId: session.tenant_id,
      allowedProjectIds: session.allowed_project_ids,
      reason: parsed.data.reason,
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

  private async handleContextBootstrap(
    session: SessionRecord,
    params: unknown,
  ): Promise<Result<ContextBootstrapOutput, DaemonError>> {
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

      return this.contextCompiler.compile(
        session,
        agentCheck.value,
        parsed.data,
        handoffResult.value,
      );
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

    const searchResult = this.storage.search({
      query: parsed.data.query,
      scopes: effectiveScopes.value,
      tenantId: session.tenant_id,
      projectId,
      includeGlobalPersonal: projectId !== undefined,
      epistemicTypes: parsed.data.epistemic_types,
      limit: parsed.data.limit,
    });

    if (!searchResult.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', searchResult.error.message, {
          cause: searchResult.error,
        }),
      );
    }

    return ok({
      as_of: new Date().toISOString(),
      stale: false,
      cards: searchResult.value,
    });
  }

  private handleMemoryGet(
    session: SessionRecord,
    params: unknown,
  ): Result<MemoryGetOutput, DaemonError> {
    const parsed = MemoryGetInputSchema.safeParse(params);
    if (!parsed.success) {
      return err(
        new DaemonError('INVALID_REQUEST', 'Invalid memory_get parameters', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    // Invariant 6 & 4: Enforce scope, tenant_id, and lifecycle='active' in SQL.
    const itemResult = this.storage.getById(parsed.data.id, {
      scopes: session.allowed_scopes,
      tenantId: session.tenant_id,
      includeInactive: false,
    });
    if (!itemResult.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', itemResult.error.message, {
          cause: itemResult.error,
        }),
      );
    }

    const item = itemResult.value;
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

    return ok({
      as_of: new Date().toISOString(),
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

    const resolvedProjectId =
      parsed.data.project_id ??
      (parsed.data.repo_path !== undefined
        ? deriveRepoId(parsed.data.repo_path)
        : this.lastRepoPathByTokenId.has(session.token_id)
          ? deriveRepoId(this.lastRepoPathByTokenId.get(session.token_id)!)
          : null);

    const projectCheck = assertProjectAllowed(session, resolvedProjectId);
    if (!projectCheck.ok) {
      return projectCheck;
    }

    // Invariant 4 & 5: Origin and lifecycle are enforced strictly from authenticated session.
    const origin = deriveWriteOrigin(session);
    const lifecycle = getInitialLifecycle(parsed.data.scope, origin);

    const now = new Date().toISOString();
    const id = generateUlid();
    const tenantId = parsed.data.scope === 'personal' ? null : session.tenant_id;
    const summary =
      parsed.data.summary ?? deriveSummaryFromBody(parsed.data.body_md, parsed.data.title);
    const relatedPaths = parsed.data.related_paths ?? [];
    const replacesId = parsed.data.replaces_id ?? null;

    const contentHash = computeMemoryContentHash({
      title: parsed.data.title,
      summary,
      body_md: parsed.data.body_md,
    });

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
      commit_sha: null,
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
      // Shared scope items (project/org) go to local SQLite quarantine (proposed) without touching personal vault.
      const indexed = this.storage.upsertIndexedItem(validatedItem.data, null);
      if (!indexed.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', indexed.error.message, { cause: indexed.error }),
        );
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

    if (session.client_kind !== 'claude-code' && session.client_kind !== 'codex') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `memory_handoff requires an authenticated agent session ("claude-code" or "codex"), got "${session.client_kind}"`,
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
}

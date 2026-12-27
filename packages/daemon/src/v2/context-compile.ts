import * as crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  PrepareContextRequestSchema,
  PrepareContextResponseSchema,
  isBlockingAutonomousDegradation,
  type Authority,
  type ContextAbstentionReason,
  type ContextDegradation,
  type PrepareContextRequest,
  type PrepareContextResponse,
} from '@memorybox/contracts';
import {
  err,
  generateUlid,
  ok,
  type EpistemicType,
  type MemoryItem,
  type Result,
  type Scope,
  type WorkCheckpointRecord,
} from '@memorybox/core';
import { redactText } from '@memorybox/redaction';
import {
  ModuleMapResolver,
  scoreMemoryItemAffinity,
  type CodeBfsQueryResult,
  type CodeGraphAffinityHints,
  type CodeIndexDatabase,
  type LeaseGuard,
  type LocalStorage,
  type RecentGateFailureRecord,
} from '@memorybox/storage-local';
import { assertHasCapability, assertProjectAllowed } from '../auth/session.js';
import type { SessionRecord } from '../auth/token-store.js';
import { formatAutonomousBriefingCard, formatCompactBriefingCard } from '../context-compiler.js';
import { DaemonError } from '../errors.js';
import { estimateMarkdownTokens, truncateText } from '../token-budget.js';
import {
  EMBEDDING_MIN_COSINE,
  LEXICAL_CANDIDATE_LIMIT,
  VECTOR_CANDIDATE_LIMIT,
  compareLexicalRank,
  mergeCandidatesById,
  reciprocalRankFusion,
  scopePrecedenceRank,
  selectLexicalHydrationIds,
} from './hybrid-candidates.js';

const EXTERNAL_CLOUD_PROVIDERS = new Set(['claude-code', 'codex', 'antigravity']);
const RESTRICTED_AUDIENCE_TAGS = new Set(['restricted', 'personal-only', 'private', 'human-only']);

/**
 * Optional, non-contractual inputs for `compile()`. Kept outside `PrepareContextRequest` so the
 * published `@memorybox/contracts` schema is not changed.
 */
export interface ContextCompileExtras {
  /** Free-text query for FTS5/BM25 lexical candidates. Absent or blank = no lexical source. */
  readonly query?: string;
  /** Pre-computed query embedding (L2-normalized) and the model that produced it (Etapa 1b). */
  readonly queryEmbedding?: { readonly modelId: string; readonly vector: Float32Array };
  /** Set when the local model could not be used; surfaced as a warning, never as a failure. */
  readonly embeddingUnavailableReason?: string;
}

const AUTHORITY_PRIORITY: Readonly<Record<Authority, number>> = {
  policy: 1,
  decision: 2,
  convention: 3,
  observation: 4,
};

const EPISTEMIC_PRIORITY: Readonly<Record<EpistemicType, number>> = {
  constraint: 1,
  decision: 2,
  gotcha: 3,
  proposal: 4,
  observation: 5,
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sha256Prefixed(value: string): string {
  return `sha256:${crypto.createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

function effectiveAuthority(item: MemoryItem): Authority {
  if (item.authority !== undefined) {
    return item.authority;
  }
  switch (item.epistemic_type) {
    case 'constraint':
      return 'policy';
    case 'decision':
      return 'decision';
    case 'gotcha':
      return 'convention';
    default:
      return 'observation';
  }
}

function isMandatoryItem(item: MemoryItem): boolean {
  return (
    item.authority === 'policy' ||
    item.authority === 'decision' ||
    item.epistemic_type === 'constraint' ||
    item.epistemic_type === 'decision'
  );
}

function isExternalProvider(provider: string): boolean {
  const normalized = provider.trim().toLowerCase();
  if (
    normalized.startsWith('local:') ||
    normalized.startsWith('ollama:') ||
    normalized.startsWith('fake')
  ) {
    return false;
  }
  return EXTERNAL_CLOUD_PROVIDERS.has(normalized) || !normalized.startsWith('local');
}

/**
 * SEC-009: Excludes `personal` scope and restricted-audience facts in non-interactive profiles.
 */
function isItemAllowedForRole(
  item: MemoryItem,
  role: PrepareContextRequest['execution']['role'],
): boolean {
  const isInteractive = role === 'interactive';
  if (!isInteractive && item.scope === 'personal') {
    return false;
  }

  const audience = item.audience;
  if (audience !== undefined && audience.length > 0) {
    const lowerTags = audience.map((tag) => tag.trim().toLowerCase());
    if (!isInteractive) {
      if (lowerTags.some((tag) => RESTRICTED_AUDIENCE_TAGS.has(tag))) {
        return false;
      }
      const permitsOrchestrated =
        lowerTags.includes('all') ||
        lowerTags.includes('orchestrator') ||
        lowerTags.includes(role.toLowerCase());
      if (!permitsOrchestrated) {
        return false;
      }
    }
  }

  return true;
}

function computeRevisionHash(prefix: string, items: readonly MemoryItem[]): string {
  if (items.length === 0) {
    return `${prefix}:empty`;
  }
  const digest = crypto
    .createHash('sha256')
    .update(
      items
        .map((i) => `${i.id}@${String(i.version)}:${i.updated_at}`)
        .sort()
        .join('\n'),
      'utf8',
    )
    .digest('hex')
    .slice(0, 16);
  return `${prefix}:${digest}`;
}

function formatMemoryItemLine(item: MemoryItem): string {
  return formatCompactBriefingCard(item);
}

function formatCheckpointSection(cp: WorkCheckpointRecord): string {
  const lines: string[] = [
    `## Active WorkCheckpoint (rev ${String(cp.revision)}, source=${cp.source}, provider=${cp.provider})`,
    `- Objective: ${cp.objective}`,
  ];
  if (cp.base_commit !== null) {
    lines.push(`- Base Commit: ${cp.base_commit}`);
  }
  if (cp.verified.length > 0) {
    lines.push(`- Verified: ${cp.verified.slice(-5).join('; ')}`);
  }
  if (cp.pending.length > 0) {
    lines.push(`- Pending: ${cp.pending.slice(0, 5).join('; ')}`);
  }
  if (cp.decisions.length > 0) {
    lines.push(
      `- Recorded Decisions: ${cp.decisions
        .slice(-4)
        .map((d) => `${d.decision_id}=${d.chosen_option_id} (${d.scope})`)
        .join('; ')}`,
    );
  }
  if (cp.next_action !== null) {
    lines.push(`- Next Action: ${cp.next_action}`);
  }
  return lines.join('\n');
}

export interface ContextCompileEngineOptions {
  readonly storage: LocalStorage;
  readonly codeIndex?: CodeIndexDatabase | null;
  readonly leaseGuard?: LeaseGuard;
  readonly moduleMapResolver?: ModuleMapResolver;
  readonly repoPaths?: Readonly<Record<string, string>>;
  readonly continuityOnly?: boolean;
  readonly now?: () => Date;
  readonly clockMs?: () => number;
}

/**
 * Unified zero-LLM context compiler (`context.compile()`, ADR-012 / MEMORYBOX_V2_SPEC §3).
 *
 * Security & Resilience Guarantees:
 * - Authorization (`LeaseGuard`, `ProcessingPolicy`, scope ACLs) and mandatory policy checks
 *   ALWAYS execute before deadline degradation (fail-closed, never bypassed).
 * - Excludes `personal` and `restricted` facts by default when `execution.role !== 'interactive'` (`SEC-009`).
 * - Strictly isolates `checker` briefings from Maker prose / `WorkCheckpoint` narratives (`SEC-006`).
 * - Redacts final briefing & warnings via `@memorybox/redaction` BEFORE hashing and persisting (`SEC-008`).
 */
export class ContextCompileEngine {
  private readonly storage: LocalStorage;
  private readonly codeIndex: CodeIndexDatabase | null;
  private readonly leaseGuard?: LeaseGuard;
  private readonly moduleMapResolver: ModuleMapResolver;
  private readonly repoPaths: Readonly<Record<string, string>>;
  private readonly continuityOnly: boolean;
  private readonly now: () => Date;
  private readonly clockMs: () => number;

  public constructor(options: ContextCompileEngineOptions) {
    this.storage = options.storage;
    this.codeIndex = options.codeIndex ?? null;
    this.leaseGuard = options.leaseGuard;
    this.moduleMapResolver = options.moduleMapResolver ?? new ModuleMapResolver();
    this.repoPaths = options.repoPaths ?? {};
    this.continuityOnly = options.continuityOnly ?? false;
    this.now = options.now ?? (() => new Date());
    this.clockMs = options.clockMs ?? (() => performance.now());
  }

  public compile(
    session: SessionRecord,
    request: PrepareContextRequest,
    extras?: ContextCompileExtras,
  ): Result<PrepareContextResponse, DaemonError> {
    const startedMs = this.clockMs();
    const nowDate = this.now();
    const nowIso = nowDate.toISOString();
    const repoId = request.work_item.repo_id;
    const role = request.execution.role;
    const isInteractive = role === 'interactive';
    const isChecker = role === 'checker';
    const deadlineMs = request.deadline_ms;
    const tokenBudget = request.token_budget;

    const elapsedMs = (): number => Math.max(0, this.clockMs() - startedMs);
    const degradations = new Set<ContextDegradation>();
    const warnings: string[] = [];

    // -------------------------------------------------------------------------
    // Phase 1 (MANDATORY — NEVER bypassed by deadline): Authorization & Policies
    // -------------------------------------------------------------------------
    const projectCheck = assertProjectAllowed(session, repoId);
    if (!projectCheck.ok) {
      return projectCheck;
    }

    // SEC-009: Scope filtering (exclude personal by default in orchestrated profiles)
    let effectiveScopes: readonly Scope[] = isInteractive
      ? [...session.allowed_scopes]
      : session.allowed_scopes.filter((scope) => scope !== 'personal');

    const effectiveTenantId = request.principal.tenant_id ?? session.tenant_id;

    // ProcessingPolicy enforcement (SEC-009)
    const policy = request.processing_policy;
    if (
      policy.allowed_providers.length > 0 &&
      !policy.allowed_providers.includes(request.execution.provider)
    ) {
      degradations.add('AUTHORIZATION_UNAVAILABLE');
      warnings.push(
        `Provider "${request.execution.provider}" is not allowed by processing_policy.allowed_providers`,
      );
    }

    if (
      policy.allowed_models !== undefined &&
      policy.allowed_models.length > 0 &&
      request.execution.model !== undefined &&
      !policy.allowed_models.includes(request.execution.model)
    ) {
      degradations.add('AUTHORIZATION_UNAVAILABLE');
      warnings.push(
        `Model "${request.execution.model}" is not allowed by processing_policy.allowed_models`,
      );
    }

    if (policy.local_only && isExternalProvider(request.execution.provider)) {
      degradations.add('AUTHORIZATION_UNAVAILABLE');
      warnings.push(
        `local_only processing_policy forbids external provider "${request.execution.provider}"`,
      );
    }

    // Corporate LeaseGuard check for tenant-scoped requests
    const needsSharedScope = effectiveScopes.some((scope) => scope !== 'personal');
    if (effectiveTenantId !== null && needsSharedScope && this.leaseGuard !== undefined) {
      const leaseDecision = this.leaseGuard.checkCorporateAccess({
        tenantId: effectiveTenantId,
        userId: session.user_id,
        now: nowDate,
      });
      if (!leaseDecision.allowed) {
        degradations.add('AUTHORIZATION_UNAVAILABLE');
        warnings.push(
          `Corporate lease unavailable (${leaseDecision.reason}): ${leaseDecision.message}`,
        );
        effectiveScopes = effectiveScopes.filter((scope) => scope === 'personal');
        if (!isInteractive) {
          degradations.add('MANDATORY_POLICY_MISSING');
          warnings.push(
            'Mandatory corporate policies cannot be verified while corporate lease is blocked',
          );
        }
      }
    }

    // Resolve repository path for ModuleMap & code.db (without changing contracts schema_version: 1)
    let resolvedRepoPath: string | undefined = this.repoPaths[repoId];
    if (resolvedRepoPath === undefined && this.codeIndex !== null) {
      const metaRes = this.codeIndex.getMeta(repoId);
      if (metaRes.ok && metaRes.value !== null) {
        resolvedRepoPath = metaRes.value.repo_path;
      }
    }

    const moduleResolution = this.moduleMapResolver.resolve(
      request.repository.touches_paths,
      resolvedRepoPath,
    );

    // Check for contested mandatory policies in scope (autonomous fail-closed)
    if (!isInteractive && effectiveScopes.length > 0) {
      const contestedRes = this.storage.listContestedMandatoryPolicies({
        scopes: effectiveScopes,
        tenantId: effectiveTenantId,
        projectId: repoId,
        allowedProjectIds: session.allowed_project_ids,
      });
      if (!contestedRes.ok) {
        degradations.add('MANDATORY_POLICY_MISSING');
        warnings.push('Failed to verify mandatory policies from local storage');
      } else {
        const relevantContested = contestedRes.value.filter(
          (item) =>
            scoreMemoryItemAffinity(item, moduleResolution, request.repository.touches_paths) > 0,
        );
        if (relevantContested.length > 0) {
          degradations.add('MANDATORY_POLICY_MISSING');
          warnings.push(
            `Contested mandatory policy/constraint requires human resolution: ${relevantContested.map((i) => i.id).join(', ')}`,
          );
        }
      }
    }

    // Projection lag check against min_observed_sequence
    const seqRes = this.storage.getObservedSequencesByStream();
    const observedSequence: Record<string, number> = seqRes.ok ? seqRes.value : {};
    if (request.min_observed_sequence !== undefined) {
      for (const [stream, minSeq] of Object.entries(request.min_observed_sequence)) {
        const actual = observedSequence[stream] ?? 0;
        if (actual < minSeq) {
          degradations.add('PROJECTION_LAG');
          warnings.push(
            `Projection lag on stream "${stream}": observed=${String(actual)} < required=${String(minSeq)}`,
          );
        }
      }
    }

    // SEC-009 ACL, enforced in SQL for every candidate source (structural and lexical).
    const aclFilter = {
      scopes: effectiveScopes,
      tenantId: effectiveTenantId,
      projectId: repoId,
      allowedProjectIds: session.allowed_project_ids,
      includeGlobalPersonal: isInteractive && effectiveScopes.includes('personal'),
      excludeAudienceTags: isInteractive ? undefined : [...RESTRICTED_AUDIENCE_TAGS],
      asOf: nowIso,
    } as const;

    // Load active, temporally valid MemoryItems (SQL ACL enforced)
    const activeItemsRes =
      effectiveScopes.length > 0
        ? this.storage.listActiveItemsForCompile({ ...aclFilter, limit: 500 })
        : ok<MemoryItem[]>([]);

    if (!activeItemsRes.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', activeItemsRes.error.message, {
          cause: activeItemsRes.error,
        }),
      );
    }

    // Load active WorkCheckpoint ONLY for non-checker roles (SEC-006: no Maker prose for Checker)
    let activeCheckpoint: WorkCheckpointRecord | null = null;
    if (!isChecker) {
      const cpByItem = this.storage.getLatestWorkCheckpointByWorkItem(
        request.work_item.work_item_id,
      );
      if (cpByItem.ok && cpByItem.value !== null) {
        activeCheckpoint = cpByItem.value;
      } else {
        const latestItem = this.storage.getLatestActiveWorkItemByRepo(repoId);
        if (latestItem.ok && latestItem.value !== null) {
          const cpFallback = this.storage.getLatestWorkCheckpointByWorkItem(
            latestItem.value.work_item_id,
          );
          if (cpFallback.ok) {
            activeCheckpoint = cpFallback.value;
          }
        }
      }
    }

    // -------------------------------------------------------------------------
    // Phase 2 (OPTIONAL ENRICHMENT — bounded by deadline_ms, never affects auth)
    // Runs before affinity scoring so fresh code.db symbols/edges can inform applicability.
    // -------------------------------------------------------------------------
    let bfsResult: CodeBfsQueryResult | null = null;
    let recentGateFailures: readonly RecentGateFailureRecord[] = [];
    let deadlineExceeded = false;

    const blockedBeforeEnrichment = [...degradations].some(isBlockingAutonomousDegradation);

    if (elapsedMs() >= deadlineMs) {
      deadlineExceeded = true;
      degradations.add('DEADLINE_EXCEEDED');
      warnings.push(
        `Context compilation exceeded deadline (${String(Math.round(elapsedMs()))}ms >= ${String(deadlineMs)}ms); degraded to core checkpoint + mandatory policies`,
      );
    } else if (!isChecker && !this.continuityOnly && !blockedBeforeEnrichment) {
      // Code index BFS depth-1 (best-effort, < 15ms)
      const remainingMs = deadlineMs - elapsedMs();
      if (remainingMs < 5) {
        deadlineExceeded = true;
        degradations.add('DEADLINE_EXCEEDED');
        warnings.push('Skipping code.db BFS due to tight remaining deadline');
      } else if (this.codeIndex === null) {
        degradations.add('INDEX_STALE');
        warnings.push('code.db is unavailable; degraded to module/path context');
      } else {
        const bfsBudgetMs = Math.min(15, Math.max(1, Math.floor(remainingMs - 2)));
        bfsResult = this.codeIndex.queryBfsDepth1({
          repoId,
          repoPath: resolvedRepoPath,
          baseSha: request.repository.base_sha,
          touchesPaths: request.repository.touches_paths,
          maxBudgetMs: bfsBudgetMs,
        });
        if (bfsResult.stale) {
          degradations.add('INDEX_STALE');
          warnings.push(
            `code.db is stale (${bfsResult.staleReason ?? 'unknown'}) for base_sha ${request.repository.base_sha.slice(0, 12)}; degraded without blocking`,
          );
        }
      }

      // Check deadline again before loading prior gate failures
      if (elapsedMs() >= deadlineMs) {
        deadlineExceeded = true;
        degradations.add('DEADLINE_EXCEEDED');
        warnings.push('Deadline reached after code.db lookup; omitting optional history');
      } else {
        const failuresRes = this.storage.listRecentGateFailures({
          workItemId: request.work_item.work_item_id,
          limit: 5,
        });
        if (failuresRes.ok) {
          recentGateFailures = failuresRes.value;
        }
      }
    }

    // Build optional code.db graph hints for applicability scoring
    let codeGraphHints: CodeGraphAffinityHints | undefined;
    if (bfsResult !== null && !bfsResult.stale) {
      const graphPathSet = new Set<string>();
      const symbolNameSet = new Set<string>();
      for (const snippet of bfsResult.snippets) {
        graphPathSet.add(snippet.path);
        symbolNameSet.add(snippet.name);
      }
      for (const ptr of bfsResult.pointers) {
        graphPathSet.add(ptr.path);
      }
      if (graphPathSet.size > 0 || bfsResult.symbols.length > 0) {
        codeGraphHints = {
          relatedPaths: [...graphPathSet],
          symbolKeys: bfsResult.symbols,
          symbolNames: [...symbolNameSet],
        };
      }
    }

    // -------------------------------------------------------------------------
    // Phase 2b (HYBRID LEXICAL CANDIDATES — only when a non-blank query is supplied):
    // FTS5/BM25 hits are a second candidate source. They are hydrated through the same SQL ACL
    // (`listActiveItemsForCompile` with `ids`), so they can never widen the structural ACL.
    // Absent/blank query => no lexical work and no degradation (deterministic, unchanged output).
    // Checker briefings never use lexical candidates (SEC-006 isolation).
    // -------------------------------------------------------------------------
    const lexicalQuery = extras?.query?.trim() ?? '';
    // `lexicalRanks` holds the fused retrieval rank (0-based) of each candidate: BM25 alone,
    // or RRF(BM25, vector) when a query embedding is available. Hits are never mandatory.
    let lexicalRanks: ReadonlyMap<string, number> = new Map<string, number>();
    let lexicalItems: MemoryItem[] = [];
    if (
      lexicalQuery.length > 0 &&
      !isChecker &&
      !blockedBeforeEnrichment &&
      effectiveScopes.length > 0
    ) {
      if (elapsedMs() >= deadlineMs) {
        deadlineExceeded = true;
        degradations.add('DEADLINE_EXCEEDED');
        warnings.push('Deadline reached before lexical (FTS5) candidates; omitted');
      } else {
        const hitsRes = this.storage.searchWithScores({
          query: lexicalQuery,
          scopes: effectiveScopes,
          tenantId: effectiveTenantId,
          projectId: repoId,
          includeOrgScope: true,
          includeGlobalPersonal: aclFilter.includeGlobalPersonal,
          allowedProjectIds: session.allowed_project_ids,
          excludeAudienceTags: aclFilter.excludeAudienceTags,
          asOf: nowIso,
          limit: LEXICAL_CANDIDATE_LIMIT,
        });
        if (!hitsRes.ok) {
          degradations.add('INDEX_STALE');
          warnings.push(
            `FTS5 lexical search unavailable (${hitsRes.error.code}); compiled from structural candidates only`,
          );
        } else {
          const lexicalOrder = selectLexicalHydrationIds(
            hitsRes.value.map((entry) => ({ id: entry.card.id, score: entry.score })),
            LEXICAL_CANDIDATE_LIMIT,
          );

          // Vector retrieval (Etapa 1b): ACL is applied in SQL inside searchEmbeddingsForCompile,
          // before any cosine is computed. Only the query embedding is computed at request time.
          let vectorOrder: string[] = [];
          if (extras?.queryEmbedding !== undefined) {
            const vectorRes = this.storage.searchEmbeddingsForCompile({
              ...aclFilter,
              modelId: extras.queryEmbedding.modelId,
              queryVector: extras.queryEmbedding.vector,
              minCosine: EMBEDDING_MIN_COSINE,
              limit: VECTOR_CANDIDATE_LIMIT,
            });
            if (vectorRes.ok) {
              vectorOrder = vectorRes.value.map((entry) => entry.id);
            } else {
              degradations.add('INDEX_STALE');
              warnings.push(
                `Vector search unavailable (${vectorRes.error.code}); compiled with FTS5/BM25 only`,
              );
            }
          } else if (extras?.embeddingUnavailableReason !== undefined) {
            warnings.push(
              `EMBEDDINGS_UNAVAILABLE: ${extras.embeddingUnavailableReason}; compiled with FTS5/BM25 only`,
            );
          }

          const fused = reciprocalRankFusion(
            vectorOrder.length > 0 ? [lexicalOrder, vectorOrder] : [lexicalOrder],
          );
          const fusedIds = fused.map((entry) => entry.id);
          lexicalRanks = new Map(fusedIds.map((id, index) => [id, index]));

          // Hits already loaded by the structural query (same SQL ACL) need no second hydration.
          const structuralIds = new Set(activeItemsRes.value.map((item) => item.id));
          const hydrationIds = fusedIds.filter((id) => !structuralIds.has(id));
          if (hydrationIds.length > 0) {
            const hydrated = this.storage.listActiveItemsForCompile({
              ...aclFilter,
              ids: hydrationIds,
              limit: hydrationIds.length,
            });
            if (hydrated.ok) {
              lexicalItems = hydrated.value;
            } else {
              degradations.add('INDEX_STALE');
              warnings.push(
                `Lexical candidate hydration failed (${hydrated.error.code}); compiled from structural candidates only`,
              );
            }
          }
        }
      }
    }

    // Deterministic selection order (B0-B), extended for hybrid retrieval:
    // (1) authorization & validity -> (2) applicability/affinity -> (3) scope precedence
    // (org > project > personal) -> (4) authority/epistemic -> (5) lexical relevance -> (6) recency -> (7) token budget
    interface ScoredItem {
      readonly item: MemoryItem;
      readonly affinity: number;
      readonly scopeRank: number;
      readonly authorityRank: number;
      readonly epistemicRank: number;
      readonly lexicalRank: number | null;
    }

    const authorizedStructural = activeItemsRes.value.filter((item) =>
      isItemAllowedForRole(item, role),
    );
    const authorizedLexical = lexicalItems.filter((item) => isItemAllowedForRole(item, role));
    // Revision reflects the structural knowledge set only, so it stays query-independent.
    const authorizedItems = authorizedStructural;
    const candidatePool = mergeCandidatesById(authorizedStructural, authorizedLexical);

    const scoredItems: ScoredItem[] = [];
    for (const item of candidatePool) {
      const affinity = scoreMemoryItemAffinity(
        item,
        moduleResolution,
        request.repository.touches_paths,
        codeGraphHints,
      );
      const lexicalRank = lexicalRanks.get(item.id) ?? null;
      // Structural candidates need affinity > 0 (unchanged). Lexical-only hits are admitted with affinity 0.
      if (affinity > 0 || lexicalRank !== null) {
        scoredItems.push({
          item,
          affinity,
          scopeRank: scopePrecedenceRank(item.scope),
          authorityRank: AUTHORITY_PRIORITY[effectiveAuthority(item)],
          epistemicRank: EPISTEMIC_PRIORITY[item.epistemic_type],
          lexicalRank,
        });
      }
    }

    scoredItems.sort((a, b) => {
      if (a.affinity !== b.affinity) {
        return b.affinity - a.affinity;
      }
      if (a.scopeRank !== b.scopeRank) {
        return a.scopeRank - b.scopeRank;
      }
      if (a.authorityRank !== b.authorityRank) {
        return a.authorityRank - b.authorityRank;
      }
      if (a.epistemicRank !== b.epistemicRank) {
        return a.epistemicRank - b.epistemicRank;
      }
      const lexicalOrder = compareLexicalRank(a.lexicalRank, b.lexicalRank);
      if (lexicalOrder !== 0) {
        return lexicalOrder;
      }
      if (a.item.updated_at !== b.item.updated_at) {
        return b.item.updated_at.localeCompare(a.item.updated_at);
      }
      return b.item.id.localeCompare(a.item.id);
    });

    // Lexical-only hits (affinity 0) are never mandatory: they must not create fail-closed
    // MANDATORY_POLICY_MISSING states just because a query matched them.
    const isMandatoryCandidate = (entry: ScoredItem): boolean =>
      entry.affinity > 0 && isMandatoryItem(entry.item);
    const mandatoryItems = scoredItems.filter((entry) => isMandatoryCandidate(entry));
    const applicablePolicyItems = mandatoryItems.filter(
      (entry) => effectiveAuthority(entry.item) === 'policy',
    );
    const optionalItems = scoredItems.filter((entry) => !isMandatoryCandidate(entry));

    const knowledgeRevision = computeRevisionHash('know', authorizedItems);
    const policyRevision = computeRevisionHash(
      'pol',
      mandatoryItems.map((m) => m.item),
    );

    // -------------------------------------------------------------------------
    // Phase 3: Priority-Ordered Briefing Assembly within `token_budget`
    // -------------------------------------------------------------------------
    const includedFactIds: string[] = [];
    const includedSymbols: string[] = [];
    const sections: string[] = [];
    let budgetTrimmed = false;

    const currentTokens = (extraSection?: string): number => {
      const text =
        extraSection !== undefined
          ? [...sections, extraSection].join('\n\n')
          : sections.join('\n\n');
      return estimateMarkdownTokens(text);
    };

    const headerLines: string[] = [
      isChecker
        ? `# Exogenous Verification Briefing (role=checker)`
        : `# Surgical Context Briefing (role=${role})`,
    ];
    sections.push(headerLines.join('\n'));

    // Priority 1: Active WorkCheckpoint (excluded for checker)
    if (!isChecker && activeCheckpoint !== null) {
      const cpSection = formatCheckpointSection(activeCheckpoint);
      if (currentTokens(cpSection) <= tokenBudget) {
        sections.push(cpSection);
      } else {
        const compactCp = `## Active WorkCheckpoint (rev ${String(activeCheckpoint.revision)})\n- Objective: ${truncateText(activeCheckpoint.objective, 160)}\n- Next: ${truncateText(activeCheckpoint.next_action ?? 'Continue task', 120)}`;
        if (currentTokens(compactCp) <= tokenBudget) {
          sections.push(compactCp);
          budgetTrimmed = true;
        } else {
          budgetTrimmed = true;
        }
      }
    }

    // Priority 2: Mandatory Policies & Anchored Decisions
    // - Interactive discovery (MCP, memory_get available): lean <= 45 token compact cards.
    // - Autonomous execution (maker/checker, no memory_get): render full summary without
    //   destructive mid-sentence truncation whenever token_budget has headroom; fail-closed
    //   on mandatory policies that do not fit, and emit explicit BRIEFING_CARD_TRUNCATED
    //   warning if a non-policy decision must be truncated to fit remaining budget.
    if (mandatoryItems.length > 0) {
      const lines: string[] = ['## Binding Decisions & Policies'];
      for (const entry of mandatoryItems) {
        if (isInteractive) {
          const line = formatMemoryItemLine(entry.item);
          const candidateSection = [...lines, line].join('\n');
          if (currentTokens(candidateSection) <= tokenBudget) {
            lines.push(line);
            includedFactIds.push(entry.item.id);
          } else {
            budgetTrimmed = true;
            break;
          }
          continue;
        }

        const fullCard = formatAutonomousBriefingCard(entry.item);
        const fullCandidate = [...lines, fullCard.line].join('\n');
        if (currentTokens(fullCandidate) <= tokenBudget) {
          lines.push(fullCard.line);
          includedFactIds.push(entry.item.id);
          continue;
        }

        // Never silently truncate an applicable mandatory policy (`authority === 'policy'`).
        // Leaving it excluded triggers MANDATORY_POLICY_MISSING + fail-closed zeroed payload.
        if (effectiveAuthority(entry.item) === 'policy') {
          budgetTrimmed = true;
          continue;
        }

        // Non-policy binding decision: attempt bounded truncation only with explicit warning.
        const usedTokens = currentTokens([...lines, ''].join('\n'));
        const remainingTokens = tokenBudget - usedTokens;
        const remainingMaxBytes = Math.floor(remainingTokens * 3.5) - 4;
        if (remainingMaxBytes >= 64) {
          const truncatedCard = formatAutonomousBriefingCard(entry.item, {
            maxBytes: remainingMaxBytes,
          });
          if (currentTokens([...lines, truncatedCard.line].join('\n')) <= tokenBudget) {
            lines.push(truncatedCard.line);
            includedFactIds.push(entry.item.id);
            budgetTrimmed = true;
            if (truncatedCard.truncated) {
              warnings.push(
                `BRIEFING_CARD_TRUNCATED: Binding decision ${entry.item.id} was truncated to fit token_budget=${String(tokenBudget)}; increase token_budget for full summary.`,
              );
            }
            continue;
          }
        }
        budgetTrimmed = true;
        break;
      }
      if (lines.length > 1) {
        sections.push(lines.join('\n'));
      }
    }

    const missingMandatoryPolicies = applicablePolicyItems.filter(
      (entry) => !includedFactIds.includes(entry.item.id),
    );
    if (missingMandatoryPolicies.length > 0) {
      budgetTrimmed = true;
      degradations.add('TOKEN_BUDGET_EXCEEDED');
      degradations.add('MANDATORY_POLICY_MISSING');
      warnings.push(
        `Mandatory policy item(s) could not fit within token_budget=${String(tokenBudget)} (${missingMandatoryPolicies.map((m) => m.item.id).join(', ')}). Split the task or increase token_budget before retrying.`,
      );
    }

    if (isChecker) {
      const checkerNotice =
        '## Isolation Notice\nThis verification briefing contains ONLY objective, acceptance criteria, and binding decisions/policies. Maker narrative and prose are excluded (SEC-006).';
      if (currentTokens(checkerNotice) <= tokenBudget) {
        sections.push(checkerNotice);
      }
    } else if (!deadlineExceeded && !this.continuityOnly) {
      // Priority 3: Real Code Snippets from code.db (depth 0 + depth 1) + Expansion Pointers
      if (
        bfsResult !== null &&
        !bfsResult.stale &&
        (bfsResult.snippets.length > 0 || bfsResult.pointers.length > 0)
      ) {
        const codeLines: string[] = ['## Real Code Context (code.db depth-1 BFS)'];
        for (const snippet of bfsResult.snippets) {
          const block = [
            `### ${snippet.symbol_key} [${snippet.relation}, L${String(snippet.start_line)}-L${String(snippet.end_line)}]`,
            '```ts',
            snippet.code,
            '```',
          ].join('\n');
          const candidateSection = [...codeLines, block].join('\n');
          if (currentTokens(candidateSection) <= tokenBudget) {
            codeLines.push(block);
            if (!includedSymbols.includes(snippet.symbol_key)) {
              includedSymbols.push(snippet.symbol_key);
            }
          } else {
            // Downgrade overflow snippet into an expansion pointer
            const pointerLine = `- Pointer (${snippet.relation}): ${snippet.path}:${String(snippet.start_line)}-${String(snippet.end_line)} — ${snippet.symbol_key} (${truncateText(snippet.signature, 100)})`;
            if (currentTokens([...codeLines, pointerLine].join('\n')) <= tokenBudget) {
              codeLines.push(pointerLine);
              if (!includedSymbols.includes(snippet.symbol_key)) {
                includedSymbols.push(snippet.symbol_key);
              }
            }
            budgetTrimmed = true;
          }
        }

        if (bfsResult.pointers.length > 0) {
          const pointerHeader = '### Expansion Pointers (inspect on demand)';
          const pointerLines: string[] = [pointerHeader];
          for (const ptr of bfsResult.pointers) {
            const pLine = `- [${ptr.relation}] ${ptr.path}:${String(ptr.start_line)}-${String(ptr.end_line)} — ${ptr.symbol_key} (${truncateText(ptr.signature, 100)})`;
            if (currentTokens([...codeLines, ...pointerLines, pLine].join('\n')) <= tokenBudget) {
              pointerLines.push(pLine);
              if (!includedSymbols.includes(ptr.symbol_key)) {
                includedSymbols.push(ptr.symbol_key);
              }
            } else {
              budgetTrimmed = true;
              break;
            }
          }
          if (pointerLines.length > 1) {
            codeLines.push(pointerLines.join('\n'));
          }
        }

        if (codeLines.length > 1) {
          sections.push(codeLines.join('\n'));
        }
      }

      // Priority 4: Optional Anchored Facts (conventions, gotchas, observations — lean <= 45 token cards)
      if (optionalItems.length > 0) {
        const optLines: string[] = ['## Anchored Conventions & Gotchas'];
        for (const entry of optionalItems) {
          const line = formatMemoryItemLine(entry.item);
          if (currentTokens([...optLines, line].join('\n')) <= tokenBudget) {
            optLines.push(line);
            includedFactIds.push(entry.item.id);
          } else {
            budgetTrimmed = true;
            break;
          }
        }
        if (optLines.length > 1) {
          sections.push(optLines.join('\n'));
        }
      }

      // Priority 5: Relevant Prior Gate Failures
      if (recentGateFailures.length > 0) {
        const failLines: string[] = ['## Relevant Prior Gate Failures'];
        for (const failure of recentGateFailures) {
          const fp = failure.failure_fingerprint ?? 'unknown';
          const summary =
            failure.summary_redacted !== null
              ? ` — ${truncateText(failure.summary_redacted, 120)}`
              : '';
          const line = `- gate=${failure.gate_id} status=${failure.status} fingerprint=${fp}${summary}`;
          if (currentTokens([...failLines, line].join('\n')) <= tokenBudget) {
            failLines.push(line);
          } else {
            budgetTrimmed = true;
            break;
          }
        }
        if (failLines.length > 1) {
          sections.push(failLines.join('\n'));
        }
      }
    }

    if (budgetTrimmed) {
      degradations.add('TOKEN_BUDGET_EXCEEDED');
      warnings.push(`Briefing trimmed to fit token_budget=${String(tokenBudget)}`);
    }

    // Hard final safety clamp to ensure briefing never exceeds token_budget
    let rawBriefing = sections.join('\n\n');
    if (estimateMarkdownTokens(rawBriefing) > tokenBudget) {
      degradations.add('TOKEN_BUDGET_EXCEEDED');
      if (applicablePolicyItems.length > 0 && !degradations.has('MANDATORY_POLICY_MISSING')) {
        degradations.add('MANDATORY_POLICY_MISSING');
        warnings.push(
          `Mandatory policy item(s) exceeded token_budget=${String(tokenBudget)} during final budget clamp. Split the task or increase token_budget before retrying.`,
        );
      }
      const maxChars = Math.max(32, Math.floor(tokenBudget * 3.2));
      rawBriefing = `${rawBriefing.slice(0, maxChars).trimEnd()}\n…[truncated to token_budget]`;
    }

    const degradationList = [...degradations];
    const isFailClosedBlocked = degradationList.some(isBlockingAutonomousDegradation);

    // Explicit abstention (B0-B): when not fail-closed blocked, if no applicable items,
    // no mandatory policies, no active checkpoint/gate failures, and no real code context match,
    // abstain cleanly with empty briefing and explicit metadata instead of filling tokens with noise.
    const hasRealCodeContext =
      !isChecker &&
      !deadlineExceeded &&
      !this.continuityOnly &&
      bfsResult !== null &&
      !bfsResult.stale &&
      (bfsResult.snippets.length > 0 || bfsResult.pointers.length > 0);
    const shouldAbstain =
      !isFailClosedBlocked &&
      scoredItems.length === 0 &&
      applicablePolicyItems.length === 0 &&
      activeCheckpoint === null &&
      recentGateFailures.length === 0 &&
      !hasRealCodeContext;
    const abstentionReason: ContextAbstentionReason | undefined = shouldAbstain
      ? 'NO_APPLICABLE_CONTEXT'
      : undefined;
    if (shouldAbstain) {
      warnings.push(
        'Abstained (NO_APPLICABLE_CONTEXT): no applicable memories, mandatory policies, or code context matched the target task.',
      );
    }

    const zeroPayload = isFailClosedBlocked || shouldAbstain;

    // SEC-008 + Fail-closed daemon barrier + explicit abstention:
    // Any blocked or abstained response zeroes briefing, fact_ids, and symbols inside the daemon.
    const redactedBriefing = zeroPayload ? '' : redactText(rawBriefing).redacted;
    const finalFactIds = zeroPayload ? [] : includedFactIds;
    const finalSymbols = zeroPayload ? [] : includedSymbols;
    const redactedWarnings = warnings.map((w) => redactText(w).redacted);
    const briefingHash = sha256Prefixed(redactedBriefing);
    const snapshotId = `snap_${generateUlid()}`;

    // Persist redacted snapshot for bounded replay auditing (CONTRACTS_SPEC §6)
    this.storage.saveCompiledSnapshot({
      snapshot_id: snapshotId,
      work_item_id: request.work_item.work_item_id,
      repo_id: repoId,
      execution_role: role,
      briefing_hash: briefingHash,
      briefing_redacted: redactedBriefing,
      fact_ids: finalFactIds,
      symbols: finalSymbols,
      degradation_reasons: degradationList,
      created_at: nowIso,
    });

    const responseCandidate: PrepareContextResponse = {
      schema_version: 1,
      snapshot_id: snapshotId,
      briefing: redactedBriefing,
      briefing_hash: briefingHash,
      knowledge_revision: knowledgeRevision,
      policy_revision: policyRevision,
      ...(!zeroPayload && bfsResult?.indexRevision !== undefined
        ? { code_index_revision: bfsResult.indexRevision }
        : {}),
      observed_sequence: observedSequence,
      fact_ids: finalFactIds,
      symbols: finalSymbols,
      degradation_reasons: degradationList,
      warnings: redactedWarnings,
      ...(shouldAbstain
        ? { abstained: true, abstention_reason: abstentionReason }
        : { abstained: false }),
    };

    const validated = PrepareContextResponseSchema.safeParse(responseCandidate);
    if (!validated.success) {
      return err(
        new DaemonError('INTERNAL_ERROR', 'Compiled PrepareContextResponse failed validation', {
          details: { issues: validated.error.issues },
        }),
      );
    }

    return ok(validated.data);
  }
}

export interface ContextCompileHandlerContext {
  readonly storage: LocalStorage;
  readonly codeIndex?: CodeIndexDatabase | null;
  readonly leaseGuard?: LeaseGuard;
  readonly moduleMapResolver?: ModuleMapResolver;
  readonly repoPaths?: Readonly<Record<string, string>>;
  readonly continuityOnly?: boolean;
  readonly now: () => Date;
  readonly clockMs?: () => number;
}

export function handleContextCompile(
  ctx: ContextCompileHandlerContext,
  session: SessionRecord,
  params: unknown,
  extras?: ContextCompileExtras,
): Result<PrepareContextResponse, DaemonError> {
  const capCheck = assertHasCapability(session, 'context:compile');
  if (!capCheck.ok) {
    return capCheck;
  }

  if (isPlainRecord(params) && 'schema_version' in params && params['schema_version'] !== 1) {
    return err(
      new DaemonError(
        'UNSUPPORTED_SCHEMA_VERSION',
        `Unsupported PrepareContextRequest schema_version: ${String(params['schema_version'])} (expected 1)`,
      ),
    );
  }

  const parsed = PrepareContextRequestSchema.safeParse(params);
  if (!parsed.success) {
    return err(
      new DaemonError('VALIDATION_ERROR', 'Invalid PrepareContextRequest payload', {
        details: { issues: parsed.error.issues },
      }),
    );
  }

  const engine = new ContextCompileEngine({
    storage: ctx.storage,
    codeIndex: ctx.codeIndex,
    leaseGuard: ctx.leaseGuard,
    moduleMapResolver: ctx.moduleMapResolver,
    repoPaths: ctx.repoPaths,
    continuityOnly: ctx.continuityOnly,
    now: ctx.now,
    clockMs: ctx.clockMs,
  });

  return engine.compile(session, parsed.data, extras);
}

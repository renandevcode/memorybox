import { execFile } from 'node:child_process';
import {
  BOOTSTRAP_MAX_TOKENS,
  ContextBootstrapOutputSchema,
  MemoryReceiptSchema,
  computeBootstrapHash,
  err,
  formatUntrustedNotificationSummary,
  generateUlid,
  getEpistemicPriorityTier,
  getEpistemicTieBreakOrder,
  ok,
  type AgentKind,
  type ContextBootstrapInput,
  type ContextBootstrapOutput,
  type HandoffPacket,
  type HandoffSummary,
  type MemoryCard,
  type MemoryItem,
  type MemoryReceipt,
  type Result,
  type Scope,
  type StaleReason,
  type TeamNotificationCard,
  type WorkCheckpointSummary,
} from '@memorybox/core';
import { redactText } from '@memorybox/redaction';
import type {
  BootstrapActiveCard,
  InvalidatedLifecycle,
  InvalidatedMemoryRef,
  LocalStorage,
} from '@memorybox/storage-local';
import type { SessionRecord, TokenStore } from './auth/token-store.js';
import { DaemonError } from './errors.js';
import {
  DefaultConstitutionHashProvider,
  deriveRepoId,
  type ConstitutionHashProvider,
} from './repo-context.js';
import { estimateJsonTokens, truncateText } from './token-budget.js';

export interface BootstrapSectionBudgets {
  readonly alerts: number;
  readonly handoff: number;
  readonly delta_items: number;
  readonly pending_notifications: number;
}

/**
 * Default per-section token budgets summing to 1430 tokens, leaving ~70 tokens
 * for the base JSON envelope so all 4 sections fit cleanly within <= 1500 tokens.
 */
export const DEFAULT_BOOTSTRAP_SECTION_BUDGETS: BootstrapSectionBudgets = {
  alerts: 200,
  handoff: 450,
  delta_items: 630,
  pending_notifications: 150,
};

const MAX_BOOTSTRAP_CARDS_QUERY = 200;
const MAX_PRIOR_RECEIPTS_LOOKBACK = 20;

export const COMPACT_CARD_MAX_TOKENS = 45;
const COMPACT_CARD_MAX_BYTES = 154;
const COMPACT_CARD_MAX_ANCHOR_BYTES = 24;

export type CompactCardSource = Pick<MemoryItem, 'id' | 'title' | 'summary'> & {
  readonly anchor?: string | null;
  readonly related_paths?: readonly string[];
};

export interface AutonomousBriefingCardResult {
  readonly line: string;
  readonly truncated: boolean;
}

function truncateUtf8Bytes(raw: string, maxBytes: number): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (maxBytes <= 0 || normalized.length === 0) {
    return '';
  }
  if (Buffer.byteLength(normalized, 'utf8') <= maxBytes) {
    return normalized;
  }
  const ellipsis = '…';
  const ellipsisBytes = Buffer.byteLength(ellipsis, 'utf8');
  if (maxBytes <= ellipsisBytes) {
    return '';
  }
  const targetBytes = maxBytes - ellipsisBytes;
  let acc = '';
  let usedBytes = 0;
  for (const ch of normalized) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (usedBytes + chBytes > targetBytes) {
      break;
    }
    acc += ch;
    usedBytes += chBytes;
  }
  return `${acc.trimEnd()}${ellipsis}`;
}

function formatShortAnchor(item: CompactCardSource): string | null {
  const rawAnchor =
    item.anchor !== undefined && item.anchor !== null && item.anchor.trim().length > 0
      ? item.anchor.trim()
      : undefined;
  if (rawAnchor !== undefined) {
    const safe = redactText(rawAnchor).redacted.trim();
    const clamped = truncateUtf8Bytes(safe, COMPACT_CARD_MAX_ANCHOR_BYTES);
    return clamped.length > 0 ? clamped : null;
  }

  const firstPath = item.related_paths?.find((p) => p.trim().length > 0)?.trim();
  if (firstPath === undefined) {
    return null;
  }
  const normalizedPath = firstPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const segments = normalizedPath.split('/').filter((s) => s.length > 0);
  const candidate =
    segments.length >= 2
      ? `${segments[segments.length - 2]}/${segments[segments.length - 1]}`
      : (segments[0] ?? normalizedPath);
  const safe = redactText(candidate).redacted.trim();
  const clamped = truncateUtf8Bytes(safe, COMPACT_CARD_MAX_ANCHOR_BYTES);
  return clamped.length > 0 ? clamped : null;
}

/**
 * Formats a memory item into the compact LLM briefing card format (`<= 45` tokens/card):
 * `- [id] title — summary/action (short-anchor)`
 *
 * Strips verbose provenance (`author_id`, `source_ref`, `session_id`, `valid_from`, body dumps)
 * from LLM-facing text; full provenance remains in `memory_receipts` and SQLite audit tables.
 */
export function formatCompactBriefingCard(item: CompactCardSource): string {
  const safeTitle = redactText(item.title).redacted.replace(/\s+/g, ' ').trim();
  const safeSummary = redactText(item.summary).redacted.replace(/\s+/g, ' ').trim();
  const shortAnchor = formatShortAnchor(item);

  const prefix = `- [${item.id}] `;
  const separator = ' — ';
  const anchorSuffix = shortAnchor !== null ? ` (${shortAnchor})` : '';

  const fixedBytes =
    Buffer.byteLength(prefix, 'utf8') +
    Buffer.byteLength(separator, 'utf8') +
    Buffer.byteLength(anchorSuffix, 'utf8');
  const contentBudget = Math.max(24, COMPACT_CARD_MAX_BYTES - fixedBytes);
  const maxTitleBytes = Math.min(48, Math.floor(contentBudget * 0.45));
  const compactTitle = truncateUtf8Bytes(safeTitle, maxTitleBytes);
  const remainingSummaryBytes = Math.max(
    12,
    contentBudget - Buffer.byteLength(compactTitle, 'utf8'),
  );
  const compactSummary = truncateUtf8Bytes(safeSummary, remainingSummaryBytes);

  if (compactSummary.length === 0) {
    return `${prefix}${compactTitle}${anchorSuffix}`;
  }
  return `${prefix}${compactTitle}${separator}${compactSummary}${anchorSuffix}`;
}

/**
 * Formats a `Binding Decisions & Policies` card for autonomous execution briefings
 * (`role !== 'interactive'`), where the executor inside `bwrap` cannot call `memory_get`.
 *
 * Renders the full redacted `title` and `summary` without destructive mid-sentence truncation
 * whenever `maxBytes` is omitted or has headroom, while stripping verbose provenance
 * (`author_id`, `source_ref`, `session_id`, `valid_from`, `body_md`).
 *
 * When `maxBytes` is tighter than the full line, clamps deterministically and returns
 * `truncated: true` so the caller can emit an explicit warning/flag.
 */
export function formatAutonomousBriefingCard(
  item: CompactCardSource,
  options: { readonly maxBytes?: number } = {},
): AutonomousBriefingCardResult {
  const safeTitle = redactText(item.title).redacted.replace(/\s+/g, ' ').trim();
  const safeSummary = redactText(item.summary).redacted.replace(/\s+/g, ' ').trim();
  const shortAnchor = formatShortAnchor(item);

  const prefix = `- [${item.id}] `;
  const separator = ' — ';
  const anchorSuffix = shortAnchor !== null ? ` (${shortAnchor})` : '';

  const fullLine =
    safeSummary.length === 0
      ? `${prefix}${safeTitle}${anchorSuffix}`
      : `${prefix}${safeTitle}${separator}${safeSummary}${anchorSuffix}`;

  const maxBytes = options.maxBytes;
  if (maxBytes === undefined || Buffer.byteLength(fullLine, 'utf8') <= maxBytes) {
    return { line: fullLine, truncated: false };
  }

  const fixedBytes =
    Buffer.byteLength(prefix, 'utf8') +
    (safeSummary.length === 0 ? 0 : Buffer.byteLength(separator, 'utf8')) +
    Buffer.byteLength(anchorSuffix, 'utf8');
  const contentBudget = Math.max(24, maxBytes - fixedBytes);
  const titleBytes = Buffer.byteLength(safeTitle, 'utf8');
  const maxTitleBytes = Math.min(titleBytes, Math.max(32, Math.floor(contentBudget * 0.4)));
  const clampedTitle = truncateUtf8Bytes(safeTitle, maxTitleBytes);
  const remainingSummaryBytes = Math.max(
    12,
    contentBudget - Buffer.byteLength(clampedTitle, 'utf8'),
  );
  const clampedSummary = truncateUtf8Bytes(safeSummary, remainingSummaryBytes);

  const clampedLine =
    clampedSummary.length === 0
      ? `${prefix}${clampedTitle}${anchorSuffix}`
      : `${prefix}${clampedTitle}${separator}${clampedSummary}${anchorSuffix}`;

  return { line: clampedLine, truncated: clampedLine !== fullLine };
}

/**
 * Renders bootstrap delta cards into lean LLM-ready Markdown lines (`<= 45` tokens/card),
 * keeping full provenance exclusively in `MemoryReceipt` and audit storage.
 */
export function renderCompactBootstrapBriefing(output: ContextBootstrapOutput): string {
  if (output.delta_items.length === 0) {
    return '';
  }
  return output.delta_items.map((card) => formatCompactBriefingCard(card)).join('\n');
}

export interface PendingNotificationsContext {
  readonly session: SessionRecord;
  readonly repoId: string;
  readonly agent: AgentKind;
  readonly sinceReceipt: MemoryReceipt | null;
}

export interface PendingNotificationsProvider {
  listPending(
    context: PendingNotificationsContext,
  ): Promise<readonly TeamNotificationCard[]> | readonly TeamNotificationCard[];
}

/** Resolves the current Git branch of a repo path, or null when unknown (never throws). */
export type BranchResolver = (repoPath: string) => Promise<string | null>;

export const defaultBranchResolver: BranchResolver = (repoPath) =>
  new Promise((resolve) => {
    execFile(
      'git',
      ['-C', repoPath, 'rev-parse', '--abbrev-ref', 'HEAD'],
      { timeout: 500, maxBuffer: 4096 },
      (error, stdout) => {
        if (error) return resolve(null);
        const branch = stdout.trim();
        resolve(branch.length > 0 && branch !== 'HEAD' ? branch : null);
      },
    );
  });

export interface ContextCompilerOptions {
  readonly storage: LocalStorage;
  readonly branchResolver?: BranchResolver;
  readonly tokenStore?: TokenStore;
  readonly constitutionHashProvider?: ConstitutionHashProvider;
  readonly pendingNotificationsProvider?: PendingNotificationsProvider;
  readonly maxTokens?: number;
  readonly sectionBudgets?: Partial<BootstrapSectionBudgets>;
  readonly now?: () => Date;
}

export interface CorporateLeaseBlockInfo {
  readonly reason: StaleReason;
  readonly message: string;
  readonly allowedScopesOverride: readonly Scope[];
}

function clampBudget(value: number | undefined, fallback: number, maxTokens: number): number {
  const raw = value ?? fallback;
  if (!Number.isFinite(raw) || raw < 0) {
    return 0;
  }
  return Math.min(Math.floor(raw), maxTokens);
}

function toCompactHandoffSummary(
  packet: HandoffPacket,
  limits: {
    summaryChars: number;
    maxNextSteps: number;
    maxOpenQuestions: number;
    maxBlockers: number;
    maxModifiedFiles: number;
    maxFailingChecks: number;
    maxDiffStatChars: number;
    itemChars: number;
  },
): HandoffSummary {
  const trimmedDiffStat = packet.diff_stat.trim();
  const compactDiffStat =
    limits.maxDiffStatChars > 0 && trimmedDiffStat.length > 0
      ? truncateText(trimmedDiffStat, limits.maxDiffStatChars)
      : undefined;

  return {
    id: packet.id,
    agent_from: packet.agent_from,
    branch: truncateText(packet.branch, 80),
    head_sha: packet.head_sha,
    ...(compactDiffStat !== undefined ? { diff_stat: compactDiffStat } : {}),
    summary: truncateText(packet.summary, limits.summaryChars) || 'Handoff recorded',
    next_steps: packet.next_steps
      .slice(0, limits.maxNextSteps)
      .map((s) => truncateText(s, limits.itemChars))
      .filter((s) => s.length > 0),
    open_questions: packet.open_questions
      .slice(0, limits.maxOpenQuestions)
      .map((s) => truncateText(s, limits.itemChars))
      .filter((s) => s.length > 0),
    blockers: packet.blockers
      .slice(0, limits.maxBlockers)
      .map((s) => truncateText(s, limits.itemChars))
      .filter((s) => s.length > 0),
    modified_files: packet.modified_files
      .slice(0, limits.maxModifiedFiles)
      .map((s) => truncateText(s, 100))
      .filter((s) => s.length > 0),
    failing_checks: packet.failing_checks
      .slice(0, limits.maxFailingChecks)
      .map((s) => truncateText(s, limits.itemChars))
      .filter((s) => s.length > 0),
    created_at: packet.created_at,
  };
}

function fitHandoffWithinBudget(
  draft: ContextBootstrapOutput,
  packet: HandoffPacket,
  sectionBudget: number,
  maxTokens: number,
): HandoffSummary | undefined {
  const startTokens = estimateJsonTokens(draft);
  const available = Math.min(sectionBudget, Math.max(0, maxTokens - startTokens));
  if (available <= 0) {
    return undefined;
  }

  const tiers = [
    {
      summaryChars: 420,
      maxNextSteps: 6,
      maxOpenQuestions: 4,
      maxBlockers: 4,
      maxModifiedFiles: 10,
      maxFailingChecks: 4,
      maxDiffStatChars: 240,
      itemChars: 120,
    },
    {
      summaryChars: 240,
      maxNextSteps: 4,
      maxOpenQuestions: 2,
      maxBlockers: 2,
      maxModifiedFiles: 6,
      maxFailingChecks: 3,
      maxDiffStatChars: 120,
      itemChars: 80,
    },
    {
      summaryChars: 140,
      maxNextSteps: 2,
      maxOpenQuestions: 1,
      maxBlockers: 1,
      maxModifiedFiles: 3,
      maxFailingChecks: 2,
      maxDiffStatChars: 0,
      itemChars: 60,
    },
    {
      summaryChars: 80,
      maxNextSteps: 1,
      maxOpenQuestions: 0,
      maxBlockers: 0,
      maxModifiedFiles: 0,
      maxFailingChecks: 1,
      maxDiffStatChars: 0,
      itemChars: 50,
    },
    {
      summaryChars: 60,
      maxNextSteps: 0,
      maxOpenQuestions: 0,
      maxBlockers: 0,
      maxModifiedFiles: 0,
      maxFailingChecks: 0,
      maxDiffStatChars: 0,
      itemChars: 40,
    },
  ];

  for (const tier of tiers) {
    const candidate = toCompactHandoffSummary(packet, tier);
    const totalWithHandoff = estimateJsonTokens({ ...draft, handoff: candidate });
    const sectionDelta = totalWithHandoff - startTokens;
    if (totalWithHandoff <= maxTokens && sectionDelta <= sectionBudget) {
      return candidate;
    }
  }

  return undefined;
}

function toCompactWorkCheckpointSummary(
  cp: WorkCheckpointSummary,
  limits: {
    titleChars: number;
    objectiveChars: number;
    nextActionChars: number;
    maxVerified: number;
    maxChanges: number;
    maxPending: number;
    maxDecisions: number;
    itemChars: number;
  },
): WorkCheckpointSummary {
  return {
    work_item_id: cp.work_item_id,
    title: truncateText(cp.title, limits.titleChars) || cp.title.slice(0, 40),
    epoch: cp.epoch,
    lease_owner: cp.lease_owner,
    checkpoint_id: cp.checkpoint_id,
    revision: cp.revision,
    source: cp.source,
    provider: cp.provider,
    base_commit: cp.base_commit,
    objective: truncateText(cp.objective, limits.objectiveChars) || 'Active work item',
    verified: cp.verified
      .slice(-limits.maxVerified)
      .map((s) => truncateText(s, limits.itemChars))
      .filter((s) => s.length > 0),
    changes: cp.changes
      .slice(0, limits.maxChanges)
      .map((s) => truncateText(s, limits.itemChars))
      .filter((s) => s.length > 0),
    pending: cp.pending
      .slice(0, limits.maxPending)
      .map((s) => truncateText(s, limits.itemChars))
      .filter((s) => s.length > 0),
    decisions: limits.maxDecisions > 0 ? cp.decisions.slice(-limits.maxDecisions) : [],
    next_action:
      cp.next_action !== null && limits.nextActionChars > 0
        ? truncateText(cp.next_action, limits.nextActionChars)
        : null,
    conflict_flag: cp.conflict_flag,
    created_at: cp.created_at,
  };
}

function fitWorkCheckpointWithinBudget(
  draft: ContextBootstrapOutput,
  cp: WorkCheckpointSummary,
  sectionBudget: number,
  maxTokens: number,
): WorkCheckpointSummary | undefined {
  const startTokens = estimateJsonTokens(draft);
  const available = Math.min(sectionBudget, Math.max(0, maxTokens - startTokens));
  if (available <= 0) {
    return undefined;
  }

  const tiers = [
    {
      titleChars: 140,
      objectiveChars: 360,
      nextActionChars: 200,
      maxVerified: 6,
      maxChanges: 8,
      maxPending: 6,
      maxDecisions: 4,
      itemChars: 120,
    },
    {
      titleChars: 100,
      objectiveChars: 220,
      nextActionChars: 140,
      maxVerified: 4,
      maxChanges: 5,
      maxPending: 4,
      maxDecisions: 3,
      itemChars: 80,
    },
    {
      titleChars: 80,
      objectiveChars: 140,
      nextActionChars: 100,
      maxVerified: 2,
      maxChanges: 3,
      maxPending: 2,
      maxDecisions: 2,
      itemChars: 60,
    },
    {
      titleChars: 60,
      objectiveChars: 90,
      nextActionChars: 80,
      maxVerified: 1,
      maxChanges: 0,
      maxPending: 1,
      maxDecisions: 1,
      itemChars: 50,
    },
    {
      titleChars: 50,
      objectiveChars: 70,
      nextActionChars: 0,
      maxVerified: 0,
      maxChanges: 0,
      maxPending: 0,
      maxDecisions: 0,
      itemChars: 40,
    },
  ];

  for (const tier of tiers) {
    const candidate = toCompactWorkCheckpointSummary(cp, tier);
    const totalWithCp = estimateJsonTokens({ ...draft, work_checkpoint: candidate });
    const sectionDelta = totalWithCp - startTokens;
    if (totalWithCp <= maxTokens && sectionDelta <= sectionBudget) {
      return candidate;
    }
  }

  return undefined;
}

function getInvalidatedSeverityRank(lifecycle: InvalidatedLifecycle): number {
  switch (lifecycle) {
    case 'contested':
      return 1;
    case 'superseded':
      return 2;
    case 'expired':
      return 3;
    case 'rejected':
      return 4;
  }
}

function compareDesc(a: string, b: string): number {
  if (a > b) return -1;
  if (a < b) return 1;
  return 0;
}

function formatInvalidatedAlert(ref: InvalidatedMemoryRef): string {
  switch (ref.lifecycle) {
    case 'contested':
      return `[CONTESTED] ${ref.id}: ${truncateText(ref.title, 72)} (human resolution required)`;
    case 'superseded':
      return ref.replaced_by_id !== null
        ? `[SUPERSEDED] ${ref.id}: ${truncateText(ref.title, 64)} (replaced by ${ref.replaced_by_id})`
        : `[SUPERSEDED] ${ref.id}: ${truncateText(ref.title, 72)} (no longer active)`;
    case 'expired':
      return `[EXPIRED] ${ref.id}: ${truncateText(ref.title, 72)} (no longer active)`;
    case 'rejected':
      return `[REJECTED] ${ref.id}: ${truncateText(ref.title, 72)} (no longer active)`;
  }
}

function formatContestedCardAlert(card: MemoryCard): string {
  return `[CONTESTED] ${card.id}: ${truncateText(card.title, 72)} (human resolution required)`;
}

function isPacketNewerThanReceipt(packet: HandoffPacket, receipt: MemoryReceipt): boolean {
  if (receipt.handoff_id === packet.id) {
    return false;
  }
  if (packet.created_at > receipt.created_at) {
    return true;
  }
  if (packet.created_at === receipt.created_at && packet.id > receipt.id) {
    return true;
  }
  return false;
}

function deduplicateAndSortBootstrapCards(entries: readonly BootstrapActiveCard[]): MemoryCard[] {
  const byId = new Map<string, BootstrapActiveCard>();
  for (const entry of entries) {
    const existing = byId.get(entry.card.id);
    if (existing === undefined || entry.updated_at > existing.updated_at) {
      byId.set(entry.card.id, entry);
    }
  }

  return [...byId.values()]
    .sort((a, b) => {
      const tierDiff =
        getEpistemicPriorityTier(a.card.epistemic_type) -
        getEpistemicPriorityTier(b.card.epistemic_type);
      if (tierDiff !== 0) {
        return tierDiff;
      }

      const recencyDiff = compareDesc(a.updated_at, b.updated_at);
      if (recencyDiff !== 0) {
        return recencyDiff;
      }

      const tieBreakDiff =
        getEpistemicTieBreakOrder(a.card.epistemic_type) -
        getEpistemicTieBreakOrder(b.card.epistemic_type);
      if (tieBreakDiff !== 0) {
        return tieBreakDiff;
      }

      return compareDesc(a.card.id, b.card.id);
    })
    .map((entry) => entry.card);
}

function deduplicateAndSortNotifications(
  notifications: readonly TeamNotificationCard[],
): TeamNotificationCard[] {
  const byId = new Map<string, TeamNotificationCard>();
  for (const notification of notifications) {
    if (!byId.has(notification.id)) {
      byId.set(notification.id, notification);
    }
  }

  return [...byId.values()].sort((a, b) => {
    if (a.urgent !== b.urgent) {
      return a.urgent ? -1 : 1;
    }
    const recencyDiff = compareDesc(a.created_at, b.created_at);
    if (recencyDiff !== 0) {
      return recencyDiff;
    }
    return compareDesc(a.id, b.id);
  });
}

export class ContextCompiler {
  private readonly storage: LocalStorage;
  private readonly branchResolver: BranchResolver;
  private readonly tokenStore?: TokenStore;
  private readonly constitutionHashProvider: ConstitutionHashProvider;
  private readonly pendingNotificationsProvider?: PendingNotificationsProvider;
  private readonly maxTokens: number;
  private readonly sectionBudgets: BootstrapSectionBudgets;
  private readonly now: () => Date;

  public constructor(options: ContextCompilerOptions) {
    this.storage = options.storage;
    this.branchResolver = options.branchResolver ?? defaultBranchResolver;
    this.tokenStore = options.tokenStore;
    this.constitutionHashProvider =
      options.constitutionHashProvider ?? new DefaultConstitutionHashProvider();
    this.pendingNotificationsProvider = options.pendingNotificationsProvider;
    this.now = options.now ?? (() => new Date());
    this.maxTokens = Math.min(options.maxTokens ?? BOOTSTRAP_MAX_TOKENS, BOOTSTRAP_MAX_TOKENS);
    this.sectionBudgets = {
      alerts: clampBudget(
        options.sectionBudgets?.alerts,
        DEFAULT_BOOTSTRAP_SECTION_BUDGETS.alerts,
        this.maxTokens,
      ),
      handoff: clampBudget(
        options.sectionBudgets?.handoff,
        DEFAULT_BOOTSTRAP_SECTION_BUDGETS.handoff,
        this.maxTokens,
      ),
      delta_items: clampBudget(
        options.sectionBudgets?.delta_items,
        DEFAULT_BOOTSTRAP_SECTION_BUDGETS.delta_items,
        this.maxTokens,
      ),
      pending_notifications: clampBudget(
        options.sectionBudgets?.pending_notifications,
        DEFAULT_BOOTSTRAP_SECTION_BUDGETS.pending_notifications,
        this.maxTokens,
      ),
    };
  }

  public async compile(
    session: SessionRecord,
    agent: AgentKind,
    input: ContextBootstrapInput,
    resolvedHandoff?: HandoffPacket | null,
    corporateLeaseBlocked?: CorporateLeaseBlockInfo,
  ): Promise<Result<ContextBootstrapOutput, DaemonError>> {
    const asOf = this.now().toISOString();
    const repoId = deriveRepoId(input.repo_path);
    const receiptId = generateUlid();
    const effectiveScopes = corporateLeaseBlocked?.allowedScopesOverride ?? session.allowed_scopes;

    const constitutionHash = await this.constitutionHashProvider.computeHash(input.repo_path);

    const deltaBaselineResult = await this.resolveDeltaBaseline(
      session,
      repoId,
      input.since_receipt_id,
    );
    if (!deltaBaselineResult.ok) {
      return deltaBaselineResult;
    }
    const deltaBaseline = deltaBaselineResult.value;

    // Collect Section 1 alert candidates: lease block alert + delta lifecycle impact alerts + active repo contested alerts
    const impactAlertsResult = this.collectInvalidationAlerts(
      session,
      repoId,
      deltaBaseline,
      asOf,
      effectiveScopes,
    );
    if (!impactAlertsResult.ok) {
      return impactAlertsResult;
    }

    const contestedResult = this.storage.listContested({
      scopes: effectiveScopes,
      tenantId: session.tenant_id,
      projectId: repoId,
    });
    if (!contestedResult.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', contestedResult.error.message, {
          cause: contestedResult.error,
        }),
      );
    }

    const deduplicatedAlerts: string[] = [];
    if (corporateLeaseBlocked !== undefined) {
      deduplicatedAlerts.push(
        `[LEASE] Corporate cache blocked (${corporateLeaseBlocked.reason}); run "mb sync". Personal vault remains active.`,
      );
    }
    const seenAlertItemIds = new Set<string>();
    for (const impact of impactAlertsResult.value) {
      if (!seenAlertItemIds.has(impact.id)) {
        seenAlertItemIds.add(impact.id);
        deduplicatedAlerts.push(formatInvalidatedAlert(impact));
      }
    }
    for (const contestedCard of contestedResult.value) {
      if (!seenAlertItemIds.has(contestedCard.id)) {
        seenAlertItemIds.add(contestedCard.id);
        deduplicatedAlerts.push(formatContestedCardAlert(contestedCard));
      }
    }

    // Resolve HandoffPacket for Section 2
    let latestHandoffPacket: HandoffPacket | null;
    if (resolvedHandoff !== undefined) {
      latestHandoffPacket = resolvedHandoff;
    } else {
      // Handoff por (repo_id, branch): prefere a branch atual; fallback para o último do repo.
      const currentBranch = await this.branchResolver(input.repo_path);
      let latestHandoffResult =
        currentBranch !== null
          ? this.storage.getLatestHandoffPacketForBranch(repoId, currentBranch)
          : this.storage.getLatestHandoffPacket(repoId);
      if (latestHandoffResult.ok && latestHandoffResult.value === null && currentBranch !== null) {
        latestHandoffResult = this.storage.getLatestHandoffPacket(repoId);
      }
      if (!latestHandoffResult.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', latestHandoffResult.error.message, {
            cause: latestHandoffResult.error,
          }),
        );
      }
      latestHandoffPacket = latestHandoffResult.value;
    }

    const shouldIncludeHandoff =
      latestHandoffPacket !== null &&
      (deltaBaseline === null ||
        deltaBaseline.agent !== agent ||
        isPacketNewerThanReceipt(latestHandoffPacket, deltaBaseline));

    // Resolve latest v2 WorkCheckpoint for zero-terminal continuity (indexed SQLite lookup)
    const latestWorkCheckpointResult = this.storage.getLatestWorkCheckpointByRepo(repoId);
    if (!latestWorkCheckpointResult.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', latestWorkCheckpointResult.error.message, {
          cause: latestWorkCheckpointResult.error,
        }),
      );
    }
    const latestWorkCheckpoint = latestWorkCheckpointResult.value;
    const shouldIncludeWorkCheckpoint =
      latestWorkCheckpoint !== null &&
      (deltaBaseline === null ||
        deltaBaseline.agent !== agent ||
        latestWorkCheckpoint.created_at > deltaBaseline.created_at);

    // Fetch & prioritize active delta items for Section 3 (SQL ACL + temporal delta)
    const activeCardsResult = this.storage.listActiveCardsForBootstrap({
      scopes: effectiveScopes,
      tenantId: session.tenant_id,
      projectId: repoId,
      includeGlobalPersonal: true,
      updatedAfter: deltaBaseline?.created_at,
      updatedAfterId: deltaBaseline?.id,
      limit: MAX_BOOTSTRAP_CARDS_QUERY,
      asOf,
    });
    if (!activeCardsResult.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', activeCardsResult.error.message, {
          cause: activeCardsResult.error,
        }),
      );
    }
    const prioritizedCards = deduplicateAndSortBootstrapCards(activeCardsResult.value);

    // Fetch pending notifications for Section 4 (if provider is registered and corporate access is not blocked)
    let prioritizedNotifications: TeamNotificationCard[] = [];
    if (this.pendingNotificationsProvider !== undefined && corporateLeaseBlocked === undefined) {
      const rawNotifications = await this.pendingNotificationsProvider.listPending({
        session,
        repoId,
        agent,
        sinceReceipt: deltaBaseline,
      });
      prioritizedNotifications = deduplicateAndSortNotifications(rawNotifications);
    }

    const draft: ContextBootstrapOutput = {
      as_of: asOf,
      receipt_id: receiptId,
      constitution_hash: constitutionHash,
      stale: corporateLeaseBlocked !== undefined,
      ...(corporateLeaseBlocked !== undefined
        ? {
            stale_reason: corporateLeaseBlocked.reason,
            stale_message: corporateLeaseBlocked.message,
          }
        : {}),
      delta_items: [],
      contested_alerts: [],
      pending_notifications: [],
      token_estimate: this.maxTokens,
    };

    // Section 1 (Priority 1): Contested & previously-injected lifecycle impact alerts
    const alertsStartTokens = estimateJsonTokens(draft);
    for (const alertLine of deduplicatedAlerts) {
      const nextAlerts = [...draft.contested_alerts, alertLine];
      const nextTokens = estimateJsonTokens({ ...draft, contested_alerts: nextAlerts });
      if (
        nextTokens <= this.maxTokens &&
        nextTokens - alertsStartTokens <= this.sectionBudgets.alerts
      ) {
        draft.contested_alerts = nextAlerts;
      } else {
        break;
      }
    }

    // Section 2 (Priority 2): Compact HandoffSummary & active WorkCheckpoint
    if (shouldIncludeHandoff && latestHandoffPacket !== null) {
      const compactHandoff = fitHandoffWithinBudget(
        draft,
        latestHandoffPacket,
        this.sectionBudgets.handoff,
        this.maxTokens,
      );
      if (compactHandoff !== undefined) {
        draft.handoff = compactHandoff;
      }
    }

    if (shouldIncludeWorkCheckpoint && latestWorkCheckpoint !== null) {
      const checkpointBudget = Math.min(this.maxTokens, Math.max(this.sectionBudgets.handoff, 420));
      const compactCheckpoint = fitWorkCheckpointWithinBudget(
        draft,
        latestWorkCheckpoint,
        checkpointBudget,
        this.maxTokens,
      );
      if (compactCheckpoint !== undefined) {
        draft.work_checkpoint = compactCheckpoint;
      }
    }

    // Section 3 (Priority 3): Epistemic-prioritized active delta MemoryCards
    const deltaStartTokens = estimateJsonTokens(draft);
    for (const card of prioritizedCards) {
      const nextCards: MemoryCard[] = [...draft.delta_items, card];
      const nextTokens = estimateJsonTokens({ ...draft, delta_items: nextCards });
      if (
        nextTokens <= this.maxTokens &&
        nextTokens - deltaStartTokens <= this.sectionBudgets.delta_items
      ) {
        draft.delta_items = nextCards;
      } else {
        break;
      }
    }

    // Section 4 (Priority 4): Pending team notifications (hard <= 150 tokens section ceiling)
    const notificationsStartTokens = estimateJsonTokens(draft);
    for (const notification of prioritizedNotifications) {
      const candidates: TeamNotificationCard[] = [
        notification,
        ...[160, 100, 64]
          .filter((limit) => notification.summary.length > limit)
          .map((limit) => ({
            ...notification,
            summary: formatUntrustedNotificationSummary(notification.summary, limit),
          })),
      ];

      let fitted: TeamNotificationCard | null = null;
      for (const candidate of candidates) {
        const nextNotifications: TeamNotificationCard[] = [
          ...draft.pending_notifications,
          candidate,
        ];
        const nextTokens = estimateJsonTokens({
          ...draft,
          pending_notifications: nextNotifications,
        });
        if (
          nextTokens <= this.maxTokens &&
          nextTokens - notificationsStartTokens <= this.sectionBudgets.pending_notifications
        ) {
          fitted = candidate;
          break;
        }
      }

      if (fitted !== null) {
        draft.pending_notifications = [...draft.pending_notifications, fitted];
      } else {
        break;
      }
    }

    // Final hard-budget safety pass in strict reverse priority order (4 -> 3 -> 2 -> 1)
    while (draft.pending_notifications.length > 0 && estimateJsonTokens(draft) > this.maxTokens) {
      draft.pending_notifications = draft.pending_notifications.slice(0, -1);
    }
    while (draft.delta_items.length > 0 && estimateJsonTokens(draft) > this.maxTokens) {
      draft.delta_items = draft.delta_items.slice(0, -1);
    }
    if (draft.handoff !== undefined && estimateJsonTokens(draft) > this.maxTokens) {
      delete draft.handoff;
    }
    if (draft.work_checkpoint !== undefined && estimateJsonTokens(draft) > this.maxTokens) {
      delete draft.work_checkpoint;
    }
    while (draft.contested_alerts.length > 0 && estimateJsonTokens(draft) > this.maxTokens) {
      draft.contested_alerts = draft.contested_alerts.slice(0, -1);
    }

    const measuredTokens = Math.min(estimateJsonTokens(draft), this.maxTokens);
    const finalOutput: ContextBootstrapOutput = {
      ...draft,
      token_estimate: measuredTokens,
    };

    const actualTokens = estimateJsonTokens(finalOutput);
    if (actualTokens > this.maxTokens) {
      return err(
        new DaemonError(
          'INTERNAL_ERROR',
          `Compiled bootstrap output exceeded hard token limit (${actualTokens} > ${this.maxTokens})`,
        ),
      );
    }
    finalOutput.token_estimate = actualTokens;

    const validatedOutput = ContextBootstrapOutputSchema.safeParse(finalOutput);
    if (!validatedOutput.success) {
      return err(
        new DaemonError('INTERNAL_ERROR', 'Compiled bootstrap output failed schema validation', {
          details: { issues: validatedOutput.error.issues },
        }),
      );
    }

    // Deterministic hash over semantic context (excludes ephemeral as_of/receipt_id/token_estimate)
    const bootstrapHash = computeBootstrapHash({
      constitution_hash: validatedOutput.data.constitution_hash,
      stale: validatedOutput.data.stale,
      stale_reason: validatedOutput.data.stale_reason,
      handoff: validatedOutput.data.handoff,
      ...(validatedOutput.data.work_checkpoint !== undefined
        ? { work_checkpoint: validatedOutput.data.work_checkpoint }
        : {}),
      delta_items: validatedOutput.data.delta_items,
      contested_alerts: validatedOutput.data.contested_alerts,
      pending_notifications: validatedOutput.data.pending_notifications,
    });

    const receiptCandidate: MemoryReceipt = {
      id: receiptId,
      session_id: session.token_id,
      agent,
      repo_id: repoId,
      handoff_id: validatedOutput.data.handoff?.id ?? null,
      injected_item_ids: validatedOutput.data.delta_items.map((card) => card.id),
      token_count: validatedOutput.data.token_estimate,
      bootstrap_hash: bootstrapHash,
      created_at: asOf,
    };

    const validatedReceipt = MemoryReceiptSchema.safeParse(receiptCandidate);
    if (!validatedReceipt.success) {
      return err(
        new DaemonError('INTERNAL_ERROR', 'Generated MemoryReceipt failed schema validation', {
          details: { issues: validatedReceipt.error.issues },
        }),
      );
    }

    const savedReceipt = this.storage.saveMemoryReceipt(validatedReceipt.data);
    if (!savedReceipt.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', savedReceipt.error.message, {
          cause: savedReceipt.error,
        }),
      );
    }

    return ok(validatedOutput.data);
  }

  /**
   * Validates that `since_receipt_id` exists, belongs to the same repository, and is compatible
   * with the authenticated session's identity, tenant, and scope coverage.
   * Any mismatch falls back cleanly to a full bootstrap without leaking receipt existence.
   */
  private async resolveDeltaBaseline(
    session: SessionRecord,
    repoId: string,
    sinceReceiptId: string | undefined,
  ): Promise<Result<MemoryReceipt | null, DaemonError>> {
    if (sinceReceiptId === undefined) {
      return ok(null);
    }

    const prevReceiptResult = this.storage.getMemoryReceiptById(sinceReceiptId);
    if (!prevReceiptResult.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', prevReceiptResult.error.message, {
          cause: prevReceiptResult.error,
        }),
      );
    }

    const prevReceipt = prevReceiptResult.value;
    if (prevReceipt === null || prevReceipt.repo_id !== repoId) {
      return ok(null);
    }

    if (this.tokenStore !== undefined && prevReceipt.session_id !== session.token_id) {
      const recordsResult = await this.tokenStore.listRecords();
      if (!recordsResult.ok) {
        return recordsResult;
      }

      const prevSession = recordsResult.value.find(
        (record) => record.token_id === prevReceipt.session_id,
      );
      if (prevSession === undefined) {
        return ok(null);
      }

      if (prevSession.user_id !== session.user_id || prevSession.tenant_id !== session.tenant_id) {
        return ok(null);
      }

      // If the current session has scopes that were NOT visible when prevReceipt was compiled,
      // fall back to full bootstrap so older items in newly visible scopes are not skipped.
      const prevScopes = new Set(prevSession.allowed_scopes);
      if (!session.allowed_scopes.every((scope) => prevScopes.has(scope))) {
        return ok(null);
      }

      if (
        prevSession.allowed_project_ids !== null &&
        !prevSession.allowed_project_ids.includes(repoId)
      ) {
        return ok(null);
      }
    }

    return ok(prevReceipt);
  }

  /**
   * Detects items previously injected in `deltaBaseline` — as well as in recent prior receipts
   * of the same `(repo_id, agent, session_id)` so intermediate empty deltas never blind
   * supersession detection — that have transitioned to `superseded`, `expired`, `rejected`, or
   * `contested` while strictly enforcing SQL scope/tenant ACL filtering.
   */
  private collectInvalidationAlerts(
    session: SessionRecord,
    repoId: string,
    deltaBaseline: MemoryReceipt | null,
    asOf: string,
    effectiveScopes: readonly Scope[],
  ): Result<InvalidatedMemoryRef[], DaemonError> {
    if (deltaBaseline === null) {
      return ok([]);
    }

    const directIdSet = new Set<string>(deltaBaseline.injected_item_ids);
    const directIds = [...directIdSet];

    const priorReceiptsResult = this.storage.listRecentMemoryReceipts({
      repoId,
      agent: deltaBaseline.agent,
      sessionId: deltaBaseline.session_id,
      upToCreatedAt: deltaBaseline.created_at,
      upToId: deltaBaseline.id,
      excludeReceiptId: deltaBaseline.id,
      limit: MAX_PRIOR_RECEIPTS_LOOKBACK,
    });
    if (!priorReceiptsResult.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', priorReceiptsResult.error.message, {
          cause: priorReceiptsResult.error,
        }),
      );
    }

    const ancestorIdSet = new Set<string>();
    for (const priorReceipt of priorReceiptsResult.value) {
      for (const itemId of priorReceipt.injected_item_ids) {
        if (!directIdSet.has(itemId)) {
          ancestorIdSet.add(itemId);
        }
      }
    }
    const ancestorIds = [...ancestorIdSet];

    const combined = new Map<string, InvalidatedMemoryRef>();

    if (directIds.length > 0) {
      const directResult = this.storage.listInvalidatedItemsByIds({
        ids: directIds,
        scopes: effectiveScopes,
        tenantId: session.tenant_id,
        projectId: repoId,
        includeGlobalPersonal: true,
        asOf,
      });
      if (!directResult.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', directResult.error.message, {
            cause: directResult.error,
          }),
        );
      }
      for (const ref of directResult.value) {
        combined.set(ref.id, ref);
      }
    }

    if (ancestorIds.length > 0) {
      const ancestorResult = this.storage.listInvalidatedItemsByIds({
        ids: ancestorIds,
        scopes: effectiveScopes,
        tenantId: session.tenant_id,
        projectId: repoId,
        includeGlobalPersonal: true,
        updatedAfter: deltaBaseline.created_at,
        updatedAfterId: deltaBaseline.id,
        alwaysIncludeContested: true,
        asOf,
      });
      if (!ancestorResult.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', ancestorResult.error.message, {
            cause: ancestorResult.error,
          }),
        );
      }
      for (const ref of ancestorResult.value) {
        if (!combined.has(ref.id)) {
          combined.set(ref.id, ref);
        }
      }
    }

    const sorted = [...combined.values()].sort((a, b) => {
      const severityDiff =
        getInvalidatedSeverityRank(a.lifecycle) - getInvalidatedSeverityRank(b.lifecycle);
      if (severityDiff !== 0) {
        return severityDiff;
      }
      const recencyDiff = compareDesc(a.updated_at, b.updated_at);
      if (recencyDiff !== 0) {
        return recencyDiff;
      }
      return compareDesc(a.id, b.id);
    });

    return ok(sorted);
  }
}

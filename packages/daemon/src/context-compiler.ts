import {
  BOOTSTRAP_MAX_TOKENS,
  ContextBootstrapOutputSchema,
  MemoryReceiptSchema,
  computeSha256,
  err,
  generateUlid,
  ok,
  type AgentKind,
  type ContextBootstrapInput,
  type ContextBootstrapOutput,
  type HandoffPacket,
  type HandoffSummary,
  type MemoryCard,
  type MemoryReceipt,
  type Result,
} from '@memorybox/core';
import type { LocalStorage } from '@memorybox/storage-local';
import type { SessionRecord } from './auth/token-store.js';
import { DaemonError } from './errors.js';
import {
  DefaultConstitutionHashProvider,
  deriveRepoId,
  type ConstitutionHashProvider,
} from './repo-context.js';
import { estimateJsonTokens, truncateText } from './token-budget.js';

const MAX_CONTESTED_ALERTS_BUDGET = 180;
const MAX_HANDOFF_BUDGET = 500;
const MAX_RECENT_CARDS_QUERY = 50;

export interface ContextCompilerOptions {
  readonly storage: LocalStorage;
  readonly constitutionHashProvider?: ConstitutionHashProvider;
  readonly maxTokens?: number;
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
  packet: HandoffPacket,
  maxTokens: number,
): HandoffSummary | undefined {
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
    if (estimateJsonTokens(candidate) <= maxTokens) {
      return candidate;
    }
  }

  return undefined;
}

export class ContextCompiler {
  private readonly storage: LocalStorage;
  private readonly constitutionHashProvider: ConstitutionHashProvider;
  private readonly maxTokens: number;

  public constructor(options: ContextCompilerOptions) {
    this.storage = options.storage;
    this.constitutionHashProvider =
      options.constitutionHashProvider ?? new DefaultConstitutionHashProvider();
    this.maxTokens = Math.min(options.maxTokens ?? BOOTSTRAP_MAX_TOKENS, BOOTSTRAP_MAX_TOKENS);
  }

  public async compile(
    session: SessionRecord,
    agent: AgentKind,
    input: ContextBootstrapInput,
    resolvedHandoff?: HandoffPacket | null,
  ): Promise<Result<ContextBootstrapOutput, DaemonError>> {
    const asOf = new Date().toISOString();
    const repoId = deriveRepoId(input.repo_path);
    const receiptId = generateUlid();

    const constitutionHash = await this.constitutionHashProvider.computeHash(input.repo_path);

    let updatedAfter: string | undefined;
    if (input.since_receipt_id !== undefined) {
      const prevReceiptResult = this.storage.getMemoryReceiptById(input.since_receipt_id);
      if (!prevReceiptResult.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', prevReceiptResult.error.message, {
            cause: prevReceiptResult.error,
          }),
        );
      }
      if (prevReceiptResult.value !== null && prevReceiptResult.value.repo_id === repoId) {
        updatedAfter = prevReceiptResult.value.created_at;
      }
    }

    const contestedResult = this.storage.listContested({
      scopes: session.allowed_scopes,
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

    let latestHandoffPacket: HandoffPacket | null;
    if (resolvedHandoff !== undefined) {
      latestHandoffPacket = resolvedHandoff;
    } else {
      const latestHandoffResult = this.storage.getLatestHandoffPacket(repoId);
      if (!latestHandoffResult.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', latestHandoffResult.error.message, {
            cause: latestHandoffResult.error,
          }),
        );
      }
      latestHandoffPacket = latestHandoffResult.value;
    }

    const recentCardsResult = this.storage.listRecentActiveCards({
      scopes: session.allowed_scopes,
      tenantId: session.tenant_id,
      projectId: repoId,
      includeGlobalPersonal: true,
      updatedAfter,
      limit: MAX_RECENT_CARDS_QUERY,
    });
    if (!recentCardsResult.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', recentCardsResult.error.message, {
          cause: recentCardsResult.error,
        }),
      );
    }

    const draft: ContextBootstrapOutput = {
      as_of: asOf,
      receipt_id: receiptId,
      constitution_hash: constitutionHash,
      stale: false,
      delta_items: [],
      contested_alerts: [],
      pending_notifications: [],
      token_estimate: this.maxTokens,
    };

    // Section 1: 1-line contested alerts (Architecture §2.3)
    const contestedStartTokens = estimateJsonTokens(draft);
    for (const contestedCard of contestedResult.value) {
      const alertLine = `[CONTESTED] ${contestedCard.id}: ${truncateText(contestedCard.title, 72)} (human resolution required)`;
      const nextAlerts = [...draft.contested_alerts, alertLine];
      const nextTokens = estimateJsonTokens({ ...draft, contested_alerts: nextAlerts });
      if (
        nextTokens <= this.maxTokens &&
        nextTokens - contestedStartTokens <= MAX_CONTESTED_ALERTS_BUDGET
      ) {
        draft.contested_alerts = nextAlerts;
      } else {
        break;
      }
    }

    // Section 2: Compact HandoffSummary from latest HandoffPacket
    if (latestHandoffPacket !== null) {
      const remainingForHandoff = Math.min(
        MAX_HANDOFF_BUDGET,
        Math.max(0, this.maxTokens - estimateJsonTokens(draft)),
      );
      const compactHandoff = fitHandoffWithinBudget(latestHandoffPacket, remainingForHandoff);
      if (compactHandoff !== undefined) {
        const withHandoff: ContextBootstrapOutput = { ...draft, handoff: compactHandoff };
        if (estimateJsonTokens(withHandoff) <= this.maxTokens) {
          draft.handoff = compactHandoff;
        }
      }
    }

    // Section 3: Greedily pack prioritized active delta MemoryCards within hard <= 1500 budget
    for (const card of recentCardsResult.value) {
      const nextCards: MemoryCard[] = [...draft.delta_items, card];
      const candidate: ContextBootstrapOutput = { ...draft, delta_items: nextCards };
      if (estimateJsonTokens(candidate) <= this.maxTokens) {
        draft.delta_items = nextCards;
      } else {
        // Stop once the next card would exceed the hard budget.
        break;
      }
    }

    // Final hard-budget safety pass
    while (draft.delta_items.length > 0 && estimateJsonTokens(draft) > this.maxTokens) {
      draft.delta_items = draft.delta_items.slice(0, -1);
    }
    if (draft.handoff !== undefined && estimateJsonTokens(draft) > this.maxTokens) {
      delete draft.handoff;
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

    const bootstrapHash = computeSha256(JSON.stringify(validatedOutput.data));
    const receiptCandidate: MemoryReceipt = {
      id: receiptId,
      session_id: session.token_id,
      agent,
      repo_id: repoId,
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
}

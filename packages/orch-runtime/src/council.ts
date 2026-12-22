import { randomUUID } from 'node:crypto';
import {
  CouncilReviewSchema,
  anonymizeAndShuffleReviews,
  freezeDecisionBrief,
  needsCouncilCrossReview,
  synthesizeCouncil,
  type CouncilReview,
  type DecisionBrief,
} from '@memorybox/orch-core';
import type { OrchestratorRepository } from '@memorybox/orch-persistence';
import { redactText } from '@memorybox/redaction';

export interface CouncilModel {
  readonly provider: string;
  readonly modelId: string;
  readonly quotaPoolId: string;
  available(): Promise<boolean>;
  review(input: {
    readonly round: 1 | 2;
    readonly brief: DecisionBrief;
    readonly contextSnapshot: unknown;
    readonly otherReviews?: readonly {
      readonly label: 'A' | 'B';
      readonly review: CouncilReview;
    }[];
    readonly maxOutputTokens: 1_200;
    readonly deadlineAt: string;
  }): Promise<unknown>;
}

export interface CouncilRunResult {
  readonly session_id: string;
  readonly state: string;
  readonly synthesis?: ReturnType<typeof synthesizeCouncil>;
  readonly warning?: string;
}

async function beforeDeadline<T>(deadlineAt: string, task: Promise<T>): Promise<T> {
  const remaining = Date.parse(deadlineAt) - Date.now();
  if (remaining <= 0) throw new Error('Council deadline exceeded');
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Council deadline exceeded')), remaining);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class CouncilService {
  constructor(
    private readonly repo: OrchestratorRepository,
    private readonly models: readonly CouncilModel[],
    private readonly checkerCapacityReserved: () => boolean = () => false,
  ) {}

  async convene(input: {
    readonly brief: unknown;
    /** The caller must freeze this snapshot before any Council model is invoked. */
    readonly contextSnapshot: unknown;
    readonly allowedProviders: readonly string[];
    readonly excludedProviders: readonly string[];
    readonly preferredOrder: readonly string[];
    readonly timeoutMs?: number;
  }): Promise<CouncilRunResult> {
    const { brief, digest } = freezeDecisionBrief(input.brief);
    const sessionId = `council_${randomUUID()}`;
    const startedAt = Date.now();
    const deadlineAt = new Date(
      startedAt + Math.min(180_000, input.timeoutMs ?? 180_000),
    ).toISOString();
    const contextSnapshotJson = redactText(JSON.stringify(input.contextSnapshot)).redacted;
    this.repo.createCouncilSession({
      sessionId,
      briefJson: redactText(JSON.stringify(brief)).redacted,
      briefDigest: digest,
      contextSnapshotJson,
      policyVersion: 1,
      deadlineAt,
    });
    this.repo.transitionCouncil({
      sessionId,
      toState: 'BRIEF_FROZEN',
      payload: { brief_digest: digest },
    });

    if (this.checkerCapacityReserved()) {
      const waiting = this.repo.transitionCouncil({
        sessionId,
        toState: 'WAITING_CAPACITY',
        warning: 'A capacidade disponível está reservada para revisões de código em andamento.',
      });
      return { session_id: sessionId, state: waiting.state, warning: waiting.warning ?? undefined };
    }

    const allow = new Set(input.allowedProviders);
    const exclude = new Set(input.excludedProviders);
    const preferred = new Map(input.preferredOrder.map((p, i) => [p, i]));
    const candidates = [...this.models]
      .filter(
        (model) => (allow.size === 0 || allow.has(model.provider)) && !exclude.has(model.provider),
      )
      .sort(
        (a, b) =>
          (preferred.get(a.provider) ?? Number.MAX_SAFE_INTEGER) -
          (preferred.get(b.provider) ?? Number.MAX_SAFE_INTEGER),
      );
    const eligible: CouncilModel[] = [];
    const selectedProviders = new Set<string>();
    for (const candidate of candidates) {
      if (selectedProviders.has(candidate.provider)) continue;
      if (Date.now() >= Date.parse(deadlineAt)) break;
      try {
        if (await beforeDeadline(deadlineAt, candidate.available())) {
          eligible.push(candidate);
          selectedProviders.add(candidate.provider);
        }
      } catch {
        // Availability unknown is treated as usable, never as permission to exceed budgets.
        eligible.push(candidate);
        selectedProviders.add(candidate.provider);
      }
      if (eligible.length === 2) break;
    }
    if (eligible.length === 0) {
      const timedOut = Date.now() >= Date.parse(deadlineAt);
      const waiting = this.repo.transitionCouncil({
        sessionId,
        toState: timedOut ? 'TIMED_OUT' : 'WAITING_CAPACITY',
        warning: timedOut
          ? 'O prazo global do Conselho expirou.'
          : 'Nenhum provedor do Conselho está disponível agora.',
      });
      return { session_id: sessionId, state: waiting.state, warning: waiting.warning ?? undefined };
    }
    this.repo.transitionCouncil({
      sessionId,
      toState: 'INDEPENDENT_REVIEWS',
      payload: { reviewer_count: eligible.length },
    });
    let warning: string | null =
      eligible.length < 2
        ? 'Um dos provedores não tinha cota disponível; a análise seguiu com um revisor.'
        : null;

    const call = async (model: CouncilModel): Promise<CouncilReview | null> => {
      if (Date.now() >= Date.parse(deadlineAt)) return null;
      try {
        const raw = await beforeDeadline(
          deadlineAt,
          model.review({
            round: 1,
            brief,
            contextSnapshot: JSON.parse(contextSnapshotJson) as unknown,
            maxOutputTokens: 1_200,
            deadlineAt,
          }),
        );
        const review = CouncilReviewSchema.parse(raw);
        const label = model === eligible[0] ? 'A' : 'B';
        this.repo.saveCouncilReview({
          session_id: sessionId,
          round: 1,
          reviewer_label: label,
          provider: model.provider,
          model_id: model.modelId,
          response_json: redactText(JSON.stringify(review)).redacted,
        });
        return review;
      } catch {
        return null;
      }
    };
    const settled = await Promise.all(eligible.map(call));
    const reviewers = eligible.flatMap((model, index) => {
      const review = settled[index];
      return review ? [{ provider: model.provider, modelId: model.modelId, review, model }] : [];
    });
    if (reviewers.length === 0) {
      const timedOut = Date.now() >= Date.parse(deadlineAt);
      const waiting = this.repo.transitionCouncil({
        sessionId,
        toState: timedOut ? 'TIMED_OUT' : 'WAITING_CAPACITY',
        warning: timedOut
          ? 'O prazo global do Conselho expirou.'
          : 'Os provedores não conseguiram concluir a análise; você pode retomar depois.',
      });
      return { session_id: sessionId, state: waiting.state, warning: waiting.warning ?? undefined };
    }
    if (reviewers.length < eligible.length) {
      warning = 'Um provedor ficou indisponível; a análise seguiu com o revisor disponível.';
    }
    let reviews = reviewers.map((r) => r.review);
    if (reviewers.length === 2 && needsCouncilCrossReview(reviews)) {
      this.repo.transitionCouncil({ sessionId, toState: 'CROSS_REVIEW_OPTIONAL' });
      const anonymous = anonymizeAndShuffleReviews(
        sessionId,
        reviewers.map((r) => ({ provider: r.provider, review: r.review })),
      );
      const cross = await Promise.all(
        reviewers.map(async (reviewer, index) => {
          if (Date.now() >= Date.parse(deadlineAt)) return null;
          try {
            const raw = await beforeDeadline(
              deadlineAt,
              reviewer.model.review({
                round: 2,
                brief,
                contextSnapshot: JSON.parse(contextSnapshotJson) as unknown,
                otherReviews: anonymous,
                maxOutputTokens: 1_200,
                deadlineAt,
              }),
            );
            const parsed = CouncilReviewSchema.parse(raw);
            const label = index === 0 ? 'A' : 'B';
            this.repo.saveCouncilReview({
              session_id: sessionId,
              round: 2,
              reviewer_label: label,
              provider: reviewer.provider,
              model_id: reviewer.modelId,
              response_json: redactText(JSON.stringify(parsed)).redacted,
            });
            return parsed;
          } catch {
            return null;
          }
        }),
      );
      reviews = [...reviews, ...cross.filter((r): r is CouncilReview => r !== null)];
      if (cross.some((review) => review === null)) {
        warning = 'A crítica cruzada ficou incompleta por indisponibilidade de um provedor.';
      }
    }
    const synthesis = synthesizeCouncil(reviews);
    const stored = this.repo.transitionCouncil({
      sessionId,
      toState: 'SYNTHESIZED',
      warning,
      synthesisJson: redactText(JSON.stringify(synthesis)).redacted,
    });
    return {
      session_id: sessionId,
      state: stored.state,
      synthesis,
      warning: stored.warning ?? undefined,
    };
  }

  status(sessionId: string): {
    readonly session: ReturnType<OrchestratorRepository['getCouncilSession']>;
    readonly reviews: ReturnType<OrchestratorRepository['listCouncilReviews']>;
  } {
    return {
      session: this.repo.getCouncilSession(sessionId),
      reviews: this.repo.listCouncilReviews(sessionId),
    };
  }
}

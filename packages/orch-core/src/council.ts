import { createHash } from 'node:crypto';
import { z } from 'zod';

export const COUNCIL_STATES = [
  'DRAFT',
  'BRIEF_FROZEN',
  'INDEPENDENT_REVIEWS',
  'CROSS_REVIEW_OPTIONAL',
  'SYNTHESIZED',
  'RESOLVED',
  'CANCELLED',
  'TIMED_OUT',
  'WAITING_CAPACITY',
] as const;
export type CouncilState = (typeof COUNCIL_STATES)[number];

export const DecisionBriefSchema = z
  .object({
    problem: z.string().trim().min(1).max(4_000),
    expected_results: z.array(z.string().trim().min(1).max(500)).max(12),
    constraints: z.array(z.string().trim().min(1).max(500)).max(20),
    invariants: z.array(z.string().trim().min(1).max(500)).max(20),
    evidence: z.array(z.string().trim().min(1).max(1_000)).max(20),
  })
  .strict();
export type DecisionBrief = Readonly<z.infer<typeof DecisionBriefSchema>>;

export const CouncilCardDiffItemSchema = z
  .object({
    action: z.enum(['add', 'modify', 'remove', 'keep']),
    card_ref: z.string().trim().min(1).max(120),
    summary: z.string().trim().min(1).max(500),
  })
  .strict();
export type CouncilCardDiffItem = Readonly<z.infer<typeof CouncilCardDiffItemSchema>>;

export const CouncilReviewSchema = z
  .object({
    recommendation: z.string().trim().min(1).max(1_000),
    alternatives: z.array(z.string().trim().min(1).max(500)).max(5),
    risks: z
      .array(
        z
          .object({
            severity: z.enum(['low', 'medium', 'high', 'critical']),
            statement: z.string().trim().min(1).max(700),
            evidence: z.string().trim().min(1).max(1_000).nullable(),
          })
          .strict(),
      )
      .max(8),
    cheapest_experiment: z.string().trim().min(1).max(500),
    what_would_change_my_mind: z.string().trim().min(1).max(500),
    proposed_card_diff: z.array(CouncilCardDiffItemSchema).max(20).optional(),
  })
  .strict()
  .superRefine((review, context) => {
    review.risks.forEach((risk, index) => {
      if ((risk.severity === 'high' || risk.severity === 'critical') && !risk.evidence) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['risks', index, 'evidence'],
          message: 'High and critical risks require evidence.',
        });
      }
    });
  });
export type CouncilReview = Readonly<z.infer<typeof CouncilReviewSchema>>;

export function freezeDecisionBrief(input: unknown): {
  readonly brief: DecisionBrief;
  readonly digest: string;
} {
  const brief = DecisionBriefSchema.parse(input);
  const canonical = JSON.stringify({
    problem: brief.problem,
    expected_results: [...brief.expected_results],
    constraints: [...brief.constraints],
    invariants: [...brief.invariants],
    evidence: [...brief.evidence],
  });
  return { brief, digest: createHash('sha256').update(canonical).digest('hex') };
}

export function councilSuggestion(input: {
  readonly paths?: readonly string[];
  readonly text?: string;
  readonly domains?: readonly string[];
}): { readonly suggest: boolean; readonly reason: string | null } {
  const paths = input.paths ?? [];
  const text = input.text ?? '';
  if (
    /(?:^|\/)(?:security|auth|sandbox|credentials?|secrets?)(?:\/|\.|$)/i.test(paths.join('\n')) ||
    /\b(?:security|sandbox|credential|segredo|permiss[aã]o)\b/i.test(text)
  )
    return { suggest: true, reason: 'A mudança envolve segurança ou isolamento.' };
  if (
    /(?:^|\/)(?:migrations?|schema)(?:\/|\.|$)/i.test(paths.join('\n')) ||
    /\b(?:drop table|destructive migration|migra[cç][aã]o destrutiva)\b/i.test(text)
  )
    return { suggest: true, reason: 'A mudança pode exigir migração destrutiva.' };
  if (
    /(?:^|\/)(?:contracts?|public-api|openapi)(?:\/|\.|$)/i.test(paths.join('\n')) ||
    /\b(?:public contract|contrato p[uú]blico|schema_version)\b/i.test(text)
  )
    return { suggest: true, reason: 'A mudança afeta um contrato público.' };
  if (new Set(input.domains ?? []).size > 1) {
    return { suggest: true, reason: 'A mudança atravessa vários domínios.' };
  }
  return { suggest: false, reason: null };
}

export function needsCouncilCrossReview(reviews: readonly CouncilReview[]): boolean {
  if (reviews.length < 2) return false;
  const recommendations = reviews.map((r) => r.recommendation.trim().toLocaleLowerCase('en'));
  const divergence = recommendations[0] !== recommendations[1];
  const highRisk = reviews.some((r) =>
    r.risks.some((risk) => risk.severity === 'high' || risk.severity === 'critical'),
  );
  return divergence || highRisk;
}

export function anonymizeAndShuffleReviews(
  sessionId: string,
  reviews: readonly { readonly provider: string; readonly review: CouncilReview }[],
): readonly { readonly label: 'A' | 'B'; readonly review: CouncilReview }[] {
  if (reviews.length !== 2) throw new Error('Council cross-review requires exactly two reviews');
  const reverse =
    Number.parseInt(
      createHash('sha256').update(`council-r2:${sessionId}`).digest('hex').slice(0, 2),
      16,
    ) %
      2 ===
    1;
  const ordered = reverse ? [reviews[1]!, reviews[0]!] : [reviews[0]!, reviews[1]!];
  return ordered.map((item, index) => ({ label: index === 0 ? 'A' : 'B', review: item.review }));
}

const SEVERITY_RANK: Readonly<Record<'low' | 'medium' | 'high' | 'critical', number>> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

export interface CouncilStrongestObjection {
  readonly reviewer: 'A' | 'B';
  readonly severity: 'low' | 'medium' | 'high' | 'critical';
  readonly statement: string;
  readonly evidence: string | null;
}

export interface CouncilSynthesis {
  readonly recommendation: string;
  readonly strongest_objection: CouncilStrongestObjection | null;
  readonly proposed_card_diff: readonly CouncilCardDiffItem[];
  readonly requires_explicit_confirmation: true;
  readonly applies_to_approved_plan_automatically: false;
  readonly consensus: readonly string[];
  readonly divergence: readonly { readonly reviewer: 'A' | 'B'; readonly recommendation: string }[];
  readonly objections: readonly CouncilStrongestObjection[];
  readonly human_decision_required: true;
}

export function synthesizeCouncil(reviews: readonly CouncilReview[]): CouncilSynthesis {
  const consensus = new Set(reviews[0]?.recommendation ? [reviews[0].recommendation] : []);
  const allSame =
    reviews.length > 1 && reviews.every((r) => r.recommendation === reviews[0]?.recommendation);
  const allRisks: CouncilStrongestObjection[] = reviews.flatMap((review, reviewIndex) =>
    review.risks.map((risk) => ({
      reviewer: (reviewIndex % 2 === 0 ? 'A' : 'B') as 'A' | 'B',
      severity: risk.severity,
      statement: risk.statement,
      evidence: risk.evidence,
    })),
  );
  const objections = allRisks.filter(
    (risk) => risk.severity === 'high' || risk.severity === 'critical',
  );
  const strongestBySeverity = [...allRisks].sort(
    (a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity],
  )[0];
  const divergence = allSame
    ? []
    : reviews.map((review, index) => ({
        reviewer: (index % 2 === 0 ? 'A' : 'B') as 'A' | 'B',
        recommendation: review.recommendation,
      }));
  const strongestObjection: CouncilStrongestObjection | null =
    strongestBySeverity ??
    (divergence.length > 1
      ? {
          reviewer: divergence[1]!.reviewer,
          severity: 'medium',
          statement: `Alternativa divergente: ${divergence[1]!.recommendation}`,
          evidence: null,
        }
      : reviews[0]?.what_would_change_my_mind
        ? {
            reviewer: 'A',
            severity: 'low',
            statement: reviews[0].what_would_change_my_mind,
            evidence: null,
          }
        : null);

  const primaryRecommendation =
    reviews.length === 0
      ? 'Nenhuma recomendação disponível.'
      : allSame
        ? reviews[0]!.recommendation
        : reviews.length === 1
          ? reviews[0]!.recommendation
          : `${reviews[0]!.recommendation} (há divergência com outro revisor; confirmação humana obrigatória)`;

  const seenDiff = new Set<string>();
  const proposedCardDiff: CouncilCardDiffItem[] = [];
  for (const review of reviews) {
    for (const item of review.proposed_card_diff ?? []) {
      const key = `${item.action}:${item.card_ref}:${item.summary}`;
      if (!seenDiff.has(key)) {
        seenDiff.add(key);
        proposedCardDiff.push(item);
      }
    }
  }
  if (proposedCardDiff.length === 0 && reviews.length > 0) {
    proposedCardDiff.push({
      action: 'modify',
      card_ref: 'plano',
      summary: `Revisar cards conforme recomendação ("${reviews[0]!.recommendation}") antes de aprovar ou reenviar o plano.`,
    });
  }

  return {
    recommendation: primaryRecommendation,
    strongest_objection: strongestObjection,
    proposed_card_diff: proposedCardDiff,
    requires_explicit_confirmation: true,
    applies_to_approved_plan_automatically: false,
    consensus: allSame ? [...consensus] : [],
    divergence,
    objections,
    human_decision_required: true,
  };
}

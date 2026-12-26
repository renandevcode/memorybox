import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { AuthoritySchema, ContextAbstentionReasonSchema } from '@memorybox/contracts';
import {
  EpistemicTypeSchema,
  ScopeSchema,
  computeMemoryContentHash,
  err,
  generateUlid,
  ok,
  type MemoryItem,
  type Result,
} from '@memorybox/core';
import { LocalStorage } from '@memorybox/storage-local';
import { z } from 'zod';
import type { SessionRecord } from '../auth/token-store.js';
import { COMPACT_CARD_MAX_TOKENS } from '../context-compiler.js';
import { DaemonError } from '../errors.js';
import { estimateMarkdownTokens } from '../token-budget.js';
import { ContextCompileEngine } from '../v2/context-compile.js';
import { EvalLatencyStatsSchema, type EvalLatencyStats } from './schema.js';

export const CONTEXT_COMPILE_EVAL_STRATA = [
  'clean_abstention',
  'anchored_decision',
  'noise_isolation',
  'no_destructive_truncation',
] as const;
export const ContextCompileEvalStratumSchema = z.enum(CONTEXT_COMPILE_EVAL_STRATA);
export type ContextCompileEvalStratum = z.infer<typeof ContextCompileEvalStratumSchema>;

export const ContextCompileEvalItemSchema = z
  .object({
    key: z.string().min(1),
    scope: ScopeSchema.default('project'),
    authority: AuthoritySchema.optional(),
    epistemic_type: EpistemicTypeSchema.default('decision'),
    title: z.string().min(1),
    summary: z.string().min(1),
    body_md: z.string().min(1),
    anchor: z.string().min(1).nullable().optional(),
    related_paths: z.array(z.string().min(1)).default([]),
  })
  .strict();

export const ContextCompileEvalCaseSchema = z
  .object({
    id: z.string().min(1),
    stratum: ContextCompileEvalStratumSchema,
    role: z.enum(['maker', 'checker', 'interactive']).default('maker'),
    title: z.string().min(1),
    touches_paths: z.array(z.string().min(1)),
    objective: z.string().min(1),
    token_budget: z.number().int().positive().default(1500),
    unanchored_noise_count: z.number().int().nonnegative().default(0),
    generic_unanchored_policy_count: z.number().int().nonnegative().default(0),
    global_policy_count: z.number().int().nonnegative().default(0),
    items: z.array(ContextCompileEvalItemSchema).default([]),
    expect: z
      .object({
        abstained: z.boolean(),
        abstention_reason: ContextAbstentionReasonSchema.optional(),
        required_keys: z.array(z.string().min(1)).default([]),
        forbidden_keys: z.array(z.string().min(1)).default([]),
        expected_first_key: z.string().min(1).optional(),
        max_avg_card_tokens: z.number().positive().optional(),
        max_briefing_tokens: z.number().positive().optional(),
        forbid_card_truncation: z.boolean().default(false),
        required_substrings: z.array(z.string().min(1)).default([]),
        forbidden_substrings: z.array(z.string().min(1)).default([]),
      })
      .strict(),
  })
  .strict();

export const ContextCompileEvalDatasetSchema = z
  .object({
    schema_version: z.literal(1),
    dataset_name: z.string().min(1),
    as_of: z.string().min(1),
    modules_yaml: z.string().optional(),
    cases: z.array(ContextCompileEvalCaseSchema).min(1),
  })
  .strict();
export type ContextCompileEvalDataset = z.infer<typeof ContextCompileEvalDatasetSchema>;

export const ContextCompileEvalCaseResultSchema = z.object({
  id: z.string().min(1),
  stratum: ContextCompileEvalStratumSchema,
  title: z.string().min(1),
  passed: z.boolean(),
  duration_ms: z.number().nonnegative(),
  card_count: z.number().int().nonnegative(),
  avg_card_tokens: z.number().nonnegative(),
  failures: z.array(z.string()),
});
export type ContextCompileEvalCaseResult = z.infer<typeof ContextCompileEvalCaseResultSchema>;

export const ContextCompileEvalStratumSummarySchema = z.object({
  stratum: ContextCompileEvalStratumSchema,
  total: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  accuracy: z.number().min(0).max(1),
});
export type ContextCompileEvalStratumSummary = z.infer<
  typeof ContextCompileEvalStratumSummarySchema
>;

export const ContextCompileEvalReportSchema = z.object({
  dataset_name: z.string().min(1),
  dataset_path: z.string().nullable(),
  as_of: z.string().min(1),
  total: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  accuracy: z.number().min(0).max(1),
  avg_card_tokens: z.number().nonnegative(),
  max_card_tokens: z.number().nonnegative(),
  gate_passed: z.boolean(),
  gate_failure_reasons: z.array(z.string()),
  latency: EvalLatencyStatsSchema,
  strata: z.array(ContextCompileEvalStratumSummarySchema),
  results: z.array(ContextCompileEvalCaseResultSchema),
});
export type ContextCompileEvalReport = z.infer<typeof ContextCompileEvalReportSchema>;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function computeLatency(durations: readonly number[]): EvalLatencyStats {
  if (durations.length === 0) {
    return { total_ms: 0, mean_ms: 0, p50_ms: 0, p95_ms: 0, max_ms: 0 };
  }
  const sorted = [...durations].sort((a, b) => a - b);
  const total = durations.reduce((acc, v) => acc + v, 0);
  const pct = (p: number): number =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))] ?? 0;
  return {
    total_ms: round2(total),
    mean_ms: round2(total / durations.length),
    p50_ms: round2(pct(0.5)),
    p95_ms: round2(pct(0.95)),
    max_ms: round2(sorted[sorted.length - 1] ?? 0),
  };
}

export async function loadContextCompileEvalDataset(
  datasetPath: string,
): Promise<Result<ContextCompileEvalDataset, DaemonError>> {
  let raw: string;
  try {
    raw = await fs.readFile(datasetPath, 'utf8');
  } catch (cause) {
    return err(
      new DaemonError(
        'STORAGE_ERROR',
        `Failed to read context.compile eval dataset "${datasetPath}"`,
        { cause },
      ),
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw) as unknown;
  } catch (cause) {
    return err(
      new DaemonError(
        'INVALID_REQUEST',
        `Invalid JSON in context.compile eval dataset "${datasetPath}"`,
        { cause },
      ),
    );
  }

  const parsed = ContextCompileEvalDatasetSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return err(
      new DaemonError('INVALID_REQUEST', 'context.compile eval dataset failed schema validation', {
        details: { issues: parsed.error.issues },
      }),
    );
  }
  return ok(parsed.data);
}

export interface RunContextCompileEvalOptions {
  readonly dataset: ContextCompileEvalDataset;
  readonly datasetPath?: string | null;
}

function makeEvalMemoryItem(
  repoId: string,
  asOf: string,
  input: {
    readonly scope: 'personal' | 'project' | 'org';
    readonly authority?: 'observation' | 'convention' | 'decision' | 'policy';
    readonly epistemic_type: 'observation' | 'proposal' | 'decision' | 'constraint' | 'gotcha';
    readonly title: string;
    readonly summary: string;
    readonly body_md: string;
    readonly anchor?: string | null;
    readonly related_paths: readonly string[];
  },
): MemoryItem {
  return {
    id: generateUlid(),
    tenant_id: null,
    project_id: repoId,
    scope: input.scope,
    epistemic_type: input.epistemic_type,
    lifecycle: 'active',
    origin: 'human',
    title: input.title,
    summary: input.summary,
    body_md: input.body_md,
    valid_from: '2026-01-01T00:00:00.000Z',
    valid_to: null,
    replaces_id: null,
    ...(input.authority !== undefined ? { authority: input.authority } : {}),
    ...(input.anchor !== undefined ? { anchor: input.anchor } : {}),
    related_paths: [...input.related_paths],
    commit_sha: null,
    provenance: { author_id: 'eval', source_ref: 'eval:context-compile' },
    version: 1,
    content_hash: computeMemoryContentHash({
      title: input.title,
      summary: input.summary,
      body_md: input.body_md,
    }),
    updated_at: asOf,
  };
}

export async function runContextCompileEval(
  options: RunContextCompileEvalOptions,
): Promise<Result<ContextCompileEvalReport, DaemonError>> {
  const { dataset } = options;
  const repoId = 'repo_eval_compile';
  const baseSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  const results: ContextCompileEvalCaseResult[] = [];
  const durations: number[] = [];
  const allCardTokens: number[] = [];
  const interactiveCardTokens: number[] = [];

  for (const testCase of dataset.cases) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-eval-cc-'));
    const repoDir = path.join(tmpDir, 'repo');
    await fs.mkdir(path.join(repoDir, '.memorybox'), { recursive: true });
    if (dataset.modules_yaml !== undefined) {
      await fs.writeFile(
        path.join(repoDir, '.memorybox', 'modules.yaml'),
        dataset.modules_yaml,
        'utf8',
      );
    }

    const storageRes = LocalStorage.open({
      vaultDir: path.join(tmpDir, 'personal'),
      dbPath: path.join(tmpDir, 'index.sqlite'),
    });
    if (!storageRes.ok) {
      await fs.rm(tmpDir, { recursive: true, force: true });
      return err(
        new DaemonError('STORAGE_ERROR', storageRes.error.message, { cause: storageRes.error }),
      );
    }

    const storage = storageRes.value;
    try {
      const keyToId = new Map<string, string>();
      for (const itemSpec of testCase.items) {
        const item = makeEvalMemoryItem(repoId, dataset.as_of, itemSpec);
        const upserted = storage.upsertIndexedItem(item);
        if (!upserted.ok) {
          return err(new DaemonError('STORAGE_ERROR', upserted.error.message));
        }
        keyToId.set(itemSpec.key, item.id);
      }

      for (let i = 0; i < testCase.unanchored_noise_count; i += 1) {
        storage.upsertIndexedItem(
          makeEvalMemoryItem(repoId, dataset.as_of, {
            scope: 'project',
            authority: 'decision',
            epistemic_type: 'decision',
            title: `Unanchored Noise Decision ${String(i)}`,
            summary: `Historical unanchored decision ${String(i)}`,
            body_md: `UNANCHORED_EVAL_NOISE_${String(i)}`,
            anchor: null,
            related_paths: [],
          }),
        );
      }

      for (let i = 0; i < testCase.generic_unanchored_policy_count; i += 1) {
        storage.upsertIndexedItem(
          makeEvalMemoryItem(repoId, dataset.as_of, {
            scope: 'project',
            authority: 'policy',
            epistemic_type: 'constraint',
            title: `Generic Unanchored Policy ${String(i)}`,
            summary: `Generic unanchored policy ${String(i)}`,
            body_md: `GENERIC_UNANCHORED_POLICY_NOISE_${String(i)}`,
            anchor: null,
            related_paths: [],
          }),
        );
      }

      for (let i = 0; i < testCase.global_policy_count; i += 1) {
        storage.upsertIndexedItem(
          makeEvalMemoryItem(repoId, dataset.as_of, {
            scope: 'project',
            authority: 'policy',
            epistemic_type: 'constraint',
            title: `Global Policy ${String(i)}`,
            summary: `Keep repository invariant ${String(i)} deterministic`,
            body_md: `Global repo policy ${String(i)}.`,
            anchor: 'repo:*',
            related_paths: [],
          }),
        );
      }

      const engine = new ContextCompileEngine({
        storage,
        codeIndex: null,
        repoPaths: { [repoId]: repoDir },
        now: () => new Date(dataset.as_of),
      });

      const session: SessionRecord = {
        token_id: generateUlid(),
        client_kind: testCase.role === 'interactive' ? 'claude-code' : 'orchestrator',
        user_id: 'eval-runner',
        allowed_scopes: ['personal', 'project', 'org'],
        capabilities: ['context:compile'],
        tenant_id: null,
        allowed_project_ids: null,
        created_at: dataset.as_of,
        revoked_at: null,
      };

      const started = performance.now();
      const compiled = engine.compile(session, {
        schema_version: 1,
        principal: {
          principal_type: testCase.role === 'interactive' ? 'agent' : 'orchestrator',
          principal_id: 'eval-runner',
          workspace_id: 'local',
        },
        execution: {
          orchestrator_id: 'eval-runner',
          plan_id: 'plan_eval',
          task_id: testCase.id,
          run_id: `run_${testCase.id}`,
          attempt_id: 'att_1',
          execution_id: 'exec_1',
          role: testCase.role,
          provider: 'claude-code',
        },
        work_item: {
          work_item_id: generateUlid(),
          workspace_id: 'local',
          repo_id: repoId,
          epoch: 0,
          title: testCase.title,
          touches_paths: testCase.touches_paths,
        },
        objective: testCase.objective,
        acceptance_criteria: ['Deterministic compile eval'],
        repository: {
          base_sha: baseSha,
          touches_paths: testCase.touches_paths,
        },
        token_budget: testCase.token_budget,
        deadline_ms: 300,
        processing_policy: {
          allowed_providers: ['claude-code'],
          local_only: false,
          external_transmission_allowed: true,
        },
      });
      const durationMs = round2(performance.now() - started);
      durations.push(durationMs);

      const failures: string[] = [];
      let caseCardCount = 0;
      let caseAvgTokens = 0;

      if (!compiled.ok) {
        failures.push(`compile failed: ${compiled.error.code} ${compiled.error.message}`);
      } else {
        const res = compiled.value;
        const actualAbstained = res.abstained === true;
        if (actualAbstained !== testCase.expect.abstained) {
          failures.push(
            `expected abstained=${String(testCase.expect.abstained)}, got ${String(actualAbstained)}`,
          );
        }
        if (testCase.expect.abstained) {
          if (res.briefing !== '') {
            failures.push('expected empty briefing on abstention');
          }
          if (res.fact_ids.length !== 0) {
            failures.push(
              `expected empty fact_ids on abstention, got ${String(res.fact_ids.length)}`,
            );
          }
          if (
            testCase.expect.abstention_reason !== undefined &&
            res.abstention_reason !== testCase.expect.abstention_reason
          ) {
            failures.push(
              `expected abstention_reason=${testCase.expect.abstention_reason}, got ${String(res.abstention_reason)}`,
            );
          }
        } else {
          const briefingTokens = estimateMarkdownTokens(res.briefing);
          if (briefingTokens > testCase.token_budget) {
            failures.push(
              `briefing exceeded token_budget (${String(briefingTokens)} > ${String(testCase.token_budget)})`,
            );
          }
          if (
            testCase.expect.max_briefing_tokens !== undefined &&
            briefingTokens > testCase.expect.max_briefing_tokens
          ) {
            failures.push(
              `briefing tokens (${String(briefingTokens)}) exceeded max_briefing_tokens (${String(testCase.expect.max_briefing_tokens)})`,
            );
          }
        }

        for (const reqKey of testCase.expect.required_keys) {
          const id = keyToId.get(reqKey);
          if (id === undefined || !res.fact_ids.includes(id)) {
            failures.push(`missing required fact key "${reqKey}"`);
          }
        }

        for (const forbKey of testCase.expect.forbidden_keys) {
          const id = keyToId.get(forbKey);
          if (id !== undefined && res.fact_ids.includes(id)) {
            failures.push(`forbidden fact key "${forbKey}" leaked into fact_ids`);
          }
        }

        if (testCase.expect.expected_first_key !== undefined) {
          const expectedFirstId = keyToId.get(testCase.expect.expected_first_key);
          if (expectedFirstId === undefined || res.fact_ids[0] !== expectedFirstId) {
            failures.push(
              `expected first fact "${testCase.expect.expected_first_key}", got ${res.fact_ids[0] ?? 'none'}`,
            );
          }
        }

        for (const required of testCase.expect.required_substrings) {
          if (!res.briefing.includes(required)) {
            failures.push(`required normative substring "${required}" missing from briefing`);
          }
        }

        for (const forbidden of testCase.expect.forbidden_substrings) {
          if (res.briefing.includes(forbidden)) {
            failures.push(`forbidden substring "${forbidden}" found in briefing`);
          }
        }

        const cardLines = res.briefing
          .split('\n')
          .filter((line) => /^- \[[0-9A-HJKMNP-TV-Z]{26}\] /.test(line));
        caseCardCount = cardLines.length;
        if (testCase.expect.forbid_card_truncation) {
          for (const line of cardLines) {
            if (line.includes('…')) {
              failures.push(`destructive ellipsis truncation found in card line: ${line}`);
            }
          }
          if (res.warnings.some((w) => w.includes('BRIEFING_CARD_TRUNCATED'))) {
            failures.push('unexpected BRIEFING_CARD_TRUNCATED warning while budget had headroom');
          }
        }
        if (cardLines.length > 0) {
          const counts = cardLines.map((line) => estimateMarkdownTokens(line));
          allCardTokens.push(...counts);
          if (testCase.role === 'interactive') {
            interactiveCardTokens.push(...counts);
          }
          caseAvgTokens = round2(counts.reduce((acc, v) => acc + v, 0) / counts.length);
          const cap =
            testCase.expect.max_avg_card_tokens ??
            (testCase.role === 'interactive' ? COMPACT_CARD_MAX_TOKENS : undefined);
          if (cap !== undefined && caseAvgTokens > cap) {
            failures.push(
              `average card tokens (${String(caseAvgTokens)}) exceeded cap (${String(cap)})`,
            );
          }
        }
      }

      results.push({
        id: testCase.id,
        stratum: testCase.stratum,
        title: testCase.title,
        passed: failures.length === 0,
        duration_ms: durationMs,
        card_count: caseCardCount,
        avg_card_tokens: caseAvgTokens,
        failures,
      });
    } finally {
      storage.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }

  const total = results.length;
  const passed = results.filter((r) => r.passed).length;
  const failed = total - passed;
  const accuracy = total === 0 ? 1 : passed / total;

  const strata: ContextCompileEvalStratumSummary[] = CONTEXT_COMPILE_EVAL_STRATA.map((stratum) => {
    const matching = results.filter((r) => r.stratum === stratum);
    const sPassed = matching.filter((r) => r.passed).length;
    const sTotal = matching.length;
    return {
      stratum,
      total: sTotal,
      passed: sPassed,
      failed: sTotal - sPassed,
      accuracy: sTotal === 0 ? 1 : sPassed / sTotal,
    };
  });

  const avgCardTokens =
    allCardTokens.length === 0
      ? 0
      : round2(allCardTokens.reduce((acc, v) => acc + v, 0) / allCardTokens.length);
  const maxCardTokens = allCardTokens.length === 0 ? 0 : Math.max(...allCardTokens);
  const interactiveAvgCardTokens =
    interactiveCardTokens.length === 0
      ? null
      : round2(interactiveCardTokens.reduce((acc, v) => acc + v, 0) / interactiveCardTokens.length);

  const gateFailureReasons: string[] = [];
  if (failed > 0) {
    gateFailureReasons.push(
      `context.compile eval failed ${String(failed)}/${String(total)} case(s) (0 failures required)`,
    );
  }
  if (interactiveAvgCardTokens !== null && interactiveAvgCardTokens > COMPACT_CARD_MAX_TOKENS) {
    gateFailureReasons.push(
      `Interactive average card tokens (${String(interactiveAvgCardTokens)}) exceeded ${String(COMPACT_CARD_MAX_TOKENS)}`,
    );
  }

  return ok({
    dataset_name: dataset.dataset_name,
    dataset_path: options.datasetPath ?? null,
    as_of: dataset.as_of,
    total,
    passed,
    failed,
    accuracy,
    avg_card_tokens: avgCardTokens,
    max_card_tokens: maxCardTokens,
    gate_passed: gateFailureReasons.length === 0,
    gate_failure_reasons: gateFailureReasons,
    latency: computeLatency(durations),
    strata,
    results,
  });
}

function padRight(value: string, width: number): string {
  return value.length >= width ? value : `${value}${' '.repeat(width - value.length)}`;
}

function padLeft(value: string, width: number): string {
  return value.length >= width ? value : `${' '.repeat(width - value.length)}${value}`;
}

export function formatContextCompileEvalReportText(
  report: ContextCompileEvalReport,
  options: { readonly verbose?: boolean } = {},
): string {
  const lines: string[] = [];
  const pct = (report.accuracy * 100).toFixed(1);
  const verdict = report.gate_passed ? 'PASS' : 'FAIL';

  lines.push(`Context Compile Eval — ${report.dataset_name}`);
  if (report.dataset_path !== null) {
    lines.push(`Dataset: ${report.dataset_path} (as_of=${report.as_of})`);
  }
  lines.push(
    `Result: ${report.passed}/${report.total} (${pct}%) | Avg Card Tokens: ${report.avg_card_tokens.toFixed(2)} (max ${String(report.max_card_tokens)}, cap <= ${String(COMPACT_CARD_MAX_TOKENS)}) | Kill Gate (100% pass): ${verdict}`,
  );
  lines.push(
    `Latency: mean=${report.latency.mean_ms.toFixed(2)}ms | p50=${report.latency.p50_ms.toFixed(2)}ms | p95=${report.latency.p95_ms.toFixed(2)}ms | max=${report.latency.max_ms.toFixed(2)}ms | total=${report.latency.total_ms.toFixed(2)}ms`,
  );
  lines.push('');
  lines.push('Stratum Breakdown:');
  lines.push(
    `  ${padRight('Stratum', 22)} ${padLeft('Passed', 8)} ${padLeft('Failed', 8)} ${padLeft('Accuracy', 10)}`,
  );
  lines.push(`  ${'-'.repeat(52)}`);
  for (const s of report.strata) {
    lines.push(
      `  ${padRight(s.stratum, 22)} ${padLeft(`${s.passed}/${s.total}`, 8)} ${padLeft(String(s.failed), 8)} ${padLeft(`${(s.accuracy * 100).toFixed(1)}%`, 10)}`,
    );
  }

  if (options.verbose === true) {
    lines.push('');
    lines.push('All Compile Cases:');
    for (const r of report.results) {
      const status = r.passed ? 'PASS' : 'FAIL';
      lines.push(
        `  [${status}] ${padRight(r.id, 5)} (${padRight(r.stratum, 18)}) ${r.title} (cards=${String(r.card_count)}, avg=${r.avg_card_tokens.toFixed(1)}t, ${r.duration_ms.toFixed(2)}ms)`,
      );
    }
  }

  const failedCases = report.results.filter((r) => !r.passed);
  if (failedCases.length > 0) {
    lines.push('');
    lines.push(`Failed Compile Cases (${failedCases.length}):`);
    for (const r of failedCases) {
      lines.push(`  - ${r.id} (${r.stratum}): ${r.title}`);
      for (const reason of r.failures) {
        lines.push(`      * ${reason}`);
      }
    }
  }

  return lines.join('\n');
}

import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';

const HistoricalRunSchema = z
  .object({
    run_id: z.string().min(1),
    base_commit: z.string().regex(/^[0-9a-f]{40,64}$/i),
    context_snapshot: z.unknown(),
    policy_version: z.string().min(1),
    skill_version: z.string().min(1),
    acceptance: z.array(z.object({ id: z.string(), evidence: z.string() }).strict()),
    expected_defects: z.array(z.string()).default([]),
    reported_defects: z.array(z.string()).default([]),
    clean_control_reported: z.boolean().default(false),
    tokens: z.number().nonnegative().default(0),
    replay_digest: z.string().length(64).optional(),
  })
  .strict();
const ReplayArtifactSchema = z
  .object({
    format: z.literal('memorybox-replay-v1'),
    source_digest: z.string().length(64),
    runs: z.array(HistoricalRunSchema),
  })
  .strict();
type ReplayArtifact = z.infer<typeof ReplayArtifactSchema>;

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
async function load(file: string): Promise<ReplayArtifact> {
  return ReplayArtifactSchema.parse(JSON.parse(await readFile(file, 'utf8')) as unknown);
}
async function save(file: string, value: unknown): Promise<void> {
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

export async function runEvalCommand(args: readonly string[], io: CliIo): Promise<CliExitCode> {
  const [subcommand, ...rest] = args;
  try {
    const { values } = parseArgs({
      args: [...rest],
      options: {
        input: { type: 'string' },
        output: { type: 'string' },
        baseline: { type: 'string' },
        candidate: { type: 'string' },
      },
      strict: true,
    });
    if (subcommand === 'replay') {
      if (!values.input || !values.output)
        throw new Error(
          'Usage: mb eval replay --input <historical-run.json> --output <replay.json>',
        );
      const source = await load(values.input);
      const artifact = {
        format: 'memorybox-replay-v1' as const,
        source_digest: digest(source),
        runs: source.runs.map((run) => ({
          ...run,
          // Keep the frozen historical inputs attached to every candidate result.
          replay_digest: digest({
            run_id: run.run_id,
            base_commit: run.base_commit,
            context_snapshot: run.context_snapshot,
            policy_version: run.policy_version,
            skill_version: run.skill_version,
            acceptance: run.acceptance,
          }),
        })),
      };
      await save(values.output, artifact);
      io.stdout(
        JSON.stringify({
          status: 'replayed',
          runs: artifact.runs.length,
          output: values.output,
          preserved: [
            'base_commit',
            'context_snapshot',
            'policy_version',
            'skill_version',
            'acceptance',
          ],
        }) + '\n',
      );
      return EXIT_OK;
    }
    if (subcommand === 'compare') {
      if (!values.baseline || !values.candidate)
        throw new Error(
          'Usage: mb eval compare --baseline <report.json> --candidate <report.json>',
        );
      const [baseline, candidate] = await Promise.all([
        load(values.baseline),
        load(values.candidate),
      ]);
      const index = (artifact: ReplayArtifact) =>
        new Map(artifact.runs.map((run) => [run.run_id, run]));
      const before = index(baseline);
      const after = index(candidate);
      const shared = [...before.keys()].filter((id) => after.has(id)).sort();
      if (
        shared.some((id) => {
          const a = before.get(id)!;
          const b = after.get(id)!;
          return (
            a.base_commit !== b.base_commit ||
            a.policy_version !== b.policy_version ||
            a.skill_version !== b.skill_version ||
            digest(a.context_snapshot) !== digest(b.context_snapshot) ||
            digest(a.acceptance) !== digest(b.acceptance)
          );
        })
      )
        throw new Error(
          'Replay inputs differ; baseline and candidate must share frozen run inputs.',
        );
      const recall = (artifact: ReplayArtifact) => {
        const expected = artifact.runs.flatMap((run) => run.expected_defects);
        const found = artifact.runs.flatMap((run) => run.reported_defects);
        return expected.length
          ? expected.filter((id) => found.includes(id)).length / expected.length
          : null;
      };
      const falsePositives = (artifact: ReplayArtifact) =>
        artifact.runs.filter((run) => run.clean_control_reported).length;
      const report = {
        format: 'memorybox-replay-compare-v1',
        runs: shared.length,
        baseline: {
          defect_recall: recall(baseline),
          false_positive_cases: falsePositives(baseline),
          tokens: baseline.runs.reduce((sum, run) => sum + run.tokens, 0),
        },
        candidate: {
          defect_recall: recall(candidate),
          false_positive_cases: falsePositives(candidate),
          tokens: candidate.runs.reduce((sum, run) => sum + run.tokens, 0),
        },
        delta: {
          defect_recall:
            recall(candidate) === null || recall(baseline) === null
              ? null
              : recall(candidate)! - recall(baseline)!,
          false_positive_cases: falsePositives(candidate) - falsePositives(baseline),
          tokens:
            candidate.runs.reduce((sum, run) => sum + run.tokens, 0) -
            baseline.runs.reduce((sum, run) => sum + run.tokens, 0),
        },
      };
      io.stdout(`${JSON.stringify(report, null, 2)}\n`);
      return EXIT_OK;
    }
    io.stderr('Usage: mb eval <replay|compare> ...\n');
    return EXIT_USAGE;
  } catch (error) {
    io.stderr(`[mb eval] ${error instanceof Error ? error.message : 'Evaluation failed'}\n`);
    return error instanceof Error && error.message.startsWith('Usage:') ? EXIT_USAGE : EXIT_FAILURE;
  }
}

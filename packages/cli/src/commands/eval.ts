import { createHash } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs, promisify } from 'node:util';
import * as path from 'node:path';
import { redactText } from '@memorybox/redaction';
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
    checker_results: z.array(z.unknown()).optional(),
    kind: z.enum(['defect', 'clean']).optional(),
    repo_path: z.string().optional(),
    task_id: z.string().optional(),
    plan: z.unknown().optional(),
    diff: z.string().optional(),
    changes: z.array(z.unknown()).optional(),
    gate_runs: z.array(z.unknown()).optional(),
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
const execFile = promisify(execFileCallback);

function digest(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(value) ?? 'undefined')
    .digest('hex');
}
async function load(file: string): Promise<ReplayArtifact> {
  return ReplayArtifactSchema.parse(JSON.parse(await readFile(file, 'utf8')) as unknown);
}
async function save(file: string, value: unknown): Promise<void> {
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

export async function runEvalCommand(
  args: readonly string[],
  io: CliIo,
  options: {
    readonly checkerReplay?: (input: ReplayArtifact, checker: string) => Promise<ReplayArtifact>;
    readonly orchBinary?: string;
  } = {},
): Promise<CliExitCode> {
  const [subcommand, ...rest] = args;
  try {
    const { values } = parseArgs({
      args: [...rest],
      options: {
        input: { type: 'string' },
        output: { type: 'string' },
        baseline: { type: 'string' },
        candidate: { type: 'string' },
        checker: { type: 'string' },
        'with-skills': { type: 'boolean' },
        corpus: { type: 'string' },
        repo: { type: 'string' },
        'base-commit': { type: 'string' },
      },
      strict: true,
    });
    if (subcommand === 'replay') {
      if (
        Boolean(values.input) === Boolean(values.corpus) ||
        !values.output ||
        (values.corpus && !values.repo)
      )
        throw new Error(
          'Usage: mb eval replay (--input <historical-run.json> | --corpus <defects.json> --repo <repository>) --output <replay.json>',
        );
      const inputPath = values.input ? path.resolve(io.cwd, values.input) : undefined;
      const corpusPath = values.corpus ? path.resolve(io.cwd, values.corpus) : undefined;
      const outputPath = path.resolve(io.cwd, values.output);
      if ((inputPath ?? corpusPath) === outputPath)
        throw new Error('Replay input and output must be different files.');
      const source = inputPath ? await load(inputPath) : undefined;
      const checker = values.checker ?? 'auto';
      if (!['auto', 'codex', 'agy'].includes(checker))
        throw new Error('Checker must be auto, codex, or agy');
      let artifact: ReplayArtifact;
      if (source && !values.checker && !values['with-skills']) {
        artifact = {
          ...source,
          source_digest: digest(source),
          runs: source.runs.map((run) => ({
            ...run,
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
        await save(outputPath, artifact);
      } else if (options.checkerReplay && source) {
        artifact = await options.checkerReplay(source, checker);
        await save(outputPath, artifact);
      } else {
        if (io.env['MEMORYBOX_ROLE'] === 'executor')
          throw new Error('Live Replay is unavailable inside an executor.');
        const safeEnv: Record<string, string> = {
          PATH: io.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
          HOME: io.env['HOME'] ?? '',
          ...(io.env['ORCH_COUNCIL_AGY_CREDENTIAL_HOME']
            ? { ORCH_COUNCIL_AGY_CREDENTIAL_HOME: io.env['ORCH_COUNCIL_AGY_CREDENTIAL_HOME'] }
            : {}),
          LANG: io.env['LANG'] ?? 'C.UTF-8',
        };
        const replayArgs = ['eval', 'replay'];
        if (values['with-skills']) {
          const token = io.env['ORCH_CONTEXT_TOKEN'];
          if (token !== undefined) safeEnv['ORCH_CONTEXT_TOKEN'] = token;
          const socket = io.env['MEMORYBOX_SOCKET_PATH'];
          if (socket !== undefined) safeEnv['MEMORYBOX_SOCKET_PATH'] = socket;
          replayArgs.push('--with-skills');
        }
        if (inputPath) replayArgs.push('--input', inputPath);
        if (corpusPath && values.repo)
          replayArgs.push('--corpus', corpusPath, '--repo', path.resolve(io.cwd, values.repo));
        if (values['base-commit']) replayArgs.push('--base-commit', values['base-commit']);
        replayArgs.push('--output', outputPath, '--checker', checker);
        const result = await execFile(options.orchBinary ?? 'orch', replayArgs, {
          cwd: io.cwd,
          env: safeEnv,
          maxBuffer: 1_000_000,
        });
        artifact = await load(outputPath);
        if (result.stderr.trim()) io.stderr(redactText(result.stderr).redacted);
      }
      io.stdout(
        JSON.stringify({
          status:
            values.checker || values.corpus || values['with-skills']
              ? 'candidate-recorded'
              : 'replayed',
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
        load(path.resolve(io.cwd, values.baseline)),
        load(path.resolve(io.cwd, values.candidate)),
      ]);
      const index = (artifact: ReplayArtifact) =>
        new Map(artifact.runs.map((run) => [run.run_id, run]));
      const before = index(baseline);
      const after = index(candidate);
      const shared = [...before.keys()].filter((id) => after.has(id)).sort();
      if (
        shared.length !== baseline.runs.length ||
        shared.length !== candidate.runs.length ||
        shared.some((id) => {
          const a = before.get(id)!;
          const b = after.get(id)!;
          return (
            a.base_commit !== b.base_commit ||
            a.policy_version !== b.policy_version ||
            a.skill_version !== b.skill_version ||
            digest(a.context_snapshot) !== digest(b.context_snapshot) ||
            digest(a.acceptance) !== digest(b.acceptance) ||
            a.diff !== b.diff ||
            digest(a.plan) !== digest(b.plan) ||
            a.task_id !== b.task_id
          );
        })
      )
        throw new Error(
          'Replay inputs differ; baseline and candidate must share frozen run inputs.',
        );
      const recall = (artifact: ReplayArtifact) => {
        const hasLiveResults = artifact.runs.some((run) => run.checker_results !== undefined);
        if (hasLiveResults) {
          const defects = artifact.runs.filter(
            (run) => run.kind === 'defect' || run.expected_defects.length > 0,
          );
          return defects.length
            ? defects.filter((run) =>
                run.checker_results?.some((value) => {
                  if (typeof value !== 'object' || value === null) return false;
                  const result = (value as Record<string, unknown>)['result'];
                  return (
                    typeof result === 'object' &&
                    result !== null &&
                    (result as Record<string, unknown>)['verdict'] === 'REJECTED_WITH_EVIDENCE'
                  );
                }),
              ).length / defects.length
            : null;
        }
        const expected = artifact.runs.flatMap((run) => run.expected_defects);
        const found = artifact.runs.flatMap((run) => run.reported_defects);
        return expected.length
          ? expected.filter((id) => found.includes(id)).length / expected.length
          : null;
      };
      const falsePositives = (artifact: ReplayArtifact) =>
        artifact.runs.filter((run) => {
          const liveFalsePositive =
            run.kind === 'clean' &&
            run.checker_results?.some((value) => {
              if (typeof value !== 'object' || value === null) return false;
              const result = (value as Record<string, unknown>)['result'];
              return (
                typeof result === 'object' &&
                result !== null &&
                (result as Record<string, unknown>)['verdict'] === 'REJECTED_WITH_EVIDENCE'
              );
            });
          return liveFalsePositive || run.clean_control_reported;
        }).length;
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
    io.stderr(
      `[mb eval] ${redactText(error instanceof Error ? error.message : 'Evaluation failed').redacted}\n`,
    );
    return error instanceof Error && error.message.startsWith('Usage:') ? EXIT_USAGE : EXIT_FAILURE;
  }
}

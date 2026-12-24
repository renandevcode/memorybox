#!/usr/bin/env node
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  DEFAULT_MIN_ACCURACY,
  formatContextCompileEvalReportText,
  formatEvalReportText,
  loadContextCompileEvalDataset,
  loadGoldenEvalDataset,
  runContextCompileEval,
  runGoldenEval,
} from './eval/index.js';

const USAGE = `Usage: pnpm eval [options]

Options:
  --dataset <path>          Path to golden eval JSON dataset (default: evals/golden-30.json)
  --compile-dataset <path>  Path to context.compile eval dataset (default: evals/context-compile-b0.json)
  --min-accuracy <0..1>     Minimum global accuracy for Kill Gate (default: ${DEFAULT_MIN_ACCURACY})
  --json                    Output structured JSON report
  --verbose                 Include per-case status rows in text output
  -h, --help                Show this help message
`;

function resolveDefaultDatasetPath(filename: string): string {
  const currentFile = fileURLToPath(import.meta.url);
  // packages/daemon/dist/eval-bin.js -> repo root is ../../../
  const repoRoot = path.resolve(path.dirname(currentFile), '..', '..', '..');
  return path.join(repoRoot, 'evals', filename);
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const cliArgs = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs;

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: cliArgs,
      options: {
        dataset: { type: 'string' },
        'compile-dataset': { type: 'string' },
        'min-accuracy': { type: 'string' },
        json: { type: 'boolean', default: false },
        verbose: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      allowPositionals: false,
      strict: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Invalid arguments: ${message}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  if (parsed.values.help === true) {
    process.stdout.write(USAGE);
    return;
  }

  const datasetPath =
    typeof parsed.values.dataset === 'string' && parsed.values.dataset.length > 0
      ? path.resolve(parsed.values.dataset)
      : resolveDefaultDatasetPath('golden-30.json');

  const compileDatasetPath =
    typeof parsed.values['compile-dataset'] === 'string' &&
    parsed.values['compile-dataset'].length > 0
      ? path.resolve(parsed.values['compile-dataset'])
      : resolveDefaultDatasetPath('context-compile-b0.json');

  let minAccuracy = DEFAULT_MIN_ACCURACY;
  if (typeof parsed.values['min-accuracy'] === 'string') {
    const parsedNum = Number(parsed.values['min-accuracy']);
    if (!Number.isFinite(parsedNum) || parsedNum < 0 || parsedNum > 1) {
      process.stderr.write(
        `Invalid --min-accuracy value "${parsed.values['min-accuracy']}". Expected a number in [0, 1].\n`,
      );
      process.exitCode = 2;
      return;
    }
    minAccuracy = parsedNum;
  }

  const loaded = await loadGoldenEvalDataset(datasetPath);
  if (!loaded.ok) {
    process.stderr.write(`Error [${loaded.error.code}]: ${loaded.error.message}\n`);
    if (loaded.error.details !== undefined) {
      process.stderr.write(`${JSON.stringify(loaded.error.details, null, 2)}\n`);
    }
    process.exitCode = 2;
    return;
  }

  const loadedCompile = await loadContextCompileEvalDataset(compileDatasetPath);
  if (!loadedCompile.ok) {
    process.stderr.write(`Error [${loadedCompile.error.code}]: ${loadedCompile.error.message}\n`);
    if (loadedCompile.error.details !== undefined) {
      process.stderr.write(`${JSON.stringify(loadedCompile.error.details, null, 2)}\n`);
    }
    process.exitCode = 2;
    return;
  }

  const reportResult = await runGoldenEval({
    dataset: loaded.value,
    datasetPath,
    minAccuracy,
  });
  if (!reportResult.ok) {
    process.stderr.write(`Error [${reportResult.error.code}]: ${reportResult.error.message}\n`);
    process.exitCode = 2;
    return;
  }

  const compileReportResult = await runContextCompileEval({
    dataset: loadedCompile.value,
    datasetPath: compileDatasetPath,
  });
  if (!compileReportResult.ok) {
    process.stderr.write(
      `Error [${compileReportResult.error.code}]: ${compileReportResult.error.message}\n`,
    );
    process.exitCode = 2;
    return;
  }

  const report = reportResult.value;
  const compileReport = compileReportResult.value;
  const combinedGatePassed = report.gate_passed && compileReport.gate_passed;

  if (parsed.values.json === true) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ...report,
          context_compile: compileReport,
          gate_passed: combinedGatePassed,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    const verbose = parsed.values.verbose === true;
    process.stdout.write(
      `${formatEvalReportText(report, { verbose })}\n\n${formatContextCompileEvalReportText(compileReport, { verbose })}\n`,
    );
  }

  if (!combinedGatePassed) {
    process.exitCode = 1;
  }
}

void main();

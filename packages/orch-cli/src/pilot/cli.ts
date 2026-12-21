import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { realpath } from 'node:fs/promises';
import { runGit } from '@memorybox/orch-runtime';
import type { OrchCliIO } from '../cli.js';
import { locked } from './checkpoint.js';
import { DEFAULT_SEED, loadManifest, schedule } from './manifest.js';
import { estimate, outputDirectory } from './preflight.js';
import { runPilot } from './run.js';

export async function runPilotCli(args: readonly string[], io: OrchCliIO): Promise<number> {
  if (process.env['MEMORYBOX_ROLE'] === 'executor') return 1;
  try {
    const { values } = parseArgs({
      args: [...args],
      options: {
        estimate: { type: 'boolean' },
        offline: { type: 'boolean' },
        live: { type: 'boolean' },
        resume: { type: 'boolean' },
        'confirm-retry': { type: 'boolean' },
        'output-dir': { type: 'string' },
        source: { type: 'string' },
        seed: { type: 'string' },
        'claude-model': { type: 'string' },
        'codex-model': { type: 'string' },
        'allow-external': { type: 'boolean' },
        corpus: { type: 'string' },
      },
    });
    if (
      Number(!!values.estimate) + Number(!!values.offline) + Number(!!values.live) !== 1 ||
      !values['output-dir'] ||
      (values.resume && values.estimate) ||
      (values['confirm-retry'] && !values.resume)
    )
      throw new Error(
        'Usage: orch pilot (--estimate | --offline | --live) --output-dir <path> [--resume]',
      );
    const root = (
      await runGit(values.source ?? process.cwd(), ['rev-parse', '--show-toplevel'])
    ).stdout.trim();
    const source = await realpath(root);
    const tasks = await loadManifest(path.join(source, 'tests/replay/pilot-20.manifest.json'));
    const output = await outputDirectory(values['output-dir'], source);
    const policy = {
      externalAllowed: values['allow-external'] ?? false,
      claudeModel: values['claude-model'],
      codexModel: values['codex-model'],
    };
    if (values.estimate) {
      const result = await locked(output, () => estimate(tasks, source, output, policy));
      io.stdout(JSON.stringify(result, null, 2) + '\n');
    } else {
      const result = await runPilot({
        source,
        output,
        slots: schedule(tasks, values.seed === undefined ? DEFAULT_SEED : Number(values.seed)),
        offline: values.offline ?? false,
        resume: values.resume ?? false,
        confirmRetry: values['confirm-retry'] ?? false,
        policy,
        corpusPath: values.corpus,
      });
      io.stdout(
        JSON.stringify(
          {
            mode: result.mode,
            decision: result.decision,
            completed: result.completed,
            planned: result.planned,
            coverage: result.coverage,
          },
          null,
          2,
        ) + '\n',
      );
    }
    return 0;
  } catch (err) {
    // Avoid printing arbitrary subprocess output or context URLs.
    io.stderr(`[orch pilot] ${err instanceof Error ? err.message : 'Pilot failed'}\n`);
    return 1;
  }
}

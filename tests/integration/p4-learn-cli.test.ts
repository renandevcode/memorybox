import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openOrchestratorDb } from '../../packages/orch-persistence/src/index.js';
import { afterEach, describe, expect, it } from 'vitest';
import { runOrchCli } from '../../packages/orch-cli/src/index.js';
import { PLAIN_OUT, FP_A, seedRun } from '../../packages/orch-runtime/tests/p4-seed.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('orch learn report (P4 shadow)', () => {
  it('writes redacted reports outside Git and refuses output inside a Git work tree', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-learn-'));
    dirs.push(root);
    const dbPath = path.join(root, 'state.sqlite');
    const handle = openOrchestratorDb({ dbPath, skipDiskSpaceCheck: true });
    for (let i = 1; i <= 2; i += 1) {
      seedRun(handle.db, {
        runId: `r${i}`,
        workItemId: `wi-${i}`,
        createdAt: `2026-12-0${i}T10:00:00.000Z`,
        failures: [{ fingerprint: FP_A, gateId: 'custom-gate', output: PLAIN_OUT }],
      });
    }
    handle.close();

    const out: string[] = [];
    const err: string[] = [];
    const io = { stdout: (c: string) => out.push(c), stderr: (c: string) => err.push(c) };
    const outDir = path.join(root, 'reports');
    const code = await runOrchCli(['learn', 'report', '--db', dbPath, '--output-dir', outDir], {
      io,
    });
    expect(code).toBe(0);
    expect(fs.readFileSync(path.join(outDir, 'report.md'), 'utf8')).toContain('SHADOW MODE');
    expect(JSON.parse(fs.readFileSync(path.join(outDir, 'report.json'), 'utf8')).mode).toBe(
      'shadow',
    );

    const gitRoot = path.join(root, 'repo');
    fs.mkdirSync(path.join(gitRoot, '.git'), { recursive: true });
    fs.writeFileSync(path.join(gitRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const refused = await runOrchCli(
      ['learn', 'report', '--db', dbPath, '--output-dir', path.join(gitRoot, 'out')],
      { io },
    );
    expect(refused).toBe(2);
    expect(err.join('')).toContain('Git work tree');
    expect(fs.existsSync(path.join(gitRoot, 'out'))).toBe(false);
  });
});

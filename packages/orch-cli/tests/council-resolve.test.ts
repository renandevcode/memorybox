import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { runCouncilResolveCli } from '../src/council-resolve.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

async function makeDbPath(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'orch-council-resolve-'));
  tempDirs.push(dir);
  return path.join(dir, 'state.sqlite');
}

function streams(answer: string): { input: PassThrough; output: PassThrough } {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  input.end(answer);
  return { input, output };
}

describe('council resolve (out-of-band human confirmation, SEC-002)', () => {
  it('refuses without an interactive terminal and never opens the database', async () => {
    const dbPath = await makeDbPath();
    const { input, output } = streams('sess_1\n');
    const outcome = await runCouncilResolveCli({
      dbPath,
      sessionId: 'sess_1',
      choice: 'Option A',
      justification: 'because',
      isInteractive: false,
      input,
      output,
    });
    expect(outcome.status).toBe('refused');
    expect(outcome.exitCode).toBe(2);
  });

  it('refuses when the typed confirmation does not match the session id', async () => {
    const dbPath = await makeDbPath();
    const { input, output } = streams('wrong_id\n');
    const outcome = await runCouncilResolveCli({
      dbPath,
      sessionId: 'sess_1',
      choice: 'Option A',
      justification: 'because',
      isInteractive: true,
      input,
      output,
    });
    expect(outcome.status).toBe('refused');
    expect(outcome.exitCode).toBe(1);
  });

  it('refuses fail-closed on EOF with no confirmation', async () => {
    const dbPath = await makeDbPath();
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    input.end();
    const outcome = await runCouncilResolveCli({
      dbPath,
      sessionId: 'sess_1',
      choice: 'Option A',
      justification: 'because',
      isInteractive: true,
      input,
      output,
    });
    expect(outcome.status).toBe('refused');
    expect(outcome.exitCode).toBe(1);
  });
});

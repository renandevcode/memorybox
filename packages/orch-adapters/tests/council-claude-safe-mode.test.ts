import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CouncilCliAdapter } from '../src/council-cli-adapter.js';

// F3.3: the Claude Council branch runs the authenticated `claude` CLI in --safe-mode,
// like Maker/Checker. It must not depend on ANTHROPIC_API_KEY.

const tempDirs: string[] = [];
let savedPath: string | undefined;
let savedKey: string | undefined;

beforeEach(() => {
  savedPath = process.env['PATH'];
  savedKey = process.env['ANTHROPIC_API_KEY'];
  delete process.env['ANTHROPIC_API_KEY'];
});

afterEach(async () => {
  process.env['PATH'] = savedPath;
  if (savedKey === undefined) delete process.env['ANTHROPIC_API_KEY'];
  else process.env['ANTHROPIC_API_KEY'] = savedKey;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await fs.rm(dir, { recursive: true, force: true });
  }
});

async function tempBinDir(withClaude: boolean): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'council-claude-bin-'));
  tempDirs.push(dir);
  if (withClaude) {
    const bin = path.join(dir, 'claude');
    await fs.writeFile(bin, '#!/bin/sh\nexit 0\n');
    await fs.chmod(bin, 0o755);
  }
  return dir;
}

describe('CouncilCliAdapter (anthropic) availability without API key (F3.3)', () => {
  it('is available when the claude CLI is on PATH, even with no ANTHROPIC_API_KEY', async () => {
    process.env['PATH'] = await tempBinDir(true);
    const adapter = new CouncilCliAdapter({
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-6',
    });
    await expect(adapter.available()).resolves.toBe(true);
  });

  it('is unavailable when the claude CLI is missing from PATH', async () => {
    process.env['PATH'] = await tempBinDir(false);
    const adapter = new CouncilCliAdapter({
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-6',
    });
    await expect(adapter.available()).resolves.toBe(false);
  });

  it('ignores ANTHROPIC_API_KEY entirely (a key alone does not make it available)', async () => {
    process.env['PATH'] = await tempBinDir(false);
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-should-be-ignored';
    const adapter = new CouncilCliAdapter({
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-6',
    });
    await expect(adapter.available()).resolves.toBe(false);
  });
});

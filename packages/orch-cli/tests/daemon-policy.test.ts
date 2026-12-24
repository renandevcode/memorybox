import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateExogenousChecker } from '@memorybox/orch-core';
import { loadDaemonPolicy } from '../src/daemon-policy.js';

describe('loadDaemonPolicy — agy Maker & claude exogenous Checker support', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('loads version 2 policy with agy + codex Makers and claude + agy + codex Checkers preserving SEC-006 exogeneity', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-policy-test-'));
    tempDirs.push(dir);
    await fs.writeFile(
      path.join(dir, 'policy.json'),
      JSON.stringify({
        version: 2,
        makers: [{ adapter: 'agy' }, { adapter: 'codex' }],
        checkers: [{ adapter: 'claude' }, { adapter: 'agy' }, { adapter: 'codex' }],
        concurrency: { global: 1, per_quota_pool: 1 },
      }),
      'utf8',
    );

    const loaded = await loadDaemonPolicy(dir);
    expect(loaded.makers?.map((m) => m.name)).toEqual(['agy-maker', 'codex-maker']);
    expect(loaded.checkerPool.checkers.map((c) => c.name)).toEqual([
      'claude-checker',
      'agy-checker',
      'codex-checker',
    ]);

    const agyMaker = loaded.makers!.find((m) => m.name === 'agy-maker')!;
    const claudeChecker = loaded.checkerPool.checkers.find((c) => c.name === 'claude-checker')!;
    expect(agyMaker.modelIdentity).toMatchObject({
      adapter: 'agy',
      model_provider: 'google',
      identity_verified: true,
    });
    expect(claudeChecker.modelIdentity).toMatchObject({
      adapter: 'claude',
      model_provider: 'anthropic',
      identity_verified: true,
    });

    // Exogenous pair (agy/google Maker + claude/anthropic Checker) is eligible
    expect(
      validateExogenousChecker({
        candidate: claudeChecker.modelIdentity,
        diffAuthors: [agyMaker.modelIdentity.model_provider],
      }).eligible,
    ).toBe(true);

    // Same-provider review (anthropic Maker + claude/anthropic Checker) stays forbidden (SEC-006)
    expect(
      validateExogenousChecker({
        candidate: claudeChecker.modelIdentity,
        diffAuthors: ['anthropic'],
      }).eligible,
    ).toBe(false);
  });

  it('rejects unsupported Checker adapters fail-closed', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-policy-bad-'));
    tempDirs.push(dir);
    await fs.writeFile(
      path.join(dir, 'policy.json'),
      JSON.stringify({
        version: 2,
        makers: [{ adapter: 'agy' }],
        checkers: [{ adapter: 'unknown-cli' }],
      }),
      'utf8',
    );

    await expect(loadDaemonPolicy(dir)).rejects.toThrow(
      'Supported Checker adapters are codex, agy and claude',
    );
  });
});

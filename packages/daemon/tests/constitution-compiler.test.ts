import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DefaultConstitutionHashProvider,
  END_MARKER,
  MemoryBoxDaemon,
  compileConstitution,
} from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeConstitutionFile(
  repoDir: string,
  fileName: string,
  content: string,
): Promise<void> {
  const constitutionDir = path.join(repoDir, '.memorybox', 'constitution');
  await fs.mkdir(constitutionDir, { recursive: true });
  await fs.writeFile(path.join(constitutionDir, fileName), content, 'utf8');
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Constitution Compiler', () => {
  it('compiles .memorybox/constitution/*.md in lexicographical order with deterministic hash matching DefaultConstitutionHashProvider', async () => {
    const repoDir = await makeTempDir('mb-const-clean-');
    // Write files out of order and with mixed line endings (CRLF vs LF)
    await writeConstitutionFile(repoDir, '20-security.md', '## Security\r\nNever commit secrets.');
    await writeConstitutionFile(repoDir, '00-core.md', '# Core Rules\nUse TypeScript strict.');
    await writeConstitutionFile(repoDir, '10-commits.md', '## Commits\nUse Conventional Commits.');
    // Hidden file should be ignored
    await writeConstitutionFile(repoDir, '.ignored.md', 'Should not be compiled.');

    const result = await compileConstitution({ repoPath: repoDir });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }

    expect(result.value.sourceFiles).toEqual(['00-core.md', '10-commits.md', '20-security.md']);
    expect(result.value.constitutionHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(result.value.tokenEstimate).toBeGreaterThan(0);
    expect(result.value.tokenEstimate).toBeLessThanOrEqual(result.value.maxTokens);
    expect(result.value.targets).toHaveLength(2);
    expect(
      result.value.targets.every((target) => target.status === 'created' && target.written),
    ).toBe(true);

    const agentsMd = await fs.readFile(path.join(repoDir, 'AGENTS.md'), 'utf8');
    const claudeMd = await fs.readFile(path.join(repoDir, 'CLAUDE.md'), 'utf8');
    expect(agentsMd).toBe(claudeMd);
    expect(agentsMd).toContain(`<!-- memorybox:begin hash=${result.value.constitutionHash} -->`);
    expect(agentsMd).toContain(END_MARKER);
    expect(agentsMd).not.toContain('Should not be compiled.');

    const idxCore = agentsMd.indexOf('# Core Rules');
    const idxCommits = agentsMd.indexOf('## Commits');
    const idxSecurity = agentsMd.indexOf('## Security');
    expect(idxCore).toBeGreaterThan(-1);
    expect(idxCommits).toBeGreaterThan(idxCore);
    expect(idxSecurity).toBeGreaterThan(idxCommits);

    // Exact hash parity with DefaultConstitutionHashProvider (context_bootstrap)
    const hashProvider = new DefaultConstitutionHashProvider();
    const bootstrapHash = await hashProvider.computeHash(repoDir);
    expect(bootstrapHash).toBe(result.value.constitutionHash);
  });

  it('preserves 100% of manual content outside markers and updates in-place idempotently', async () => {
    const repoDir = await makeTempDir('mb-const-manual-');
    await writeConstitutionFile(repoDir, '00-core.md', '## Rule v1\nAlways run pnpm test.');

    const manualHeader = '# Custom Team Header\n\nKeep this manual intro untouched.\n';
    await fs.writeFile(path.join(repoDir, 'AGENTS.md'), manualHeader, 'utf8');

    const first = await compileConstitution({ repoPath: repoDir });
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }

    const agentsAfterFirst = await fs.readFile(path.join(repoDir, 'AGENTS.md'), 'utf8');
    expect(agentsAfterFirst.startsWith(manualHeader)).toBe(true);
    expect(agentsAfterFirst).toContain('## Rule v1');

    // Add manual footer below the managed block
    const manualFooter = '\n## Manual Footer\nDo not lose this section!\n';
    await fs.writeFile(
      path.join(repoDir, 'AGENTS.md'),
      `${agentsAfterFirst}${manualFooter}`,
      'utf8',
    );

    // Idempotent run with unchanged constitution
    const idempotent = await compileConstitution({ repoPath: repoDir });
    expect(idempotent.ok).toBe(true);
    if (!idempotent.ok) {
      return;
    }
    expect(idempotent.value.upToDate).toBe(true);
    expect(idempotent.value.targets.every((target) => target.status === 'unchanged')).toBe(true);
    expect(idempotent.value.targets.every((target) => !target.written)).toBe(true);

    // Update constitution source and verify in-place replacement preserves header & footer verbatim
    await writeConstitutionFile(repoDir, '00-core.md', '## Rule v2\nRun pnpm test and pnpm lint.');
    const updated = await compileConstitution({ repoPath: repoDir });
    expect(updated.ok).toBe(true);
    if (!updated.ok) {
      return;
    }

    expect(updated.value.constitutionHash).not.toBe(first.value.constitutionHash);
    const agentsAfterUpdate = await fs.readFile(path.join(repoDir, 'AGENTS.md'), 'utf8');
    expect(agentsAfterUpdate.startsWith(manualHeader)).toBe(true);
    expect(agentsAfterUpdate.endsWith(manualFooter)).toBe(true);
    expect(agentsAfterUpdate).toContain('## Rule v2');
    expect(agentsAfterUpdate).not.toContain('## Rule v1');
    expect(agentsAfterUpdate).toContain(
      `<!-- memorybox:begin hash=${updated.value.constitutionHash} -->`,
    );
  });

  it('deduplicates symlinked CLAUDE.md -> AGENTS.md without destroying the symlink (existing and dangling)', async () => {
    const repoDir = await makeTempDir('mb-const-symlink-');
    await writeConstitutionFile(repoDir, '00-core.md', '# Symlink Safe\nPreserve symlinks.');

    // Dangling symlink CLAUDE.md -> AGENTS.md before AGENTS.md exists
    const claudePath = path.join(repoDir, 'CLAUDE.md');
    const agentsPath = path.join(repoDir, 'AGENTS.md');
    await fs.symlink('AGENTS.md', claudePath);

    const first = await compileConstitution({ repoPath: repoDir });
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }

    expect(first.value.targets).toHaveLength(1);
    const [singleTarget] = first.value.targets;
    expect(singleTarget?.relativePhysicalPath).toBe('AGENTS.md');
    expect(singleTarget?.logicalTargets).toEqual(['AGENTS.md', 'CLAUDE.md']);
    expect(singleTarget?.deduplicatedSymlinks).toEqual(['CLAUDE.md']);
    expect(singleTarget?.written).toBe(true);

    // Verify symlink is still intact and readable
    const lstatAfter = await fs.lstat(claudePath);
    expect(lstatAfter.isSymbolicLink()).toBe(true);
    expect(await fs.readlink(claudePath)).toBe('AGENTS.md');

    const agentsContent = await fs.readFile(agentsPath, 'utf8');
    const claudeContent = await fs.readFile(claudePath, 'utf8');
    expect(claudeContent).toBe(agentsContent);

    // Second compile with existing symlinked file updates cleanly and keeps symlink intact
    await writeConstitutionFile(repoDir, '00-core.md', '# Symlink Safe v2\nUpdated rules.');
    const second = await compileConstitution({ repoPath: repoDir });
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    expect(second.value.targets).toHaveLength(1);
    expect((await fs.lstat(claudePath)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(claudePath, 'utf8')).toContain('# Symlink Safe v2');
  });

  it('rejects symlinks escaping the repository root', async () => {
    const repoDir = await makeTempDir('mb-const-escape-');
    const outsideDir = await makeTempDir('mb-const-outside-');
    const outsideFile = path.join(outsideDir, 'secret.md');
    await fs.writeFile(outsideFile, 'outside', 'utf8');

    await writeConstitutionFile(repoDir, '00-core.md', '# Rules\nStay inside repo.');
    await fs.symlink(outsideFile, path.join(repoDir, 'CLAUDE.md'));

    const result = await compileConstitution({ repoPath: repoDir });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('SYMLINK_ESCAPE');
    expect(await fs.readFile(outsideFile, 'utf8')).toBe('outside');
  });

  it('supports dryRun and check modes accurately when targets drift', async () => {
    const repoDir = await makeTempDir('mb-const-check-');
    await writeConstitutionFile(repoDir, '00-core.md', '# CI Check\nKeep compiled files synced.');

    // Dry-run writes nothing
    const dry = await compileConstitution({ repoPath: repoDir, dryRun: true });
    expect(dry.ok).toBe(true);
    if (!dry.ok) {
      return;
    }
    expect(dry.value.upToDate).toBe(false);
    expect(dry.value.targets.every((target) => !target.written)).toBe(true);
    await expect(fs.access(path.join(repoDir, 'AGENTS.md'))).rejects.toThrow();

    // Check before compile reports drift
    const checkBefore = await compileConstitution({ repoPath: repoDir, check: true });
    expect(checkBefore.ok).toBe(true);
    if (!checkBefore.ok) {
      return;
    }
    expect(checkBefore.value.upToDate).toBe(false);
    expect(checkBefore.value.driftedTargets).toEqual(['AGENTS.md', 'CLAUDE.md']);

    // Actual compile
    const compiled = await compileConstitution({ repoPath: repoDir });
    expect(compiled.ok).toBe(true);

    // Check after compile is up-to-date
    const checkClean = await compileConstitution({ repoPath: repoDir, check: true });
    expect(checkClean.ok).toBe(true);
    if (!checkClean.ok) {
      return;
    }
    expect(checkClean.value.upToDate).toBe(true);
    expect(checkClean.value.driftedTargets).toEqual([]);

    // Edit source -> check detects drift without overwriting files
    await writeConstitutionFile(repoDir, '00-core.md', '# CI Check\nChanged rule!');
    const checkAfterEdit = await compileConstitution({ repoPath: repoDir, check: true });
    expect(checkAfterEdit.ok).toBe(true);
    if (!checkAfterEdit.ok) {
      return;
    }
    expect(checkAfterEdit.value.upToDate).toBe(false);
    expect(await fs.readFile(path.join(repoDir, 'AGENTS.md'), 'utf8')).not.toContain(
      'Changed rule!',
    );
  });

  it('rejects token budget overflow, corrupted markers, and reserved markers in source files', async () => {
    // 1. Budget overflow
    const budgetRepo = await makeTempDir('mb-const-budget-');
    await writeConstitutionFile(budgetRepo, '00-large.md', 'A'.repeat(2000));
    const overBudget = await compileConstitution({ repoPath: budgetRepo, maxTokens: 100 });
    expect(overBudget.ok).toBe(false);
    if (!overBudget.ok) {
      expect(overBudget.error.code).toBe('CONSTITUTION_BUDGET_EXCEEDED');
    }
    await expect(fs.access(path.join(budgetRepo, 'AGENTS.md'))).rejects.toThrow();

    // 2. Corrupted markers in existing target
    const corruptRepo = await makeTempDir('mb-const-corrupt-');
    await writeConstitutionFile(corruptRepo, '00-core.md', '# Valid\nRule.');
    const brokenContent = '# Header\n<!-- memorybox:begin hash=sha256:abc -->\nUnclosed block\n';
    await fs.writeFile(path.join(corruptRepo, 'AGENTS.md'), brokenContent, 'utf8');
    const corruptResult = await compileConstitution({ repoPath: corruptRepo });
    expect(corruptResult.ok).toBe(false);
    if (!corruptResult.ok) {
      expect(corruptResult.error.code).toBe('CORRUPTED_MARKERS');
    }
    // Original file untouched and CLAUDE.md not partially written
    expect(await fs.readFile(path.join(corruptRepo, 'AGENTS.md'), 'utf8')).toBe(brokenContent);
    await expect(fs.access(path.join(corruptRepo, 'CLAUDE.md'))).rejects.toThrow();

    // 3. Reserved markers inside source file
    const reservedRepo = await makeTempDir('mb-const-reserved-');
    await writeConstitutionFile(
      reservedRepo,
      '00-bad.md',
      'Do not include <!-- memorybox:end --> inside source.',
    );
    const reservedResult = await compileConstitution({ repoPath: reservedRepo });
    expect(reservedResult.ok).toBe(false);
    if (!reservedResult.ok) {
      expect(reservedResult.error.code).toBe('INVALID_CONSTITUTION_MARKER');
    }
  });

  it('restricts Daemon internal UDS reindex method strictly to cli sessions', async () => {
    const tmpDir = await makeTempDir('mb-d-reidx-');
    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(tmpDir, 'personal'),
      dbPath: path.join(tmpDir, 'index.sqlite'),
      socketPath: path.join(tmpDir, 'd.sock'),
      tokenStorePath: path.join(tmpDir, 'tokens.json'),
    });

    const started = await daemon.start();
    expect(started.ok).toBe(true);

    try {
      const agentIssued = await daemon.tokenStore.issueToken({
        client_kind: 'claude-code',
        user_id: 'user-1',
        allowed_scopes: ['personal'],
      });
      expect(agentIssued.ok).toBe(true);
      if (!agentIssued.ok) {
        return;
      }

      // Send raw NDJSON reindex request using an agent token -> must be FORBIDDEN
      const { createConnection } = await import('node:net');
      const response = await new Promise<string>((resolve, reject) => {
        const socket = createConnection({ path: daemon.socketPath });
        let buf = '';
        socket.once('connect', () => {
          socket.write(
            `${JSON.stringify({
              id: 'req-1',
              token: agentIssued.value.rawToken,
              method: 'reindex',
              params: {},
            })}\n`,
          );
        });
        socket.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          if (buf.includes('\n')) {
            socket.destroy();
            resolve(buf.trim());
          }
        });
        socket.once('error', reject);
      });

      const parsed = JSON.parse(response) as { ok: boolean; error?: { code: string } };
      expect(parsed.ok).toBe(false);
      expect(parsed.error?.code).toBe('FORBIDDEN');
    } finally {
      await daemon.stop();
    }
  });
});

import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../../packages/cli/src/cli.js';
import {
  SKILL_LOCK_FILENAME,
  SkillLockSchema,
  SkillPackManifestSchema,
  type SkillPackManifest,
  type PlanSpec,
} from '../../packages/contracts/src/index.js';
import {
  SkillPackCache,
  parseSkillDocument,
  resolveSkills,
  skillSigningPayload,
  type SkillPackBundle,
} from '../../packages/core/src/index.js';
import { MemoryBoxDaemon, getDefaultDaemonPaths } from '../../packages/daemon/src/index.js';
import { FakeAdapter } from '../../packages/orch-adapters/src/index.js';
import {
  OrchestratorRepository,
  openOrchestratorDb,
} from '../../packages/orch-persistence/src/index.js';
import { computeCanonicalSpecHash } from '../../packages/orch-core/src/index.js';
import {
  ContextCompilerClient,
  EXECUTOR_SKILL_DIR,
  OrchestratorRunner,
  buildExecutorSandboxCommand,
  buildOfflineFallbackContext,
  probeBwrapAvailability,
  runGit,
} from '../../packages/orch-runtime/src/index.js';
import {
  stageSkillGuidance,
  releaseSkillGuidance,
} from '../../packages/orch-runtime/src/skill-packs.js';

const keys = generateKeyPairSync('ed25519');

function bundle(
  changes: Partial<SkillPackManifest> = {},
  text = 'Identify acceptance checks before editing.\n',
): SkillPackBundle {
  const file = 'skills/planning.md';
  const manifest: SkillPackManifest = {
    schema_version: 1,
    pack_id: 'engineering',
    scope: 'corporate',
    version: '1.0.0',
    release_sequence: 1,
    expires_at: '2099-01-01T00:00:00Z',
    compatible_agents: ['claude', 'codex', 'agy'],
    signing_key_id: 'engineering-release',
    revoked_versions: [],
    skills: [
      { id: 'planning', path: file, sha256: createHash('sha256').update(text).digest('hex') },
    ],
    ...changes,
  };
  return {
    manifest,
    files: { [file]: text },
    origin: 'git:' + 'a'.repeat(40),
    signature: sign(null, skillSigningPayload(manifest), keys.privateKey).toString('base64'),
  };
}

describe('signed Skill Packs v0', () => {
  let root: string;
  let base: string;
  let source: string;
  let cache: SkillPackCache;
  let daemon: MemoryBoxDaemon | undefined;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-skill-test-'));
    base = path.join(root, 'mb');
    source = path.join(root, 'git');
    await fs.mkdir(base);
    await fs.writeFile(
      path.join(base, 'skills-trust.json'),
      JSON.stringify({
        keys: ['repo', 'project', 'team', 'corporate'].map((scope) => ({
          scope,
          pack_id: 'engineering',
          key_id: 'engineering-release',
          public_key_pem: keys.publicKey.export({ format: 'pem', type: 'spki' }),
        })),
      }),
    );
    cache = new SkillPackCache(base, () => new Date('2026-12-22T00:00:00Z'));
  });

  afterEach(async () => {
    if (daemon !== undefined) await daemon.stop();
    daemon = undefined;
    await fs.rm(root, { recursive: true, force: true });
  });

  async function cli(args: string[], cwd = root) {
    let stdout = '';
    let stderr = '';
    const code = await runCli([...args, '--base-dir', base], {
      cwd,
      env: process.env,
      stdout: (value) => {
        stdout += value;
      },
      stderr: (value) => {
        stderr += value;
      },
    });
    return { code, stdout, stderr };
  }

  async function initGit(directory: string) {
    await fs.mkdir(directory, { recursive: true });
    await runGit(directory, ['init', '-q']);
    await runGit(directory, ['config', 'user.email', 'fixture@example.org']);
    await runGit(directory, ['config', 'user.name', 'Skill Fixture']);
  }

  async function publish(input: SkillPackBundle) {
    const pack = path.join(source, 'pack');
    await fs.mkdir(path.join(pack, 'skills'), { recursive: true });
    await fs.writeFile(path.join(pack, 'manifest.json'), JSON.stringify(input.manifest));
    await fs.writeFile(path.join(pack, 'manifest.sig'), input.signature);
    for (const [file, text] of Object.entries(input.files))
      await fs.writeFile(path.join(pack, file), text);
  }

  async function commit() {
    await runGit(source, ['add', '--all']);
    await runGit(source, ['commit', '-qm', 'publish']);
  }

  it('installs Git releases and retains a verified cache offline after failed updates', async () => {
    await initGit(source);
    const good = bundle();
    await publish(good);
    await commit();
    expect(await cli(['sync', '--skills-only', '--skills-source', source])).toMatchObject({
      code: 0,
    });
    const [initial] = await cache.selected();
    expect(initial?.manifest.release_sequence).toBe(1);
    await publish({ ...good, manifest: { ...good.manifest, release_sequence: 2 } });
    await commit();
    expect(await cli(['sync', '--skills-only', '--skills-source', source])).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('signature'),
    });
    await publish({
      ...bundle({ release_sequence: 2 }),
      files: { 'skills/planning.md': 'Changed bytes' },
    });
    await commit();
    expect(await cli(['sync', '--skills-only', '--skills-source', source])).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('SHA-256'),
    });
    expect(
      await cli(['sync', '--skills-only', '--skills-source', path.join(root, 'unavailable')]),
    ).toMatchObject({ code: 1 });
    expect(await cli(['sync', '--skills-only'])).toMatchObject({
      code: 0,
      stdout: 'Verified Skill Packs: 1\n',
    });
    expect(await cache.selected()).toEqual([initial]);
  });

  it('rejects capabilities, prohibited paths, executable files, symlinks and undeclared payloads', async () => {
    const good = bundle();
    for (const field of ['scripts', 'hooks', 'mcp_servers']) {
      await expect(
        cache.install({ ...good, manifest: { ...good.manifest, [field]: {} } }),
      ).rejects.toThrow();
    }
    for (const file of ['../escape.md', '/etc/hosts', 'skills/../escape.md', 'skills/run.sh']) {
      const skill = good.manifest.skills[0]!;
      await expect(cache.install(bundle({ skills: [{ ...skill, path: file }] }))).rejects.toThrow();
    }
    await expect(cache.install(bundle({}, '#!/bin/sh\necho unexpected\n'))).rejects.toThrow(
      'executable',
    );
    await expect(cache.install(bundle({}, '---\nhooks: []\n---\n'))).rejects.toThrow('frontmatter');
    await expect(cache.install(bundle({ expires_at: '2026-12-21T00:00:00Z' }))).rejects.toThrow(
      'expired',
    );

    await initGit(source);
    await publish(good);
    const file = path.join(source, 'pack/skills/planning.md');
    await fs.chmod(file, 0o755);
    await commit();
    const args = ['sync', '--skills-only', '--skills-source', source];
    expect(await cli(args)).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('non-executable'),
    });
    await fs.unlink(file);
    await fs.symlink('../../outside.md', file);
    await commit();
    expect(await cli(args)).toMatchObject({ code: 1, stderr: expect.stringContaining('regular') });
    await fs.unlink(file);
    await publish(good);
    await fs.writeFile(path.join(source, 'pack/skills/extra.md'), 'Undeclared instructions');
    await commit();
    expect(await cli(args)).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('undeclared'),
    });
    expect(await cache.selected()).toEqual([]);
  });

  it('applies sequence and version rules, preserves pins, and revokes older content permanently', async () => {
    const pin1 = await cache.install(bundle());
    const pin2 = await cache.install(bundle({ version: '2.0.0', release_sequence: 2 }));
    await expect(cache.install(bundle())).rejects.toThrow('sequence');
    await expect(cache.install(bundle({ version: '1.1.0', release_sequence: 3 }))).rejects.toThrow(
      'previously approved',
    );
    await expect(
      cache.install(bundle({ release_sequence: 3 }, 'Different guidance')),
    ).rejects.toThrow('immutable');
    await expect(cache.install(bundle({ release_sequence: 3 }))).resolves.toEqual(pin1);
    expect((await cache.selected())[0]?.pin).toEqual(pin1);

    await cache.install(bundle({ release_sequence: 4, revoked_versions: ['2.0.0'] }));
    await expect(cache.selected({ schema_version: 1, packs: [pin2] })).rejects.toThrow('revoked');
    await expect(cache.install(bundle({ version: '2.0.0', release_sequence: 5 }))).rejects.toThrow(
      'permanent',
    );
    const installA = cache.install(
      bundle({ version: '3.0.0', release_sequence: 5, revoked_versions: ['2.0.0'] }),
    );
    const installB = cache.install(
      bundle({ version: '4.0.0', release_sequence: 6, revoked_versions: ['2.0.0'] }),
    );
    await Promise.allSettled([installA, installB]);
    expect((await cache.selected())[0]?.manifest.release_sequence).toBe(6);
  });

  it('explains pin, agent, precedence and conflicts and surfaces cache corruption in doctor', async () => {
    for (const scope of ['corporate', 'team', 'project', 'repo'] as const) {
      await cache.install(
        bundle(
          { scope, compatible_agents: scope === 'repo' ? ['claude'] : ['claude', 'codex'] },
          'Guidance from ' + scope + '\n',
        ),
      );
    }
    const args = ['skills', 'explain', 'planning', '--agent'];
    expect(await cli([...args, 'claude'])).toMatchObject({
      code: 0,
      stdout: expect.stringMatching(
        /engineering \| 1\.0\.0 \| repo \| sha256:[a-f0-9]{64} \| git:/,
      ),
    });
    const codex = await cli([...args, 'codex']);
    expect(codex.stdout).toContain('engineering | 1.0.0 | project');
    expect(codex.stdout).toContain('Conflict: engineering | 1.0.0 | team');
    expect(codex.stdout).toContain('repo > project > team > corporate');
    expect(codex.stdout).not.toContain(' | repo | ');
    await initGit(source);
    expect(await cli(['skills', 'lock', 'corporate/engineering'], source)).toMatchObject({
      code: 0,
    });
    expect((await cli([...args, 'claude'], source)).stdout).toContain(
      'engineering | 1.0.0 | corporate',
    );
    const cacheEntry = path.join(base, 'skill-packs/corporate/engineering/0000000000000001.json');
    expect((await fs.stat(cacheEntry)).mode & 0o777).toBe(0o400);
    await fs.chmod(cacheEntry, 0o600);
    await fs.writeFile(cacheEntry, '{}');
    expect((await cli(['doctor', '--json'], source)).stdout).toMatch(
      /"id": "skill_packs",[\s\S]+?"status": "fail"/,
    );
  });

  it('resolves verified pins over authenticated daemon UDS and stages only the winning text', async () => {
    const corporate = await cache.install(bundle());
    const project = await cache.install(bundle({ scope: 'project' }, 'Project instructions\n'));
    await initGit(source);
    expect(
      await cli(['skills', 'lock', 'corporate/engineering', 'project/engineering'], source),
    ).toMatchObject({ code: 0 });
    const lock = SkillLockSchema.parse(
      JSON.parse(await fs.readFile(path.join(source, SKILL_LOCK_FILENAME), 'utf8')),
    );
    const paths = getDefaultDaemonPaths(base);
    daemon = new MemoryBoxDaemon({
      ...paths,
      codeDbPath: null,
    });
    const started = await daemon.start();
    if (!started.ok) throw started.error;
    const token = await daemon.tokenStore.issueToken({
      client_kind: 'orchestrator',
      user_id: 'orch',
      allowed_scopes: ['project'],
      capabilities: ['context:compile'],
    });
    const worker = await daemon.tokenStore.issueToken({
      client_kind: 'codex',
      user_id: 'worker',
      allowed_scopes: ['project'],
    });
    if (!token.ok || !worker.ok) throw new Error('Unable to create fixture daemon credentials');
    const client = new ContextCompilerClient({
      token: token.value.rawToken,
      socketPath: paths.socketPath,
    });
    const unauthorized = new ContextCompilerClient({
      token: worker.value.rawToken,
      socketPath: paths.socketPath,
    });
    await expect(unauthorized.resolveSkills(lock, 'codex')).rejects.toThrow('Orchestrator session');
    const resolved = await client.resolveSkills(lock, 'codex');
    const mounted = await stageSkillGuidance(path.join(root, 'mounted'), lock, resolved);
    expect(mounted?.digests).toEqual([project.digest]);
    expect(mounted?.digests).not.toContain(corporate.digest);
    expect(await fs.readFile(path.join(root, 'mounted/planning.md'), 'utf8')).toBe(
      'Project instructions\n',
    );
    await releaseSkillGuidance(mounted);
    await expect(fs.stat(path.join(root, 'mounted'))).rejects.toMatchObject({ code: 'ENOENT' });

    await fs.writeFile(path.join(source, 'app.txt'), 'base');
    await commit();
    const baseSha = (await runGit(source, ['rev-parse', 'HEAD'])).stdout.trim();
    // The interactive checkout can drift. Only the approved Git object should be read.
    await fs.writeFile(path.join(source, SKILL_LOCK_FILENAME), '{}');
    const plan: PlanSpec = {
      schema_version: 1,
      plan_id: 'skill-plan',
      version: 1,
      repo_path: source,
      base_ref: (await runGit(source, ['branch', '--show-current'])).stdout.trim(),
      base_sha: baseSha,
      constraints: [],
      authorized_effects: [],
      tasks: [
        {
          id: 'update',
          title: 'Update the fixture',
          objective: 'Update app.txt',
          depends_on: [],
          non_goals: [],
          touches_paths: ['app.txt'],
          forbidden_paths: [],
          acceptance: [{ cmd: 'file_exists', args: { path: 'app.txt' }, required: true }],
          authorized_effects: [],
          max_repair_attempts: 1,
          max_model_calls: 2,
          max_idle_minutes: 1,
          max_wall_minutes: 1,
        },
      ],
    };
    const orchestratorHome = path.join(root, 'orch');
    const db = openOrchestratorDb({ orchestratorHome });
    try {
      const repo = new OrchestratorRepository(db.db);
      repo.importPlan(plan, computeCanonicalSpecHash(plan), []);
      const [run] = repo.listTaskRuns(plan.plan_id);
      if (run === undefined) throw new Error('Missing test run');
      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome,
        contextClient: {
          resolveSkills: client.resolveSkills.bind(client),
          compile: async (_request, fallback) => buildOfflineFallbackContext(fallback),
        },
        maker: new FakeAdapter({
          handler: async (ctx) => {
            if (ctx.skillGuidanceDir === undefined) throw new Error('Missing execution guidance');
            expect(await fs.readFile(path.join(ctx.skillGuidanceDir, 'planning.md'), 'utf8')).toBe(
              'Project instructions\n',
            );
            return { edits: [{ path: 'app.txt', content: 'updated' }] };
          },
        }),
        allowDirectIntegration: true,
      });
      await runner.executeSingleAttemptCycle(run.run_id);
      const receipt = db.db
        .prepare('SELECT skill_pack_digests FROM attempt_receipts WHERE run_id = ?')
        .get(run.run_id);
      expect(receipt).toEqual({ skill_pack_digests: JSON.stringify([project.digest]) });
      expect(await fs.readdir(path.join(orchestratorHome, 'skill-mounts'))).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('supports standardized SKILL.md YAML frontmatter, rejects disallowed keys/tags, preserves progressive discovery & revocation, and validates skill-pack-v0 fixture', async () => {
    const validFrontmatterSkill = `---
name: Release Hygiene
description: Verify deterministic gates and zero spec leaks before releasing.
tags:
  - release
  - security
category: engineering
applies_to:
  - packages/daemon/**
---

# Release Hygiene

Run build, typecheck, lint, tests, and eval before publishing.
`;
    const pinV1 = await cache.install(bundle({ version: '1.0.0' }, validFrontmatterSkill));
    const selected = await cache.selected();
    const resolved = resolveSkills(selected, 'claude');
    const winner = resolved.get('planning')?.[0];
    expect(winner).toBeDefined();
    expect(winner?.name).toBe('Release Hygiene');
    expect(winner?.description).toBe(
      'Verify deterministic gates and zero spec leaks before releasing.',
    );
    expect(winner?.frontmatter?.tags).toEqual(['release', 'security']);
    expect(winner?.body).toContain(
      'Run build, typecheck, lint, tests, and eval before publishing.',
    );
    expect(winner?.text).toBe(validFrontmatterSkill);

    // Reject disallowed frontmatter keys, YAML tags/anchors, missing required fields, empty body, and executable body
    const invalidFrontmatterCases = [
      '---\nname: Bad\ndescription: Disallowed key\nhooks:\n  - pre-commit\n---\n\nBody\n',
      '---\nname: Bad\ndescription: Disallowed tools\ntools: [bash]\n---\n\nBody\n',
      '---\nname: !!js/function "function(){}"\ndescription: YAML tag attack\n---\n\nBody\n',
      '---\nname: &a Anchor\ndescription: *a\n---\n\nBody\n',
      '---\nname: Missing Description\n---\n\nBody\n',
      '---\nname: Empty Body\ndescription: No body after delimiter\n---\n\n   \n',
      '---\nname: Shebang Body\ndescription: Executable body\n---\n\n#!/bin/sh\nrm -rf /\n',
      '---\nname: Unterminated\ndescription: Missing closing marker\n',
    ];
    for (const bad of invalidFrontmatterCases) {
      await expect(
        cache.install(bundle({ version: '1.1.0', release_sequence: 2 }, bad)),
      ).rejects.toThrow();
    }

    // Tampered bytes fail SHA-256 verification and revocation still permanently blocks pinned version
    await expect(
      cache.install({
        ...bundle({ version: '2.0.0', release_sequence: 2 }, validFrontmatterSkill),
        files: { 'skills/planning.md': validFrontmatterSkill + '\n# Tampered\n' },
      }),
    ).rejects.toThrow('SHA-256');

    await cache.install(
      bundle(
        { version: '2.0.0', release_sequence: 2, revoked_versions: ['1.0.0'] },
        validFrontmatterSkill + '\nUpdated v2 guidance.\n',
      ),
    );
    await expect(cache.selected({ schema_version: 1, packs: [pinV1] })).rejects.toThrow('revoked');

    // Validate the real repository fixture packages/contracts/fixtures/skill-pack-v0/
    const fixturePackDir = path.resolve(
      process.cwd(),
      'packages/contracts/fixtures/skill-pack-v0/pack',
    );
    const fixtureManifest = SkillPackManifestSchema.parse(
      JSON.parse(await fs.readFile(path.join(fixturePackDir, 'manifest.json'), 'utf8')),
    );
    expect(fixtureManifest.skills.length).toBeGreaterThanOrEqual(3);
    for (const skillEntry of fixtureManifest.skills) {
      const content = await fs.readFile(path.join(fixturePackDir, skillEntry.path), 'utf8');
      expect(createHash('sha256').update(content).digest('hex')).toBe(skillEntry.sha256);
      const parsedDoc = parseSkillDocument(content, skillEntry.id);
      expect(parsedDoc.frontmatter).not.toBeNull();
      expect(parsedDoc.name.length).toBeGreaterThan(0);
      expect(parsedDoc.description.length).toBeGreaterThan(0);
    }
  });
});

it.skipIf(!probeBwrapAvailability().available)(
  'binds only verified skill guidance read-only inside bwrap',
  async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-skills-bwrap-'));
    try {
      const orch = path.join(directory, 'orch');
      const worktree = path.join(directory, 'worktree');
      const guidance = path.join(orch, 'guidance');
      const empty = path.join(directory, 'empty');
      await fs.mkdir(guidance, { recursive: true });
      await fs.mkdir(worktree);
      await fs.mkdir(empty);
      const file = path.join(guidance, 'planning.md');
      await fs.writeFile(file, 'Signed guidance\n');
      await fs.writeFile(path.join(orch, 'state.sqlite'), 'hidden');
      const spec = buildExecutorSandboxCommand({
        worktreeDir: worktree,
        emptyRoDir: empty,
        maskDirs: [orch],
        skillGuidanceDir: guidance,
        command: [
          '/bin/sh',
          '-c',
          'cat "$1/planning.md" && ! touch "$1/new.md" && ! test -e "$2/state.sqlite"',
          'skill-mount-test',
          EXECUTOR_SKILL_DIR,
          orch,
        ],
      });
      const run = spawnSync(spec.executable, spec.argv, {
        env: spec.env,
        cwd: spec.cwd,
        encoding: 'utf8',
        timeout: 5_000,
      });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toBe('Signed guidance\n');
      expect(await fs.readdir(guidance)).toEqual(['planning.md']);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
);

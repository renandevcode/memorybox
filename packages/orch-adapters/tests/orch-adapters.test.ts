import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { PlanSpec } from '@memorybox/contracts';
import { lintPlanSpec } from '@memorybox/orch-core';
import { OrchestratorRepository, openOrchestratorDb } from '@memorybox/orch-persistence';
import {
  OrchestratorRunner,
  ProcessSupervisor,
  SandboxUnavailableError,
  resolveRefSha,
  runGit,
} from '@memorybox/orch-runtime';
import {
  ClaudeCheckerAdapter,
  ClaudeMakerAdapter,
  FakeAdapter,
  PooledMakerAdapter,
  buildClaudeCheckerArgv,
  buildClaudeMakerArgv,
  buildClaudeMakerPrompt,
  classifyCliOutput,
} from '../src/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CLI_FIXTURES_DIR = path.join(REPO_ROOT, 'tests', 'fixtures', 'cli-errors');

interface RawFixture {
  readonly cli: 'claude' | 'codex' | 'agy';
  readonly exit_code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

async function loadFixture(filename: string): Promise<RawFixture> {
  const raw = await fs.readFile(path.join(CLI_FIXTURES_DIR, filename), 'utf8');
  return JSON.parse(raw) as RawFixture;
}

async function initTempGitRepo(
  rootDir: string,
): Promise<{ readonly repoPath: string; readonly baseSha: string }> {
  const repoPath = path.join(rootDir, 'repo');
  await fs.mkdir(path.join(repoPath, 'src'), { recursive: true });
  await fs.writeFile(path.join(repoPath, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
  await runGit(repoPath, ['init', '-b', 'main']);
  await runGit(repoPath, ['config', 'user.email', 'test@memorybox.local']);
  await runGit(repoPath, ['config', 'user.name', 'Test']);
  await runGit(repoPath, ['add', '-A']);
  await runGit(repoPath, ['commit', '-m', 'initial']);
  const sha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
  return { repoPath, baseSha: sha };
}

describe('@memorybox/orch-adapters', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('validates classifyCliOutput against all 8 real sanitized fixtures in tests/fixtures/cli-errors/ plus is_error:true edge case', async () => {
    const claudeOk = await loadFixture('claude-success.json');
    expect(
      classifyCliOutput({
        cli: claudeOk.cli,
        exitCode: claudeOk.exit_code,
        stdout: claudeOk.stdout,
        stderr: claudeOk.stderr,
      }),
    ).toMatchObject({ ok: true, cli: 'claude', responseText: '{"ok":true}' });

    const codexJsonl = await fs.readFile(
      path.join(CLI_FIXTURES_DIR, 'codex-success.jsonl'),
      'utf8',
    );
    expect(
      classifyCliOutput({ cli: 'codex', exitCode: 0, stdout: codexJsonl, stderr: '' }),
    ).toMatchObject({ ok: true, cli: 'codex', responseText: '{"ok":true}' });

    const agyOk = await loadFixture('agy-success.json');
    expect(
      classifyCliOutput({
        cli: agyOk.cli,
        exitCode: agyOk.exit_code,
        stdout: agyOk.stdout,
        stderr: agyOk.stderr,
      }),
    ).toMatchObject({ ok: true, cli: 'agy', responseText: '{"ok":true}' });

    const claudeFlag = await loadFixture('claude-flag-error.json');
    expect(
      classifyCliOutput({
        cli: claudeFlag.cli,
        exitCode: claudeFlag.exit_code,
        stdout: claudeFlag.stdout,
        stderr: claudeFlag.stderr,
      }),
    ).toMatchObject({ ok: false, errorKind: 'INVALID_FLAG' });

    const codexAuth = await loadFixture('codex-auth-error.json');
    expect(
      classifyCliOutput({
        cli: codexAuth.cli,
        exitCode: codexAuth.exit_code,
        stdout: codexAuth.stdout,
        stderr: codexAuth.stderr,
      }),
    ).toMatchObject({ ok: false, errorKind: 'AUTH_ERROR' });

    const agyFlag = await loadFixture('agy-flag-error.json');
    expect(
      classifyCliOutput({
        cli: agyFlag.cli,
        exitCode: agyFlag.exit_code,
        stdout: agyFlag.stdout,
        stderr: agyFlag.stderr,
      }),
    ).toMatchObject({ ok: false, errorKind: 'INVALID_FLAG' });

    const emptyZero = await loadFixture('empty-exit-zero.json');
    expect(
      classifyCliOutput({
        cli: emptyZero.cli,
        exitCode: emptyZero.exit_code,
        stdout: emptyZero.stdout,
        stderr: emptyZero.stderr,
      }),
    ).toMatchObject({ ok: false, errorKind: 'EMPTY_OUTPUT_ON_ZERO_EXIT' });

    const invalidJson = await loadFixture('invalid-json.json');
    expect(
      classifyCliOutput({
        cli: invalidJson.cli,
        exitCode: invalidJson.exit_code,
        stdout: invalidJson.stdout,
        stderr: invalidJson.stderr,
      }),
    ).toMatchObject({ ok: false, errorKind: 'INVALID_JSON_OUTPUT' });

    // ORCHESTRATOR_SPEC §5: subtype: 'success' with is_error: true MUST fail!
    const sneakyError = classifyCliOutput({
      cli: 'claude',
      exitCode: 0,
      stdout: JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: true,
        result: 'Internal tool failure',
      }),
      stderr: '',
    });
    expect(sneakyError).toMatchObject({ ok: false, errorKind: 'CLI_ERROR' });
  });

  it('enforces fail-closed bwrap sandbox on ClaudeMakerAdapter and builds exact P0.2 flags when bwrap is available', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-claude-'));
    tempDirs.push(dir);
    const worktreePath = path.join(dir, 'wt');
    const emptyRoDir = path.join(dir, 'empty');
    await fs.mkdir(worktreePath, { recursive: true });

    const plan: PlanSpec = {
      schema_version: 1,
      plan_id: 'plan-claude-1',
      version: 1,
      repo_path: dir,
      base_ref: 'main',
      base_sha: 'a'.repeat(40),
      constraints: [{ id: 'c1', authority: 'policy', text: 'No any' }],
      authorized_effects: [],
      tasks: [
        {
          id: 't1',
          title: 'Edit app',
          objective: 'Update value to 2',
          non_goals: [],
          depends_on: [],
          touches_paths: ['src/**'],
          forbidden_paths: ['secret/**'],
          acceptance: [{ cmd: 'file_exists', args: { path: 'src/app.ts' }, required: true }],
          authorized_effects: [],
          max_repair_attempts: 2,
          max_wall_minutes: 5,
          max_idle_minutes: 2,
          max_model_calls: 3,
        },
      ],
    };

    const dummyCtx = {
      plan,
      task: plan.tasks[0]!,
      runId: 'run_1',
      attemptId: 'att_1',
      attemptNumber: 1,
      worktreePath,
      artifactDir: path.join(dir, 'art'),
      emptyRoDir,
      baseSha: plan.base_sha,
      previousGateFeedback: null,
      previousDecisionFeedback: null,
      wallTimeoutMs: 60_000,
      idleTimeoutMs: 30_000,
      supervisor: new ProcessSupervisor(),
      onSpawned: () => {},
    };

    // Fail-closed when bwrap is unavailable (NEVER falls back outside sandbox!)
    const failClosedAdapter = new ClaudeMakerAdapter({
      probeBwrap: () => ({ available: false, reason: 'bwrap missing' }),
    });
    await expect(failClosedAdapter.execute(dummyCtx)).rejects.toThrow(SandboxUnavailableError);

    // Valid bwrap command with P0.2 flags when available
    const okAdapter = new ClaudeMakerAdapter({
      probeBwrap: () => ({ available: true, reason: null }),
    });
    const cmd = okAdapter.buildSandboxedCommand(dummyCtx);
    expect(cmd.executable).toBe('bwrap');
    expect(cmd.argv).toContain('--unshare-user');
    expect(cmd.argv).toContain('--die-with-parent');
    expect(cmd.argv).toContain('--safe-mode');
    expect(cmd.argv).toContain('--strict-mcp-config');
    expect(cmd.argv).toContain('--no-session-persistence');
    expect(cmd.argv).toContain('--output-format');
    expect(cmd.argv).toContain('json');
    expect(cmd.argv).toContain('--permission-mode');
    expect(cmd.argv).toContain('acceptEdits');
  });

  it('executes a chained 2-task plan with FakeAdapter (repair retry + linear depends_on base_sha chaining + loop detection)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-fake-e2e-'));
    tempDirs.push(dir);
    const { repoPath, baseSha } = await initTempGitRepo(dir);
    const orchHome = path.join(dir, 'orch-home');
    const handle = openOrchestratorDb({ dbPath: path.join(orchHome, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const plan: PlanSpec = {
        schema_version: 1,
        plan_id: 'plan-chain',
        version: 1,
        repo_path: repoPath,
        base_ref: 'main',
        base_sha: baseSha,
        constraints: [],
        authorized_effects: [],
        tasks: [
          {
            id: 'step-1',
            title: 'Create feature',
            objective: 'Set value to 42',
            non_goals: [],
            depends_on: [],
            touches_paths: ['src/**'],
            forbidden_paths: [],
            acceptance: [
              { cmd: 'grep', args: { path: 'src/app.ts', pattern: 'value = 42' }, required: true },
            ],
            authorized_effects: [],
            max_repair_attempts: 2,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 4,
          },
          {
            id: 'step-2',
            title: 'Build on step 1',
            objective: 'Add greeting using value 42',
            non_goals: [],
            depends_on: ['step-1'],
            touches_paths: ['src/**'],
            forbidden_paths: [],
            acceptance: [
              { cmd: 'grep', args: { path: 'src/app.ts', pattern: 'value = 42' }, required: true },
              { cmd: 'file_exists', args: { path: 'src/greet.ts' }, required: true },
            ],
            authorized_effects: [],
            max_repair_attempts: 2,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 4,
          },
        ],
      };

      const lint = lintPlanSpec(plan);
      expect(lint.valid).toBe(true);
      repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);

      // step-1 fails attempt 1 (triggers repair), succeeds attempt 2; step-2 builds on step-1's integrated commit
      const adapter = new FakeAdapter({
        handler: (ctx) => {
          if (ctx.task.id === 'step-1' && ctx.attemptNumber === 1) {
            return {
              edits: [{ path: 'src/app.ts', content: 'export const value = 99;\n' }],
            };
          }
          if (ctx.task.id === 'step-1') {
            return {
              edits: [{ path: 'src/app.ts', content: 'export const value = 42;\n' }],
            };
          }
          return {
            edits: [{ path: 'src/greet.ts', content: 'export const greet = "hi";\n' }],
          };
        },
      });

      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: adapter,
        allowDirectIntegration: true,
      });
      const summary = await runner.runAll({ planId: 'plan-chain' });

      const run1 = summary.finalRuns.find((r) => r.task_id === 'step-1')!;
      const run2 = summary.finalRuns.find((r) => r.task_id === 'step-2')!;
      expect(run1.state).toBe('APPROVED');
      expect(run1.repair_attempts_used).toBe(1);
      expect(run1.model_calls_used).toBe(2);
      expect(run2.state).toBe('APPROVED');
      // Linear single dependency chained base_sha from step-1's integrated_commit!
      expect(run2.base_sha).toBe(run1.integrated_commit);

      // Verify Git refs updated safely without touching main!
      expect(await resolveRefSha(repoPath, 'refs/heads/main')).toBe(baseSha);
      expect(await resolveRefSha(repoPath, run1.target_ref)).toBe(run1.integrated_commit);
      expect(await resolveRefSha(repoPath, run2.target_ref)).toBe(run2.integrated_commit);
    } finally {
      handle.close();
    }
  });

  it('places `--` immediately before the prompt so variadic --allowedTools never swallows it', () => {
    const prompt = '# Task: pilot-08 (Update value)';
    const argv = buildClaudeMakerArgv(prompt, {
      model: 'claude-sonnet-4-6',
      allowedTools: ['Read', 'Glob', 'Grep', 'Edit', 'Write'],
      extraFlags: ['--verbose', '--tools', 'Read,Glob'],
      outputFormat: 'stream-json',
    });
    expect(argv.slice(-2)).toEqual(['--', prompt]);
    expect(argv.filter((a) => a === '--')).toHaveLength(1);
    expect(argv[argv.indexOf('--allowedTools') + 1]).toBe('Read,Glob,Grep,Edit,Write');
    expect(argv[argv.indexOf('--output-format') + 1]).toBe('stream-json');
    expect(argv.indexOf('--tools')).toBeLessThan(argv.indexOf('--'));
    expect(argv.indexOf('--verbose')).toBeLessThan(argv.indexOf('--'));
    expect(argv.indexOf('--allowedTools')).toBeLessThan(argv.indexOf('--'));

    const plain = buildClaudeMakerArgv(prompt);
    expect(plain.slice(-2)).toEqual(['--', prompt]);
    expect(plain[plain.indexOf('--output-format') + 1]).toBe('json');
  });

  it('includes card number and ephemeral previous card handoff note in surgical Maker prompt', () => {
    const prompt = buildClaudeMakerPrompt({
      plan: {
        schema_version: 1,
        plan_id: 'plan-prompt',
        version: 1,
        repo_path: '/tmp/repo',
        base_ref: 'main',
        base_sha: 'a'.repeat(40),
        constraints: [],
        authorized_effects: [],
        tasks: [],
      },
      task: {
        id: 'card-2',
        title: 'Wire endpoint',
        objective: 'Add route handler',
        non_goals: [],
        depends_on: ['card-1'],
        touches_paths: ['src/route.ts'],
        forbidden_paths: [],
        acceptance: [{ cmd: 'test', required: true }],
        authorized_effects: [],
        max_repair_attempts: 2,
        max_wall_minutes: 10,
        max_idle_minutes: 5,
        max_model_calls: 6,
      },
      cardNumber: 2,
      previousCardHandoffNote: 'Card #1 concluído: Created shared schema helper in src/schema.ts',
      compiledBriefing: 'Project uses strict TS',
      runId: 'run_1',
      attemptId: 'att_1',
      attemptNumber: 1,
      worktreePath: '/tmp/wt',
      artifactDir: '/tmp/art',
      emptyRoDir: '/tmp/ro',
      baseSha: 'a'.repeat(40),
      previousGateFeedback: null,
      previousDecisionFeedback: null,
      wallTimeoutMs: 60_000,
      idleTimeoutMs: 30_000,
      supervisor: {} as never,
      onSpawned: () => undefined,
    });
    expect(prompt).toContain('# Card #2: Wire endpoint (card-2)');
    expect(prompt).toContain('Compiled Context Briefing:\nProject uses strict TS');
    expect(prompt).toContain(
      'Previous Card Handoff Note (ephemeral, <= 10 lines):\nCard #1 concluído: Created shared schema helper in src/schema.ts',
    );
  });

  it('builds read-only sandboxed ClaudeCheckerAdapter invocations, fails closed without bwrap, and validates CheckerResult JSON', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-claude-checker-'));
    tempDirs.push(dir);
    const { repoPath, baseSha } = await initTempGitRepo(dir);
    const emptyRoDir = path.join(dir, 'empty-ro');
    const artifactDir = path.join(dir, 'artifacts');
    await fs.mkdir(artifactDir, { recursive: true });

    const argv = buildClaudeCheckerArgv('Review this diff', { model: 'claude-sonnet-4-6' });
    expect(argv).toContain('--permission-mode');
    expect(argv[argv.indexOf('--permission-mode') + 1]).toBe('plan');
    expect(argv[argv.indexOf('--effort') + 1]).toBe('low');
    expect(argv[argv.indexOf('--tools') + 1]).toBe('Read,Glob,Grep');
    expect(argv).toContain('--json-schema');
    expect(argv[argv.indexOf('--model') + 1]).toBe('claude-sonnet-4-6');
    expect(argv.slice(-2)).toEqual(['--', 'Review this diff']);

    const customArgv = buildClaudeCheckerArgv('Review this diff', {
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      tools: '',
      useJsonSchema: false,
    });
    expect(customArgv[customArgv.indexOf('--effort') + 1]).toBe('medium');
    expect(customArgv[customArgv.indexOf('--tools') + 1]).toBe('');
    expect(customArgv).not.toContain('--json-schema');

    const failClosedAdapter = new ClaudeCheckerAdapter({
      probeBwrap: () => ({ available: false, reason: 'bwrap missing' }),
    });
    expect(failClosedAdapter.modelIdentity).toMatchObject({
      adapter: 'claude',
      model_provider: 'anthropic',
      identity_verified: true,
    });

    const baseCtx = {
      plan: {
        schema_version: 1 as const,
        plan_id: 'plan-claude-check',
        version: 1,
        repo_path: repoPath,
        base_ref: 'main',
        base_sha: baseSha,
        constraints: [],
        authorized_effects: [],
        tasks: [],
      },
      task: {
        id: 't1',
        title: 'Check change',
        objective: 'Verify diff',
        non_goals: [],
        depends_on: [],
        touches_paths: ['src/app.ts'],
        forbidden_paths: [],
        acceptance: [{ cmd: 'test', required: true }],
        authorized_effects: [],
        max_repair_attempts: 1,
        max_wall_minutes: 5,
        max_idle_minutes: 2,
        max_model_calls: 3,
      },
      runId: 'run_check',
      attemptId: 'att_check',
      attemptNumber: 1,
      worktreePath: repoPath,
      artifactDir,
      emptyRoDir,
      baseSha,
      changes: [{ path: 'src/app.ts', status: 'modified' as const }],
      diffRedacted: '+export const value = 2;\n',
      gateRuns: [
        {
          gateId: 'test',
          required: true,
          status: 'passed' as const,
          exitCode: 0,
          durationMs: 10,
          failureFingerprint: null,
          outputRedacted: 'ok',
        },
      ],
      wallTimeoutMs: 30_000,
      idleTimeoutMs: 15_000,
      supervisor: {} as never,
      onSpawned: () => undefined,
    };

    expect(() => failClosedAdapter.buildSandboxedCommand(baseCtx, repoPath)).toThrow(
      SandboxUnavailableError,
    );

    const okAdapter = new ClaudeCheckerAdapter({
      probeBwrap: () => ({ available: true, reason: null }),
    });
    const reviewTree = path.join(dir, 'review-tree');
    await fs.mkdir(reviewTree, { recursive: true });
    const sandbox = okAdapter.buildSandboxedCommand(baseCtx, reviewTree);
    expect(sandbox.executable).toBe('bwrap');
    const roIdx = sandbox.argv.indexOf('--ro-bind', sandbox.argv.indexOf('--tmpfs'));
    expect(roIdx).toBeGreaterThan(-1);
    expect(sandbox.argv).toContain(reviewTree);
    expect(sandbox.argv).not.toContain('--bind');
    // Inline diff fits within 24KB and touches no agent instructions -> single-turn (--tools "") + --effort low + --json-schema
    expect(sandbox.argv[sandbox.argv.indexOf('--effort') + 1]).toBe('low');
    expect(sandbox.argv[sandbox.argv.indexOf('--tools') + 1]).toBe('');
    expect(sandbox.argv).toContain('--json-schema');

    // Truncated diff (>24KB) or agent-instruction diff keeps read-only tools enabled
    const truncatedSandbox = okAdapter.buildSandboxedCommand(
      { ...baseCtx, diffRedacted: '+x\n'.repeat(10_000) },
      reviewTree,
    );
    expect(truncatedSandbox.argv[truncatedSandbox.argv.indexOf('--tools') + 1]).toBe(
      'Read,Glob,Grep',
    );
    const instructionSandbox = okAdapter.buildSandboxedCommand(
      { ...baseCtx, changes: [{ path: 'AGENTS.md', status: 'modified' as const }] },
      reviewTree,
    );
    expect(instructionSandbox.argv[instructionSandbox.argv.indexOf('--tools') + 1]).toBe(
      'Read,Glob,Grep',
    );

    const approvedSupervisor = {
      run: async () => ({
        exitReason: 'EXITED' as const,
        exitCode: 0,
        signal: null,
        durationMs: 25,
        stdoutPath: null,
        stderrPath: null,
        stdout: JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: JSON.stringify({
            verdict: 'APPROVED',
            scope_compliant: true,
            summary: 'Diff satisfies acceptance criteria.',
            evidence: [],
            concerns: [],
          }),
          usage: { input_tokens: 100, output_tokens: 30 },
          total_cost_usd: 0.01,
        }),
        stderr: '',
        stdoutRedacted: '',
        stderrRedacted: '',
      }),
    };
    const approved = await okAdapter.review({
      ...baseCtx,
      supervisor: approvedSupervisor as never,
    });
    expect(approved.outcome).toBe('COMPLETED');
    expect(approved.result?.verdict).toBe('APPROVED');

    const malformedSupervisor = {
      run: async () => ({
        exitReason: 'EXITED' as const,
        exitCode: 0,
        signal: null,
        durationMs: 25,
        stdoutPath: null,
        stderrPath: null,
        stdout: JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'Looks good to me without JSON!',
          usage: { input_tokens: 50, output_tokens: 10 },
          total_cost_usd: 0.005,
        }),
        stderr: '',
        stdoutRedacted: '',
        stderrRedacted: '',
      }),
    };
    const malformed = await okAdapter.review({
      ...baseCtx,
      supervisor: malformedSupervisor as never,
    });
    expect(malformed.outcome).toBe('COMPLETED');
    expect(malformed.result?.verdict).toBe('UNAVAILABLE');
    expect(malformed.result?.unavailable_reason).toBe('MALFORMED_CHECKER_RESULT');

    // Structured JSON 401 auth error on stdout with empty stderr and exitCode 1 -> AUTH_ERROR
    const expiredOauthSupervisor = {
      run: async () => ({
        exitReason: 'EXITED' as const,
        exitCode: 1,
        signal: null,
        durationMs: 25,
        stdoutPath: null,
        stderrPath: null,
        stdout: JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: true,
          api_error_status: 401,
          api_error_type: 'authentication_error',
          result:
            'Failed to authenticate. API Error: 401 OAuth access token has expired. Re-authenticate to continue.',
        }),
        stderr: '',
        stdoutRedacted: '',
        stderrRedacted: '',
      }),
    };
    const authErr = await okAdapter.review({
      ...baseCtx,
      supervisor: expiredOauthSupervisor as never,
    });
    expect(authErr.outcome).toBe('AUTH_ERROR');
    expect(authErr.summary).toContain('401 OAuth access token has expired');

    // v2.2.5: classifyCliOutput keeps cache_read_input_tokens separate from inputTokens and supports structured_output fallback
    const cachedClaude = classifyCliOutput({
      cli: 'claude',
      exitCode: 0,
      stdout: JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: '',
        structured_output: {
          verdict: 'APPROVED',
          scope_compliant: true,
          summary: 'Verified via structured_output',
          evidence: [],
          concerns: [],
        },
        usage: {
          input_tokens: 8,
          cache_creation_input_tokens: 5_358,
          cache_read_input_tokens: 107_574,
          output_tokens: 152,
        },
        total_cost_usd: 0.034,
      }),
      stderr: '',
    });
    expect(cachedClaude).toMatchObject({
      ok: true,
      cli: 'claude',
      inputTokens: 5_366,
      cacheReadTokens: 107_574,
      outputTokens: 152,
    });
    if (cachedClaude.ok) {
      expect(JSON.parse(cachedClaude.responseText)).toMatchObject({
        verdict: 'APPROVED',
        summary: 'Verified via structured_output',
      });
    }
  });

  it('classifies agy OAuth prompts as AUTH_ERROR and aborts PooledMakerAdapter(agy) immediately when file-backed tokens are absent', async () => {
    const agyAuthOutput = classifyCliOutput({
      cli: 'agy',
      exitCode: 1,
      trustedDiagnosticsOnly: true,
      stdout: JSON.stringify({
        status: 'ERROR',
        error: 'authentication failed or timed out',
      }),
      stderr:
        'Authentication required. Please visit the URL to log in:\nhttps://accounts.google.com/o/oauth2/auth?state=abc\nError: authentication timed out.\nerror: authentication failed or timed out',
    });
    expect(agyAuthOutput).toMatchObject({ ok: false, errorKind: 'AUTH_ERROR' });

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-agy-maker-auth-'));
    tempDirs.push(dir);
    const worktreePath = path.join(dir, 'wt');
    const emptyRoDir = path.join(dir, 'empty-ro');
    const credentialHome = path.join(dir, 'cred-home');
    await fs.mkdir(worktreePath, { recursive: true });
    await fs.mkdir(credentialHome, { recursive: true });

    let spawnCount = 0;
    const baseCtx = {
      plan: {
        schema_version: 1 as const,
        plan_id: 'plan-agy-auth',
        version: 1,
        repo_path: dir,
        base_ref: 'main',
        base_sha: 'a'.repeat(40),
        constraints: [],
        authorized_effects: [],
        tasks: [],
      },
      task: {
        id: '#1',
        title: 'Test agy auth',
        objective: 'Check immediate AUTH_ERROR',
        non_goals: [],
        depends_on: [],
        touches_paths: ['src/a.ts'],
        forbidden_paths: [],
        acceptance: [{ cmd: 'test', required: true }],
        authorized_effects: [],
        max_repair_attempts: 2,
        max_wall_minutes: 5,
        max_idle_minutes: 2,
        max_model_calls: 6,
      },
      runId: 'run_agy_auth',
      attemptId: 'att_agy_auth',
      attemptNumber: 1,
      worktreePath,
      artifactDir: path.join(dir, 'art'),
      emptyRoDir,
      baseSha: 'a'.repeat(40),
      previousGateFeedback: null,
      previousDecisionFeedback: null,
      wallTimeoutMs: 30_000,
      idleTimeoutMs: 15_000,
      supervisor: {
        run: async () => {
          spawnCount += 1;
          return {
            exitReason: 'EXITED' as const,
            exitCode: 1,
            signal: null,
            durationMs: 10,
            stdoutPath: null,
            stderrPath: null,
            stdout: JSON.stringify({
              status: 'ERROR',
              error: 'authentication failed or timed out',
            }),
            stderr:
              'Authentication required. Please visit the URL to log in:\nerror: authentication failed or timed out',
            stdoutRedacted: JSON.stringify({
              status: 'ERROR',
              error: 'authentication failed or timed out',
            }),
            stderrRedacted:
              'Authentication required. Please visit the URL to log in:\nerror: authentication failed or timed out',
          };
        },
      } as never,
      onSpawned: () => undefined,
    };

    // 1. No token files in credentialHome -> immediate AUTH_ERROR without spawning bwrap/agy
    const agyMaker = new PooledMakerAdapter({
      adapter: 'agy',
      credentialHome,
      probeBwrap: () => ({ available: true, reason: null }),
    });
    const missingTokenResult = await agyMaker.execute(baseCtx);
    expect(missingTokenResult.outcome).toBe('AUTH_ERROR');
    expect(missingTokenResult.summary).toContain('AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login');
    expect(spawnCount).toBe(0);

    // 2. Token file present, CLI still reports authentication failed -> AUTH_ERROR preserved
    const tokenDir = path.join(credentialHome, '.gemini', 'antigravity-cli');
    await fs.mkdir(tokenDir, { recursive: true });
    await fs.writeFile(path.join(tokenDir, 'antigravity-oauth-token'), 'dummy', { mode: 0o600 });
    const runtimeAuthFailure = await agyMaker.execute(baseCtx);
    expect(spawnCount).toBe(1);
    expect(runtimeAuthFailure.outcome).toBe('AUTH_ERROR');
  });

  it('passes --sandbox and --dangerously-skip-permissions for agy Maker and classifies denied_actions explicitly with preserved token counts', async () => {
    // 1. Direct classifier checks for agy denied_actions vs empty response
    const deniedStdout = JSON.stringify({
      conversation_id: 'conv-1',
      status: 'SUCCESS',
      response: '',
      duration_seconds: 4.1,
      num_turns: 1,
      usage: { input_tokens: 12795, output_tokens: 299 },
      denied_actions: [{ action: 'command', display_name: 'Bash' }],
    });
    const deniedClassified = classifyCliOutput({
      cli: 'agy',
      exitCode: 0,
      stdout: deniedStdout,
      stderr:
        'agy: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.',
      trustedDiagnosticsOnly: true,
    });
    expect(deniedClassified.ok).toBe(false);
    if (!deniedClassified.ok) {
      expect(deniedClassified.errorKind).toBe('CLI_ERROR');
      expect(deniedClassified.detail).toContain('Bash (command)');
      expect(deniedClassified.detail).toContain('auto-denied');
      expect(deniedClassified.inputTokens).toBe(12795);
      expect(deniedClassified.outputTokens).toBe(299);
    }

    const emptyNoDenied = classifyCliOutput({
      cli: 'agy',
      exitCode: 0,
      stdout: JSON.stringify({ status: 'SUCCESS', response: '', usage: {} }),
      stderr: '',
      trustedDiagnosticsOnly: true,
    });
    expect(emptyNoDenied.ok).toBe(false);
    if (!emptyNoDenied.ok) {
      expect(emptyNoDenied.errorKind).toBe('EMPTY_OUTPUT_ON_ZERO_EXIT');
      expect(emptyNoDenied.detail).toBe('agy JSON response field was empty');
    }

    // 2. PooledMakerAdapter passes --sandbox + --dangerously-skip-permissions and propagates denied_actions + tokens
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-agy-maker-flags-'));
    tempDirs.push(dir);
    const credentialHome = path.join(dir, 'creds');
    const tokenDir = path.join(credentialHome, '.gemini', 'antigravity-cli');
    const worktreePath = path.join(dir, 'wt');
    const emptyRoDir = path.join(dir, 'empty-ro');
    await fs.mkdir(tokenDir, { recursive: true });
    await fs.mkdir(worktreePath, { recursive: true });
    await fs.writeFile(path.join(tokenDir, 'antigravity-oauth-token'), 'dummy', { mode: 0o600 });

    let capturedArgv: readonly string[] = [];
    const agyMaker = new PooledMakerAdapter({
      adapter: 'agy',
      credentialHome,
      probeBwrap: () => ({ available: true, reason: null }),
    });
    const res = await agyMaker.execute({
      plan: {
        schema_version: 1,
        plan_id: 'plan-agy-flags',
        version: 1,
        repo_path: path.join(dir, 'repo'),
        base_ref: 'main',
        base_sha: 'a'.repeat(40),
        constraints: [],
        authorized_effects: [],
        tasks: [],
      },
      task: {
        id: 't1',
        title: 'Run tests in worktree',
        objective: 'Check agy maker flags',
        non_goals: [],
        depends_on: [],
        touches_paths: ['src/a.ts'],
        forbidden_paths: [],
        acceptance: [{ cmd: 'test', required: true }],
        authorized_effects: [],
        max_repair_attempts: 2,
        max_wall_minutes: 5,
        max_idle_minutes: 2,
        max_model_calls: 6,
      },
      runId: 'run_agy_flags',
      attemptId: 'att_agy_flags',
      attemptNumber: 1,
      worktreePath,
      artifactDir: path.join(dir, 'art'),
      emptyRoDir,
      baseSha: 'a'.repeat(40),
      previousGateFeedback: null,
      previousDecisionFeedback: null,
      wallTimeoutMs: 30_000,
      idleTimeoutMs: 15_000,
      supervisor: {
        run: async (spec: { readonly argv: readonly string[] }) => {
          capturedArgv = spec.argv;
          return {
            exitReason: 'EXITED' as const,
            exitCode: 0,
            signal: null,
            durationMs: 4100,
            stdoutPath: null,
            stderrPath: null,
            stdout: deniedStdout,
            stderr: 'agy: no output produced — auto-denied',
            stdoutRedacted: deniedStdout,
            stderrRedacted: 'agy: no output produced — auto-denied',
          };
        },
      } as never,
      onSpawned: () => undefined,
    });

    expect(capturedArgv).toContain('--sandbox');
    expect(capturedArgv).toContain('--dangerously-skip-permissions');
    expect(res.outcome).toBe('CLI_ERROR');
    expect(res.summary).toContain('Bash (command)');
    expect(res.inputTokens).toBe(12795);
    expect(res.outputTokens).toBe(299);
  });
});

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyGuardHooks,
  GUARD_HOOK_SPECS,
  GUARD_MANAGED_MARKER,
  inspectGuardHooks,
  removeGuardHooks,
  type ClaudeSettingsObject,
} from '../src/guardrails/claude-hooks.js';
import {
  AGENTS_BLOCK_END,
  AGENTS_BLOCK_START,
  AgentsBlockError,
  removeManagedBlock,
  upsertManagedBlock,
} from '../src/guardrails/agents-md.js';
import {
  evaluateGitDiffGuardrails,
  evaluateShellCommandGuardrails,
} from '../src/guardrails/engine.js';
import { parseHookPayload } from '../src/guardrails/hook-runtime.js';
import {
  STAGE1_GUARDRAIL_RULES,
  validateDeclarativeGuardrailRules,
} from '../src/guardrails/rules.js';
import { runCli } from '../src/cli.js';

const COMMANDS = Object.fromEntries(
  GUARD_HOOK_SPECS.map((spec) => [
    spec.subcommand,
    `${GUARD_MANAGED_MARKER}node bin.js ${spec.subcommand} --repo /r`,
  ]),
) as Record<'session-start' | 'pre-tool-use' | 'stop', string>;

describe('claude-hooks (pure)', () => {
  it('installs one managed entry per spec and is idempotent', () => {
    const once = applyGuardHooks({}, COMMANDS);
    const twice = applyGuardHooks(once, COMMANDS);
    expect(twice).toEqual(once);
    expect(inspectGuardHooks(twice).missing).toEqual([]);
    expect(JSON.stringify(twice).split(GUARD_MANAGED_MARKER).length - 1).toBe(
      GUARD_HOOK_SPECS.length,
    );
  });

  it('preserves user hooks and removes only managed entries', () => {
    const user: ClaudeSettingsObject = {
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }],
      },
      permissions: { allow: ['Bash(ls:*)'] },
    };
    const installed = applyGuardHooks(user, COMMANDS);
    const { settings, removed } = removeGuardHooks(installed);
    expect(removed).toBe(GUARD_HOOK_SPECS.length);
    expect(settings).toEqual(user);
  });

  it('reports missing specs when hooks are absent', () => {
    expect(inspectGuardHooks({}).installed).toEqual([]);
    expect(inspectGuardHooks({}).missing.length).toBe(GUARD_HOOK_SPECS.length);
  });
});

describe('agents-md managed block (pure)', () => {
  it('creates, appends, and replaces without touching manual text', () => {
    const created = upsertManagedBlock(null, 'corpo');
    expect(created.action).toBe('created');
    const manual = '# Manual\nTexto do time.\n';
    const appended = upsertManagedBlock(manual, 'corpo');
    expect(appended.action).toBe('appended');
    expect(appended.text.startsWith(manual)).toBe(true);
    const replaced = upsertManagedBlock(appended.text, 'corpo v2');
    expect(replaced.action).toBe('replaced');
    expect(replaced.text).toContain('corpo v2');
    expect(replaced.text.startsWith(manual)).toBe(true);
    expect(upsertManagedBlock(replaced.text, 'corpo v2').action).toBe('unchanged');
  });

  it('refuses malformed markers instead of guessing', () => {
    const broken = `x\n${AGENTS_BLOCK_START}\nsem fim\n`;
    expect(() => upsertManagedBlock(broken, 'b')).toThrow(AgentsBlockError);
    expect(() => removeManagedBlock(`${AGENTS_BLOCK_END}\n${AGENTS_BLOCK_START}`)).toThrow(
      AgentsBlockError,
    );
  });

  it('removal restores the original manual content exactly', () => {
    const manual = '# Manual\nlinha\n';
    const withBlock = upsertManagedBlock(manual, 'x').text;
    expect(removeManagedBlock(withBlock).text).toBe(manual);
  });
});

describe('declarative rules', () => {
  it('ships exactly the 5 mined Stage 0 rules, all schema-valid, in warn mode', () => {
    const validation = validateDeclarativeGuardrailRules(STAGE1_GUARDRAIL_RULES);
    expect(validation.ok).toBe(true);
    expect(STAGE1_GUARDRAIL_RULES.map((r) => r.id)).toEqual([
      'G1_MCP_UNREDACTED_SPREAD',
      'G2_PYTHON_BYTECODE_WORKTREE',
      'G3_BWRAP_SANDBOX_INVARIANT',
      'G4_GATE_ECOSYSTEM_AND_ZERO_TEST',
      'G5_ZOD_SEMANTIC_AND_REDACTION_TEST',
    ]);
    expect(STAGE1_GUARDRAIL_RULES.every((r) => r.mode === 'warn')).toBe(true);
  });

  it('rejects an unknown rule kind (closed enum, no executable rules)', () => {
    const bad = { ...STAGE1_GUARDRAIL_RULES[0], kind: 'run_script' };
    expect(validateDeclarativeGuardrailRules([bad]).ok).toBe(false);
  });

  it('flags bytecode-producing python but not the -B variant', () => {
    expect(
      evaluateShellCommandGuardrails({
        command: 'python3 x.py',
        hasPackageJson: true,
      }).warnings.map((w) => w.rule_id),
    ).toContain('G2_PYTHON_BYTECODE_WORKTREE');
    expect(
      evaluateShellCommandGuardrails({
        command: 'python3 -B x.py',
        hasPackageJson: true,
      }).warnings.map((w) => w.rule_id),
    ).not.toContain('G2_PYTHON_BYTECODE_WORKTREE');
  });

  it('does not flag comment lines in MCP handlers (G1 comment allow)', () => {
    const diff = [
      'diff --git a/packages/orch-mcp/src/server.ts b/packages/orch-mcp/src/server.ts',
      '--- a/packages/orch-mcp/src/server.ts',
      '+++ b/packages/orch-mcp/src/server.ts',
      '@@ -0,0 +1,1 @@',
      '+// exemplo: result({ ...report })',
      '',
    ].join('\n');
    expect(evaluateGitDiffGuardrails({ diffText: diff }).warnings).toEqual([]);
  });
});

interface LabeledCase {
  rule_id: string;
  surface: 'shell_command' | 'git_diff';
  label: 'violation' | 'clean';
  path?: string;
  added?: string[];
  command?: string;
  hasPackageJson?: boolean;
  changed_paths?: string[];
}

describe('labeled dataset (hand-authored)', () => {
  it('keeps the false-positive rate under 5% for the 5 rules', () => {
    const dataset = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, '..', '..', '..', 'evals', 'stage1-guardrails-labeled.json'),
        'utf8',
      ),
    ) as { cases: LabeledCase[] };
    let fp = 0;
    let negatives = 0;
    for (const c of dataset.cases) {
      const diffText = c.path
        ? [
            `diff --git a/${c.path} b/${c.path}`,
            `--- a/${c.path}`,
            `+++ b/${c.path}`,
            `@@ -0,0 +1,${(c.added ?? []).length} @@`,
            ...(c.added ?? []).map((l) => `+${l}`),
            '',
          ].join('\n')
        : '';
      const warnings =
        c.surface === 'shell_command'
          ? evaluateShellCommandGuardrails({
              command: c.command ?? '',
              hasPackageJson: c.hasPackageJson,
              env: {},
            }).warnings
          : evaluateGitDiffGuardrails({ diffText, changedPaths: c.changed_paths ?? [] }).warnings;
      const predicted = warnings.some((w) => w.rule_id === c.rule_id);
      if (c.label === 'clean') {
        negatives += 1;
        if (predicted) fp += 1;
      }
    }
    expect(negatives).toBeGreaterThan(0);
    expect(fp / negatives).toBeLessThan(0.05);
  });
});

describe('hook payload parsing (fail-open)', () => {
  it('returns an empty object for malformed stdin', () => {
    expect(parseHookPayload('not json')).toEqual({});
    expect(parseHookPayload('[1,2]')).toEqual({});
    expect(parseHookPayload('{"a":1}')).toEqual({ a: 1 });
  });
});

describe('guard CLI end-to-end in a temp repo', () => {
  it('init -> uninstall restores the repository state', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-guard-vitest-'));
    const repo = path.join(dir, 'repo');
    const base = path.join(dir, 'base');
    try {
      fs.mkdirSync(repo);
      fs.mkdirSync(base);
      fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Manual\n');
      const io = (out: string[]) => ({
        cwd: dir,
        env: {},
        stdout: (t: string) => void out.push(t),
        stderr: (t: string) => void out.push(t),
      });
      const initOut: string[] = [];
      expect(await runCli(['guard', 'init', '--repo', repo, '--base-dir', base], io(initOut))).toBe(
        0,
      );
      expect(fs.existsSync(path.join(repo, '.claude', 'settings.local.json'))).toBe(true);
      const uninstallOut: string[] = [];
      expect(await runCli(['guard', 'uninstall', '--repo', repo], io(uninstallOut))).toBe(0);
      expect(fs.existsSync(path.join(repo, '.claude', 'settings.local.json'))).toBe(false);
      expect(fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8')).toBe('# Manual\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

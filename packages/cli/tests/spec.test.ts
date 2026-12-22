import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { runSpecCommand } from '../src/commands/spec.js';

it('routes mb spec check to the Orchestrator and forwards only the spec id and working directory', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-spec-test-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const capture = path.join(root, 'args.txt');
  const orch = path.join(bin, 'orch');
  fs.writeFileSync(
    orch,
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${capture}'\nprintf 'Spec is in sync\\n'\n`,
    { mode: 0o755 },
  );
  let stdout = '';
  let stderr = '';
  try {
    const code = runSpecCommand(['check', 'invoice-flow'], {
      cwd: root,
      env: { PATH: `${bin}:${process.env.PATH ?? ''}` },
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    expect(code).toBe(0);
    expect(stdout).toContain('Spec is in sync');
    expect(stderr).toBe('');
    expect(fs.readFileSync(capture, 'utf8')).toContain('--repo');
    expect(fs.readFileSync(capture, 'utf8')).toContain('invoice-flow');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

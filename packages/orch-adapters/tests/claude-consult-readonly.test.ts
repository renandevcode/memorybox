import { describe, expect, it } from 'vitest';
import { buildClaudeCheckerArgv } from '../src/claude-checker-adapter.js';

// Consulta consultiva (F3.4): effort fixo "low" e --tools "" (read-only) no argv do Claude.
describe('claude checker argv for the read-only advisory consult', () => {
  it('passes --effort low and an empty --tools list (no tools, read-only)', () => {
    const argv = buildClaudeCheckerArgv('prompt', { effort: 'low', tools: '' });
    const effortAt = argv.indexOf('--effort');
    expect(argv[effortAt + 1]).toBe('low');
    const toolsAt = argv.indexOf('--tools');
    expect(toolsAt).toBeGreaterThanOrEqual(0);
    expect(argv[toolsAt + 1]).toBe('');
  });
});

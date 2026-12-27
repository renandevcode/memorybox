import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readTranscriptTail } from '../src/commands/hook.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function writeTranscript(lines: readonly string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-transcript-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  return file;
}

describe('Stop-hook transcript reader (Etapa 2a)', () => {
  it('extracts user and assistant text from Claude Code JSONL, ignoring tool and malformed lines', async () => {
    const file = writeTranscript([
      JSON.stringify({
        type: 'user',
        message: { content: 'Decisão: usar o daemon como único escritor.' },
      }),
      'not json at all',
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', name: 'Bash' },
            { type: 'text', text: 'Lição: nunca abrir o SQLite de outro produto.' },
          ],
        },
      }),
    ]);
    const text = await readTranscriptTail(file);
    expect(text).toContain('Decisão: usar o daemon como único escritor.');
    expect(text).toContain('Lição: nunca abrir o SQLite de outro produto.');
    expect(text).not.toContain('Bash');
  });

  it('refuses non-jsonl paths and missing files (fail-open, no read)', async () => {
    const file = writeTranscript([JSON.stringify({ type: 'user', message: { content: 'x' } })]);
    const renamed = file.replace(/\.jsonl$/, '.txt');
    fs.renameSync(file, renamed);
    expect(await readTranscriptTail(renamed)).toBeNull();
    expect(await readTranscriptTail(path.join(os.tmpdir(), 'does-not-exist-mb.jsonl'))).toBeNull();
  });

  it('reads only a bounded tail of very large transcripts', async () => {
    const filler = JSON.stringify({ type: 'user', message: { content: 'a'.repeat(1000) } });
    const lines = Array.from({ length: 400 }, () => filler);
    lines.push(
      JSON.stringify({
        type: 'user',
        message: { content: 'Fato: a última linha sempre entra no tail.' },
      }),
    );
    const file = writeTranscript(lines);
    const text = await readTranscriptTail(file);
    expect(text).not.toBeNull();
    expect(text!.length).toBeLessThan(300 * 1024);
    expect(text).toContain('Fato: a última linha sempre entra no tail.');
  });
});

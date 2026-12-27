import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { McpNotesCaptureInputSchema } from '../src/notes-capture-input.js';

// SEC-003 / Invariant 4: the MCP surface never exposes review queue actions, notifications,
// approvals, taint or hook control, and agents never declare notes authority or channel.

const here = path.dirname(fileURLToPath(import.meta.url));
const serverSource = fs.readFileSync(path.resolve(here, '../src/server.ts'), 'utf8');

function registeredToolNames(): string[] {
  return [...serverSource.matchAll(/server\.tool\(\s*'([a-z_]+)'/g)].map((m) => m[1]!);
}

describe('SEC-003: mcp-shim surface', () => {
  it('registers notes_capture and nothing from the human review or notification surface', () => {
    const names = registeredToolNames();
    expect(names).toContain('notes_capture');
    const forbidden = /review|notify|notification|approve|reject|taint|hook|activate|fact/;
    expect(names.filter((name) => forbidden.test(name))).toEqual([]);
  });

  it('rejects agent-declared authority, channel and human_message_id in notes_capture', () => {
    expect(McpNotesCaptureInputSchema.safeParse({ text: 'nota' }).success).toBe(true);
    expect(
      McpNotesCaptureInputSchema.safeParse({ text: 'nota', authority: 'convention' }).success,
    ).toBe(false);
    expect(McpNotesCaptureInputSchema.safeParse({ text: 'nota', channel: 'cli' }).success).toBe(
      false,
    );
    expect(
      McpNotesCaptureInputSchema.safeParse({ text: 'nota', human_message_id: '123' }).success,
    ).toBe(false);
  });
});

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// SEC-001 / SEC-002 guards: the MCP surface must never expose activation, approval, taint or
// hook-control tools, and must never request the `facts:activate` capability.

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '../src');

function readSources(): Array<{ file: string; text: string }> {
  return fs
    .readdirSync(srcDir)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => ({
      file: name,
      text: fs.readFileSync(path.join(srcDir, name), 'utf8'),
    }));
}

function registeredToolNames(): string[] {
  const server = readSources().find((s) => s.file === 'server.ts');
  if (server === undefined) throw new Error('server.ts not found');
  return [...server.text.matchAll(/server\.registerTool\(\s*'([a-z_]+)'/g)].map((m) => m[1]!);
}

describe('SEC-001 / SEC-002: orch-mcp hardening', () => {
  it('never requests the facts:activate capability from any MCP source file', () => {
    for (const { file, text } of readSources()) {
      expect(text.includes('facts:activate'), `${file} must not reference facts:activate`).toBe(
        false,
      );
    }
  });

  it('exposes no activation, approval, taint or hook-control tool over MCP', () => {
    const names = registeredToolNames();
    expect(names.length).toBeGreaterThan(0);
    const forbidden = /activate|approve|taint|hook|fact|review_(approve|reject)/;
    expect(names.filter((name) => forbidden.test(name))).toEqual([]);
  });

  it('removed provider_policy_set from MCP (policy changes stay in config/CLI)', () => {
    expect(registeredToolNames()).not.toContain('provider_policy_set');
    expect(registeredToolNames()).toContain('provider_policy_get');
  });

  it('council_resolve over MCP never mutates the Council session', () => {
    const server = readSources().find((s) => s.file === 'server.ts');
    const block = server!.text.slice(server!.text.indexOf("'council_resolve'"));
    expect(block.slice(0, 1200)).not.toContain('council.resolve(');
    expect(block.slice(0, 1200)).toContain('awaiting_out_of_band_confirmation');
  });
});

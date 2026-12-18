import { err, ok, type Result } from '@memorybox/core';

export const CODEX_BEGIN_MARKER = '# >>> memorybox:begin';
export const CODEX_END_MARKER = '# <<< memorybox:end';

export interface CodexMcpConfigEntry {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export interface CodexConfigError {
  readonly code: 'CODEX_CONFIG_CONFLICT' | 'CODEX_CONFIG_INVALID_MARKERS';
  readonly message: string;
}

export interface CodexMcpInspection {
  readonly configured: boolean;
  readonly command: string | null;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

function escapeTomlBasicString(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    const code = value.charCodeAt(i);
    if (ch === '\\') {
      out += '\\\\';
    } else if (ch === '"') {
      out += '\\"';
    } else if (ch === '\n') {
      out += '\\n';
    } else if (ch === '\r') {
      out += '\\r';
    } else if (ch === '\t') {
      out += '\\t';
    } else if (code < 0x20 || code === 0x7f) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    } else {
      out += ch;
    }
  }
  return `${out}"`;
}

export function renderCodexManagedBlock(entry: CodexMcpConfigEntry): string {
  const argsSerialized = `[${entry.args.map((arg) => escapeTomlBasicString(arg)).join(', ')}]`;
  const lines = [
    CODEX_BEGIN_MARKER,
    '[mcp_servers.memorybox]',
    `command = ${escapeTomlBasicString(entry.command)}`,
    `args = ${argsSerialized}`,
    '',
    '[mcp_servers.memorybox.env]',
  ];

  for (const [key, value] of Object.entries(entry.env)) {
    lines.push(`${key} = ${escapeTomlBasicString(value)}`);
  }

  lines.push(CODEX_END_MARKER);
  return lines.join('\n');
}

function isManagedTableHeader(line: string): boolean {
  const trimmed = line.trim();
  const match = /^\[\s*([^\]]+?)\s*\](?:\s*#.*)?$/.exec(trimmed);
  if (match === null) {
    return false;
  }
  const tableName = match[1]!.replace(/\s+/g, '');
  return (
    tableName === 'mcp_servers.memorybox' ||
    tableName === 'mcp_servers.memorybox.env' ||
    tableName === 'mcp_servers."memorybox"' ||
    tableName === 'mcp_servers."memorybox".env'
  );
}

function isAnyTableHeader(line: string): boolean {
  const trimmed = line.trim();
  return /^\[{1,2}\s*[^\]]+?\s*\]{1,2}(?:\s*#.*)?$/.test(trimmed);
}

function hasConflictingInlineMcpServers(lines: readonly string[]): boolean {
  let inTable = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }
    if (isAnyTableHeader(trimmed)) {
      inTable = true;
      continue;
    }
    if (!inTable && /^mcp_servers\s*=\s*\{/.test(trimmed)) {
      return true;
    }
  }
  return false;
}

function collapseExcessBlankLines(lines: readonly string[]): string[] {
  const result: string[] = [];
  let consecutiveBlanks = 0;

  for (const line of lines) {
    if (line.trim().length === 0) {
      consecutiveBlanks += 1;
      if (consecutiveBlanks <= 1) {
        result.push('');
      }
    } else {
      consecutiveBlanks = 0;
      result.push(line);
    }
  }

  while (result.length > 0 && result[0] === '') {
    result.shift();
  }
  while (result.length > 0 && result[result.length - 1] === '') {
    result.pop();
  }

  return result;
}

function stripUnmanagedMemoryBoxTables(lines: readonly string[]): {
  readonly lines: string[];
  readonly removed: boolean;
  readonly firstRemovedIndex: number | null;
} {
  const out: string[] = [];
  let skipping = false;
  let removed = false;
  let firstRemovedIndex: number | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (isManagedTableHeader(line)) {
      skipping = true;
      removed = true;
      if (firstRemovedIndex === null) {
        firstRemovedIndex = out.length;
      }
      continue;
    }
    if (skipping && isAnyTableHeader(line)) {
      skipping = false;
    }
    if (!skipping) {
      out.push(line);
    }
  }

  return { lines: out, removed, firstRemovedIndex };
}

export function upsertCodexMcpConfig(
  rawContent: string | null,
  entry: CodexMcpConfigEntry,
): Result<{ readonly content: string; readonly changed: boolean }, CodexConfigError> {
  const block = renderCodexManagedBlock(entry);

  if (rawContent === null || rawContent.trim().length === 0) {
    const nextContent = `${block}\n`;
    return ok({ content: nextContent, changed: rawContent !== nextContent });
  }

  const normalized = rawContent.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  if (hasConflictingInlineMcpServers(lines)) {
    return err({
      code: 'CODEX_CONFIG_CONFLICT',
      message:
        'Codex config defines an inline top-level "mcp_servers = { ... }" table; convert it to TOML [mcp_servers.*] tables before running mb connect',
    });
  }

  const beginIndices: number[] = [];
  const endIndices: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed === CODEX_BEGIN_MARKER) {
      beginIndices.push(i);
    } else if (trimmed === CODEX_END_MARKER) {
      endIndices.push(i);
    }
  }

  if (
    beginIndices.length > 1 ||
    endIndices.length > 1 ||
    beginIndices.length !== endIndices.length ||
    (beginIndices.length === 1 && beginIndices[0]! >= endIndices[0]!)
  ) {
    return err({
      code: 'CODEX_CONFIG_INVALID_MARKERS',
      message: 'Malformed memorybox markers found in Codex config.toml',
    });
  }

  const blockLines = block.split('\n');

  if (beginIndices.length === 1) {
    const start = beginIndices[0]!;
    const end = endIndices[0]!;
    const before = lines.slice(0, start);
    const after = lines.slice(end + 1);
    const merged = [...before, ...blockLines, ...after];
    const nextContent = `${merged.join('\n')}\n`;
    return ok({ content: nextContent, changed: rawContent !== nextContent });
  }

  const stripped = stripUnmanagedMemoryBoxTables(lines);
  if (stripped.removed && stripped.firstRemovedIndex !== null) {
    const before = stripped.lines.slice(0, stripped.firstRemovedIndex);
    const after = stripped.lines.slice(stripped.firstRemovedIndex);
    while (before.length > 0 && before[before.length - 1]?.trim() === '') {
      before.pop();
    }
    while (after.length > 0 && after[0]?.trim() === '') {
      after.shift();
    }

    const parts: string[] = [];
    if (before.length > 0) {
      parts.push(...before, '');
    }
    parts.push(...blockLines);
    if (after.length > 0) {
      parts.push('', ...after);
    }
    const nextContent = `${parts.join('\n')}\n`;
    return ok({ content: nextContent, changed: rawContent !== nextContent });
  }

  // Append cleanly at the end preserving all existing lines/comments byte-for-byte.
  const trimmedEnd = [...lines];
  while (trimmedEnd.length > 0 && trimmedEnd[trimmedEnd.length - 1]?.trim() === '') {
    trimmedEnd.pop();
  }
  const merged = trimmedEnd.length > 0 ? [...trimmedEnd, '', ...blockLines] : [...blockLines];
  const nextContent = `${merged.join('\n')}\n`;
  return ok({ content: nextContent, changed: rawContent !== nextContent });
}

export function removeCodexMcpConfig(
  rawContent: string,
): Result<
  { readonly content: string; readonly removed: boolean; readonly isEmpty: boolean },
  CodexConfigError
> {
  const normalized = rawContent.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const beginIdx = lines.findIndex((line) => line.trim() === CODEX_BEGIN_MARKER);
  const endIdx = lines.findIndex((line) => line.trim() === CODEX_END_MARKER);

  if (beginIdx >= 0 !== endIdx >= 0 || (beginIdx >= 0 && beginIdx >= endIdx)) {
    return err({
      code: 'CODEX_CONFIG_INVALID_MARKERS',
      message: 'Malformed memorybox markers found in Codex config.toml',
    });
  }

  let workingLines = [...lines];
  let removed = false;

  if (beginIdx >= 0 && endIdx > beginIdx) {
    workingLines = [...workingLines.slice(0, beginIdx), ...workingLines.slice(endIdx + 1)];
    removed = true;
  }

  const stripped = stripUnmanagedMemoryBoxTables(workingLines);
  if (stripped.removed) {
    workingLines = stripped.lines;
    removed = true;
  }

  if (!removed) {
    return ok({
      content: rawContent,
      removed: false,
      isEmpty: rawContent.trim().length === 0,
    });
  }

  const cleaned = collapseExcessBlankLines(workingLines);
  if (cleaned.length === 0) {
    return ok({ content: '', removed: true, isEmpty: true });
  }

  return ok({
    content: `${cleaned.join('\n')}\n`,
    removed: true,
    isEmpty: false,
  });
}

function parseTomlStringValue(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"')) {
    // Scan until unescaped closing quote, ignoring trailing comments.
    let i = 1;
    let out = '';
    while (i < trimmed.length) {
      const ch = trimmed[i]!;
      if (ch === '\\' && i + 1 < trimmed.length) {
        const next = trimmed[i + 1]!;
        if (next === '"') {
          out += '"';
          i += 2;
        } else if (next === '\\') {
          out += '\\';
          i += 2;
        } else if (next === 'n') {
          out += '\n';
          i += 2;
        } else if (next === 'r') {
          out += '\r';
          i += 2;
        } else if (next === 't') {
          out += '\t';
          i += 2;
        } else if (next === 'u' && i + 5 < trimmed.length) {
          const hex = trimmed.slice(i + 2, i + 6);
          const code = Number.parseInt(hex, 16);
          if (!Number.isNaN(code)) {
            out += String.fromCharCode(code);
            i += 6;
          } else {
            return null;
          }
        } else {
          out += next;
          i += 2;
        }
        continue;
      }
      if (ch === '"') {
        return out;
      }
      out += ch;
      i += 1;
    }
    return null;
  }

  if (trimmed.startsWith("'")) {
    const close = trimmed.indexOf("'", 1);
    if (close === -1) {
      return null;
    }
    return trimmed.slice(1, close);
  }

  return null;
}

function parseTomlStringArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[')) {
    return [];
  }
  const results: string[] = [];
  let i = 1;
  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if (ch === ']') {
      break;
    }
    if (ch === '"' || ch === "'") {
      const parsed = parseTomlStringValue(trimmed.slice(i));
      if (parsed === null) {
        break;
      }
      results.push(parsed);
      // Advance past closing quote.
      if (ch === '"') {
        i += 1;
        while (i < trimmed.length) {
          if (trimmed[i] === '\\') {
            i += 2;
            continue;
          }
          if (trimmed[i] === '"') {
            i += 1;
            break;
          }
          i += 1;
        }
      } else {
        const close = trimmed.indexOf("'", i + 1);
        i = close === -1 ? trimmed.length : close + 1;
      }
      continue;
    }
    i += 1;
  }
  return results;
}

export function inspectCodexMcpConfig(rawContent: string | null): CodexMcpInspection {
  if (rawContent === null || rawContent.trim().length === 0) {
    return { configured: false, command: null, args: [], env: {} };
  }

  const lines = rawContent.replace(/\r\n/g, '\n').split('\n');
  let section: 'none' | 'server' | 'env' = 'none';
  let foundServer = false;
  let command: string | null = null;
  let args: string[] = [];
  const env: Record<string, string> = {};

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }

    const headerMatch = /^\[\s*([^\]]+?)\s*\](?:\s*#.*)?$/.exec(trimmed);
    if (headerMatch !== null) {
      const table = headerMatch[1]!.replace(/\s+/g, '');
      if (table === 'mcp_servers.memorybox' || table === 'mcp_servers."memorybox"') {
        section = 'server';
        foundServer = true;
      } else if (table === 'mcp_servers.memorybox.env' || table === 'mcp_servers."memorybox".env') {
        section = 'env';
      } else {
        section = 'none';
      }
      continue;
    }

    if (section === 'none') {
      continue;
    }

    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) {
      continue;
    }
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();

    if (section === 'server') {
      if (key === 'command') {
        command = parseTomlStringValue(val);
      } else if (key === 'args') {
        args = parseTomlStringArray(val);
      }
    } else if (section === 'env') {
      const parsedVal = parseTomlStringValue(val);
      if (parsedVal !== null) {
        env[key] = parsedVal;
      }
    }
  }

  return {
    configured: foundServer,
    command,
    args,
    env,
  };
}

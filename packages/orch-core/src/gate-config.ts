import { GATE_ID_REGEX, type GateId } from '@memorybox/contracts';
import type { CommandGateDefinition, GateCatalog, GateDefinition } from './gate-catalog.js';

export const ALLOWED_GATE_CONFIG_EXECUTABLES = new Set<string>([
  'pnpm',
  'npm',
  'npx',
  'node',
  'vitest',
  'tsc',
  'eslint',
  'prettier',
  'python3',
  'python',
  'pytest',
  'mypy',
  'ruff',
  'go',
  'cargo',
]);

const FORBIDDEN_ARG_META_REGEX = /[;&|`$<>\\!\n\r\0]/;
const FORBIDDEN_INLINE_EVAL_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  node: new Set(['-e', '--eval', '-p', '--print']),
  python: new Set(['-c']),
  python3: new Set(['-c']),
};

export class OrchGateConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrchGateConfigError';
  }
}

export interface OrchGateEntryConfig {
  readonly id: GateId;
  readonly executable: string;
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly description: string;
}

export interface ParsedOrchGateConfig {
  readonly version: 1;
  readonly gates: readonly OrchGateEntryConfig[];
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseInlineArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
    throw new OrchGateConfigError(`Expected YAML array syntax, got "${raw}"`);
  }
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) return [];
  // Prefer JSON parsing when valid; fall back to simple comma-separated scalar parsing
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
      return parsed;
    }
  } catch {
    // Fall through to simple YAML inline list parser
  }
  return inner.split(',').map((item) => unquoteScalar(item));
}

function stripInlineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

interface RawGateEntry {
  executable?: unknown;
  argv?: unknown;
  timeout_ms?: unknown;
  description?: unknown;
}

function parseSimpleYamlGateConfig(rawText: string): {
  version?: unknown;
  gates?: Record<string, RawGateEntry>;
} {
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{')) {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new OrchGateConfigError('.orch/gate.yml root must be a mapping object');
    }
    return parsed as { version?: unknown; gates?: Record<string, RawGateEntry> };
  }

  let version: unknown;
  const gates: Record<string, RawGateEntry> = {};
  let inGates = false;
  let currentGateId: string | null = null;
  let inArgvList = false;

  const lines = rawText.split(/\r?\n/);
  for (const rawLine of lines) {
    const cleaned = stripInlineComment(rawLine).replace(/\s+$/, '');
    if (cleaned.trim().length === 0) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    const content = cleaned.trim();

    if (indent === 0) {
      inArgvList = false;
      currentGateId = null;
      if (content === 'gates:') {
        inGates = true;
        continue;
      }
      inGates = false;
      const sepIdx = content.indexOf(':');
      if (sepIdx === -1) {
        throw new OrchGateConfigError(`Malformed top-level line in .orch/gate.yml: "${content}"`);
      }
      const key = content.slice(0, sepIdx).trim();
      const val = unquoteScalar(content.slice(sepIdx + 1));
      if (key === 'version') {
        version = Number(val);
      } else {
        throw new OrchGateConfigError(`Unsupported top-level key "${key}" in .orch/gate.yml`);
      }
      continue;
    }

    if (!inGates) {
      throw new OrchGateConfigError(`Unexpected indented line outside "gates:": "${content}"`);
    }

    if (indent === 2) {
      inArgvList = false;
      if (!content.endsWith(':')) {
        throw new OrchGateConfigError(`Expected gate id mapping under "gates:", got "${content}"`);
      }
      const gateId = unquoteScalar(content.slice(0, -1));
      currentGateId = gateId;
      gates[gateId] = {};
      continue;
    }

    if (currentGateId === null) {
      throw new OrchGateConfigError(`Unexpected line before gate id declaration: "${content}"`);
    }

    const entry = gates[currentGateId]!;
    if (inArgvList && content.startsWith('- ')) {
      const list = Array.isArray(entry.argv) ? (entry.argv as string[]) : [];
      list.push(unquoteScalar(content.slice(2)));
      entry.argv = list;
      continue;
    }

    inArgvList = false;
    const sepIdx = content.indexOf(':');
    if (sepIdx === -1) {
      throw new OrchGateConfigError(
        `Malformed property under gate "${currentGateId}" in .orch/gate.yml: "${content}"`,
      );
    }
    const prop = content.slice(0, sepIdx).trim();
    const valStr = content.slice(sepIdx + 1).trim();

    if (prop === 'executable') {
      entry.executable = unquoteScalar(valStr);
    } else if (prop === 'description') {
      entry.description = unquoteScalar(valStr);
    } else if (prop === 'timeout_ms') {
      entry.timeout_ms = Number(unquoteScalar(valStr));
    } else if (prop === 'argv') {
      if (valStr.length === 0) {
        entry.argv = [];
        inArgvList = true;
      } else {
        entry.argv = parseInlineArray(valStr);
      }
    } else {
      throw new OrchGateConfigError(
        `Unsupported property "${prop}" on gate "${currentGateId}" in .orch/gate.yml`,
      );
    }
  }

  return { version, gates };
}

/**
 * Strictly parses and validates an optional `.orch/gate.yml` read from the immutable base commit
 * (`SEC-005`). Rejects arbitrary shell invocations, forbidden metacharacters, and unallowlisted
 * binaries (fail-closed).
 */
export function parseOrchGateConfig(rawText: string): ParsedOrchGateConfig {
  const parsed = parseSimpleYamlGateConfig(rawText);
  if (parsed.version !== 1) {
    throw new OrchGateConfigError(
      `Unsupported .orch/gate.yml version: expected 1, got ${String(parsed.version)}`,
    );
  }
  if (
    parsed.gates === undefined ||
    typeof parsed.gates !== 'object' ||
    parsed.gates === null ||
    Array.isArray(parsed.gates)
  ) {
    throw new OrchGateConfigError('.orch/gate.yml must define a "gates" mapping');
  }

  const entries: OrchGateEntryConfig[] = [];
  for (const [gateId, raw] of Object.entries(parsed.gates)) {
    if (!GATE_ID_REGEX.test(gateId) || gateId === 'file_exists' || gateId === 'grep') {
      throw new OrchGateConfigError(
        `Invalid or reserved gate_id "${gateId}" in .orch/gate.yml (SEC-005)`,
      );
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new OrchGateConfigError(`Gate "${gateId}" entry must be an object`);
    }
    const executable = raw.executable;
    if (typeof executable !== 'string' || !ALLOWED_GATE_CONFIG_EXECUTABLES.has(executable)) {
      throw new OrchGateConfigError(
        `Gate "${gateId}" executable "${String(executable)}" is not in the SEC-005 allowlist`,
      );
    }
    const argv = raw.argv ?? [];
    if (!Array.isArray(argv) || !argv.every((item) => typeof item === 'string')) {
      throw new OrchGateConfigError(`Gate "${gateId}" argv must be an array of strings`);
    }
    const forbiddenFlags = FORBIDDEN_INLINE_EVAL_FLAGS[executable];
    for (const token of argv) {
      if (FORBIDDEN_ARG_META_REGEX.test(token)) {
        throw new OrchGateConfigError(
          `Gate "${gateId}" arg "${token}" contains forbidden shell metacharacters (SEC-005)`,
        );
      }
      if (forbiddenFlags?.has(token)) {
        throw new OrchGateConfigError(
          `Gate "${gateId}" disallows inline code evaluation flag "${token}" for "${executable}" (SEC-005)`,
        );
      }
    }
    const timeoutMs = raw.timeout_ms === undefined ? 180_000 : Number(raw.timeout_ms);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 600_000) {
      throw new OrchGateConfigError(
        `Gate "${gateId}" timeout_ms must be an integer between 1000 and 600000`,
      );
    }
    const description =
      typeof raw.description === 'string' && raw.description.trim().length > 0
        ? raw.description.trim()
        : `Run base-commit .orch/gate.yml gate "${gateId}"`;

    entries.push({
      id: gateId,
      executable,
      argv: [...argv],
      timeoutMs,
      description,
    });
  }

  if (entries.length === 0) {
    throw new OrchGateConfigError('.orch/gate.yml must declare at least one gate');
  }

  return { version: 1, gates: entries };
}

export function applyOrchGateConfigToCatalog(
  baseCatalog: GateCatalog,
  config: ParsedOrchGateConfig,
): GateCatalog {
  const merged: Record<string, GateDefinition> = { ...baseCatalog };
  for (const gate of config.gates) {
    const def: CommandGateDefinition = {
      id: gate.id,
      kind: 'command',
      description: gate.description,
      defaultTimeoutMs: gate.timeoutMs,
      allowedArgs: [],
      buildCommand: () => ({
        executable: gate.executable,
        argv: gate.argv,
      }),
    };
    merged[gate.id] = def;
  }
  return Object.freeze(merged);
}

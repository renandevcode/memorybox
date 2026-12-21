import type { GateKind, MechanicalId } from './types.js';

export function gateKindOf(gateId: string | null): GateKind | null {
  if (gateId === null) return null;
  if (/lint/i.test(gateId)) return 'lint';
  if (/type|tsc/i.test(gateId)) return 'typecheck';
  if (/test|vitest|jest|spec/i.test(gateId)) return 'test';
  return null;
}

/**
 * Deterministic extraction of a stable, mechanically verifiable identifier from (already
 * redacted) gate output: ESLint rule id, TypeScript `TSxxxx` code or failing test name.
 * Returns `null` when the failure is not mechanically identifiable (falls to Anchored Fact).
 */
export function extractMechanicalId(gateId: string | null, output: string): MechanicalId | null {
  const kind = gateKindOf(gateId);
  if (kind === null) return null;
  if (kind === 'lint') {
    const m = /^\s*\d+:\d+\s+(?:error|warning)\s+.*\s{2,}([@a-z][\w@/.-]*)\s*$/im.exec(output);
    return m?.[1] !== undefined ? { kind, id: m[1] } : null;
  }
  if (kind === 'typecheck') {
    const m = /\berror (TS\d{4})\b/.exec(output);
    return m?.[1] !== undefined ? { kind, id: m[1] } : null;
  }
  const m = /(?:FAIL|×|✗|✕)\s+([^\n]{3,200})/.exec(output);
  return m?.[1] !== undefined ? { kind, id: m[1].trim() } : null;
}

/** Deterministic anchor: longest touched path referenced by the output, else first sorted path. */
export function deriveAnchor(touches: readonly string[], output: string): string {
  const normalized = touches
    .map((p) => p.replace(/\/?\*+$/, '').replace(/^\.\//, ''))
    .filter((p) => p.length > 0)
    .sort();
  if (normalized.length === 0) return 'unanchored';
  let best: string | null = null;
  for (const p of normalized) {
    if (output.includes(p) && (best === null || p.length > best.length)) best = p;
  }
  return best ?? normalized[0]!;
}

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { redactText } from '@memorybox/redaction';
import {
  type GuardrailStatsRecord,
  type GuardrailSurface,
  type GuardrailWarning,
} from './schema.js';

export function resolveGuardrailStatsPath(baseDir: string): string {
  return path.join(baseDir, 'evals', 'guardrail-stats.json');
}

function createEmptyStats(nowIso: string): GuardrailStatsRecord {
  return {
    schema_version: 1,
    updated_at: nowIso,
    total_evaluations: 0,
    total_warnings: 0,
    by_surface: {},
    by_rule: {},
  };
}

/** Zod-free shape check (keeps the hook process light); mirrors GuardrailStatsRecordSchema. */
function isGuardrailStatsRecord(value: unknown): value is GuardrailStatsRecord {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v['schema_version'] === 1 &&
    typeof v['updated_at'] === 'string' &&
    Number.isInteger(v['total_evaluations']) &&
    Number.isInteger(v['total_warnings']) &&
    typeof v['by_surface'] === 'object' &&
    v['by_surface'] !== null &&
    typeof v['by_rule'] === 'object' &&
    v['by_rule'] !== null
  );
}

export async function readGuardrailStats(baseDir: string): Promise<GuardrailStatsRecord | null> {
  const statsPath = resolveGuardrailStatsPath(baseDir);
  try {
    const raw = await fs.readFile(statsPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return isGuardrailStatsRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function recordGuardrailEvaluation(options: {
  readonly baseDir: string;
  readonly surface: GuardrailSurface;
  readonly warnings: readonly GuardrailWarning[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}): Promise<GuardrailStatsRecord | null> {
  // SEC-001: never write local stats from an isolated executor.
  if ((options.env?.['MEMORYBOX_ROLE'] ?? process.env['MEMORYBOX_ROLE']) === 'executor') {
    return null;
  }

  const nowIso = new Date().toISOString();
  const statsPath = resolveGuardrailStatsPath(options.baseDir);
  const current = (await readGuardrailStats(options.baseDir)) ?? createEmptyStats(nowIso);

  const bySurface: Record<string, number> = { ...current.by_surface };
  bySurface[options.surface] = (bySurface[options.surface] ?? 0) + 1;

  const byRule: Record<
    string,
    { warnings: number; last_triggered_at: string; last_snippet_redacted: string }
  > = { ...current.by_rule };

  for (const warning of options.warnings) {
    const prev = byRule[warning.rule_id];
    byRule[warning.rule_id] = {
      warnings: (prev?.warnings ?? 0) + 1,
      last_triggered_at: nowIso,
      last_snippet_redacted: redactText(warning.snippet_redacted).redacted,
    };
  }

  const next: GuardrailStatsRecord = {
    schema_version: 1,
    updated_at: nowIso,
    total_evaluations: current.total_evaluations + 1,
    total_warnings: current.total_warnings + options.warnings.length,
    by_surface: bySurface,
    by_rule: byRule,
  };

  try {
    const dir = path.dirname(statsPath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.writeFile(statsPath, `${JSON.stringify(next, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    return next;
  } catch {
    return null;
  }
}

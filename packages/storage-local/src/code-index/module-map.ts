import * as fs from 'node:fs';
import * as path from 'node:path';
import type { MemoryItem } from '@memorybox/core';
import YAML from 'yaml';

export interface ModuleRule {
  readonly id: string;
  readonly name?: string;
  readonly paths: readonly string[];
  readonly anchors: readonly string[];
}

export interface ModulesConfig {
  readonly version: 1;
  readonly modules: readonly ModuleRule[];
}

function parseModulesConfig(raw: unknown): ModulesConfig | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (obj['version'] !== undefined && obj['version'] !== 1) {
    return null;
  }
  if (!Array.isArray(obj['modules'])) {
    return null;
  }
  const rules: ModuleRule[] = [];
  for (const entry of obj['modules']) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return null;
    }
    const rec = entry as Record<string, unknown>;
    if (
      typeof rec['id'] !== 'string' ||
      rec['id'].trim().length === 0 ||
      rec['id'].trim().length > 120
    ) {
      return null;
    }
    if (!Array.isArray(rec['paths']) || rec['paths'].length === 0) {
      return null;
    }
    const paths: string[] = [];
    for (const p of rec['paths']) {
      if (typeof p !== 'string' || p.trim().length === 0) {
        return null;
      }
      paths.push(p.trim());
    }
    const anchors: string[] = [];
    if (rec['anchors'] !== undefined) {
      if (!Array.isArray(rec['anchors'])) {
        return null;
      }
      for (const a of rec['anchors']) {
        if (typeof a !== 'string' || a.trim().length === 0) {
          return null;
        }
        anchors.push(a.trim());
      }
    }
    const name =
      typeof rec['name'] === 'string' && rec['name'].trim().length > 0
        ? rec['name'].trim()
        : undefined;
    rules.push({
      id: rec['id'].trim(),
      ...(name !== undefined ? { name } : {}),
      paths,
      anchors,
    });
  }
  return { version: 1, modules: rules };
}

export interface ModuleResolution {
  readonly modules: readonly string[];
  readonly anchors: readonly string[];
  readonly pathPrefixes: readonly string[];
  readonly source: 'explicit_yaml' | 'fallback' | 'mixed';
}

interface CachedConfig {
  readonly mtimeMs: number;
  readonly config: ModulesConfig;
}

function normalizePosix(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function matchesRulePattern(targetPath: string, pattern: string): boolean {
  const normTarget = normalizePosix(targetPath);
  const normPattern = normalizePosix(pattern);
  if (normTarget === normPattern) {
    return true;
  }
  if (normPattern.includes('*')) {
    const escaped = normPattern
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '__DOUBLE_STAR__')
      .replace(/\*/g, '[^/]*')
      .replace(/__DOUBLE_STAR__/g, '.*');
    const regex = new RegExp(`^${escaped}$`);
    if (regex.test(normTarget)) {
      return true;
    }
    // Also match directory prefixes cleanly (e.g. `packages/daemon/**` matches `packages/daemon`)
    const staticPrefix = normPattern.slice(0, normPattern.indexOf('*')).replace(/\/+$/, '');
    if (
      staticPrefix.length > 0 &&
      (normTarget === staticPrefix || normTarget.startsWith(`${staticPrefix}/`))
    ) {
      return true;
    }
    return false;
  }
  return normTarget.startsWith(`${normPattern}/`);
}

function extractStaticPrefix(pattern: string): string {
  const norm = normalizePosix(pattern);
  const starIdx = norm.indexOf('*');
  if (starIdx === -1) {
    return norm;
  }
  return norm.slice(0, starIdx).replace(/\/+$/, '');
}

function deriveFallbackModule(targetPath: string): {
  readonly id: string;
  readonly anchors: readonly string[];
  readonly prefix: string;
} | null {
  const norm = normalizePosix(targetPath);
  const segments = norm.split('/').filter((s) => s.length > 0 && s !== '*');
  if (segments.length === 0) {
    return null;
  }

  const first = segments[0]!;
  const second = segments[1];
  if ((first === 'packages' || first === 'apps' || first === 'services') && second !== undefined) {
    const prefix = `${first}/${second}`;
    return {
      id: second,
      anchors: [`module:${second}`, prefix],
      prefix,
    };
  }

  if (first === 'src' && second !== undefined) {
    const prefix = `src/${second}`;
    return {
      id: second,
      anchors: [`module:${second}`, prefix],
      prefix,
    };
  }

  return {
    id: first,
    anchors: [`module:${first}`, first],
    prefix: first,
  };
}

/**
 * Resolves `touches_paths[]` into semantic module anchors (`domínio <-> caminhos de código`).
 * Loads optional `<repoPath>/.memorybox/modules.yaml` with mtime caching and falls back
 * deterministically to directory/package structure (`packages/<name>`, `apps/<name>`, `src/<dir>`).
 */
export class ModuleMapResolver {
  private readonly cache = new Map<string, CachedConfig | null>();

  private loadConfig(repoPath: string | undefined): ModulesConfig | null {
    if (repoPath === undefined || repoPath.trim().length === 0) {
      return null;
    }
    const configPath = path.join(path.resolve(repoPath), '.memorybox', 'modules.yaml');
    let stat: fs.Stats;
    try {
      stat = fs.statSync(configPath);
    } catch {
      this.cache.delete(configPath);
      return null;
    }

    const cached = this.cache.get(configPath);
    if (cached !== undefined && cached !== null && cached.mtimeMs === stat.mtimeMs) {
      return cached.config;
    }

    try {
      const raw = fs.readFileSync(configPath, 'utf8');
      const parsedYaml = YAML.parse(raw) as unknown;
      const validated = parseModulesConfig(parsedYaml);
      if (validated === null) {
        return null;
      }
      this.cache.set(configPath, { mtimeMs: stat.mtimeMs, config: validated });
      return validated;
    } catch {
      return null;
    }
  }

  public resolve(touchesPaths: readonly string[], repoPath?: string): ModuleResolution {
    const config = this.loadConfig(repoPath);
    const modules = new Set<string>();
    const anchors = new Set<string>();
    const prefixes = new Set<string>();

    let matchedExplicit = false;
    let matchedFallback = false;

    for (const rawTouch of touchesPaths) {
      const touch = normalizePosix(rawTouch);
      if (touch.length === 0) continue;

      let explicitHit = false;
      if (config !== null) {
        for (const rule of config.modules) {
          if (rule.paths.some((pattern) => matchesRulePattern(touch, pattern))) {
            explicitHit = true;
            matchedExplicit = true;
            modules.add(rule.id);
            anchors.add(`module:${rule.id}`);
            anchors.add(rule.id);
            for (const anchor of rule.anchors) {
              anchors.add(anchor);
            }
            for (const pattern of rule.paths) {
              const prefix = extractStaticPrefix(pattern);
              if (prefix.length > 0) {
                prefixes.add(prefix);
                anchors.add(prefix);
              }
            }
          }
        }
      }

      if (!explicitHit) {
        const fb = deriveFallbackModule(touch);
        if (fb !== null) {
          matchedFallback = true;
          modules.add(fb.id);
          for (const a of fb.anchors) {
            anchors.add(a);
          }
          prefixes.add(fb.prefix);
        }
      }
    }

    const source =
      matchedExplicit && matchedFallback ? 'mixed' : matchedExplicit ? 'explicit_yaml' : 'fallback';

    return {
      modules: [...modules],
      anchors: [...anchors],
      pathPrefixes: [...prefixes],
      source,
    };
  }
}

export interface CodeGraphAffinityHints {
  readonly relatedPaths?: readonly string[];
  readonly symbolKeys?: readonly string[];
  readonly symbolNames?: readonly string[];
}

const EXPLICIT_GLOBAL_ANCHORS: ReadonlySet<string> = new Set([
  'repo:*',
  'global',
  'repo:all',
  'repo',
  '*',
  'all',
]);

const EXPLICIT_GLOBAL_PATHS: ReadonlySet<string> = new Set(['*', '**', '.', './']);

function isGlobalPathMarker(rawPath: string): boolean {
  const trimmed = rawPath.trim().replace(/\\/g, '/');
  return EXPLICIT_GLOBAL_PATHS.has(trimmed);
}

/**
 * Returns true ONLY when a MemoryItem is an explicit repository/org-wide policy
 * (`authority === 'policy'` or legacy `epistemic_type === 'constraint'`) explicitly marked
 * as applicable across the whole repository (via global anchor/path marker or org-wide scope).
 *
 * Unanchored decisions, conventions, gotchas, observations, and non-global policies
 * return false and are blocked from automatic injection by the unanchored barrier (B0-B).
 */
export function isExplicitGlobalPolicy(item: MemoryItem): boolean {
  const isPolicyAuthority =
    item.authority === 'policy' ||
    (item.authority === undefined && item.epistemic_type === 'constraint');
  if (!isPolicyAuthority) {
    return false;
  }

  const trimmedAnchor =
    item.anchor !== undefined && item.anchor !== null ? item.anchor.trim().toLowerCase() : '';
  if (trimmedAnchor.length > 0 && EXPLICIT_GLOBAL_ANCHORS.has(trimmedAnchor)) {
    return true;
  }

  if (item.related_paths.some((p) => isGlobalPathMarker(p))) {
    return true;
  }

  // Org-wide policy with no narrow project/path/anchor restriction applies across all repos in the org.
  if (
    item.scope === 'org' &&
    item.project_id === null &&
    item.related_paths.length === 0 &&
    trimmedAnchor.length === 0
  ) {
    return true;
  }

  return false;
}

/**
 * Scores how strongly a MemoryItem is anchored to the target paths, resolved modules,
 * and optional `code.db` graph neighborhood.
 * Higher score = stronger direct applicability:
 * - 100: direct file/prefix overlap with `touches_paths`
 * - 90: connected via `code.db` depth-1 symbols/edges (imported/caller/test file or symbol anchor)
 * - 75: explicit `item.anchor` matches one of the resolved module anchors
 * - 50: `item.related_paths` overlaps a resolved module `pathPrefix`
 * - 20: explicit repo/org-wide global policy (`isExplicitGlobalPolicy`)
 * - 0: unanchored or unrelated item (blocked by the unanchored barrier)
 */
export function scoreMemoryItemAffinity(
  item: MemoryItem,
  resolution: ModuleResolution,
  touchesPaths: readonly string[],
  codeGraphHints?: CodeGraphAffinityHints,
): number {
  const normTouches = touchesPaths.map(normalizePosix).filter((p) => p.length > 0);
  const normRelated = item.related_paths
    .filter((p) => !isGlobalPathMarker(p))
    .map(normalizePosix)
    .filter((p) => p.length > 0);

  for (const rel of normRelated) {
    for (const touch of normTouches) {
      if (
        rel === touch ||
        touch.startsWith(`${rel}/`) ||
        rel.startsWith(`${touch}/`) ||
        matchesRulePattern(touch, rel) ||
        matchesRulePattern(rel, touch)
      ) {
        return 100;
      }
    }
  }

  // Code-graph (code.db) symbol & depth-1 edge applicability
  if (codeGraphHints !== undefined) {
    const graphPaths = (codeGraphHints.relatedPaths ?? [])
      .map(normalizePosix)
      .filter((p) => p.length > 0);
    for (const rel of normRelated) {
      for (const graphPath of graphPaths) {
        if (
          rel === graphPath ||
          graphPath.startsWith(`${rel}/`) ||
          rel.startsWith(`${graphPath}/`) ||
          matchesRulePattern(graphPath, rel) ||
          matchesRulePattern(rel, graphPath)
        ) {
          return 90;
        }
      }
    }

    if (item.anchor !== undefined && item.anchor !== null && item.anchor.trim().length > 0) {
      const anchorLower = item.anchor.trim().toLowerCase();
      const strippedSymbolAnchor = anchorLower.startsWith('symbol:')
        ? anchorLower.slice('symbol:'.length)
        : anchorLower;
      for (const symKey of codeGraphHints.symbolKeys ?? []) {
        const keyLower = symKey.toLowerCase();
        if (keyLower === anchorLower || keyLower === strippedSymbolAnchor) {
          return 90;
        }
      }
      for (const symName of codeGraphHints.symbolNames ?? []) {
        const nameLower = symName.toLowerCase();
        if (nameLower === anchorLower || nameLower === strippedSymbolAnchor) {
          return 90;
        }
      }
    }
  }

  if (item.anchor !== undefined && item.anchor !== null && item.anchor.trim().length > 0) {
    const normAnchor = item.anchor.trim();
    const anchorLower = normAnchor.toLowerCase();
    for (const resolvedAnchor of resolution.anchors) {
      if (resolvedAnchor.toLowerCase() === anchorLower) {
        return 75;
      }
    }
    for (const modId of resolution.modules) {
      if (anchorLower === modId.toLowerCase() || anchorLower === `module:${modId.toLowerCase()}`) {
        return 75;
      }
    }
  }

  for (const rel of normRelated) {
    for (const prefix of resolution.pathPrefixes) {
      if (rel === prefix || rel.startsWith(`${prefix}/`) || prefix.startsWith(`${rel}/`)) {
        return 50;
      }
    }
  }

  if (isExplicitGlobalPolicy(item)) {
    return 20;
  }

  return 0;
}

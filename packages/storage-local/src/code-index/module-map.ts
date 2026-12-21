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

/**
 * Scores how strongly a MemoryItem is anchored to the target paths / resolved modules.
 * Higher score = stronger direct relevance:
 * - 100: direct file/prefix overlap with `touches_paths`
 * - 75: explicit `item.anchor` matches one of the resolved module anchors
 * - 50: `item.related_paths` overlaps a resolved module `pathPrefix`
 * - 20: repository/org-wide policy or constraint with no narrow path restriction
 * - 0: unrelated path-scoped item
 */
export function scoreMemoryItemAffinity(
  item: MemoryItem,
  resolution: ModuleResolution,
  touchesPaths: readonly string[],
): number {
  const normTouches = touchesPaths.map(normalizePosix).filter((p) => p.length > 0);
  const normRelated = item.related_paths.map(normalizePosix).filter((p) => p.length > 0);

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

  // Unanchored / repo-wide constraints, policies, or decisions still apply
  const isUnanchored =
    normRelated.length === 0 && (item.anchor === undefined || item.anchor === null);
  if (
    isUnanchored &&
    (item.authority === 'policy' ||
      item.authority === 'decision' ||
      item.epistemic_type === 'constraint' ||
      item.epistemic_type === 'decision')
  ) {
    return 20;
  }

  return 0;
}

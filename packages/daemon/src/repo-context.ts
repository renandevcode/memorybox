import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { computeSha256, type ContentHash } from '@memorybox/core';

export interface RepoHandoffMetadata {
  readonly branch: string;
  readonly head_sha: string;
  readonly diff_stat: string;
  readonly modified_files: readonly string[];
  readonly failing_checks: readonly string[];
}

/**
 * Pluggable provider for deterministic repository metadata.
 * Task 1.4 supplies a minimal fallback; Task 1.6 plugs in the real passive Git extractor.
 */
export interface HandoffMetadataProvider {
  extract(repoPath: string | null): Promise<RepoHandoffMetadata>;
}

/**
 * Pluggable provider for computing the repository constitution hash.
 * Task 1.4 hashes existing constitution/AGENTS/CLAUDE files; Task 1.5 plugs in compiled output.
 */
export interface ConstitutionHashProvider {
  computeHash(repoPath: string): Promise<ContentHash>;
}

export const PLACEHOLDER_HEAD_SHA = '0000000000000000000000000000000000000000';

/**
 * Derives a deterministic, stable repo_id from a repository filesystem path.
 */
export function deriveRepoId(repoPath: string): string {
  const normalized = path.resolve(repoPath).replace(/\\/g, '/').replace(/\/+$/, '');
  const hash = computeSha256(normalized).slice('sha256:'.length, 'sha256:'.length + 16);
  return `repo_${hash}`;
}

export class DefaultHandoffMetadataProvider implements HandoffMetadataProvider {
  public async extract(_repoPath: string | null): Promise<RepoHandoffMetadata> {
    return {
      branch: 'unknown',
      head_sha: PLACEHOLDER_HEAD_SHA,
      diff_stat: '',
      modified_files: [],
      failing_checks: [],
    };
  }
}

export class DefaultConstitutionHashProvider implements ConstitutionHashProvider {
  public async computeHash(repoPath: string): Promise<ContentHash> {
    const resolvedRepo = path.resolve(repoPath);
    const parts: string[] = [];

    const constitutionDir = path.join(resolvedRepo, '.memorybox', 'constitution');
    try {
      const entries = await fs.readdir(constitutionDir, { withFileTypes: true });
      const mdFiles = entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
        .map((entry) => entry.name)
        .sort();

      for (const fileName of mdFiles) {
        const content = await fs.readFile(path.join(constitutionDir, fileName), 'utf8');
        parts.push(`.memorybox/constitution/${fileName}\n${content}`);
      }
    } catch {
      // Constitution directory does not exist yet (Task 1.5).
    }

    if (parts.length === 0) {
      for (const candidate of ['AGENTS.md', 'CLAUDE.md']) {
        try {
          const content = await fs.readFile(path.join(resolvedRepo, candidate), 'utf8');
          parts.push(`${candidate}\n${content}`);
          break;
        } catch {
          // Optional fallback file not present.
        }
      }
    }

    return computeSha256(parts.join('\n---\n'));
  }
}

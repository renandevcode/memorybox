import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { computeMemoryContentHash, generateUlid, type MemoryItem } from '@memorybox/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PersonalVault,
  buildRelativeItemPath,
  parseMemoryItemMarkdown,
  serializeMemoryItemMarkdown,
} from '../src/index.js';

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'memorybox-md-test-'));
  tempDirs.push(dir);
  return dir;
}

function makePersonalItem(overrides: Partial<MemoryItem> = {}): MemoryItem {
  const title = overrides.title ?? 'Evitar múltiplos escritores stdio no SQLite';
  const summary =
    overrides.summary ?? 'Rotear conexões MCP pelo shim stdio para o Daemon único em WAL.';
  const bodyMd =
    overrides.body_md ??
    'Sempre rotear conexões MCP pelo shim stdio para o Daemon único em modo WAL.\n\nNunca abrir o arquivo `.sqlite` diretamente em múltiplos processos.';

  return {
    id: overrides.id ?? generateUlid(),
    tenant_id: overrides.tenant_id !== undefined ? overrides.tenant_id : null,
    project_id: overrides.project_id !== undefined ? overrides.project_id : 'memorybox',
    scope: overrides.scope ?? 'personal',
    epistemic_type: overrides.epistemic_type ?? 'gotcha',
    lifecycle: overrides.lifecycle ?? 'active',
    origin: overrides.origin ?? 'human',
    title,
    summary,
    body_md: bodyMd,
    valid_from: overrides.valid_from ?? '2026-12-18T03:00:00Z',
    valid_to: overrides.valid_to !== undefined ? overrides.valid_to : null,
    replaces_id: overrides.replaces_id !== undefined ? overrides.replaces_id : null,
    related_paths: overrides.related_paths ?? ['packages/storage-local/src/db.ts'],
    commit_sha: overrides.commit_sha !== undefined ? overrides.commit_sha : 'a1b2c3d',
    provenance: overrides.provenance ?? {
      author_id: 'usr_local',
      source_ref: 'session:01JFA9X2K8M4P9Q3R7S5T1V2W3',
      session_id: 'sess_01',
    },
    version: overrides.version ?? 1,
    content_hash:
      overrides.content_hash ?? computeMemoryContentHash({ title, summary, body_md: bodyMd }),
    updated_at: overrides.updated_at ?? '2026-12-18T03:05:00Z',
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Markdown serialization & PersonalVault', () => {
  it('round-trips a MemoryItem losslessly with deterministic content_hash', () => {
    const item = makePersonalItem();
    const { markdown, normalizedItem } = serializeMemoryItemMarkdown(item);

    expect(normalizedItem.content_hash).toBe(
      computeMemoryContentHash({
        title: item.title,
        summary: item.summary,
        body_md: item.body_md,
      }),
    );
    expect(markdown).toContain(`content_hash: ${normalizedItem.content_hash}`);
    expect(markdown).toContain(`# ${item.title}`);

    const parsed = parseMemoryItemMarkdown(markdown, { strictHash: true });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.value.hashDrift).toBe(false);
    expect(parsed.value.item).toEqual(normalizedItem);
  });

  it('writes atomically under <epistemic_type>/<id>-<slug>.md with 0600 permissions and no leftover .tmp files', async () => {
    const dir = await createTempDir();
    const vault = new PersonalVault(dir);
    const item = makePersonalItem();

    const written = await vault.writeItem(item);
    expect(written.ok).toBe(true);
    if (!written.ok) return;

    const expectedRel = buildRelativeItemPath(item);
    expect(written.value.relativePath).toBe(expectedRel);
    expect(written.value.relativePath).toMatch(
      /^gotcha\/[0-9A-HJKMNP-TV-Z]{26}-evitar-multiplos-escritores-stdio-no-sqlite\.md$/,
    );

    const fullPath = path.join(dir, written.value.relativePath);
    const fileStat = await stat(fullPath);
    expect(fileStat.mode & 0o777).toBe(0o600);

    const siblingEntries = await readdir(path.dirname(fullPath));
    expect(siblingEntries.filter((name) => name.startsWith('.tmp-'))).toEqual([]);

    const readBack = await vault.readItem(written.value.relativePath, { strictHash: true });
    expect(readBack.ok).toBe(true);
    if (!readBack.ok) return;
    expect(readBack.value.item).toEqual(written.value.item);
  });

  it('removes previous file when title or epistemic_type changes during update', async () => {
    const dir = await createTempDir();
    const vault = new PersonalVault(dir);
    const original = makePersonalItem({ title: 'Título original', epistemic_type: 'observation' });

    const firstWrite = await vault.writeItem(original);
    expect(firstWrite.ok).toBe(true);
    if (!firstWrite.ok) return;

    const updated = makePersonalItem({
      ...original,
      title: 'Decisão consolidada',
      epistemic_type: 'decision',
      version: 2,
    });
    const secondWrite = await vault.writeItem(updated, firstWrite.value.relativePath);
    expect(secondWrite.ok).toBe(true);
    if (!secondWrite.ok) return;

    expect(secondWrite.value.relativePath).not.toBe(firstWrite.value.relativePath);
    const files = await vault.listMarkdownFiles();
    expect(files.ok).toBe(true);
    if (!files.ok) return;
    expect(files.value).toEqual([secondWrite.value.relativePath]);
  });

  it('parses a manually authored §1 Markdown file, recomputes drifted hash by default, and rejects in strictHash mode', async () => {
    const dir = await createTempDir();
    const vault = new PersonalVault(dir);
    const manualId = generateUlid();
    const manualMarkdown = `---
id: ${manualId}
scope: personal
epistemic_type: gotcha
lifecycle: active
origin: human
valid_from: 2026-12-18T03:00:00Z
valid_to: null
replaces_id: null
related_paths:
  - packages/storage-local/src/db.ts
commit_sha: a1b2c3d
provenance:
  author_id: usr_local
  source_ref: session:${manualId}
version: 1
content_hash: sha256:0000000000000000000000000000000000000000000000000000000000000000
---

# Nota editada manualmente

Sempre validar PRAGMAs ao abrir o SQLite local.
`;

    await writeFile(path.join(dir, `${manualId}.md`), manualMarkdown, 'utf8');

    const lenient = await vault.readItem(`${manualId}.md`);
    expect(lenient.ok).toBe(true);
    if (!lenient.ok) return;
    expect(lenient.value.hashDrift).toBe(true);
    expect(lenient.value.item.title).toBe('Nota editada manualmente');
    expect(lenient.value.item.summary).toBe('Sempre validar PRAGMAs ao abrir o SQLite local.');
    expect(lenient.value.item.content_hash).toBe(
      computeMemoryContentHash({
        title: lenient.value.item.title,
        summary: lenient.value.item.summary,
        body_md: lenient.value.item.body_md,
      }),
    );

    const strict = await vault.readItem(`${manualId}.md`, { strictHash: true });
    expect(strict.ok).toBe(false);
    if (strict.ok) return;
    expect(strict.error.code).toBe('CONTENT_HASH_MISMATCH');
  });

  it('rejects non-personal scope items and blocks path traversal', async () => {
    const dir = await createTempDir();
    const vault = new PersonalVault(dir);

    const projectItem = makePersonalItem({
      scope: 'project',
      tenant_id: 'ten_01',
    });
    const writeRes = await vault.writeItem(projectItem);
    expect(writeRes.ok).toBe(false);
    if (!writeRes.ok) {
      expect(writeRes.error.code).toBe('SCOPE_VIOLATION');
    }

    const traversalRes = await vault.readItem('../outside.md');
    expect(traversalRes.ok).toBe(false);
    if (!traversalRes.ok) {
      expect(traversalRes.error.code).toBe('PATH_TRAVERSAL');
    }
  });
});

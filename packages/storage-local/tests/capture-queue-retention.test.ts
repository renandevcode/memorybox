import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { generateUlid } from '@memorybox/core';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalStorage } from '../src/index.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function openStorage(): Promise<{ storage: LocalStorage; dbPath: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-capture-retention-'));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'index.sqlite');
  const res = LocalStorage.open({ vaultDir: path.join(dir, 'personal'), dbPath });
  if (!res.ok) throw res.error;
  return { storage: res.value, dbPath };
}

function job(tokenId: string, hash: string, capturedAt: string) {
  return {
    id: generateUlid(),
    token_id: tokenId,
    client_kind: 'cli',
    user_id: 'renan',
    tenant_id: null,
    project_id: 'proj-retention',
    text_redacted: `transcrição redigida ${hash}`,
    source_hash: hash,
    captured_at: capturedAt,
  };
}

function rawRow(
  dbPath: string,
  id: string,
): { status: string; text_redacted: string; source_hash: string } | undefined {
  const raw = new Database(dbPath, { readonly: true });
  try {
    return raw
      .prepare('SELECT status, text_redacted, source_hash FROM capture_queue WHERE id = ?')
      .get(id) as { status: string; text_redacted: string; source_hash: string } | undefined;
  } finally {
    raw.close();
  }
}

describe('capture queue retention and idempotency (Etapa 2a)', () => {
  it('drops the raw transcript when a job completes but keeps source_hash for idempotency', async () => {
    const { storage, dbPath } = await openStorage();
    const j = job('tok-a', 'hash-done', '2026-12-01T10:00:00.000Z');
    expect(storage.enqueueCaptureJob(j, 20).ok).toBe(true);
    const claimed = storage.claimDueCaptureJob('2026-12-01T10:00:00.000Z');
    expect(claimed.ok && claimed.value?.id).toBe(j.id);
    expect(storage.completeCaptureJob(j.id, '2026-12-01T10:00:01.000Z').ok).toBe(true);

    expect(rawRow(dbPath, j.id)).toEqual({
      status: 'done',
      text_redacted: '',
      source_hash: 'hash-done',
    });
    storage.close();
  });

  it('drops the raw transcript on terminal failure but keeps it while a retry is still possible', async () => {
    const { storage, dbPath } = await openStorage();
    const retryable = job('tok-a', 'hash-retry', '2026-12-01T10:00:00.000Z');
    const terminal = job('tok-a', 'hash-terminal', '2026-12-01T10:00:00.000Z');
    storage.enqueueCaptureJob(retryable, 20);
    storage.enqueueCaptureJob(terminal, 20);

    storage.failCaptureJob(
      { id: retryable.id, attempts: 1 },
      'boom',
      '2026-12-01T10:05:00.000Z',
      3,
      '2026-12-01T10:00:02.000Z',
    );
    storage.failCaptureJob(
      { id: terminal.id, attempts: 3 },
      'boom',
      '2026-12-01T10:05:00.000Z',
      3,
      '2026-12-01T10:00:02.000Z',
    );

    expect(rawRow(dbPath, retryable.id)?.text_redacted).toBe(`transcrição redigida hash-retry`);
    expect(rawRow(dbPath, retryable.id)?.status).toBe('pending');
    expect(rawRow(dbPath, terminal.id)).toEqual({
      status: 'failed',
      text_redacted: '',
      source_hash: 'hash-terminal',
    });
    storage.close();
  });

  it('purges only finished jobs older than the cutoff', async () => {
    const { storage, dbPath } = await openStorage();
    const oldDone = job('tok-a', 'h-old-done', '2026-12-01T10:00:00.000Z');
    const recentDone = job('tok-a', 'h-recent-done', '2026-12-20T10:00:00.000Z');
    const pending = job('tok-a', 'h-pending', '2026-12-01T10:00:00.000Z');
    for (const j of [oldDone, recentDone, pending]) storage.enqueueCaptureJob(j, 20);
    storage.completeCaptureJob(oldDone.id, '2026-12-01T10:00:01.000Z');
    storage.completeCaptureJob(recentDone.id, '2026-12-20T10:00:01.000Z');

    const purged = storage.purgeFinishedCaptureJobs('2026-12-13T00:00:00.000Z');
    expect(purged).toEqual({ ok: true, value: 1 });
    expect(rawRow(dbPath, oldDone.id)).toBeUndefined();
    expect(rawRow(dbPath, recentDone.id)?.status).toBe('done');
    expect(rawRow(dbPath, pending.id)?.status).toBe('pending');
    storage.close();
  });

  it('answers idempotency per token and per transcript hash, ignoring terminal failures', async () => {
    const { storage } = await openStorage();
    const done = job('tok-a', 'h-same', '2026-12-01T10:00:00.000Z');
    storage.enqueueCaptureJob(done, 20);
    storage.completeCaptureJob(done.id, '2026-12-01T10:00:01.000Z');
    expect(storage.hasCaptureJobForHash('tok-a', 'h-same')).toEqual({ ok: true, value: true });
    expect(storage.hasCaptureJobForHash('tok-b', 'h-same')).toEqual({ ok: true, value: false });

    const failed = job('tok-a', 'h-failed', '2026-12-01T10:00:00.000Z');
    storage.enqueueCaptureJob(failed, 20);
    storage.failCaptureJob(
      { id: failed.id, attempts: 3 },
      'boom',
      '2026-12-01T10:05:00.000Z',
      3,
      '2026-12-01T10:00:02.000Z',
    );
    expect(storage.hasCaptureJobForHash('tok-a', 'h-failed')).toEqual({ ok: true, value: false });
    storage.close();
  });
});

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { computeBootstrapHash, generateUlid, type MemoryReceipt } from '@memorybox/core';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalStorage } from '../src/index.js';

const tempDirs: string[] = [];

async function openTempStorage(): Promise<LocalStorage> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-storage-telemetry-'));
  tempDirs.push(dir);
  const res = LocalStorage.open({
    vaultDir: path.join(dir, 'personal'),
    dbPath: path.join(dir, 'index.sqlite'),
  });
  if (!res.ok) {
    throw res.error;
  }
  return res.value;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('LocalStorage telemetry_events persistence & pruning', () => {
  it('inserts, queries by window, prunes by age and maxEvents, and clears without touching memory_receipts', async () => {
    const storage = await openTempStorage();
    try {
      const receiptId = generateUlid();
      const sessionId = generateUlid();
      const receipt: MemoryReceipt = {
        id: receiptId,
        session_id: sessionId,
        agent: 'claude-code',
        repo_id: 'repo_demo',
        handoff_id: null,
        injected_item_ids: [generateUlid(), generateUlid()],
        token_count: 320,
        bootstrap_hash: computeBootstrapHash({
          constitution_hash: `sha256:${'a'.repeat(64)}`,
          stale: false,
          delta_items: [],
          contested_alerts: [],
          pending_notifications: [],
        }),
        created_at: '2026-12-10T12:00:00.000Z',
      };
      expect(storage.saveMemoryReceipt(receipt).ok).toBe(true);

      // Insert 5 events spanning old + recent timestamps
      const timestamps = [
        '2026-10-01T00:00:00.000Z', // older than cutoff
        '2026-12-01T10:00:00.000Z',
        '2026-12-10T12:00:00.000Z',
        '2026-12-15T12:00:00.000Z',
        '2026-12-18T12:00:00.000Z',
      ];

      for (let i = 0; i < timestamps.length; i += 1) {
        const ts = timestamps[i]!;
        const ins = storage.insertTelemetryEvent({
          event_type: i === 2 ? 'bootstrap' : 'daemon_rpc',
          method: i === 2 ? 'context_bootstrap' : 'memory_search',
          client_kind: 'claude-code',
          agent: i === 2 ? 'claude-code' : null,
          ok: i !== 3,
          error_code: i === 3 ? 'Free text /secret/path should be sanitized' : null,
          duration_ms: 12.345 + i,
          token_count: i === 2 ? 320 : null,
          receipt_id: i === 2 ? receiptId : null,
          session_id: i === 2 ? sessionId : null,
          created_at: ts,
        });
        expect(ins.ok).toBe(true);
      }

      const initialStats = storage.getTelemetryStorageStats();
      expect(initialStats.ok).toBe(true);
      if (initialStats.ok) {
        expect(initialStats.value.count).toBe(5);
        expect(initialStats.value.oldest_event_at).toBe('2026-10-01T00:00:00.000Z');
        expect(initialStats.value.newest_event_at).toBe('2026-12-18T12:00:00.000Z');
      }

      // Query a sub-window and confirm error_code was sanitized
      const windowRes = storage.listTelemetryEventsInWindow({
        since: '2026-12-05T00:00:00.000Z',
        until: '2026-12-16T00:00:00.000Z',
      });
      expect(windowRes.ok).toBe(true);
      if (windowRes.ok) {
        expect(windowRes.value).toHaveLength(2);
        expect(windowRes.value[0]?.event_type).toBe('bootstrap');
        expect(windowRes.value[1]?.ok).toBe(false);
        expect(windowRes.value[1]?.error_code).toBe('UNKNOWN_ERROR');
      }

      // Lookup receipts by IDs
      const receiptsRes = storage.getMemoryReceiptsByIds([receiptId, receiptId, generateUlid()]);
      expect(receiptsRes.ok).toBe(true);
      if (receiptsRes.ok) {
        expect(receiptsRes.value).toHaveLength(1);
        expect(receiptsRes.value[0]?.id).toBe(receiptId);
      }

      // Prune by age (< 2026-11-01 removes 1) AND cap at maxEvents=2 (removes 2 more -> leaves newest 2)
      const pruned = storage.pruneTelemetryEvents({
        cutoffIso: '2026-11-01T00:00:00.000Z',
        maxEvents: 2,
      });
      expect(pruned.ok).toBe(true);
      if (pruned.ok) {
        expect(pruned.value).toBe(3);
      }

      const afterPrune = storage.getTelemetryStorageStats();
      expect(afterPrune.ok).toBe(true);
      if (afterPrune.ok) {
        expect(afterPrune.value.count).toBe(2);
        expect(afterPrune.value.oldest_event_at).toBe('2026-12-15T12:00:00.000Z');
      }

      // Clear telemetry_events -> preserves memory_receipts!
      const cleared = storage.clearTelemetryEvents();
      expect(cleared.ok).toBe(true);
      if (cleared.ok) {
        expect(cleared.value).toBe(2);
      }

      const receiptStillThere = storage.getMemoryReceiptById(receiptId);
      expect(receiptStillThere.ok).toBe(true);
      if (receiptStillThere.ok) {
        expect(receiptStillThere.value?.id).toBe(receiptId);
      }
    } finally {
      storage.close();
    }
  });
});

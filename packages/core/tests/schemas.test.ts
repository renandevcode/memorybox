import { describe, expect, it } from 'vitest';
import {
  BOOTSTRAP_MAX_TOKENS,
  EPISTEMIC_TYPES,
  EpistemicTypeSchema,
  HandoffPacketSchema,
  MemoryCardSchema,
  MemoryItemSchema,
  MemoryReceiptSchema,
  computeHandoffChecksum,
  computeMemoryContentHash,
  computeSha256,
  generateUlid,
  toMemoryCard,
} from '../src/index.js';

const NOW_ISO = '2026-12-18T03:00:00Z';

function buildValidPersonalItem() {
  const title = 'Evitar múltiplos escritores stdio no SQLite';
  const summary = 'Rotear conexões MCP via shim stdio para o Daemon único em WAL.';
  const body_md = 'Sempre rotear conexões MCP pelo shim stdio para o Daemon único em modo WAL.';

  return {
    id: generateUlid(),
    tenant_id: null,
    project_id: 'repo_memorybox',
    scope: 'personal' as const,
    epistemic_type: 'gotcha' as const,
    lifecycle: 'active' as const,
    origin: 'human' as const,
    title,
    summary,
    body_md,
    valid_from: NOW_ISO,
    valid_to: null,
    replaces_id: null,
    related_paths: ['packages/storage-local/src/db.ts'],
    commit_sha: 'a1b2c3d',
    provenance: {
      author_id: 'usr_local',
      source_ref: 'session:01JFA9X2K8M4P9Q3R7S5T1V2W3',
    },
    version: 1,
    content_hash: computeMemoryContentHash({ title, summary, body_md }),
    updated_at: NOW_ISO,
  };
}

describe('Domain Zod schemas', () => {
  describe('EpistemicTypeSchema', () => {
    it('accepts all 5 epistemic types and rejects invalid ones', () => {
      for (const value of EPISTEMIC_TYPES) {
        expect(EpistemicTypeSchema.safeParse(value).success).toBe(true);
      }
      expect(EpistemicTypeSchema.safeParse('guess').success).toBe(false);
    });
  });

  describe('MemoryItemSchema and MemoryCardSchema', () => {
    it('validates a personal MemoryItem and projects it to a valid MemoryCard', () => {
      const parsed = MemoryItemSchema.safeParse(buildValidPersonalItem());
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        const card = toMemoryCard(parsed.data);
        expect(MemoryCardSchema.safeParse(card).success).toBe(true);
        expect(card.id).toBe(parsed.data.id);
        expect(card.summary).toBe(parsed.data.summary);
      }
    });

    it('allows project scope items with null tenant_id (local Sprint 2 mode) or non-null tenant_id (Hub)', () => {
      const localProject = {
        ...buildValidPersonalItem(),
        scope: 'project' as const,
        lifecycle: 'proposed' as const,
        origin: 'agent' as const,
        tenant_id: null,
      };
      expect(MemoryItemSchema.safeParse(localProject).success).toBe(true);

      const hubProject = {
        ...localProject,
        tenant_id: 'ten_acme',
      };
      expect(MemoryItemSchema.safeParse(hubProject).success).toBe(true);
    });

    it('rejects personal scope item with non-null tenant_id (Invariant 3)', () => {
      const invalid = {
        ...buildValidPersonalItem(),
        tenant_id: 'ten_leak',
      };
      const result = MemoryItemSchema.safeParse(invalid);
      expect(result.success).toBe(false);
    });

    it('rejects personal scope item in proposed, rejected, or contested lifecycle', () => {
      for (const lifecycle of ['proposed', 'rejected', 'contested'] as const) {
        const result = MemoryItemSchema.safeParse({
          ...buildValidPersonalItem(),
          lifecycle,
        });
        expect(result.success).toBe(false);
      }
    });

    it('rejects valid_to earlier than valid_from and self-replacement', () => {
      const invalidRange = MemoryItemSchema.safeParse({
        ...buildValidPersonalItem(),
        valid_from: '2026-12-18T10:00:00Z',
        valid_to: '2026-12-18T09:00:00Z',
      });
      expect(invalidRange.success).toBe(false);

      const base = buildValidPersonalItem();
      const selfReplace = MemoryItemSchema.safeParse({
        ...base,
        replaces_id: base.id,
      });
      expect(selfReplace.success).toBe(false);
    });

    it('rejects invalid content_hash and commit_sha', () => {
      expect(
        MemoryItemSchema.safeParse({
          ...buildValidPersonalItem(),
          content_hash: 'md5:1234',
        }).success,
      ).toBe(false);

      expect(
        MemoryItemSchema.safeParse({
          ...buildValidPersonalItem(),
          commit_sha: 'not-a-sha!',
        }).success,
      ).toBe(false);
    });
  });

  describe('HandoffPacketSchema', () => {
    it('validates a HandoffPacket with blockers defaulting to [] and deterministic checksum', () => {
      const payload = {
        repo_id: 'repo_memorybox',
        agent_from: 'claude-code' as const,
        branch: 'feat/core-schemas',
        head_sha: 'a1b2c3d4e5f6',
        diff_stat: '3 files changed, 120 insertions(+)',
        modified_files: ['packages/core/src/ulid.ts'],
        failing_checks: [],
        summary: 'Implemented ULID and lifecycle state machine.',
        next_steps: ['Implement packages/storage-local in Task 1.3'],
        open_questions: [],
        blockers: [],
      };

      const packet = {
        id: generateUlid(),
        ...payload,
        checksum: computeHandoffChecksum(payload),
        created_at: NOW_ISO,
      };

      const parsed = HandoffPacketSchema.safeParse(packet);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.blockers).toEqual([]);
      }
    });

    it('supports explicit blockers list and rejects unsupported agents (v1 scope)', () => {
      const payload = {
        repo_id: 'repo_memorybox',
        agent_from: 'codex' as const,
        branch: 'main',
        head_sha: 'deadbeef',
        diff_stat: '1 file changed',
        modified_files: ['README.md'],
        failing_checks: ['pnpm test'],
        summary: 'Paused mid-refactor.',
        next_steps: ['Fix failing test'],
        open_questions: ['Should we bump timeout?'],
        blockers: ['Waiting on Postgres container in CI'],
      };

      const valid = HandoffPacketSchema.safeParse({
        id: generateUlid(),
        ...payload,
        checksum: computeHandoffChecksum(payload),
        created_at: NOW_ISO,
      });
      expect(valid.success).toBe(true);
      if (valid.success) {
        expect(valid.data.blockers).toEqual(['Waiting on Postgres container in CI']);
      }

      const invalidAgent = HandoffPacketSchema.safeParse({
        id: generateUlid(),
        ...payload,
        agent_from: 'cursor',
        checksum: computeHandoffChecksum(payload),
        created_at: NOW_ISO,
      });
      expect(invalidAgent.success).toBe(false);
    });
  });

  describe('MemoryReceiptSchema', () => {
    it('validates a receipt within the 1500-token hard budget (Invariant 7)', () => {
      const receipt = {
        id: generateUlid(),
        session_id: 'sess_01',
        agent: 'claude-code' as const,
        repo_id: 'repo_memorybox',
        injected_item_ids: [generateUlid(), generateUlid()],
        token_count: BOOTSTRAP_MAX_TOKENS,
        bootstrap_hash: computeSha256('bootstrap-payload'),
        created_at: NOW_ISO,
      };

      expect(MemoryReceiptSchema.safeParse(receipt).success).toBe(true);
    });

    it('rejects token_count exceeding BOOTSTRAP_MAX_TOKENS (1500) or negative values', () => {
      const base = {
        id: generateUlid(),
        session_id: 'sess_01',
        agent: 'codex' as const,
        repo_id: 'repo_memorybox',
        injected_item_ids: [generateUlid()],
        bootstrap_hash: computeSha256('bootstrap-payload'),
        created_at: NOW_ISO,
      };

      expect(
        MemoryReceiptSchema.safeParse({ ...base, token_count: BOOTSTRAP_MAX_TOKENS + 1 }).success,
      ).toBe(false);
      expect(MemoryReceiptSchema.safeParse({ ...base, token_count: -1 }).success).toBe(false);
    });
  });
});

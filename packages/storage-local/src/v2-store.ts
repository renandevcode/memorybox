import type {
  EventReceipt,
  ProvenanceIntegrity,
  ProvenanceOrigin,
  ProvenanceReview,
  ProvenanceTaint,
} from '@memorybox/contracts';
import {
  IngestedEventRecordSchema,
  WorkCheckpointRecordSchema,
  WorkCheckpointSummarySchema,
  WorkItemRecordSchema,
  err,
  generateUlid,
  ok,
  type IngestedEventRecord,
  type Result,
  type WorkCheckpointDecision,
  type WorkCheckpointRecord,
  type WorkCheckpointSource,
  type WorkCheckpointSummary,
  type WorkItemLeaseOwner,
  type WorkItemRecord,
  type WorkItemStatus,
} from '@memorybox/core';
import type BetterSqlite3 from 'better-sqlite3';
import { StorageError } from './errors.js';

interface WorkItemRow {
  work_item_id: string;
  workspace_id: string;
  repo_id: string;
  epoch: number;
  title: string;
  touches_paths_json: string;
  status: string;
  lease_owner: string | null;
  lease_run_id: string | null;
  alias_of: string | null;
  created_at: string;
  updated_at: string;
}

interface WorkCheckpointRow {
  checkpoint_id: string;
  work_item_id: string;
  revision: number;
  source: string;
  provider: string;
  base_commit: string | null;
  workspace_digest: string | null;
  objective: string;
  verified_json: string;
  changes_json: string;
  pending_json: string;
  decisions_json: string;
  next_action: string | null;
  conflict_flag: number;
  created_at: string;
}

interface IngestedEventRow {
  source_id: string;
  event_id: string;
  persisted_seq: number;
  projected_seq: number | null;
  stream: string;
  seq: number;
  event_type: string;
  work_item_id: string | null;
  derived_origin: string;
  derived_integrity: string;
  derived_taint: string;
  derived_review: string;
  payload_json: string;
  persisted_at: string;
  projected_at: string | null;
}

export interface UpsertWorkItemInput {
  readonly work_item_id?: string;
  readonly workspace_id: string;
  readonly repo_id: string;
  readonly epoch?: number;
  readonly title: string;
  readonly touches_paths?: readonly string[];
  readonly status?: WorkItemStatus;
  readonly lease_owner?: WorkItemLeaseOwner | null;
  readonly lease_run_id?: string | null;
  readonly alias_of?: string | null;
  readonly force_lease?: boolean;
  readonly caller_lease_owner?: WorkItemLeaseOwner;
  readonly now?: string;
}

export interface UpsertWorkItemResult {
  readonly created: boolean;
  readonly lease_conflict: boolean;
  readonly work_item: WorkItemRecord;
}

export interface AppendWorkCheckpointInput {
  readonly checkpoint_id?: string;
  readonly work_item_id: string;
  readonly source: WorkCheckpointSource;
  readonly provider: string;
  readonly base_commit?: string | null;
  readonly workspace_digest?: string | null;
  readonly objective: string;
  readonly verified?: readonly string[];
  readonly changes?: readonly string[];
  readonly pending?: readonly string[];
  readonly decisions?: readonly WorkCheckpointDecision[];
  readonly next_action?: string | null;
  readonly conflict_flag?: boolean;
  readonly now?: string;
}

export interface AppendWorkCheckpointResult {
  readonly lease_conflict: boolean;
  readonly work_item: WorkItemRecord;
  readonly checkpoint: WorkCheckpointRecord;
}

export interface IngestOutboxEventInput {
  readonly source_id: string;
  readonly event_id: string;
  readonly stream: string;
  readonly seq: number;
  readonly event_type: string;
  readonly work_item_id: string | null;
  readonly derived_origin: ProvenanceOrigin;
  readonly derived_integrity: ProvenanceIntegrity;
  readonly derived_taint: ProvenanceTaint;
  readonly derived_review: ProvenanceReview;
  readonly payload_json: string;
  readonly now?: string;
}

export interface IngestionSequences {
  readonly persisted_sequence: number;
  readonly projected_sequence: number;
}

export interface RecentGateFailureRecord {
  readonly event_id: string;
  readonly work_item_id: string | null;
  readonly gate_id: string;
  readonly status: string;
  readonly failure_fingerprint: string | null;
  readonly summary_redacted: string | null;
  readonly persisted_at: string;
}

export interface SaveCompiledSnapshotInput {
  readonly snapshot_id: string;
  readonly work_item_id: string;
  readonly repo_id: string;
  readonly execution_role: string;
  readonly briefing_hash: string;
  readonly briefing_redacted: string;
  readonly fact_ids: readonly string[];
  readonly symbols: readonly string[];
  readonly degradation_reasons: readonly string[];
  readonly created_at?: string;
  readonly max_retained?: number;
}

export interface CompiledSnapshotRecord {
  readonly snapshot_id: string;
  readonly work_item_id: string;
  readonly repo_id: string;
  readonly execution_role: string;
  readonly briefing_hash: string;
  readonly briefing_redacted: string;
  readonly fact_ids: readonly string[];
  readonly symbols: readonly string[];
  readonly degradation_reasons: readonly string[];
  readonly created_at: string;
}

function parseJsonColumn(raw: string, column: string): Result<unknown, StorageError> {
  try {
    return ok(JSON.parse(raw) as unknown);
  } catch (cause) {
    return err(
      new StorageError('SQLITE_ERROR', `Failed to parse JSON in column "${column}"`, { cause }),
    );
  }
}

function mapRowToWorkItem(row: WorkItemRow): Result<WorkItemRecord, StorageError> {
  const touchesPaths = parseJsonColumn(row.touches_paths_json, 'touches_paths_json');
  if (!touchesPaths.ok) {
    return touchesPaths;
  }

  const parsed = WorkItemRecordSchema.safeParse({
    work_item_id: row.work_item_id,
    workspace_id: row.workspace_id,
    repo_id: row.repo_id,
    epoch: row.epoch,
    title: row.title,
    touches_paths: touchesPaths.value,
    status: row.status,
    lease_owner: row.lease_owner,
    lease_run_id: row.lease_run_id,
    alias_of: row.alias_of,
    created_at: row.created_at,
    updated_at: row.updated_at,
  });

  if (!parsed.success) {
    return err(
      new StorageError('SQLITE_ERROR', `Stored work_item "${row.work_item_id}" failed validation`, {
        details: { issues: parsed.error.issues },
      }),
    );
  }
  return ok(parsed.data);
}

function mapRowToWorkCheckpoint(
  row: WorkCheckpointRow,
): Result<WorkCheckpointRecord, StorageError> {
  const verified = parseJsonColumn(row.verified_json, 'verified_json');
  if (!verified.ok) return verified;
  const changes = parseJsonColumn(row.changes_json, 'changes_json');
  if (!changes.ok) return changes;
  const pending = parseJsonColumn(row.pending_json, 'pending_json');
  if (!pending.ok) return pending;
  const decisions = parseJsonColumn(row.decisions_json, 'decisions_json');
  if (!decisions.ok) return decisions;

  const parsed = WorkCheckpointRecordSchema.safeParse({
    checkpoint_id: row.checkpoint_id,
    work_item_id: row.work_item_id,
    revision: row.revision,
    source: row.source,
    provider: row.provider,
    base_commit: row.base_commit,
    workspace_digest: row.workspace_digest,
    objective: row.objective,
    verified: verified.value,
    changes: changes.value,
    pending: pending.value,
    decisions: decisions.value,
    next_action: row.next_action,
    conflict_flag: row.conflict_flag === 1,
    created_at: row.created_at,
  });

  if (!parsed.success) {
    return err(
      new StorageError(
        'SQLITE_ERROR',
        `Stored work_checkpoint "${row.checkpoint_id}" failed validation`,
        { details: { issues: parsed.error.issues } },
      ),
    );
  }
  return ok(parsed.data);
}

function mapRowToIngestedEvent(row: IngestedEventRow): Result<IngestedEventRecord, StorageError> {
  const parsed = IngestedEventRecordSchema.safeParse({
    source_id: row.source_id,
    event_id: row.event_id,
    persisted_seq: row.persisted_seq,
    projected_seq: row.projected_seq,
    stream: row.stream,
    seq: row.seq,
    event_type: row.event_type,
    work_item_id: row.work_item_id,
    derived_origin: row.derived_origin,
    derived_integrity: row.derived_integrity,
    derived_taint: row.derived_taint,
    derived_review: row.derived_review,
    payload_json: row.payload_json,
    persisted_at: row.persisted_at,
    projected_at: row.projected_at,
  });

  if (!parsed.success) {
    return err(
      new StorageError(
        'SQLITE_ERROR',
        `Stored ingested_event "${row.source_id}:${row.event_id}" failed validation`,
        { details: { issues: parsed.error.issues } },
      ),
    );
  }
  return ok(parsed.data);
}

/**
 * Memory Box v2 Stage 1 storage operations (`work_items`, `work_checkpoints`, `ingested_events`).
 * Operates on the shared WAL SQLite database inside atomic transactions.
 */
export class V2ContextStore {
  private readonly db: BetterSqlite3.Database;

  public constructor(db: BetterSqlite3.Database) {
    this.db = db;
  }

  public getWorkItemById(workItemId: string): Result<WorkItemRecord | null, StorageError> {
    try {
      const row = this.db
        .prepare('SELECT * FROM work_items WHERE work_item_id = ? LIMIT 1')
        .get(workItemId) as WorkItemRow | undefined;
      if (row === undefined) {
        return ok(null);
      }
      return mapRowToWorkItem(row);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to read work_item "${workItemId}"`, { cause }),
      );
    }
  }

  public getLatestActiveWorkItemByRepo(
    repoId: string,
  ): Result<WorkItemRecord | null, StorageError> {
    try {
      const row = this.db
        .prepare(
          `SELECT * FROM work_items
           WHERE repo_id = ? AND status IN ('active', 'paused') AND alias_of IS NULL
           ORDER BY updated_at DESC, work_item_id DESC
           LIMIT 1`,
        )
        .get(repoId) as WorkItemRow | undefined;
      if (row === undefined) {
        return ok(null);
      }
      return mapRowToWorkItem(row);
    } catch (cause) {
      return err(
        new StorageError(
          'SQLITE_ERROR',
          `Failed to query latest active work_item for repo "${repoId}"`,
          { cause },
        ),
      );
    }
  }

  public listWorkItemsByRepo(repoId: string, limit = 20): Result<WorkItemRecord[], StorageError> {
    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM work_items
           WHERE repo_id = ?
           ORDER BY updated_at DESC, work_item_id DESC
           LIMIT ?`,
        )
        .all(repoId, Math.max(1, Math.min(limit, 100))) as WorkItemRow[];
      const items: WorkItemRecord[] = [];
      for (const row of rows) {
        const mapped = mapRowToWorkItem(row);
        if (!mapped.ok) return mapped;
        items.push(mapped.value);
      }
      return ok(items);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to list work_items for repo "${repoId}"`, {
          cause,
        }),
      );
    }
  }

  public upsertWorkItem(input: UpsertWorkItemInput): Result<UpsertWorkItemResult, StorageError> {
    const now = input.now ?? new Date().toISOString();
    const workItemId = input.work_item_id ?? generateUlid();

    try {
      const runTx = this.db.transaction((): Result<UpsertWorkItemResult, StorageError> => {
        const existingRow = this.db
          .prepare('SELECT * FROM work_items WHERE work_item_id = ? LIMIT 1')
          .get(workItemId) as WorkItemRow | undefined;

        if (input.alias_of !== undefined && input.alias_of !== null) {
          if (input.alias_of === workItemId) {
            return err(
              new StorageError('INVALID_QUERY', 'A WorkItem cannot be an alias of itself'),
            );
          }
          const target = this.db
            .prepare('SELECT work_item_id FROM work_items WHERE work_item_id = ? LIMIT 1')
            .get(input.alias_of) as { work_item_id: string } | undefined;
          if (target === undefined) {
            return err(
              new StorageError(
                'NOT_FOUND',
                `Alias target work_item "${input.alias_of}" was not found`,
              ),
            );
          }
        }

        if (existingRow === undefined) {
          const touchesPaths = [...new Set(input.touches_paths ?? [])];
          const status: WorkItemStatus =
            input.alias_of !== undefined && input.alias_of !== null
              ? 'aliased'
              : (input.status ?? 'active');
          const epoch = Math.max(0, Math.floor(input.epoch ?? 0));
          const leaseOwner = input.lease_owner !== undefined ? input.lease_owner : null;
          const leaseRunId = input.lease_run_id !== undefined ? input.lease_run_id : null;
          const aliasOf = input.alias_of !== undefined ? input.alias_of : null;

          this.db
            .prepare(
              `INSERT INTO work_items (
                work_item_id, workspace_id, repo_id, epoch, title,
                touches_paths_json, status, lease_owner, lease_run_id,
                alias_of, created_at, updated_at
              ) VALUES (
                @work_item_id, @workspace_id, @repo_id, @epoch, @title,
                @touches_paths_json, @status, @lease_owner, @lease_run_id,
                @alias_of, @created_at, @updated_at
              )`,
            )
            .run({
              work_item_id: workItemId,
              workspace_id: input.workspace_id,
              repo_id: input.repo_id,
              epoch,
              title: input.title,
              touches_paths_json: JSON.stringify(touchesPaths),
              status,
              lease_owner: leaseOwner,
              lease_run_id: leaseRunId,
              alias_of: aliasOf,
              created_at: now,
              updated_at: now,
            });

          const createdRow = this.db
            .prepare('SELECT * FROM work_items WHERE work_item_id = ? LIMIT 1')
            .get(workItemId) as WorkItemRow;
          const mapped = mapRowToWorkItem(createdRow);
          if (!mapped.ok) return mapped;
          return ok({ created: true, lease_conflict: false, work_item: mapped.value });
        }

        const existingMapped = mapRowToWorkItem(existingRow);
        if (!existingMapped.ok) return existingMapped;
        const existing = existingMapped.value;

        // Lease guard: never silently overwrite an active orchestrator lease from an interactive human/agent call
        const callerOwner = input.caller_lease_owner;
        const hasActiveOrchestratorLease =
          existing.lease_owner === 'orchestrator' &&
          (callerOwner === 'human' ||
            (input.lease_owner !== undefined && input.lease_owner !== 'orchestrator'));
        const leaseConflict = hasActiveOrchestratorLease && input.force_lease !== true;

        const nextLeaseOwner = leaseConflict
          ? existing.lease_owner
          : input.lease_owner !== undefined
            ? input.lease_owner
            : existing.lease_owner;
        const nextLeaseRunId = leaseConflict
          ? existing.lease_run_id
          : input.lease_run_id !== undefined
            ? input.lease_run_id
            : existing.lease_run_id;
        const nextTouches =
          input.touches_paths !== undefined
            ? [...new Set([...existing.touches_paths, ...input.touches_paths])]
            : existing.touches_paths;
        const nextAliasOf = input.alias_of !== undefined ? input.alias_of : existing.alias_of;
        const nextStatus: WorkItemStatus =
          nextAliasOf !== null ? 'aliased' : (input.status ?? existing.status);
        const nextEpoch =
          input.epoch !== undefined
            ? Math.max(existing.epoch, Math.floor(input.epoch))
            : existing.epoch;

        this.db
          .prepare(
            `UPDATE work_items
             SET title = @title,
                 touches_paths_json = @touches_paths_json,
                 status = @status,
                 epoch = @epoch,
                 lease_owner = @lease_owner,
                 lease_run_id = @lease_run_id,
                 alias_of = @alias_of,
                 updated_at = @updated_at
             WHERE work_item_id = @work_item_id`,
          )
          .run({
            work_item_id: workItemId,
            title: input.title.trim().length > 0 ? input.title : existing.title,
            touches_paths_json: JSON.stringify(nextTouches),
            status: nextStatus,
            epoch: nextEpoch,
            lease_owner: nextLeaseOwner,
            lease_run_id: nextLeaseRunId,
            alias_of: nextAliasOf,
            updated_at: now,
          });

        const updatedRow = this.db
          .prepare('SELECT * FROM work_items WHERE work_item_id = ? LIMIT 1')
          .get(workItemId) as WorkItemRow;
        const mapped = mapRowToWorkItem(updatedRow);
        if (!mapped.ok) return mapped;
        return ok({ created: false, lease_conflict: leaseConflict, work_item: mapped.value });
      });

      return runTx();
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to upsert work_item "${workItemId}"`, { cause }),
      );
    }
  }

  public aliasWorkItem(
    duplicateWorkItemId: string,
    canonicalWorkItemId: string,
    now?: string,
  ): Result<WorkItemRecord, StorageError> {
    if (duplicateWorkItemId === canonicalWorkItemId) {
      return err(new StorageError('INVALID_QUERY', 'A WorkItem cannot alias itself'));
    }
    const ts = now ?? new Date().toISOString();
    try {
      const runTx = this.db.transaction((): Result<WorkItemRecord, StorageError> => {
        const dup = this.db
          .prepare('SELECT work_item_id FROM work_items WHERE work_item_id = ? LIMIT 1')
          .get(duplicateWorkItemId) as { work_item_id: string } | undefined;
        if (dup === undefined) {
          return err(new StorageError('NOT_FOUND', `WorkItem "${duplicateWorkItemId}" not found`));
        }
        const canonical = this.db
          .prepare('SELECT work_item_id FROM work_items WHERE work_item_id = ? LIMIT 1')
          .get(canonicalWorkItemId) as { work_item_id: string } | undefined;
        if (canonical === undefined) {
          return err(
            new StorageError('NOT_FOUND', `Canonical WorkItem "${canonicalWorkItemId}" not found`),
          );
        }

        this.db
          .prepare(
            `UPDATE work_items
             SET status = 'aliased',
                 alias_of = ?,
                 updated_at = ?
             WHERE work_item_id = ?`,
          )
          .run(canonicalWorkItemId, ts, duplicateWorkItemId);

        const row = this.db
          .prepare('SELECT * FROM work_items WHERE work_item_id = ? LIMIT 1')
          .get(duplicateWorkItemId) as WorkItemRow;
        return mapRowToWorkItem(row);
      });

      return runTx();
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to alias work_item "${duplicateWorkItemId}"`, {
          cause,
        }),
      );
    }
  }

  public incrementWorkItemEpoch(
    workItemId: string,
    options?: {
      readonly touchesPaths?: readonly string[];
      readonly releaseRunId?: boolean;
      readonly now?: string;
    },
  ): Result<WorkItemRecord, StorageError> {
    const ts = options?.now ?? new Date().toISOString();
    try {
      const runTx = this.db.transaction((): Result<WorkItemRecord, StorageError> => {
        const row = this.db
          .prepare('SELECT * FROM work_items WHERE work_item_id = ? LIMIT 1')
          .get(workItemId) as WorkItemRow | undefined;
        if (row === undefined) {
          return err(new StorageError('NOT_FOUND', `WorkItem "${workItemId}" not found`));
        }
        const mapped = mapRowToWorkItem(row);
        if (!mapped.ok) return mapped;

        const nextTouches =
          options?.touchesPaths !== undefined && options.touchesPaths.length > 0
            ? [...new Set([...mapped.value.touches_paths, ...options.touchesPaths])]
            : mapped.value.touches_paths;
        const nextLeaseOwner = options?.releaseRunId ? null : mapped.value.lease_owner;
        const nextLeaseRunId = options?.releaseRunId ? null : mapped.value.lease_run_id;

        this.db
          .prepare(
            `UPDATE work_items
             SET epoch = epoch + 1,
                 touches_paths_json = ?,
                 lease_owner = ?,
                 lease_run_id = ?,
                 updated_at = ?
             WHERE work_item_id = ?`,
          )
          .run(JSON.stringify(nextTouches), nextLeaseOwner, nextLeaseRunId, ts, workItemId);

        const updated = this.db
          .prepare('SELECT * FROM work_items WHERE work_item_id = ? LIMIT 1')
          .get(workItemId) as WorkItemRow;
        return mapRowToWorkItem(updated);
      });
      return runTx();
    } catch (cause) {
      return err(
        new StorageError(
          'SQLITE_ERROR',
          `Failed to increment epoch for work_item "${workItemId}"`,
          { cause },
        ),
      );
    }
  }

  public appendWorkCheckpoint(
    input: AppendWorkCheckpointInput,
  ): Result<AppendWorkCheckpointResult, StorageError> {
    const now = input.now ?? new Date().toISOString();
    const checkpointId = input.checkpoint_id ?? generateUlid();

    try {
      const runTx = this.db.transaction((): Result<AppendWorkCheckpointResult, StorageError> => {
        const itemRow = this.db
          .prepare('SELECT * FROM work_items WHERE work_item_id = ? LIMIT 1')
          .get(input.work_item_id) as WorkItemRow | undefined;
        if (itemRow === undefined) {
          return err(new StorageError('NOT_FOUND', `WorkItem "${input.work_item_id}" not found`));
        }
        const itemMapped = mapRowToWorkItem(itemRow);
        if (!itemMapped.ok) return itemMapped;
        const item = itemMapped.value;

        // If WorkItem has an active orchestrator lease and an interactive/manual human checkpoint arrives,
        // preserve it with explicit conflict_flag = 1 instead of silently overwriting orchestrator precedence.
        const isInteractiveWrite = input.source !== 'orchestrator_outbox';
        const leaseConflict = item.lease_owner === 'orchestrator' && isInteractiveWrite;
        const effectiveConflictFlag = input.conflict_flag === true || leaseConflict;

        const maxRevRow = this.db
          .prepare(
            'SELECT COALESCE(MAX(revision), 0) AS max_rev FROM work_checkpoints WHERE work_item_id = ?',
          )
          .get(input.work_item_id) as { max_rev: number };
        const nextRevision = Number(maxRevRow.max_rev) + 1;

        this.db
          .prepare(
            `INSERT INTO work_checkpoints (
              checkpoint_id, work_item_id, revision, source, provider,
              base_commit, workspace_digest, objective,
              verified_json, changes_json, pending_json, decisions_json,
              next_action, conflict_flag, created_at
            ) VALUES (
              @checkpoint_id, @work_item_id, @revision, @source, @provider,
              @base_commit, @workspace_digest, @objective,
              @verified_json, @changes_json, @pending_json, @decisions_json,
              @next_action, @conflict_flag, @created_at
            )`,
          )
          .run({
            checkpoint_id: checkpointId,
            work_item_id: input.work_item_id,
            revision: nextRevision,
            source: input.source,
            provider: input.provider,
            base_commit: input.base_commit ?? null,
            workspace_digest: input.workspace_digest ?? null,
            objective: input.objective,
            verified_json: JSON.stringify(input.verified ?? []),
            changes_json: JSON.stringify(input.changes ?? []),
            pending_json: JSON.stringify(input.pending ?? []),
            decisions_json: JSON.stringify(input.decisions ?? []),
            next_action: input.next_action ?? null,
            conflict_flag: effectiveConflictFlag ? 1 : 0,
            created_at: now,
          });

        this.db
          .prepare('UPDATE work_items SET updated_at = ? WHERE work_item_id = ?')
          .run(now, input.work_item_id);

        const updatedItemRow = this.db
          .prepare('SELECT * FROM work_items WHERE work_item_id = ? LIMIT 1')
          .get(input.work_item_id) as WorkItemRow;
        const updatedItem = mapRowToWorkItem(updatedItemRow);
        if (!updatedItem.ok) return updatedItem;

        const insertedRow = this.db
          .prepare('SELECT * FROM work_checkpoints WHERE checkpoint_id = ? LIMIT 1')
          .get(checkpointId) as WorkCheckpointRow;
        const inserted = mapRowToWorkCheckpoint(insertedRow);
        if (!inserted.ok) return inserted;

        return ok({
          lease_conflict: leaseConflict,
          work_item: updatedItem.value,
          checkpoint: inserted.value,
        });
      });

      return runTx();
    } catch (cause) {
      return err(
        new StorageError(
          'SQLITE_ERROR',
          `Failed to append work_checkpoint for "${input.work_item_id}"`,
          { cause },
        ),
      );
    }
  }

  public getLatestWorkCheckpointByWorkItem(
    workItemId: string,
  ): Result<WorkCheckpointRecord | null, StorageError> {
    try {
      const row = this.db
        .prepare(
          `SELECT * FROM work_checkpoints
           WHERE work_item_id = ?
           ORDER BY revision DESC, created_at DESC
           LIMIT 1`,
        )
        .get(workItemId) as WorkCheckpointRow | undefined;
      if (row === undefined) {
        return ok(null);
      }
      return mapRowToWorkCheckpoint(row);
    } catch (cause) {
      return err(
        new StorageError(
          'SQLITE_ERROR',
          `Failed to query latest work_checkpoint for "${workItemId}"`,
          { cause },
        ),
      );
    }
  }

  public listWorkCheckpoints(
    workItemId: string,
    limit = 20,
  ): Result<WorkCheckpointRecord[], StorageError> {
    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM work_checkpoints
           WHERE work_item_id = ?
           ORDER BY revision DESC, created_at DESC
           LIMIT ?`,
        )
        .all(workItemId, Math.max(1, Math.min(limit, 100))) as WorkCheckpointRow[];
      const checkpoints: WorkCheckpointRecord[] = [];
      for (const row of rows) {
        const mapped = mapRowToWorkCheckpoint(row);
        if (!mapped.ok) return mapped;
        checkpoints.push(mapped.value);
      }
      return ok(checkpoints);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to list work_checkpoints for "${workItemId}"`, {
          cause,
        }),
      );
    }
  }

  /**
   * Returns the latest WorkCheckpointSummary for a repository, respecting orchestrator lease precedence:
   * if the active WorkItem has an active orchestrator lease and a non-conflicting orchestrator checkpoint
   * exists, surfaces the latest checkpoint while preserving explicit conflict_flag visibility.
   */
  public getLatestWorkCheckpointByRepo(
    repoId: string,
  ): Result<WorkCheckpointSummary | null, StorageError> {
    try {
      const itemRes = this.getLatestActiveWorkItemByRepo(repoId);
      if (!itemRes.ok) return itemRes;
      const item = itemRes.value;
      if (item === null) {
        return ok(null);
      }

      const cpRes = this.getLatestWorkCheckpointByWorkItem(item.work_item_id);
      if (!cpRes.ok) return cpRes;
      const cp = cpRes.value;
      if (cp === null) {
        return ok(null);
      }

      const summary = WorkCheckpointSummarySchema.safeParse({
        work_item_id: item.work_item_id,
        title: item.title,
        epoch: item.epoch,
        lease_owner: item.lease_owner,
        checkpoint_id: cp.checkpoint_id,
        revision: cp.revision,
        source: cp.source,
        provider: cp.provider,
        base_commit: cp.base_commit,
        objective: cp.objective,
        verified: cp.verified,
        changes: cp.changes,
        pending: cp.pending,
        decisions: cp.decisions,
        next_action: cp.next_action,
        conflict_flag: cp.conflict_flag,
        created_at: cp.created_at,
      });

      if (!summary.success) {
        return err(
          new StorageError('SQLITE_ERROR', 'Failed to build WorkCheckpointSummary', {
            details: { issues: summary.error.issues },
          }),
        );
      }
      return ok(summary.data);
    } catch (cause) {
      return err(
        new StorageError(
          'SQLITE_ERROR',
          `Failed to query latest work_checkpoint for repo "${repoId}"`,
          { cause },
        ),
      );
    }
  }

  public getIngestionSequences(): Result<IngestionSequences, StorageError> {
    try {
      const row = this.db
        .prepare(
          `SELECT
             COALESCE(MAX(persisted_seq), 0) AS persisted_seq,
             COALESCE(MAX(projected_seq), 0) AS projected_seq
           FROM ingested_events`,
        )
        .get() as { persisted_seq: number; projected_seq: number };
      return ok({
        persisted_sequence: Number(row.persisted_seq),
        projected_sequence: Number(row.projected_seq),
      });
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', 'Failed to query ingested_events sequences', { cause }),
      );
    }
  }

  public getIngestedEventByKey(
    sourceId: string,
    eventId: string,
  ): Result<IngestedEventRecord | null, StorageError> {
    try {
      const row = this.db
        .prepare('SELECT * FROM ingested_events WHERE source_id = ? AND event_id = ? LIMIT 1')
        .get(sourceId, eventId) as IngestedEventRow | undefined;
      if (row === undefined) {
        return ok(null);
      }
      return mapRowToIngestedEvent(row);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to read ingested_event "${sourceId}:${eventId}"`, {
          cause,
        }),
      );
    }
  }

  public findWorkItemIdByStream(stream: string): Result<string | null, StorageError> {
    try {
      const row = this.db
        .prepare(
          `SELECT work_item_id FROM ingested_events
           WHERE stream = ? AND work_item_id IS NOT NULL
           ORDER BY persisted_seq DESC
           LIMIT 1`,
        )
        .get(stream) as { work_item_id: string } | undefined;
      return ok(row?.work_item_id ?? null);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to look up work_item_id for stream "${stream}"`, {
          cause,
        }),
      );
    }
  }

  public findLatestOrchestratorWorkItem(): Result<WorkItemRecord | null, StorageError> {
    try {
      const row = this.db
        .prepare(
          `SELECT * FROM work_items
           WHERE lease_owner = 'orchestrator' AND alias_of IS NULL
           ORDER BY updated_at DESC, work_item_id DESC
           LIMIT 1`,
        )
        .get() as WorkItemRow | undefined;
      if (row === undefined) {
        return ok(null);
      }
      return mapRowToWorkItem(row);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', 'Failed to look up active orchestrator work_item', {
          cause,
        }),
      );
    }
  }

  /**
   * Atomically deduplicates by `(source_id, event_id)`, persists the event with derived provenance,
   * runs the deterministic projector callback within the SAME SQLite transaction, and returns an EventReceipt.
   */
  public ingestOutboxEventTransaction(
    input: IngestOutboxEventInput,
    project: (context: {
      readonly persistedSeq: number;
      readonly nowIso: string;
    }) => Result<
      { readonly projected: boolean; readonly workItemId?: string | null },
      StorageError
    >,
  ): Result<EventReceipt, StorageError> {
    const nowIso = input.now ?? new Date().toISOString();

    try {
      const runTx = this.db.transaction((): Result<EventReceipt, StorageError> => {
        const existing = this.db
          .prepare(
            'SELECT persisted_seq, projected_seq FROM ingested_events WHERE source_id = ? AND event_id = ? LIMIT 1',
          )
          .get(input.source_id, input.event_id) as
          { persisted_seq: number; projected_seq: number | null } | undefined;

        const seqRow = this.db
          .prepare(
            `SELECT
               COALESCE(MAX(persisted_seq), 0) AS max_persisted,
               COALESCE(MAX(projected_seq), 0) AS max_projected
             FROM ingested_events`,
          )
          .get() as { max_persisted: number; max_projected: number };

        if (existing !== undefined) {
          return ok({
            schema_version: 1,
            event_id: input.event_id,
            status: 'duplicate',
            persisted_sequence: Number(existing.persisted_seq),
            projected_sequence: Number(seqRow.max_projected),
          });
        }

        const nextSeq = Number(seqRow.max_persisted) + 1;

        this.db
          .prepare(
            `INSERT INTO ingested_events (
              source_id, event_id, persisted_seq, projected_seq,
              stream, seq, event_type, work_item_id,
              derived_origin, derived_integrity, derived_taint, derived_review,
              payload_json, persisted_at, projected_at
            ) VALUES (
              @source_id, @event_id, @persisted_seq, NULL,
              @stream, @seq, @event_type, @work_item_id,
              @derived_origin, @derived_integrity, @derived_taint, @derived_review,
              @payload_json, @persisted_at, NULL
            )`,
          )
          .run({
            source_id: input.source_id,
            event_id: input.event_id,
            persisted_seq: nextSeq,
            stream: input.stream,
            seq: input.seq,
            event_type: input.event_type,
            work_item_id: input.work_item_id,
            derived_origin: input.derived_origin,
            derived_integrity: input.derived_integrity,
            derived_taint: input.derived_taint,
            derived_review: input.derived_review,
            payload_json: input.payload_json,
            persisted_at: nowIso,
          });

        const projectedResult = project({ persistedSeq: nextSeq, nowIso });
        if (!projectedResult.ok) {
          throw projectedResult.error;
        }

        const finalWorkItemId =
          projectedResult.value.workItemId !== undefined
            ? projectedResult.value.workItemId
            : input.work_item_id;
        const projectedSeq = projectedResult.value.projected ? nextSeq : null;
        const projectedAt = projectedResult.value.projected ? nowIso : null;

        this.db
          .prepare(
            `UPDATE ingested_events
             SET projected_seq = @projected_seq,
                 projected_at = @projected_at,
                 work_item_id = @work_item_id
             WHERE source_id = @source_id AND event_id = @event_id`,
          )
          .run({
            projected_seq: projectedSeq,
            projected_at: projectedAt,
            work_item_id: finalWorkItemId,
            source_id: input.source_id,
            event_id: input.event_id,
          });

        const finalProjectedSeq = projectedResult.value.projected
          ? nextSeq
          : Number(seqRow.max_projected);

        return ok({
          schema_version: 1,
          event_id: input.event_id,
          status: 'accepted',
          persisted_sequence: nextSeq,
          projected_sequence: finalProjectedSeq,
        });
      });

      return runTx();
    } catch (cause) {
      if (cause instanceof StorageError) {
        return err(cause);
      }
      return err(
        new StorageError(
          'SQLITE_ERROR',
          `Failed to ingest outbox event "${input.source_id}:${input.event_id}"`,
          { cause },
        ),
      );
    }
  }

  public getObservedSequencesByStream(): Result<Record<string, number>, StorageError> {
    try {
      const rows = this.db
        .prepare(
          `SELECT stream, MAX(seq) AS max_seq
           FROM ingested_events
           WHERE projected_seq IS NOT NULL
           GROUP BY stream`,
        )
        .all() as Array<{ readonly stream: string; readonly max_seq: number }>;

      const result: Record<string, number> = {};
      for (const row of rows) {
        result[row.stream] = Number(row.max_seq);
      }

      const globalRow = this.db
        .prepare('SELECT COALESCE(MAX(projected_seq), 0) AS max_projected FROM ingested_events')
        .get() as { readonly max_projected: number };
      if (Number(globalRow.max_projected) > 0) {
        result['global'] = Number(globalRow.max_projected);
      }

      return ok(result);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', 'Failed to query observed sequences by stream', { cause }),
      );
    }
  }

  public listRecentGateFailures(options?: {
    readonly workItemId?: string;
    readonly limit?: number;
  }): Result<RecentGateFailureRecord[], StorageError> {
    const limit = Math.max(1, Math.min(options?.limit ?? 10, 50));
    try {
      const rows = (
        options?.workItemId !== undefined
          ? this.db
              .prepare(
                `SELECT event_id, work_item_id, payload_json, persisted_at
                 FROM ingested_events
                 WHERE event_type = 'gate.finished'
                   AND (work_item_id = ? OR work_item_id IS NULL)
                 ORDER BY persisted_seq DESC
                 LIMIT ?`,
              )
              .all(options.workItemId, limit * 3)
          : this.db
              .prepare(
                `SELECT event_id, work_item_id, payload_json, persisted_at
                 FROM ingested_events
                 WHERE event_type = 'gate.finished'
                 ORDER BY persisted_seq DESC
                 LIMIT ?`,
              )
              .all(limit * 3)
      ) as Array<{
        readonly event_id: string;
        readonly work_item_id: string | null;
        readonly payload_json: string;
        readonly persisted_at: string;
      }>;

      const failures: RecentGateFailureRecord[] = [];
      for (const row of rows) {
        let payload: unknown;
        try {
          payload = JSON.parse(row.payload_json) as unknown;
        } catch {
          continue;
        }
        if (typeof payload !== 'object' || payload === null) {
          continue;
        }
        const rec = payload as Record<string, unknown>;
        const status = typeof rec['status'] === 'string' ? rec['status'] : '';
        if (status !== 'failed' && status !== 'errored') {
          continue;
        }
        const gateId = typeof rec['gate_id'] === 'string' ? rec['gate_id'] : 'unknown';
        const fp =
          typeof rec['failure_fingerprint'] === 'string' ? rec['failure_fingerprint'] : null;
        const summary =
          typeof rec['summary_redacted'] === 'string' ? rec['summary_redacted'] : null;

        failures.push({
          event_id: row.event_id,
          work_item_id: row.work_item_id,
          gate_id: gateId,
          status,
          failure_fingerprint: fp,
          summary_redacted: summary,
          persisted_at: row.persisted_at,
        });
        if (failures.length >= limit) {
          break;
        }
      }

      return ok(failures);
    } catch (cause) {
      return err(
        new StorageError(
          'SQLITE_ERROR',
          'Failed to list recent gate failures from ingested_events',
          {
            cause,
          },
        ),
      );
    }
  }

  public saveCompiledSnapshot(
    input: SaveCompiledSnapshotInput,
  ): Result<CompiledSnapshotRecord, StorageError> {
    const createdAt = input.created_at ?? new Date().toISOString();
    const maxRetained = Math.max(10, Math.min(input.max_retained ?? 500, 5000));
    try {
      const tx = this.db.transaction(() => {
        this.db
          .prepare(
            `INSERT OR REPLACE INTO compiled_snapshots (
              snapshot_id, work_item_id, repo_id, execution_role,
              briefing_hash, briefing_redacted, fact_ids_json,
              symbols_json, degradation_reasons_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.snapshot_id,
            input.work_item_id,
            input.repo_id,
            input.execution_role,
            input.briefing_hash,
            input.briefing_redacted,
            JSON.stringify(input.fact_ids),
            JSON.stringify(input.symbols),
            JSON.stringify(input.degradation_reasons),
            createdAt,
          );

        this.db
          .prepare(
            `DELETE FROM compiled_snapshots
             WHERE snapshot_id NOT IN (
               SELECT snapshot_id FROM compiled_snapshots
               ORDER BY created_at DESC, rowid DESC
               LIMIT ?
             )`,
          )
          .run(maxRetained);
      });

      tx();
      return ok({
        snapshot_id: input.snapshot_id,
        work_item_id: input.work_item_id,
        repo_id: input.repo_id,
        execution_role: input.execution_role,
        briefing_hash: input.briefing_hash,
        briefing_redacted: input.briefing_redacted,
        fact_ids: [...input.fact_ids],
        symbols: [...input.symbols],
        degradation_reasons: [...input.degradation_reasons],
        created_at: createdAt,
      });
    } catch (cause) {
      return err(
        new StorageError(
          'SQLITE_ERROR',
          `Failed to persist compiled snapshot "${input.snapshot_id}"`,
          { cause },
        ),
      );
    }
  }

  public getCompiledSnapshotById(
    snapshotId: string,
  ): Result<CompiledSnapshotRecord | null, StorageError> {
    try {
      const row = this.db
        .prepare('SELECT * FROM compiled_snapshots WHERE snapshot_id = ? LIMIT 1')
        .get(snapshotId) as
        | {
            readonly snapshot_id: string;
            readonly work_item_id: string;
            readonly repo_id: string;
            readonly execution_role: string;
            readonly briefing_hash: string;
            readonly briefing_redacted: string;
            readonly fact_ids_json: string;
            readonly symbols_json: string;
            readonly degradation_reasons_json: string;
            readonly created_at: string;
          }
        | undefined;
      if (row === undefined) {
        return ok(null);
      }
      return ok({
        snapshot_id: row.snapshot_id,
        work_item_id: row.work_item_id,
        repo_id: row.repo_id,
        execution_role: row.execution_role,
        briefing_hash: row.briefing_hash,
        briefing_redacted: row.briefing_redacted,
        fact_ids: JSON.parse(row.fact_ids_json) as string[],
        symbols: JSON.parse(row.symbols_json) as string[],
        degradation_reasons: JSON.parse(row.degradation_reasons_json) as string[],
        created_at: row.created_at,
      });
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to read compiled snapshot "${snapshotId}"`, {
          cause,
        }),
      );
    }
  }
}

import { performance } from 'node:perf_hooks';
import type { EventReceipt } from '@memorybox/contracts';
import {
  err,
  ok,
  type HandoffPacket,
  type IngestedEventRecord,
  type MemoryCard,
  type MemoryItem,
  type MemoryReceipt,
  type Result,
  type ReviewAuditEvent,
  type ReviewQueueItem,
  type Scope,
  type SummaryReceiptStats,
  type TeamNotificationRecord,
  type TelemetryEventRecord,
  type WorkCheckpointRecord,
  type WorkCheckpointSummary,
  type WorkItemRecord,
} from '@memorybox/core';
import {
  LocalDatabase,
  type ActiveItemsForCompileFilter,
  type CaptureJobInput,
  type CaptureJobRow,
  type CompileEmbeddingSearchInput,
  type EmbeddingCandidate,
  type EmbeddingUpsertInput,
  type ScoredItemId,
  type ActiveItemsForLintFilter,
  type ApproveMemoryItemInput,
  type ApproveMemoryItemResult,
  type ApprovedItemsInWindowFilter,
  type ApprovedItemsInWindowResult,
  type BootstrapActiveCard,
  type ContestedFilter,
  type EnqueueOutboxInput,
  type IndexedPersonalEntry,
  type InsertTelemetryEventInput,
  type InvalidatedItemsFilter,
  type InvalidatedMemoryRef,
  type MemorySearchQuery,
  type PruneTelemetryEventsOptions,
  type PurgeTenantRecordsOptions,
  type PurgeTenantRecordsReport,
  type ReadAccessFilter,
  type ReceiptAuditAccessFilter,
  type ReceiptWindowFilter,
  type RecentActiveCardsFilter,
  type RecentMemoryReceiptsFilter,
  type RejectMemoryItemInput,
  type RejectMemoryItemResult,
  type ReviewAuditWindowFilter,
  type ReviewAuditWindowResult,
  type ReviewQueueFilter,
  type ScoredMemoryCard,
  type SqliteIntegrityStatus,
  type SqlitePragmaStatus,
  type SyncOutboxRecord,
  type SyncOutboxStatus,
  type TeamNotificationsFilter,
  type TelemetryStorageStats,
  type TelemetryWindowFilter,
  type UpdateOutboxStatusOptions,
} from './db.js';
import { StorageError, type StorageErrorCode } from './errors.js';
import { PersonalVault, type VaultWriteResult } from './personal-vault.js';
import type { LeaseStateRecord, LeaseStateRepository } from './security/index.js';
import type {
  AppendWorkCheckpointInput,
  AppendWorkCheckpointResult,
  CompiledSnapshotRecord,
  IngestOutboxEventInput,
  IngestionSequences,
  RecentGateFailureRecord,
  SaveCompiledSnapshotInput,
  UpsertWorkItemInput,
  UpsertWorkItemResult,
} from './v2-store.js';

export interface LocalStorageOptions {
  readonly vaultDir: string;
  readonly dbPath: string;
}

export interface ReindexOptions {
  readonly strictHash?: boolean;
  readonly failOnError?: boolean;
}

export interface ReindexFileError {
  readonly relativePath: string;
  readonly code: StorageErrorCode;
  readonly message: string;
}

export interface ReindexReport {
  readonly indexedCount: number;
  readonly skippedCount: number;
  readonly hashDriftFiles: readonly string[];
  readonly errors: readonly ReindexFileError[];
  readonly durationMs: number;
}

export class LocalStorage implements LeaseStateRepository {
  public readonly vault: PersonalVault;
  public readonly db: LocalDatabase;
  private activeItemListener: (() => void) | null = null;

  private constructor(vault: PersonalVault, db: LocalDatabase) {
    this.vault = vault;
    this.db = db;
  }

  public static open(options: LocalStorageOptions): Result<LocalStorage, StorageError> {
    const dbResult = LocalDatabase.open(options.dbPath);
    if (!dbResult.ok) {
      return dbResult;
    }

    const vault = new PersonalVault(options.vaultDir);
    return ok(new LocalStorage(vault, dbResult.value));
  }

  public getPragmaStatus(): SqlitePragmaStatus {
    return this.db.getPragmaStatus();
  }

  public checkIntegrity(): SqliteIntegrityStatus {
    return this.db.checkIntegrity();
  }

  public async savePersonalItem(item: MemoryItem): Promise<Result<VaultWriteResult, StorageError>> {
    if (item.scope !== 'personal' || item.tenant_id !== null) {
      return err(
        new StorageError(
          'SCOPE_VIOLATION',
          'savePersonalItem only accepts items with scope="personal" and tenant_id=null',
          { details: { id: item.id, scope: item.scope, tenant_id: item.tenant_id } },
        ),
      );
    }

    const existingPathResult = this.db.getFilePathById(item.id);
    if (!existingPathResult.ok) {
      return existingPathResult;
    }

    // Invariant 2: write canonical Markdown first, then update derived SQLite index.
    const written = await this.vault.writeItem(item, existingPathResult.value);
    if (!written.ok) {
      return written;
    }

    const indexed = this.db.upsertMemoryItem(written.value.item, written.value.relativePath);
    if (!indexed.ok) {
      return indexed;
    }
    this.notifyIfActive(written.value.item);

    return written;
  }

  public upsertIndexedItem(
    item: MemoryItem,
    filePath: string | null = null,
  ): Result<void, StorageError> {
    const result = this.db.upsertMemoryItem(item, filePath);
    if (result.ok) {
      this.notifyIfActive(item);
    }
    return result;
  }

  /**
   * Registers the single listener told when an `active` item is written (saved or promoted).
   * The listener must only schedule work: it runs synchronously inside the write path.
   */
  public onActiveItemWritten(listener: (() => void) | null): void {
    this.activeItemListener = listener;
  }

  private notifyIfActive(item: MemoryItem): void {
    if (item.lifecycle === 'active' && this.activeItemListener !== null) {
      this.activeItemListener();
    }
  }

  public enqueueCaptureJob(job: CaptureJobInput, maxPending: number): Result<void, StorageError> {
    return this.db.enqueueCaptureJob(job, maxPending);
  }

  public claimDueCaptureJob(nowIso: string): Result<CaptureJobRow | null, StorageError> {
    return this.db.claimDueCaptureJob(nowIso);
  }

  public completeCaptureJob(id: string, nowIso: string): Result<void, StorageError> {
    return this.db.completeCaptureJob(id, nowIso);
  }

  public failCaptureJob(
    job: { readonly id: string; readonly attempts: number },
    message: string,
    nextAttemptIso: string,
    maxAttempts: number,
    nowIso: string,
  ): Result<void, StorageError> {
    return this.db.failCaptureJob(job, message, nextAttemptIso, maxAttempts, nowIso);
  }

  public purgeFinishedCaptureJobs(cutoffIso: string): Result<number, StorageError> {
    return this.db.purgeFinishedCaptureJobs(cutoffIso);
  }

  public hasCaptureJobForHash(tokenId: string, sourceHash: string): Result<boolean, StorageError> {
    return this.db.hasCaptureJobForHash(tokenId, sourceHash);
  }

  public listCaptureDedupCandidates(input: {
    readonly tenantId: string | null;
    readonly projectId: string;
    readonly limit: number;
  }): Result<MemoryItem[], StorageError> {
    return this.db.listCaptureDedupCandidates(input);
  }

  public deleteMemoryItemEmbeddings(modelId: string): Result<number, StorageError> {
    return this.db.deleteMemoryItemEmbeddings(modelId);
  }

  public getById(id: string, access: ReadAccessFilter): Result<MemoryItem | null, StorageError> {
    return this.db.getMemoryItemById(id, access);
  }

  public search(query: MemorySearchQuery): Result<MemoryCard[], StorageError> {
    return this.db.searchMemoryCards(query);
  }

  public searchWithScores(query: MemorySearchQuery): Result<ScoredMemoryCard[], StorageError> {
    return this.db.searchMemoryCardsWithScores(query);
  }

  public listContested(filter: ContestedFilter): Result<MemoryCard[], StorageError> {
    return this.db.listContestedItems(filter);
  }

  public listRecentActiveCards(
    filter: RecentActiveCardsFilter,
  ): Result<MemoryCard[], StorageError> {
    return this.db.listRecentActiveCards(filter);
  }

  public listActiveCardsForBootstrap(
    filter: RecentActiveCardsFilter,
  ): Result<BootstrapActiveCard[], StorageError> {
    return this.db.listActiveCardsForBootstrap(filter);
  }

  public listInvalidatedItemsByIds(
    filter: InvalidatedItemsFilter,
  ): Result<InvalidatedMemoryRef[], StorageError> {
    return this.db.listInvalidatedItemsByIds(filter);
  }

  public listReviewQueue(filter: ReviewQueueFilter): Result<ReviewQueueItem[], StorageError> {
    return this.db.listReviewQueue(filter);
  }

  public approveMemoryItem(
    input: ApproveMemoryItemInput,
  ): Result<ApproveMemoryItemResult, StorageError> {
    return this.db.approveMemoryItem(input);
  }

  public rejectMemoryItem(
    input: RejectMemoryItemInput,
  ): Result<RejectMemoryItemResult, StorageError> {
    return this.db.rejectMemoryItem(input);
  }

  public listReviewAuditEvents(itemId: string): Result<ReviewAuditEvent[], StorageError> {
    return this.db.listReviewAuditEvents(itemId);
  }

  public async reindex(options: ReindexOptions = {}): Promise<Result<ReindexReport, StorageError>> {
    const startedAt = performance.now();

    const filesResult = await this.vault.listMarkdownFiles();
    if (!filesResult.ok) {
      return filesResult;
    }

    const validEntries: IndexedPersonalEntry[] = [];
    const hashDriftFiles: string[] = [];
    const errors: ReindexFileError[] = [];

    for (const relativePath of filesResult.value) {
      const readResult = await this.vault.readItem(relativePath, {
        strictHash: options.strictHash,
      });

      if (!readResult.ok) {
        errors.push({
          relativePath,
          code: readResult.error.code,
          message: readResult.error.message,
        });
        continue;
      }

      if (readResult.value.hashDrift) {
        hashDriftFiles.push(relativePath);
      }

      validEntries.push({
        item: readResult.value.item,
        relativePath: readResult.value.relativePath,
      });
    }

    if (options.failOnError === true && errors.length > 0) {
      return err(
        new StorageError(
          'MARKDOWN_VALIDATION_ERROR',
          `Reindex aborted because ${errors.length} Markdown file(s) failed validation`,
          { details: { errors } },
        ),
      );
    }

    const replaceResult = this.db.replacePersonalItemsTransaction(validEntries);
    if (!replaceResult.ok) {
      return replaceResult;
    }

    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;

    return ok({
      indexedCount: replaceResult.value,
      skippedCount: errors.length,
      hashDriftFiles,
      errors,
      durationMs,
    });
  }

  public saveHandoffPacket(packet: HandoffPacket): Result<void, StorageError> {
    return this.db.saveHandoffPacket(packet);
  }

  public getHandoffPacketById(id: string): Result<HandoffPacket | null, StorageError> {
    return this.db.getHandoffPacketById(id);
  }

  public getLatestHandoffPacket(repoId: string): Result<HandoffPacket | null, StorageError> {
    return this.db.getLatestHandoffPacket(repoId);
  }

  public getLatestHandoffPacketForBranch(
    repoId: string,
    branch: string,
  ): Result<HandoffPacket | null, StorageError> {
    return this.db.getLatestHandoffPacketForBranch(repoId, branch);
  }

  public saveMemoryReceipt(receipt: MemoryReceipt): Result<void, StorageError> {
    return this.db.saveMemoryReceipt(receipt);
  }

  public getMemoryReceiptById(id: string): Result<MemoryReceipt | null, StorageError> {
    return this.db.getMemoryReceiptById(id);
  }

  public getLatestMemoryReceipt(repoId: string): Result<MemoryReceipt | null, StorageError> {
    return this.db.getLatestMemoryReceipt(repoId);
  }

  public listRecentMemoryReceipts(
    filter: RecentMemoryReceiptsFilter,
  ): Result<MemoryReceipt[], StorageError> {
    return this.db.listRecentMemoryReceipts(filter);
  }

  public listActiveItemsForLint(
    filter: ActiveItemsForLintFilter,
  ): Result<MemoryItem[], StorageError> {
    return this.db.listActiveItemsForLint(filter);
  }

  public listEmbeddingCandidates(
    modelId: string,
    limit: number,
  ): Result<EmbeddingCandidate[], StorageError> {
    return this.db.listEmbeddingCandidates(modelId, limit);
  }

  public upsertMemoryItemEmbeddings(
    rows: readonly EmbeddingUpsertInput[],
  ): Result<number, StorageError> {
    return this.db.upsertMemoryItemEmbeddings(rows);
  }

  public searchEmbeddingsForCompile(
    input: CompileEmbeddingSearchInput,
  ): Result<ScoredItemId[], StorageError> {
    return this.db.searchEmbeddingsForCompile(input);
  }

  public listActiveItemsForCompile(
    filter: ActiveItemsForCompileFilter,
  ): Result<MemoryItem[], StorageError> {
    return this.db.listActiveItemsForCompile(filter);
  }

  public listContestedMandatoryPolicies(filter: {
    readonly scopes: readonly Scope[];
    readonly tenantId?: string | null;
    readonly projectId?: string | null;
    readonly allowedProjectIds?: readonly string[] | null;
  }): Result<MemoryItem[], StorageError> {
    return this.db.listContestedMandatoryPolicies(filter);
  }

  public getItemsForReceiptAudit(
    ids: readonly string[],
    access: ReceiptAuditAccessFilter,
  ): Result<Map<string, MemoryItem>, StorageError> {
    return this.db.getItemsForReceiptAudit(ids, access);
  }

  public findEquivalentRuleItem(input: {
    readonly scope: string;
    readonly projectId: string | null;
    readonly contentHash: string;
    readonly title: string;
    readonly excludeId: string;
  }): Result<{ readonly id: string; readonly lifecycle: string } | null, StorageError> {
    return this.db.findEquivalentRuleItem(input);
  }

  public getLeaseState(tenantId: string): Result<LeaseStateRecord | null, StorageError> {
    return this.db.getLeaseState(tenantId);
  }

  public listLeaseStates(): Result<LeaseStateRecord[], StorageError> {
    return this.db.listLeaseStates();
  }

  public upsertLeaseState(record: LeaseStateRecord): Result<void, StorageError> {
    return this.db.upsertLeaseState(record);
  }

  public updateLeaseLastSeenUtc(tenantId: string, lastSeenUtc: string): Result<void, StorageError> {
    return this.db.updateLeaseLastSeenUtc(tenantId, lastSeenUtc);
  }

  public markLeaseRevoked(
    tenantId: string,
    options?: PurgeTenantRecordsOptions,
  ): Result<boolean, StorageError> {
    return this.db.markLeaseRevoked(tenantId, options);
  }

  public enqueueOutboxOperation(input: EnqueueOutboxInput): Result<SyncOutboxRecord, StorageError> {
    return this.db.enqueueOutboxOperation(input);
  }

  public listPendingOutboxOperations(
    tenantId: string,
    limit?: number,
  ): Result<SyncOutboxRecord[], StorageError> {
    return this.db.listPendingOutboxOperations(tenantId, limit);
  }

  public listOutboxOperations(tenantId: string): Result<SyncOutboxRecord[], StorageError> {
    return this.db.listOutboxOperations(tenantId);
  }

  public updateOutboxStatus(
    operationId: string,
    status: SyncOutboxStatus,
    options?: UpdateOutboxStatusOptions,
  ): Result<boolean, StorageError> {
    return this.db.updateOutboxStatus(operationId, status, options);
  }

  public purgeTenantRecords(
    tenantId: string,
    options?: PurgeTenantRecordsOptions,
  ): Result<PurgeTenantRecordsReport, StorageError> {
    return this.db.purgeTenantRecords(tenantId, options);
  }

  public upsertTeamNotification(record: TeamNotificationRecord): Result<void, StorageError> {
    return this.db.upsertTeamNotification(record);
  }

  public markTeamNotificationAcked(
    tenantId: string,
    id: string,
    ackedAt: string,
  ): Result<boolean, StorageError> {
    return this.db.markTeamNotificationAcked(tenantId, id, ackedAt);
  }

  public getTeamNotificationById(
    tenantId: string,
    id: string,
  ): Result<TeamNotificationRecord | null, StorageError> {
    return this.db.getTeamNotificationById(tenantId, id);
  }

  public listTeamNotifications(
    filter: TeamNotificationsFilter,
  ): Result<TeamNotificationRecord[], StorageError> {
    return this.db.listTeamNotifications(filter);
  }

  public listApprovedItemsInWindow(
    filter: ApprovedItemsInWindowFilter,
  ): Result<ApprovedItemsInWindowResult, StorageError> {
    return this.db.listApprovedItemsInWindow(filter);
  }

  public listReviewAuditEventsInWindow(
    filter: ReviewAuditWindowFilter,
  ): Result<ReviewAuditWindowResult, StorageError> {
    return this.db.listReviewAuditEventsInWindow(filter);
  }

  public summarizeMemoryReceiptsInWindow(
    filter: ReceiptWindowFilter,
  ): Result<SummaryReceiptStats, StorageError> {
    return this.db.summarizeMemoryReceiptsInWindow(filter);
  }

  public insertTelemetryEvent(input: InsertTelemetryEventInput): Result<void, StorageError> {
    return this.db.insertTelemetryEvent(input);
  }

  public pruneTelemetryEvents(options: PruneTelemetryEventsOptions): Result<number, StorageError> {
    return this.db.pruneTelemetryEvents(options);
  }

  public clearTelemetryEvents(): Result<number, StorageError> {
    return this.db.clearTelemetryEvents();
  }

  public getTelemetryStorageStats(): Result<TelemetryStorageStats, StorageError> {
    return this.db.getTelemetryStorageStats();
  }

  public listTelemetryEventsInWindow(
    filter: TelemetryWindowFilter,
  ): Result<TelemetryEventRecord[], StorageError> {
    return this.db.listTelemetryEventsInWindow(filter);
  }

  public getMemoryReceiptsByIds(ids: readonly string[]): Result<MemoryReceipt[], StorageError> {
    return this.db.getMemoryReceiptsByIds(ids);
  }

  // Memory Box v2 Stage 1 (WorkItem, WorkCheckpoint, ingested_events)
  public getWorkItemById(workItemId: string): Result<WorkItemRecord | null, StorageError> {
    return this.db.v2.getWorkItemById(workItemId);
  }

  public getLatestActiveWorkItemByRepo(
    repoId: string,
  ): Result<WorkItemRecord | null, StorageError> {
    return this.db.v2.getLatestActiveWorkItemByRepo(repoId);
  }

  public listWorkItemsByRepo(
    repoId: string,
    limit?: number,
  ): Result<WorkItemRecord[], StorageError> {
    return this.db.v2.listWorkItemsByRepo(repoId, limit);
  }

  public upsertWorkItem(input: UpsertWorkItemInput): Result<UpsertWorkItemResult, StorageError> {
    return this.db.v2.upsertWorkItem(input);
  }

  public aliasWorkItem(
    duplicateWorkItemId: string,
    canonicalWorkItemId: string,
    now?: string,
  ): Result<WorkItemRecord, StorageError> {
    return this.db.v2.aliasWorkItem(duplicateWorkItemId, canonicalWorkItemId, now);
  }

  public incrementWorkItemEpoch(
    workItemId: string,
    options?: {
      readonly touchesPaths?: readonly string[];
      readonly releaseRunId?: boolean;
      readonly now?: string;
    },
  ): Result<WorkItemRecord, StorageError> {
    return this.db.v2.incrementWorkItemEpoch(workItemId, options);
  }

  public appendWorkCheckpoint(
    input: AppendWorkCheckpointInput,
  ): Result<AppendWorkCheckpointResult, StorageError> {
    return this.db.v2.appendWorkCheckpoint(input);
  }

  public getLatestWorkCheckpointByWorkItem(
    workItemId: string,
  ): Result<WorkCheckpointRecord | null, StorageError> {
    return this.db.v2.getLatestWorkCheckpointByWorkItem(workItemId);
  }

  public listWorkCheckpoints(
    workItemId: string,
    limit?: number,
  ): Result<WorkCheckpointRecord[], StorageError> {
    return this.db.v2.listWorkCheckpoints(workItemId, limit);
  }

  public getLatestWorkCheckpointByRepo(
    repoId: string,
  ): Result<WorkCheckpointSummary | null, StorageError> {
    return this.db.v2.getLatestWorkCheckpointByRepo(repoId);
  }

  public getIngestionSequences(): Result<IngestionSequences, StorageError> {
    return this.db.v2.getIngestionSequences();
  }

  public getIngestedEventByKey(
    sourceId: string,
    eventId: string,
  ): Result<IngestedEventRecord | null, StorageError> {
    return this.db.v2.getIngestedEventByKey(sourceId, eventId);
  }

  public findWorkItemIdByStream(stream: string): Result<string | null, StorageError> {
    return this.db.v2.findWorkItemIdByStream(stream);
  }

  public findLatestOrchestratorWorkItem(): Result<WorkItemRecord | null, StorageError> {
    return this.db.v2.findLatestOrchestratorWorkItem();
  }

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
    return this.db.v2.ingestOutboxEventTransaction(input, project);
  }

  public getObservedSequencesByStream(): Result<Record<string, number>, StorageError> {
    return this.db.v2.getObservedSequencesByStream();
  }

  public listRecentGateFailures(options?: {
    readonly workItemId?: string;
    readonly limit?: number;
  }): Result<RecentGateFailureRecord[], StorageError> {
    return this.db.v2.listRecentGateFailures(options);
  }

  public saveCompiledSnapshot(
    input: SaveCompiledSnapshotInput,
  ): Result<CompiledSnapshotRecord, StorageError> {
    return this.db.v2.saveCompiledSnapshot(input);
  }

  public getCompiledSnapshotById(
    snapshotId: string,
  ): Result<CompiledSnapshotRecord | null, StorageError> {
    return this.db.v2.getCompiledSnapshotById(snapshotId);
  }

  public close(): void {
    this.db.close();
  }
}

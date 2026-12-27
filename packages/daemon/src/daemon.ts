import { SkillPackCache } from '@memorybox/core';
import * as os from 'node:os';
import * as path from 'node:path';
import { err, ok, type DaemonRequest, type DaemonResponse, type Result } from '@memorybox/core';
import {
  CodeIndexDatabase,
  CorporateCache,
  LeaseGuard,
  LocalStorage,
  createDefaultDekKeyStore,
  isFileKeyStoreOptIn,
  type DekKeyStore,
} from '@memorybox/storage-local';
import { SessionTaintTracker } from './auth/taint-tracker.js';
import { FileTokenStore, type TokenStore } from './auth/token-store.js';
import { DaemonError } from './errors.js';
import type { ConstitutionHashProvider, HandoffMetadataProvider } from './repo-context.js';
import { SyncClient, type SyncFetchFn } from './sync/index.js';
import { LocalTelemetryService, TELEMETRY_CONFIG_FILENAME } from './telemetry/index.js';
import type { EmbeddingProvider, QueryEmbedder } from './v2/embeddings/local-embedder.js';
import { EmbeddingIndexer } from './v2/embeddings/embedding-indexer.js';
import {
  HeuristicCandidateExtractor,
  type CandidateExtractor,
} from './v2/silent-capture/candidate-extractor.js';
import { SessionCaptureWorker } from './v2/silent-capture/capture-worker.js';
import { ToolRouter } from './tool-router.js';
import { MAX_UDS_FRAME_BYTES, UdsServer } from './uds-server.js';

export interface DaemonPaths {
  readonly baseDir: string;
  readonly vaultDir: string;
  readonly dbPath: string;
  readonly codeDbPath: string;
  readonly runDir: string;
  readonly socketPath: string;
  readonly tokenStorePath: string;
  readonly pidFilePath: string;
  readonly logFilePath: string;
  readonly backupsDir: string;
  readonly cacheDir: string;
  readonly telemetryConfigPath: string;
}

export function getDefaultDaemonPaths(baseDir?: string): DaemonPaths {
  const resolvedBase = path.resolve(baseDir ?? path.join(os.homedir(), '.memorybox'));
  const runDir = path.join(resolvedBase, 'run');
  return {
    baseDir: resolvedBase,
    vaultDir: path.join(resolvedBase, 'personal'),
    dbPath: path.join(resolvedBase, 'index.sqlite'),
    codeDbPath: path.join(resolvedBase, 'code.db'),
    runDir,
    socketPath: path.join(runDir, 'daemon.sock'),
    tokenStorePath: path.join(runDir, 'tokens.json'),
    pidFilePath: path.join(runDir, 'daemon.pid'),
    logFilePath: path.join(runDir, 'daemon.log'),
    backupsDir: path.join(resolvedBase, 'backups'),
    cacheDir: path.join(resolvedBase, 'cache'),
    telemetryConfigPath: path.join(resolvedBase, TELEMETRY_CONFIG_FILENAME),
  };
}

export interface MemoryBoxDaemonOptions {
  readonly vaultDir: string;
  readonly dbPath: string;
  /**
   * Local query embedder (Etapa 1b). Injected by the process entrypoint (`bin.ts`), never created
   * here: library/test construction stays free of model loading. Absent => FTS5/BM25 only.
   */
  readonly queryEmbedder?: QueryEmbedder | null;
  /** Extractor for silent capture (Etapa 2a). Default: deterministic heuristic (no network, no LLM). */
  readonly captureExtractor?: CandidateExtractor;
  /** Receives background silent-capture failures (never swallowed). */
  readonly onCaptureError?: (message: string) => void;
  /** Receives background embedding indexing failures (never swallowed). */
  readonly onEmbeddingError?: (message: string) => void;
  readonly codeDbPath?: string | null;
  readonly repoPaths?: Readonly<Record<string, string>>;
  readonly continuityOnly?: boolean;
  readonly socketPath: string;
  readonly cacheDir?: string;
  readonly telemetryConfigPath?: string;
  readonly tokenStore?: TokenStore;
  readonly tokenStorePath?: string;
  readonly dekKeyStore?: DekKeyStore;
  readonly hubUrl?: string | null;
  readonly hubPublicKeyPem?: string | null;
  readonly defaultTenantId?: string | null;
  readonly defaultDeviceId?: string | null;
  readonly syncFetch?: SyncFetchFn;
  readonly allowFileKeyStore?: boolean;
  readonly now?: () => Date;
  readonly clockMs?: () => number;
  readonly maxFrameBytes?: number;
  readonly handoffMetadataProvider?: HandoffMetadataProvider;
  readonly constitutionHashProvider?: ConstitutionHashProvider;
}

export class MemoryBoxDaemon {
  public readonly socketPath: string;
  public readonly tokenStore: TokenStore;
  public readonly taintTracker: SessionTaintTracker;
  public readonly corporateCache: CorporateCache;
  private readonly options: MemoryBoxDaemonOptions;
  private readonly fileKeyStoreOptIn: boolean;
  private readonly telemetryConfigPath: string;
  private readonly codeDbPath: string | null;
  private storage: LocalStorage | null = null;
  private codeIndex: CodeIndexDatabase | null = null;
  private udsServer: UdsServer | null = null;
  private toolRouter: ToolRouter | null = null;
  private embeddingIndexer: EmbeddingIndexer | null = null;
  private sessionCapture: SessionCaptureWorker | null = null;
  private telemetryService: LocalTelemetryService | null = null;
  private startedAtMs = 0;

  public constructor(options: MemoryBoxDaemonOptions) {
    this.options = options;
    this.socketPath = path.resolve(options.socketPath);
    this.taintTracker = new SessionTaintTracker();
    if (options.tokenStore !== undefined) {
      this.tokenStore = options.tokenStore;
    } else {
      const defaultTokensPath =
        options.tokenStorePath ?? path.join(path.dirname(this.socketPath), 'tokens.json');
      this.tokenStore = new FileTokenStore(defaultTokensPath);
    }

    const baseDir = path.dirname(path.resolve(options.dbPath));
    this.codeDbPath =
      options.codeDbPath === null ? null : (options.codeDbPath ?? path.join(baseDir, 'code.db'));
    const cacheDir = options.cacheDir ?? path.join(baseDir, 'cache');
    this.telemetryConfigPath =
      options.telemetryConfigPath ?? path.join(baseDir, TELEMETRY_CONFIG_FILENAME);
    const keysDir = path.join(path.dirname(this.socketPath), 'keys');
    this.fileKeyStoreOptIn = options.allowFileKeyStore ?? isFileKeyStoreOptIn(process.env);

    const dekKeyStore =
      options.dekKeyStore ??
      createDefaultDekKeyStore({
        allowFileKeyStore: this.fileKeyStoreOptIn,
        keysDir,
      });

    this.corporateCache = new CorporateCache({
      cacheRootDir: cacheDir,
      keyStore: dekKeyStore,
    });
  }

  public getStorage(): LocalStorage | null {
    return this.storage;
  }

  public getCodeIndex(): CodeIndexDatabase | null {
    return this.codeIndex;
  }

  public getTelemetryService(): LocalTelemetryService | null {
    return this.telemetryService;
  }

  /** Called after the local model passed warmup: starts background indexing of active items. */
  public enableEmbeddingIndexing(): void {
    this.embeddingIndexer?.enable();
  }

  /** Test/shutdown helper: resolves when no background embedding pass is in flight. */
  /** Resolves when the silent-capture worker has no pending or running pass (tests, shutdown). */
  public async whenCaptureIdle(): Promise<void> {
    await this.sessionCapture?.whenIdle();
  }

  public async whenEmbeddingIndexIdle(): Promise<void> {
    await this.embeddingIndexer?.whenIdle();
  }

  public async start(): Promise<Result<void, DaemonError>> {
    if (this.udsServer !== null) {
      return ok(undefined);
    }

    const storageResult = LocalStorage.open({
      vaultDir: this.options.vaultDir,
      dbPath: this.options.dbPath,
    });
    if (!storageResult.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', storageResult.error.message, {
          cause: storageResult.error,
        }),
      );
    }

    this.startedAtMs = Date.now();
    this.storage = storageResult.value;
    if (this.codeDbPath !== null) {
      const codeDbRes = CodeIndexDatabase.open(this.codeDbPath);
      this.codeIndex = codeDbRes.ok ? codeDbRes.value : null;
    } else {
      this.codeIndex = null;
    }
    const nowFn = this.options.now ?? (() => new Date());
    const leaseGuard = new LeaseGuard({
      repository: storageResult.value,
      hubPublicKey: this.options.hubPublicKeyPem ?? null,
      now: nowFn,
    });
    const syncClient = new SyncClient({
      storage: storageResult.value,
      corporateCache: this.corporateCache,
      hubUrl: this.options.hubUrl ?? null,
      hubPublicKey: this.options.hubPublicKeyPem ?? null,
      fetchFn: this.options.syncFetch,
      now: nowFn,
    });
    const telemetryService = new LocalTelemetryService({
      storage: storageResult.value,
      configPath: this.telemetryConfigPath,
      now: nowFn,
    });
    await telemetryService.initialize();
    this.telemetryService = telemetryService;

    const provider = this.options.queryEmbedder ?? null;
    if (
      provider !== null &&
      typeof (provider as Partial<EmbeddingProvider>).embedPassage === 'function'
    ) {
      this.embeddingIndexer = new EmbeddingIndexer({
        storage: this.storage,
        embedder: provider as EmbeddingProvider,
        nowIso: () => new Date().toISOString(),
        onError: this.options.onEmbeddingError,
      });
      // Every active write (save or promotion) schedules a debounced, background pass.
      this.storage.onActiveItemWritten(() => this.embeddingIndexer?.schedule());
    }

    this.sessionCapture = new SessionCaptureWorker({
      storage: this.storage,
      extractor: this.options.captureExtractor ?? new HeuristicCandidateExtractor(),
      nowIso: () => new Date().toISOString(),
      onError: this.options.onCaptureError,
    });
    // Process leftovers from a previous run in the background (never on the request path).
    this.sessionCapture.schedule();

    this.toolRouter = new ToolRouter({
      sessionCapture: this.sessionCapture,
      queryEmbedder: this.options.queryEmbedder ?? undefined,
      skillPackCache: new SkillPackCache(path.dirname(path.resolve(this.options.dbPath)), nowFn),
      storage: storageResult.value,
      codeIndex: this.codeIndex,
      repoPaths: this.options.repoPaths,
      continuityOnly: this.options.continuityOnly,
      socketPath: this.socketPath,
      startedAtMs: this.startedAtMs,
      tokenStore: this.tokenStore,
      taintTracker: this.taintTracker,
      handoffMetadataProvider: this.options.handoffMetadataProvider,
      constitutionHashProvider: this.options.constitutionHashProvider,
      corporateCache: this.corporateCache,
      leaseGuard,
      syncClient,
      telemetryService,
      hubPublicKeyPem: this.options.hubPublicKeyPem ?? null,
      defaultTenantId: this.options.defaultTenantId ?? null,
      defaultDeviceId: this.options.defaultDeviceId ?? null,
      fileKeyStoreOptIn: this.fileKeyStoreOptIn,
      now: nowFn,
      clockMs: this.options.clockMs,
    });

    const server = new UdsServer({
      socketPath: this.socketPath,
      maxFrameBytes: this.options.maxFrameBytes ?? MAX_UDS_FRAME_BYTES,
      onRequest: (request) => this.handleRequest(request),
    });

    const started = await server.start();
    if (!started.ok) {
      this.codeIndex?.close();
      this.codeIndex = null;
      this.storage.close();
      this.storage = null;
      this.toolRouter = null;
      return started;
    }

    this.udsServer = server;
    return ok(undefined);
  }

  public async stop(): Promise<void> {
    const server = this.udsServer;
    const storage = this.storage;
    const codeIndex = this.codeIndex;
    this.udsServer = null;
    this.storage = null;
    this.codeIndex = null;
    this.toolRouter = null;
    this.telemetryService = null;

    if (server !== null) {
      await server.stop();
    }

    if (codeIndex !== null) {
      codeIndex.close();
    }

    if (storage !== null) {
      storage.close();
    }
  }

  private async handleRequest(request: DaemonRequest): Promise<DaemonResponse> {
    const authResult = await this.tokenStore.verifyToken(request.token);
    if (!authResult.ok) {
      return {
        id: request.id,
        ok: false,
        error: authResult.error.toPayload(),
      };
    }

    if (authResult.value === null) {
      return {
        id: request.id,
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Invalid or revoked authentication token',
        },
      };
    }

    if (this.toolRouter === null) {
      return {
        id: request.id,
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Daemon router is not initialized',
        },
      };
    }

    const result = await this.toolRouter.dispatch(authResult.value, request.method, request.params);
    if (!result.ok) {
      return {
        id: request.id,
        ok: false,
        error: result.error.toPayload(),
      };
    }

    return {
      id: request.id,
      ok: true,
      result: result.value,
    };
  }
}

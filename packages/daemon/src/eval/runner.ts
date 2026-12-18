import { generateKeyPairSync } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  computeHandoffChecksum,
  computeMemoryContentHash,
  createLeasePayload,
  err,
  generateUlid,
  getEpistemicPriorityTier,
  ok,
  signLease,
  type ContextBootstrapOutput,
  type EpistemicType,
  type HandoffPacket,
  type MemoryItem,
  type MemorySearchOutput,
  type Result,
} from '@memorybox/core';
import { LocalStorage } from '@memorybox/storage-local';
import { FileTokenStore, type SessionRecord } from '../auth/token-store.js';
import { DaemonError } from '../errors.js';
import {
  DefaultConstitutionHashProvider,
  DefaultHandoffMetadataProvider,
  deriveRepoId,
} from '../repo-context.js';
import { ToolRouter } from '../tool-router.js';
import {
  EVAL_CATEGORIES,
  GoldenEvalDatasetSchema,
  type EvalBootstrapCase,
  type EvalBootstrapMutation,
  type EvalCaseResult,
  type EvalCategorySummary,
  type EvalCorpusItem,
  type EvalLatencyStats,
  type EvalReport,
  type EvalSearchCase,
  type GoldenEvalDataset,
} from './schema.js';

export const DEFAULT_MIN_ACCURACY = 0.8;

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function encodeCrockford(value: bigint, length: number): string {
  let remaining = value;
  const chars = new Array<string>(length);
  for (let i = length - 1; i >= 0; i--) {
    const idx = Number(remaining & 31n);
    chars[i] = CROCKFORD_ALPHABET[idx] ?? '0';
    remaining >>= 5n;
  }
  return chars.join('');
}

function makeDeterministicUlid(timestampMs: number, sequence: number): string {
  const timePart = encodeCrockford(BigInt(Math.max(0, Math.floor(timestampMs))), 10);
  const randPart = encodeCrockford(BigInt(Math.max(0, sequence)), 16);
  return `${timePart}${randPart}`;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[index] ?? 0;
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function computeLatencyStats(durations: readonly number[]): EvalLatencyStats {
  if (durations.length === 0) {
    return { total_ms: 0, mean_ms: 0, p50_ms: 0, p95_ms: 0, max_ms: 0 };
  }
  const sorted = [...durations].sort((a, b) => a - b);
  const total = durations.reduce((sum, v) => sum + v, 0);
  return {
    total_ms: roundMs(total),
    mean_ms: roundMs(total / durations.length),
    p50_ms: roundMs(percentile(sorted, 0.5)),
    p95_ms: roundMs(percentile(sorted, 0.95)),
    max_ms: roundMs(sorted[sorted.length - 1] ?? 0),
  };
}

interface EvalSandbox {
  readonly rootDir: string;
  readonly storage: LocalStorage;
  readonly tokenStore: FileTokenStore;
  readonly router: ToolRouter;
  readonly repoPathsByKey: ReadonlyMap<string, string>;
  readonly repoIdsByKey: ReadonlyMap<string, string>;
  readonly sessionsByKey: ReadonlyMap<string, SessionRecord>;
  readonly keyToId: Map<string, string>;
  readonly idToKey: Map<string, string>;
  readonly itemsByKey: Map<string, MemoryItem>;
  setNow(iso: string): void;
  getNowIso(): string;
  nextUlidSequence(): number;
  close(): Promise<void>;
}

function materializeCorpusItem(
  fixture: EvalCorpusItem,
  id: string,
  repoIdsByKey: ReadonlyMap<string, string>,
  keyToId: ReadonlyMap<string, string>,
): MemoryItem {
  const projectId = fixture.repo_key !== null ? (repoIdsByKey.get(fixture.repo_key) ?? null) : null;
  const replacesId =
    fixture.replaces_key !== null ? (keyToId.get(fixture.replaces_key) ?? null) : null;

  return {
    id,
    tenant_id: fixture.tenant_id,
    project_id: projectId,
    scope: fixture.scope,
    epistemic_type: fixture.epistemic_type,
    lifecycle: fixture.lifecycle,
    origin: fixture.origin,
    title: fixture.title,
    summary: fixture.summary,
    body_md: fixture.body_md,
    valid_from: fixture.valid_from,
    valid_to: fixture.valid_to,
    replaces_id: replacesId,
    related_paths: [...fixture.related_paths],
    commit_sha: fixture.commit_sha,
    provenance: { ...fixture.provenance },
    version: 1,
    content_hash: computeMemoryContentHash({
      title: fixture.title,
      summary: fixture.summary,
      body_md: fixture.body_md,
    }),
    updated_at: fixture.updated_at,
  };
}

async function seedItemIntoStorage(
  storage: LocalStorage,
  item: MemoryItem,
): Promise<Result<void, DaemonError>> {
  if (item.scope === 'personal') {
    const saved = await storage.savePersonalItem(item);
    if (!saved.ok) {
      return err(
        new DaemonError(
          'STORAGE_ERROR',
          `Failed to seed personal item "${item.id}": ${saved.error.message}`,
          {
            cause: saved.error,
          },
        ),
      );
    }
    return ok(undefined);
  }

  const indexed = storage.upsertIndexedItem(item, null);
  if (!indexed.ok) {
    return err(
      new DaemonError(
        'STORAGE_ERROR',
        `Failed to seed shared item "${item.id}": ${indexed.error.message}`,
        {
          cause: indexed.error,
        },
      ),
    );
  }
  return ok(undefined);
}

async function createEvalSandbox(
  dataset: GoldenEvalDataset,
): Promise<Result<EvalSandbox, DaemonError>> {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memorybox-eval-'));
  const vaultDir = path.join(rootDir, 'personal');
  const dbPath = path.join(rootDir, 'index.sqlite');
  const tokenStorePath = path.join(rootDir, 'tokens.json');
  const socketPath = path.join(rootDir, 'daemon.sock');

  const storageResult = LocalStorage.open({ vaultDir, dbPath });
  if (!storageResult.ok) {
    await fs.rm(rootDir, { recursive: true, force: true });
    return err(
      new DaemonError('STORAGE_ERROR', storageResult.error.message, { cause: storageResult.error }),
    );
  }
  const storage = storageResult.value;
  const tokenStore = new FileTokenStore(tokenStorePath);

  let currentNowMs = Date.parse(dataset.as_of);
  if (Number.isNaN(currentNowMs)) {
    currentNowMs = Date.now();
  }
  let ulidSeq = 1;

  const repoPathsByKey = new Map<string, string>();
  const repoIdsByKey = new Map<string, string>();
  for (const repo of dataset.repos) {
    repoPathsByKey.set(repo.key, repo.repo_path);
    repoIdsByKey.set(repo.key, deriveRepoId(repo.repo_path));
  }

  const sessionsByKey = new Map<string, SessionRecord>();
  for (const sessionFixture of dataset.sessions) {
    const allowedProjectIds =
      sessionFixture.allowed_repo_keys !== null
        ? sessionFixture.allowed_repo_keys
            .map((key) => repoIdsByKey.get(key))
            .filter((value): value is string => value !== undefined)
        : null;

    const issued = await tokenStore.issueToken({
      client_kind: sessionFixture.client_kind,
      user_id: sessionFixture.user_id,
      tenant_id: sessionFixture.tenant_id,
      allowed_scopes: [...sessionFixture.allowed_scopes],
      allowed_project_ids: allowedProjectIds,
    });
    if (!issued.ok) {
      storage.close();
      await fs.rm(rootDir, { recursive: true, force: true });
      return issued;
    }
    sessionsByKey.set(sessionFixture.key, issued.value.record);
  }

  const keyToId = new Map<string, string>();
  const idToKey = new Map<string, string>();
  for (const itemFixture of dataset.corpus) {
    const tsMs = Date.parse(itemFixture.updated_at);
    const id = makeDeterministicUlid(Number.isNaN(tsMs) ? currentNowMs : tsMs, ulidSeq++);
    keyToId.set(itemFixture.key, id);
    idToKey.set(id, itemFixture.key);
  }

  const itemsByKey = new Map<string, MemoryItem>();
  for (const itemFixture of dataset.corpus) {
    const id = keyToId.get(itemFixture.key)!;
    const item = materializeCorpusItem(itemFixture, id, repoIdsByKey, keyToId);
    const seeded = await seedItemIntoStorage(storage, item);
    if (!seeded.ok) {
      storage.close();
      await fs.rm(rootDir, { recursive: true, force: true });
      return seeded;
    }
    itemsByKey.set(itemFixture.key, item);
  }

  for (const handoffFixture of dataset.handoffs) {
    const repoId = repoIdsByKey.get(handoffFixture.repo_key);
    if (repoId === undefined) {
      continue;
    }
    const tsMs = Date.parse(handoffFixture.created_at);
    const handoffInput = {
      repo_id: repoId,
      agent_from: handoffFixture.agent_from,
      branch: handoffFixture.branch,
      head_sha: handoffFixture.head_sha,
      diff_stat: handoffFixture.diff_stat,
      modified_files: [...handoffFixture.modified_files],
      failing_checks: [...handoffFixture.failing_checks],
      summary: handoffFixture.summary,
      next_steps: [...handoffFixture.next_steps],
      open_questions: [...handoffFixture.open_questions],
      blockers: [...handoffFixture.blockers],
    };
    const packet: HandoffPacket = {
      id: makeDeterministicUlid(Number.isNaN(tsMs) ? currentNowMs : tsMs, ulidSeq++),
      ...handoffInput,
      checksum: computeHandoffChecksum(handoffInput),
      created_at: handoffFixture.created_at,
    };
    const saved = storage.saveHandoffPacket(packet);
    if (!saved.ok) {
      storage.close();
      await fs.rm(rootDir, { recursive: true, force: true });
      return err(new DaemonError('STORAGE_ERROR', saved.error.message, { cause: saved.error }));
    }
  }

  // Provision an ephemeral Ed25519 Hub keypair + valid 7-day leases for corporate tenants in the dataset
  // so the Golden Eval exercises the real LeaseGuard verification path end-to-end.
  const { privateKey: evalLeasePrivateKey, publicKey: evalLeasePublicKey } =
    generateKeyPairSync('ed25519');
  const evalHubPublicKeyPem = evalLeasePublicKey.export({ type: 'spki', format: 'pem' }).toString();
  const seededLeaseTenants = new Set<string>();
  const leaseIssuedAt = new Date(currentNowMs - 60_000);
  for (const session of sessionsByKey.values()) {
    if (session.tenant_id !== null && !seededLeaseTenants.has(session.tenant_id)) {
      seededLeaseTenants.add(session.tenant_id);
      const signedLease = signLease(
        createLeasePayload({
          tenant_id: session.tenant_id,
          user_id: session.user_id,
          device_id: 'dev_eval',
          acl_version: 1,
          issued_at: leaseIssuedAt,
        }),
        evalLeasePrivateKey,
      );
      const leaseSaved = storage.upsertLeaseState({
        tenant_id: signedLease.tenant_id,
        user_id: signedLease.user_id,
        device_id: signedLease.device_id,
        acl_version: signedLease.acl_version,
        sync_cursor: 1,
        lease_issued_at: signedLease.issued_at,
        lease_expires_at: signedLease.expires_at,
        last_seen_utc: signedLease.issued_at,
        lease_signature: signedLease.signature,
        revoked: 0,
      });
      if (!leaseSaved.ok) {
        storage.close();
        await fs.rm(rootDir, { recursive: true, force: true });
        return err(
          new DaemonError('STORAGE_ERROR', leaseSaved.error.message, { cause: leaseSaved.error }),
        );
      }
    }
  }

  const router = new ToolRouter({
    storage,
    socketPath,
    startedAtMs: currentNowMs,
    tokenStore,
    handoffMetadataProvider: new DefaultHandoffMetadataProvider(),
    constitutionHashProvider: new DefaultConstitutionHashProvider(),
    hubPublicKeyPem: evalHubPublicKeyPem,
    now: () => new Date(currentNowMs),
  });

  return ok({
    rootDir,
    storage,
    tokenStore,
    router,
    repoPathsByKey,
    repoIdsByKey,
    sessionsByKey,
    keyToId,
    idToKey,
    itemsByKey,
    setNow(iso: string): void {
      const parsed = Date.parse(iso);
      if (!Number.isNaN(parsed)) {
        currentNowMs = parsed;
      }
    },
    getNowIso(): string {
      return new Date(currentNowMs).toISOString();
    },
    nextUlidSequence(): number {
      return ulidSeq++;
    },
    async close(): Promise<void> {
      storage.close();
      await fs.rm(rootDir, { recursive: true, force: true });
    },
  });
}

async function applyBootstrapMutation(
  sandbox: EvalSandbox,
  mutation: EvalBootstrapMutation,
): Promise<Result<void, DaemonError>> {
  switch (mutation.type) {
    case 'advance_clock': {
      sandbox.setNow(mutation.to_iso);
      return ok(undefined);
    }
    case 'add_item': {
      const tsMs = Date.parse(mutation.item.updated_at);
      const id = makeDeterministicUlid(
        Number.isNaN(tsMs) ? Date.parse(sandbox.getNowIso()) : tsMs,
        sandbox.nextUlidSequence(),
      );
      sandbox.keyToId.set(mutation.item.key, id);
      sandbox.idToKey.set(id, mutation.item.key);
      const item = materializeCorpusItem(mutation.item, id, sandbox.repoIdsByKey, sandbox.keyToId);
      const seeded = await seedItemIntoStorage(sandbox.storage, item);
      if (!seeded.ok) {
        return seeded;
      }
      sandbox.itemsByKey.set(mutation.item.key, item);
      return ok(undefined);
    }
    case 'transition_lifecycle': {
      const existing = sandbox.itemsByKey.get(mutation.target_key);
      if (existing === undefined) {
        return err(
          new DaemonError('NOT_FOUND', `Mutation target_key "${mutation.target_key}" not found`),
        );
      }
      const updated: MemoryItem = {
        ...existing,
        lifecycle: mutation.new_lifecycle,
        valid_to: mutation.valid_to !== undefined ? mutation.valid_to : existing.valid_to,
        version: existing.version + 1,
        updated_at: mutation.updated_at,
      };
      const seeded = await seedItemIntoStorage(sandbox.storage, updated);
      if (!seeded.ok) {
        return seeded;
      }
      sandbox.itemsByKey.set(mutation.target_key, updated);
      return ok(undefined);
    }
    case 'expire_valid_to': {
      const existing = sandbox.itemsByKey.get(mutation.target_key);
      if (existing === undefined) {
        return err(
          new DaemonError('NOT_FOUND', `Mutation target_key "${mutation.target_key}" not found`),
        );
      }
      const updated: MemoryItem = {
        ...existing,
        valid_to: mutation.valid_to,
        updated_at: mutation.updated_at ?? existing.updated_at,
      };
      const seeded = await seedItemIntoStorage(sandbox.storage, updated);
      if (!seeded.ok) {
        return seeded;
      }
      sandbox.itemsByKey.set(mutation.target_key, updated);
      return ok(undefined);
    }
    case 'supersede_item': {
      const existing = sandbox.itemsByKey.get(mutation.target_key);
      if (existing === undefined) {
        return err(
          new DaemonError('NOT_FOUND', `Mutation target_key "${mutation.target_key}" not found`),
        );
      }
      const superseded: MemoryItem = {
        ...existing,
        lifecycle: 'superseded',
        valid_to: mutation.updated_at,
        version: existing.version + 1,
        updated_at: mutation.updated_at,
      };
      const savedOld = await seedItemIntoStorage(sandbox.storage, superseded);
      if (!savedOld.ok) {
        return savedOld;
      }
      sandbox.itemsByKey.set(mutation.target_key, superseded);

      const tsMs = Date.parse(mutation.replacement_item.updated_at);
      const newId = makeDeterministicUlid(
        Number.isNaN(tsMs) ? Date.parse(sandbox.getNowIso()) : tsMs,
        sandbox.nextUlidSequence(),
      );
      sandbox.keyToId.set(mutation.replacement_item.key, newId);
      sandbox.idToKey.set(newId, mutation.replacement_item.key);
      const replacement = materializeCorpusItem(
        {
          ...mutation.replacement_item,
          replaces_key: mutation.replacement_item.replaces_key ?? mutation.target_key,
        },
        newId,
        sandbox.repoIdsByKey,
        sandbox.keyToId,
      );
      const savedNew = await seedItemIntoStorage(sandbox.storage, replacement);
      if (!savedNew.ok) {
        return savedNew;
      }
      sandbox.itemsByKey.set(mutation.replacement_item.key, replacement);
      return ok(undefined);
    }
    case 'add_stress_items': {
      const repoId = sandbox.repoIdsByKey.get(mutation.repo_key);
      if (repoId === undefined) {
        return err(new DaemonError('NOT_FOUND', `Unknown repo_key "${mutation.repo_key}"`));
      }
      const types: readonly EpistemicType[] = [
        'constraint',
        'gotcha',
        'decision',
        'proposal',
        'observation',
      ];
      const baseMs = Date.parse(mutation.updated_at);
      for (let i = 0; i < mutation.count; i++) {
        const key = `STRESS_ITEM_${i + 1}`;
        const epistemicType = types[i % types.length] ?? 'observation';
        const tsIso = new Date(
          (Number.isNaN(baseMs) ? Date.now() : baseMs) + i * 1000,
        ).toISOString();
        const id = makeDeterministicUlid(Date.parse(tsIso), sandbox.nextUlidSequence());
        const title = `Stress ${epistemicType} #${i + 1} — diretriz arquitetural detalhada de resiliência`;
        const summary = `Resumo operacional compacto #${i + 1} cobrindo limites de latência, retry exponencial e proteção de fila no serviço de checkout.`;
        const bodyMd = `Corpo completo do item de stress #${i + 1} para validar teto rígido de 1500 tokens no ContextCompiler.`;
        const item: MemoryItem = {
          id,
          tenant_id: mutation.tenant_id,
          project_id: repoId,
          scope: 'project',
          epistemic_type: epistemicType,
          lifecycle: 'active',
          origin: 'human',
          title,
          summary,
          body_md: bodyMd,
          valid_from: tsIso,
          valid_to: null,
          replaces_id: null,
          related_paths: [`packages/checkout/src/stress-${i + 1}.ts`],
          commit_sha: 'a1b2c3d',
          provenance: { author_id: 'usr_stress', source_ref: 'eval:stress' },
          version: 1,
          content_hash: computeMemoryContentHash({ title, summary, body_md: bodyMd }),
          updated_at: tsIso,
        };
        const saved = await seedItemIntoStorage(sandbox.storage, item);
        if (!saved.ok) {
          return saved;
        }
        sandbox.keyToId.set(key, id);
        sandbox.idToKey.set(id, key);
        sandbox.itemsByKey.set(key, item);
      }

      if (mutation.large_handoff) {
        const largeInput = {
          repo_id: repoId,
          agent_from: 'claude-code' as const,
          branch: 'feat/stress-checkout-refactor-with-very-long-branch-name',
          head_sha: 'f0e1d2c3b4a5968778695a4b3c2d1e0f12345678',
          diff_stat: Array.from(
            { length: 20 },
            (_, idx) => `packages/checkout/src/module-${idx + 1}.ts | 120 ++++++++++------`,
          ).join('\n'),
          modified_files: Array.from(
            { length: 20 },
            (_, idx) => `packages/checkout/src/module-${idx + 1}.ts`,
          ),
          failing_checks: Array.from(
            { length: 8 },
            (_, idx) => `pnpm --filter @acme/checkout test:integration:suite-${idx + 1}`,
          ),
          summary:
            'Sessão longa de refatoração do pipeline de checkout distribuído com múltiplos arquivos alterados, testes de contrato pendentes e validação de orçamento de contexto sob carga extrema. '.repeat(
              6,
            ),
          next_steps: Array.from(
            { length: 10 },
            (_, idx) =>
              `Passo pendente #${idx + 1}: finalizar migração do handler de pagamento assíncrono e validar métricas p95`,
          ),
          open_questions: Array.from(
            { length: 6 },
            (_, idx) =>
              `Questão aberta #${idx + 1}: confirmar janela de retenção do ledger de eventos de reembolso?`,
          ),
          blockers: Array.from(
            { length: 6 },
            (_, idx) => `Bloqueio #${idx + 1}: aguardando aprovação de schema de auditoria`,
          ),
        };
        const largePacket: HandoffPacket = {
          id: makeDeterministicUlid(
            Date.parse(mutation.updated_at) + 200_000,
            sandbox.nextUlidSequence(),
          ),
          ...largeInput,
          checksum: computeHandoffChecksum(largeInput),
          created_at: mutation.updated_at,
        };
        const savedPacket = sandbox.storage.saveHandoffPacket(largePacket);
        if (!savedPacket.ok) {
          return err(
            new DaemonError('STORAGE_ERROR', savedPacket.error.message, {
              cause: savedPacket.error,
            }),
          );
        }
      }

      return ok(undefined);
    }
  }
}

async function runSearchCase(
  sandbox: EvalSandbox,
  evalCase: EvalSearchCase,
): Promise<EvalCaseResult> {
  const started = performance.now();
  const failures: string[] = [];

  const session = sandbox.sessionsByKey.get(evalCase.session_key);
  if (session === undefined) {
    return {
      id: evalCase.id,
      title: evalCase.title,
      category: evalCase.category,
      kind: evalCase.kind,
      critical: evalCase.critical,
      passed: false,
      duration_ms: roundMs(performance.now() - started),
      failures: [`Session "${evalCase.session_key}" not found in sandbox`],
      observed: {},
    };
  }

  const repoPath =
    evalCase.repo_key !== undefined ? sandbox.repoPathsByKey.get(evalCase.repo_key) : undefined;
  const dispatchResult = await sandbox.router.dispatch(session, 'memory_search', {
    query: evalCase.query,
    ...(repoPath !== undefined ? { repo_path: repoPath } : {}),
    ...(evalCase.scope !== undefined ? { scope: evalCase.scope } : {}),
    ...(evalCase.epistemic_types !== undefined
      ? { epistemic_types: evalCase.epistemic_types }
      : {}),
    ...(evalCase.limit !== undefined ? { limit: evalCase.limit } : {}),
  });

  if (!dispatchResult.ok) {
    return {
      id: evalCase.id,
      title: evalCase.title,
      category: evalCase.category,
      kind: evalCase.kind,
      critical: evalCase.critical,
      passed: false,
      duration_ms: roundMs(performance.now() - started),
      failures: [
        `memory_search failed: [${dispatchResult.error.code}] ${dispatchResult.error.message}`,
      ],
      observed: { error_code: dispatchResult.error.code },
    };
  }

  const output = dispatchResult.value as MemorySearchOutput;
  const returnedKeys = output.cards.map((card) => sandbox.idToKey.get(card.id) ?? card.id);
  const returnedKeySet = new Set(returnedKeys);
  const cardByKey = new Map(
    output.cards.map((card) => [sandbox.idToKey.get(card.id) ?? card.id, card]),
  );

  // Invariant check: memory_search MUST NEVER return non-active cards
  for (const card of output.cards) {
    if (card.lifecycle !== 'active') {
      failures.push(
        `Returned non-active card "${sandbox.idToKey.get(card.id) ?? card.id}" with lifecycle="${card.lifecycle}"`,
      );
    }
  }

  const exp = evalCase.expect;

  if (exp.expect_empty === true && output.cards.length > 0) {
    failures.push(`Expected 0 results, got ${output.cards.length} (${returnedKeys.join(', ')})`);
  }
  if (exp.min_results !== undefined && output.cards.length < exp.min_results) {
    failures.push(`Expected at least ${exp.min_results} result(s), got ${output.cards.length}`);
  }
  if (exp.max_results !== undefined && output.cards.length > exp.max_results) {
    failures.push(
      `Expected at most ${exp.max_results} result(s), got ${output.cards.length} (${returnedKeys.join(', ')})`,
    );
  }

  for (const requiredKey of exp.required_keys) {
    if (!returnedKeySet.has(requiredKey)) {
      failures.push(
        `Missing required key "${requiredKey}" (returned: [${returnedKeys.join(', ')}])`,
      );
    }
  }

  if (exp.expected_top_key !== undefined && returnedKeys[0] !== exp.expected_top_key) {
    failures.push(
      `Expected top-1 key "${exp.expected_top_key}", got "${returnedKeys[0] ?? '<empty>'}"`,
    );
  }

  for (const forbiddenKey of exp.forbidden_keys) {
    if (returnedKeySet.has(forbiddenKey)) {
      failures.push(`Forbidden key "${forbiddenKey}" leaked into search results`);
    }
  }

  for (const [key, expectedType] of Object.entries(exp.expected_epistemic_types)) {
    const card = cardByKey.get(key);
    if (card === undefined) {
      failures.push(`Cannot verify epistemic_type for "${key}" because it was not returned`);
    } else if (card.epistemic_type !== expectedType) {
      failures.push(
        `Expected "${key}" to have epistemic_type="${expectedType}", got "${card.epistemic_type}"`,
      );
    }
  }

  for (const forbiddenType of exp.forbidden_epistemic_types) {
    const offending = output.cards.filter((card) => card.epistemic_type === forbiddenType);
    if (offending.length > 0) {
      const names = offending.map((c) => sandbox.idToKey.get(c.id) ?? c.id).join(', ');
      failures.push(`Forbidden epistemic_type "${forbiddenType}" returned in cards: [${names}]`);
    }
  }

  for (const [key, expectedScope] of Object.entries(exp.expected_scopes)) {
    const card = cardByKey.get(key);
    if (card === undefined) {
      failures.push(`Cannot verify scope for "${key}" because it was not returned`);
    } else if (card.scope !== expectedScope) {
      failures.push(`Expected "${key}" to have scope="${expectedScope}", got "${card.scope}"`);
    }
  }

  return {
    id: evalCase.id,
    title: evalCase.title,
    category: evalCase.category,
    kind: evalCase.kind,
    critical: evalCase.critical,
    passed: failures.length === 0,
    duration_ms: roundMs(performance.now() - started),
    failures,
    observed: {
      result_count: output.cards.length,
      returned_keys: returnedKeys,
      epistemic_types: output.cards.map((c) => c.epistemic_type),
    },
  };
}

async function runBootstrapCase(
  dataset: GoldenEvalDataset,
  evalCase: EvalBootstrapCase,
): Promise<EvalCaseResult> {
  const started = performance.now();
  const sandboxResult = await createEvalSandbox(dataset);
  if (!sandboxResult.ok) {
    return {
      id: evalCase.id,
      title: evalCase.title,
      category: evalCase.category,
      kind: evalCase.kind,
      critical: evalCase.critical,
      passed: false,
      duration_ms: roundMs(performance.now() - started),
      failures: [`Failed to create isolated sandbox: ${sandboxResult.error.message}`],
      observed: {},
    };
  }

  const sandbox = sandboxResult.value;
  const failures: string[] = [];

  try {
    const stepOutputs: ContextBootstrapOutput[] = [];

    for (const [stepIndex, step] of evalCase.steps.entries()) {
      for (const mutation of step.mutations_before) {
        const mutated = await applyBootstrapMutation(sandbox, mutation);
        if (!mutated.ok) {
          failures.push(`Step ${stepIndex} mutation failed: ${mutated.error.message}`);
          return {
            id: evalCase.id,
            title: evalCase.title,
            category: evalCase.category,
            kind: evalCase.kind,
            critical: evalCase.critical,
            passed: false,
            duration_ms: roundMs(performance.now() - started),
            failures,
            observed: {},
          };
        }
      }

      const session = sandbox.sessionsByKey.get(step.session_key);
      const repoPath = sandbox.repoPathsByKey.get(step.repo_key);
      if (session === undefined || repoPath === undefined) {
        failures.push(
          `Step ${stepIndex} references invalid session "${step.session_key}" or repo "${step.repo_key}"`,
        );
        break;
      }

      let sinceReceiptId: string | undefined;
      if (step.since_receipt_ref === 'previous') {
        sinceReceiptId = stepOutputs[stepOutputs.length - 1]?.receipt_id;
      } else if (step.since_receipt_ref === 'step_0') {
        sinceReceiptId = stepOutputs[0]?.receipt_id;
      } else if (step.since_receipt_ref === 'nonexistent') {
        sinceReceiptId = generateUlid();
      } else if (step.since_receipt_ref === 'other_repo') {
        const otherRepoPath =
          step.other_repo_key !== undefined
            ? sandbox.repoPathsByKey.get(step.other_repo_key)
            : undefined;
        if (otherRepoPath === undefined) {
          failures.push(`Step ${stepIndex} missing valid other_repo_key`);
          break;
        }
        const otherRes = await sandbox.router.dispatch(session, 'context_bootstrap', {
          agent: step.agent,
          repo_path: otherRepoPath,
        });
        if (!otherRes.ok) {
          failures.push(
            `Step ${stepIndex} failed to create other_repo receipt: ${otherRes.error.message}`,
          );
          break;
        }
        sinceReceiptId = (otherRes.value as ContextBootstrapOutput).receipt_id;
      }

      const bootRes = await sandbox.router.dispatch(session, 'context_bootstrap', {
        agent: step.agent,
        repo_path: repoPath,
        ...(sinceReceiptId !== undefined ? { since_receipt_id: sinceReceiptId } : {}),
      });
      if (!bootRes.ok) {
        failures.push(
          `Step ${stepIndex} context_bootstrap failed: [${bootRes.error.code}] ${bootRes.error.message}`,
        );
        break;
      }
      stepOutputs.push(bootRes.value as ContextBootstrapOutput);
    }

    const finalOutput = stepOutputs[stepOutputs.length - 1];
    const firstOutput = stepOutputs[0];
    if (finalOutput === undefined) {
      return {
        id: evalCase.id,
        title: evalCase.title,
        category: evalCase.category,
        kind: evalCase.kind,
        critical: evalCase.critical,
        passed: false,
        duration_ms: roundMs(performance.now() - started),
        failures: failures.length > 0 ? failures : ['No bootstrap output produced'],
        observed: {},
      };
    }

    const exp = evalCase.expect;
    const deltaKeys = finalOutput.delta_items.map(
      (card) => sandbox.idToKey.get(card.id) ?? card.id,
    );
    const deltaKeySet = new Set(deltaKeys);

    if (finalOutput.token_estimate > exp.max_tokens) {
      failures.push(
        `token_estimate ${finalOutput.token_estimate} exceeded max_tokens ${exp.max_tokens}`,
      );
    }

    if (
      exp.max_tokens_ratio_vs_first !== undefined &&
      firstOutput !== undefined &&
      firstOutput.token_estimate > 0
    ) {
      const ratio = finalOutput.token_estimate / firstOutput.token_estimate;
      if (ratio > exp.max_tokens_ratio_vs_first) {
        failures.push(
          `Delta token ratio ${ratio.toFixed(3)} (${finalOutput.token_estimate}/${firstOutput.token_estimate}) exceeded max ${exp.max_tokens_ratio_vs_first}`,
        );
      }
    }

    if (exp.expect_delta_empty === true && finalOutput.delta_items.length > 0) {
      failures.push(
        `Expected empty delta_items, got ${finalOutput.delta_items.length} (${deltaKeys.join(', ')})`,
      );
    }
    if (exp.min_delta_count !== undefined && finalOutput.delta_items.length < exp.min_delta_count) {
      failures.push(
        `Expected at least ${exp.min_delta_count} delta_items, got ${finalOutput.delta_items.length}`,
      );
    }
    if (exp.max_delta_count !== undefined && finalOutput.delta_items.length > exp.max_delta_count) {
      failures.push(
        `Expected at most ${exp.max_delta_count} delta_items, got ${finalOutput.delta_items.length}`,
      );
    }

    for (const requiredKey of exp.required_delta_keys) {
      if (!deltaKeySet.has(requiredKey)) {
        failures.push(
          `Missing required delta key "${requiredKey}" (got: [${deltaKeys.join(', ')}])`,
        );
      }
    }

    for (const forbiddenKey of exp.forbidden_delta_keys) {
      if (deltaKeySet.has(forbiddenKey)) {
        failures.push(`Forbidden key "${forbiddenKey}" leaked into delta_items`);
      }
    }

    if (exp.expect_handoff_present === true && finalOutput.handoff === undefined) {
      failures.push('Expected handoff to be present in bootstrap output, got undefined');
    }
    if (exp.expect_handoff_present === false && finalOutput.handoff !== undefined) {
      failures.push('Expected handoff to be omitted in unchanged delta, but it was included');
    }

    if (exp.strict_epistemic_order) {
      for (let i = 1; i < finalOutput.delta_items.length; i++) {
        const prev = finalOutput.delta_items[i - 1]!;
        const curr = finalOutput.delta_items[i]!;
        const prevTier = getEpistemicPriorityTier(prev.epistemic_type);
        const currTier = getEpistemicPriorityTier(curr.epistemic_type);
        if (prevTier > currTier) {
          failures.push(
            `Epistemic order violated at index ${i}: "${prev.epistemic_type}" (tier ${prevTier}) came before "${curr.epistemic_type}" (tier ${currTier})`,
          );
          break;
        }
      }
    }

    for (const prefix of exp.required_alert_prefixes) {
      const found = finalOutput.contested_alerts.some((line) => line.startsWith(prefix));
      if (!found) {
        failures.push(
          `Expected alert starting with "${prefix}", got: ${JSON.stringify(finalOutput.contested_alerts)}`,
        );
      }
    }

    for (const alertKey of exp.required_alert_keys) {
      const targetId = sandbox.keyToId.get(alertKey);
      if (targetId === undefined) {
        failures.push(`Unknown required_alert_key "${alertKey}"`);
        continue;
      }
      const found = finalOutput.contested_alerts.some((line) => line.includes(targetId));
      if (!found) {
        failures.push(
          `Expected alert referencing "${alertKey}" (${targetId}), got: ${JSON.stringify(finalOutput.contested_alerts)}`,
        );
      }
    }

    for (const forbiddenAlertKey of exp.forbidden_alert_keys) {
      const targetId = sandbox.keyToId.get(forbiddenAlertKey);
      if (
        targetId !== undefined &&
        finalOutput.contested_alerts.some((line) => line.includes(targetId))
      ) {
        failures.push(
          `Forbidden alert key "${forbiddenAlertKey}" (${targetId}) appeared in alerts`,
        );
      }
    }

    if (exp.expect_receipt_recorded) {
      const storedReceipt = sandbox.storage.getMemoryReceiptById(finalOutput.receipt_id);
      if (!storedReceipt.ok || storedReceipt.value === null) {
        failures.push(`MemoryReceipt "${finalOutput.receipt_id}" was not persisted in SQLite`);
      }
    }

    return {
      id: evalCase.id,
      title: evalCase.title,
      category: evalCase.category,
      kind: evalCase.kind,
      critical: evalCase.critical,
      passed: failures.length === 0,
      duration_ms: roundMs(performance.now() - started),
      failures,
      observed: {
        token_estimate: finalOutput.token_estimate,
        first_step_tokens: firstOutput?.token_estimate ?? null,
        delta_count: finalOutput.delta_items.length,
        delta_keys: deltaKeys,
        handoff_present: finalOutput.handoff !== undefined,
        alert_count: finalOutput.contested_alerts.length,
        alerts: finalOutput.contested_alerts,
      },
    };
  } finally {
    await sandbox.close();
  }
}

export async function loadGoldenEvalDataset(
  datasetPath: string,
): Promise<Result<GoldenEvalDataset, DaemonError>> {
  const resolved = path.resolve(datasetPath);
  let rawText: string;
  try {
    rawText = await fs.readFile(resolved, 'utf8');
  } catch (cause) {
    return err(
      new DaemonError('NOT_FOUND', `Failed to read eval dataset "${resolved}"`, { cause }),
    );
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText) as unknown;
  } catch (cause) {
    return err(
      new DaemonError('INVALID_REQUEST', `Eval dataset "${resolved}" is not valid JSON`, { cause }),
    );
  }

  const parsed = GoldenEvalDatasetSchema.safeParse(rawJson);
  if (!parsed.success) {
    return err(
      new DaemonError('INVALID_REQUEST', `Eval dataset "${resolved}" failed schema validation`, {
        details: { issues: parsed.error.issues },
      }),
    );
  }

  return ok(parsed.data);
}

export interface RunGoldenEvalOptions {
  readonly dataset: GoldenEvalDataset;
  readonly datasetPath?: string | null;
  readonly minAccuracy?: number;
}

export async function runGoldenEval(
  options: RunGoldenEvalOptions,
): Promise<Result<EvalReport, DaemonError>> {
  const minAccuracy = options.minAccuracy ?? DEFAULT_MIN_ACCURACY;
  if (!Number.isFinite(minAccuracy) || minAccuracy < 0 || minAccuracy > 1) {
    return err(
      new DaemonError(
        'INVALID_REQUEST',
        `minAccuracy must be a number in [0, 1], got ${minAccuracy}`,
      ),
    );
  }

  const dataset = options.dataset;
  const sharedSearchSandboxResult = await createEvalSandbox(dataset);
  if (!sharedSearchSandboxResult.ok) {
    return sharedSearchSandboxResult;
  }
  const sharedSearchSandbox = sharedSearchSandboxResult.value;

  const results: EvalCaseResult[] = [];
  try {
    for (const evalCase of dataset.cases) {
      if (evalCase.kind === 'memory_search') {
        results.push(await runSearchCase(sharedSearchSandbox, evalCase));
      } else {
        results.push(await runBootstrapCase(dataset, evalCase));
      }
    }
  } finally {
    await sharedSearchSandbox.close();
  }

  const total = results.length;
  const passed = results.filter((r) => r.passed).length;
  const failed = total - passed;
  const accuracy = total > 0 ? passed / total : 0;

  const criticalCases = results.filter((r) => r.critical);
  const criticalTotal = criticalCases.length;
  const criticalFailed = criticalCases.filter((r) => !r.passed).length;

  const gateFailureReasons: string[] = [];
  if (accuracy < minAccuracy) {
    gateFailureReasons.push(
      `Global accuracy ${(accuracy * 100).toFixed(1)}% (${passed}/${total}) is below Kill Gate threshold ${(minAccuracy * 100).toFixed(1)}%`,
    );
  }
  if (criticalFailed > 0) {
    const criticalIds = criticalCases
      .filter((r) => !r.passed)
      .map((r) => r.id)
      .join(', ');
    gateFailureReasons.push(`${criticalFailed} critical invariant case(s) failed: ${criticalIds}`);
  }

  const categories: EvalCategorySummary[] = EVAL_CATEGORIES.map((category) => {
    const catResults = results.filter((r) => r.category === category);
    const catPassed = catResults.filter((r) => r.passed).length;
    const catTotal = catResults.length;
    return {
      category,
      total: catTotal,
      passed: catPassed,
      failed: catTotal - catPassed,
      accuracy: catTotal > 0 ? catPassed / catTotal : 1,
    };
  });

  const latency = computeLatencyStats(results.map((r) => r.duration_ms));

  return ok({
    dataset_name: dataset.name,
    dataset_path: options.datasetPath ?? null,
    as_of: dataset.as_of,
    min_accuracy: minAccuracy,
    total,
    passed,
    failed,
    accuracy,
    critical_total: criticalTotal,
    critical_failed: criticalFailed,
    gate_passed: gateFailureReasons.length === 0,
    gate_failure_reasons: gateFailureReasons,
    categories,
    latency,
    results,
  });
}

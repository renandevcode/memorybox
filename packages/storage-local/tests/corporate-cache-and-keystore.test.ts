import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { computeMemoryContentHash, generateUlid, type MemoryItem } from '@memorybox/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CorporateCache,
  DEK_BYTE_LENGTH,
  FileDekKeyStore,
  InMemoryDekKeyStore,
  LinuxSecretToolDekKeyStore,
  LocalStorage,
  MacOsKeychainDekKeyStore,
  WindowsDpapiDekKeyStore,
  createDefaultDekKeyStore,
  decryptCorporateBlob,
  encryptCorporateBlob,
  generateDek,
  purgeTenantCache,
  type ExecFileRequest,
  type ExecFileRunner,
} from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeItem(overrides: Partial<MemoryItem> = {}): MemoryItem {
  const title = overrides.title ?? 'Corporate ADR';
  const summary = overrides.summary ?? 'Use strict RLS isolation';
  const body_md = overrides.body_md ?? '# Corporate ADR\n\nAlways enforce tenant RLS.';
  const now = overrides.updated_at ?? '2026-12-18T10:00:00.000Z';
  const scope = overrides.scope ?? 'project';
  return {
    id: overrides.id ?? generateUlid(),
    tenant_id: scope === 'personal' ? null : (overrides.tenant_id ?? 'ten_acme'),
    project_id: scope === 'org' ? null : (overrides.project_id ?? 'repo_core'),
    scope,
    epistemic_type: overrides.epistemic_type ?? 'decision',
    lifecycle: overrides.lifecycle ?? 'active',
    origin: overrides.origin ?? 'human',
    title,
    summary,
    body_md,
    valid_from: overrides.valid_from ?? now,
    valid_to: overrides.valid_to ?? null,
    replaces_id: overrides.replaces_id ?? null,
    related_paths: overrides.related_paths ?? ['packages/sync-hub/src/server.ts'],
    commit_sha: overrides.commit_sha ?? null,
    provenance: overrides.provenance ?? {
      author_id: 'usr_alice',
      source_ref: 'sync:test',
    },
    version: overrides.version ?? 1,
    content_hash: computeMemoryContentHash({ title, summary, body_md }),
    updated_at: now,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('DekKeyStore implementations', () => {
  it('supports CRUD, defensive copies, and buffer zeroing in InMemoryDekKeyStore', async () => {
    const store = new InMemoryDekKeyStore();
    const dek = generateDek();
    const originalHex = dek.toString('hex');

    expect((await store.getDek('ten_acme')).ok).toBe(true);
    expect(await store.getDek('ten_acme')).toEqual({ ok: true, value: null });

    const setRes = await store.setDek('ten_acme', dek);
    expect(setRes.ok).toBe(true);

    // Mutating caller buffer must not corrupt stored key.
    dek.fill(0xff);
    const readRes = await store.getDek('ten_acme');
    expect(readRes.ok).toBe(true);
    if (readRes.ok && readRes.value !== null) {
      expect(readRes.value.toString('hex')).toBe(originalHex);
    }

    const delRes = await store.deleteDek('ten_acme');
    expect(delRes).toEqual({ ok: true, value: true });
    expect(store.hasDek('ten_acme')).toBe(false);
    expect(await store.deleteDek('ten_acme')).toEqual({ ok: true, value: false });
  });

  it('rejects invalid tenant IDs (path traversal) and wrong DEK lengths', async () => {
    const store = new InMemoryDekKeyStore();
    const badTenant = await store.setDek('../escape', generateDek());
    expect(badTenant.ok).toBe(false);
    if (!badTenant.ok) {
      expect(badTenant.error.code).toBe('INVALID_TENANT_ID');
    }

    const shortDek = await store.setDek('ten_acme', Buffer.alloc(16, 1));
    expect(shortDek.ok).toBe(false);
    if (!shortDek.ok) {
      expect(shortDek.error.code).toBe('INVALID_DEK');
    }
  });

  it('invokes macOS security via execFile with stdin (no key in argv) and handles exit 44', async () => {
    const calls: ExecFileRequest[] = [];
    const memory = new Map<string, string>();
    const runner: ExecFileRunner = async (req) => {
      calls.push(req);
      if (req.args[0] === '-i' && req.stdin !== undefined) {
        const match = req.stdin.match(/-a (\S+) -w ([0-9a-f]{64})/);
        if (match !== null) {
          memory.set(match[1]!, match[2]!);
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (req.args[0] === 'find-generic-password') {
        const account = req.args[req.args.indexOf('-a') + 1]!;
        const val = memory.get(account);
        if (val === undefined) {
          return { exitCode: 44, stdout: '', stderr: 'The specified item could not be found' };
        }
        return { exitCode: 0, stdout: `${val}\n`, stderr: '' };
      }
      if (req.args[0] === 'delete-generic-password') {
        const account = req.args[req.args.indexOf('-a') + 1]!;
        if (!memory.delete(account)) {
          return { exitCode: 44, stdout: '', stderr: 'The specified item could not be found' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected' };
    };

    const store = new MacOsKeychainDekKeyStore({ runner });
    const dek = generateDek();
    expect(await store.getDek('ten_mac')).toEqual({ ok: true, value: null });
    expect((await store.setDek('ten_mac', dek)).ok).toBe(true);

    // Ensure raw DEK hex was passed via stdin, NEVER in argv
    const setCall = calls.find((c) => c.args[0] === '-i');
    expect(setCall?.args.join(' ')).not.toContain(dek.toString('hex'));
    expect(setCall?.stdin).toContain(dek.toString('hex'));

    const loaded = await store.getDek('ten_mac');
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value?.equals(dek)).toBe(true);
    }
    expect(await store.deleteDek('ten_mac')).toEqual({ ok: true, value: true });
    expect(await store.deleteDek('ten_mac')).toEqual({ ok: true, value: false });
  });

  it('fails closed with KEYSTORE_UNAVAILABLE on Linux headless without Secret Service / secret-tool', async () => {
    const enoentRunner: ExecFileRunner = async () => ({
      exitCode: 1,
      stdout: '',
      stderr: 'Cannot autolaunch D-Bus without X11 $DISPLAY',
    });

    const linuxStore = new LinuxSecretToolDekKeyStore({ runner: enoentRunner });
    const res = await linuxStore.setDek('ten_headless', generateDek());
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('KEYSTORE_UNAVAILABLE');
      expect(res.error.message).toContain('MEMORYBOX_ALLOW_FILE_KEYSTORE=1');
    }

    // Factory must fail closed (LinuxSecretToolDekKeyStore) unless explicitly opted in
    const defaultLinux = createDefaultDekKeyStore({
      platform: 'linux',
      env: {},
      runner: enoentRunner,
    });
    expect(defaultLinux.backendName).toBe('linux-secret-tool');

    const optInDir = await makeTempDir('mb-optin-keys-');
    const optInLinux = createDefaultDekKeyStore({
      platform: 'linux',
      env: { MEMORYBOX_ALLOW_FILE_KEYSTORE: '1' },
      keysDir: optInDir,
    });
    expect(optInLinux.backendName).toBe('file-0600-opt-in');
  });

  it('invokes Linux secret-tool cleanly via stdin and Windows DPAPI via PowerShell stdin', async () => {
    const linuxMem = new Map<string, string>();
    const linuxRunner: ExecFileRunner = async (req) => {
      const tenant = req.args[req.args.indexOf('tenant_id') + 1]!;
      if (req.args[0] === 'store' && req.stdin !== undefined) {
        linuxMem.set(tenant, req.stdin.trim());
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (req.args[0] === 'lookup') {
        const val = linuxMem.get(tenant);
        return val === undefined
          ? { exitCode: 1, stdout: '', stderr: '' }
          : { exitCode: 0, stdout: `${val}\n`, stderr: '' };
      }
      if (req.args[0] === 'clear') {
        linuxMem.delete(tenant);
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected' };
    };

    const linuxStore = new LinuxSecretToolDekKeyStore({ runner: linuxRunner });
    const dek1 = generateDek();
    expect((await linuxStore.setDek('ten_linux', dek1)).ok).toBe(true);
    const got1 = await linuxStore.getDek('ten_linux');
    expect(got1.ok && got1.value?.equals(dek1)).toBe(true);
    expect(await linuxStore.deleteDek('ten_linux')).toEqual({ ok: true, value: true });

    // Windows DPAPI with mocked powershell runner
    const dpapiDir = await makeTempDir('mb-dpapi-keys-');
    const winRunner: ExecFileRunner = async (req) => {
      const lines = (req.stdin ?? '').trim().split('\n');
      const entropy = lines[0]!;
      const value = lines[1]!;
      if (req.args.join(' ').includes('::Protect')) {
        const encoded = Buffer.from(`DPAPI|${entropy}|${value}`, 'utf8').toString('base64');
        return { exitCode: 0, stdout: encoded, stderr: '' };
      }
      const decoded = Buffer.from(value, 'base64').toString('utf8');
      const [, storedEntropy, hex] = decoded.split('|');
      if (storedEntropy !== entropy) {
        return { exitCode: 1, stdout: '', stderr: 'Invalid entropy' };
      }
      return { exitCode: 0, stdout: hex!, stderr: '' };
    };

    const winStore = new WindowsDpapiDekKeyStore({ keysDir: dpapiDir, runner: winRunner });
    const dek2 = generateDek();
    expect((await winStore.setDek('ten_win', dek2)).ok).toBe(true);
    const got2 = await winStore.getDek('ten_win');
    expect(got2.ok && got2.value?.equals(dek2)).toBe(true);
    expect(await winStore.deleteDek('ten_win')).toEqual({ ok: true, value: true });
    expect(await winStore.getDek('ten_win')).toEqual({ ok: true, value: null });
  });

  it('enforces 0600 permissions in opt-in FileDekKeyStore and rejects 0644 files', async () => {
    const keysDir = await makeTempDir('mb-file-keystore-');
    const store = new FileDekKeyStore(keysDir);
    const dek = generateDek();

    expect((await store.setDek('ten_file', dek)).ok).toBe(true);
    const keyFile = path.join(keysDir, 'ten_file.key');
    if (process.platform !== 'win32') {
      const stat = await fs.stat(keyFile);
      expect(stat.mode & 0o777).toBe(0o600);

      // Tampering permissions to 0644 must fail closed.
      await fs.chmod(keyFile, 0o644);
      const rejected = await store.getDek('ten_file');
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) {
        expect(rejected.error.code).toBe('KEYSTORE_ERROR');
      }
      await fs.chmod(keyFile, 0o600);
    }

    const loaded = await store.getDek('ten_file');
    expect(loaded.ok && loaded.value?.equals(dek)).toBe(true);
    expect(await store.deleteDek('ten_file')).toEqual({ ok: true, value: true });
    expect(await store.getDek('ten_file')).toEqual({ ok: true, value: null });
  });
});

describe('AES-256-GCM CorporateCache + AAD + purgeTenantCache', () => {
  it('roundtrips AES-256-GCM blobs, uses random 12-byte IVs, detects tampering, and enforces AAD binding', () => {
    const dek = generateDek();
    expect(dek.length).toBe(DEK_BYTE_LENGTH);
    const plaintext = Buffer.from(JSON.stringify({ secret: 'corporate-decision-42' }), 'utf8');
    const aad = {
      tenantId: 'ten_a',
      entityId: '01JFA9X2K8M4P9Q3R7S5T1V2W3',
      kind: 'item' as const,
    };

    const enc1 = encryptCorporateBlob(plaintext, dek, aad);
    const enc2 = encryptCorporateBlob(plaintext, dek, aad);
    expect(enc1.ok && enc2.ok).toBe(true);
    if (!enc1.ok || !enc2.ok) return;

    // Distinct random 12-byte IV per write
    expect(enc1.value.iv).not.toBe(enc2.value.iv);
    expect(Buffer.from(enc1.value.iv, 'base64').length).toBe(12);
    expect(Buffer.from(enc1.value.tag, 'base64').length).toBe(16);

    // Valid roundtrip
    const dec = decryptCorporateBlob(enc1.value, dek, aad);
    expect(dec.ok).toBe(true);
    if (dec.ok) {
      expect(dec.value.equals(plaintext)).toBe(true);
    }

    // Tampered ciphertext -> rejected
    const ctBuf = Buffer.from(enc1.value.ct, 'base64');
    ctBuf[0] = ctBuf[0]! ^ 0x01;
    const tamperedCt = decryptCorporateBlob(
      { ...enc1.value, ct: ctBuf.toString('base64') },
      dek,
      aad,
    );
    expect(tamperedCt.ok).toBe(false);
    if (!tamperedCt.ok) expect(tamperedCt.error.code).toBe('DECRYPTION_FAILED');

    // Tampered auth tag -> rejected
    const tagBuf = Buffer.from(enc1.value.tag, 'base64');
    tagBuf[0] = tagBuf[0]! ^ 0x80;
    const tamperedTag = decryptCorporateBlob(
      { ...enc1.value, tag: tagBuf.toString('base64') },
      dek,
      aad,
    );
    expect(tamperedTag.ok).toBe(false);
    if (!tamperedTag.ok) expect(tamperedTag.error.code).toBe('DECRYPTION_FAILED');

    // Tampered IV -> rejected
    const ivBuf = Buffer.from(enc1.value.iv, 'base64');
    ivBuf[0] = ivBuf[0]! ^ 0x04;
    const tamperedIv = decryptCorporateBlob(
      { ...enc1.value, iv: ivBuf.toString('base64') },
      dek,
      aad,
    );
    expect(tamperedIv.ok).toBe(false);
    if (!tamperedIv.ok) expect(tamperedIv.error.code).toBe('DECRYPTION_FAILED');

    // AAD mismatch: different tenant_id -> rejected even with same DEK!
    const wrongTenant = decryptCorporateBlob(enc1.value, dek, { ...aad, tenantId: 'ten_b' });
    expect(wrongTenant.ok).toBe(false);
    if (!wrongTenant.ok) expect(wrongTenant.error.code).toBe('DECRYPTION_FAILED');

    // AAD mismatch: different entity_id -> rejected even with same DEK & tenant!
    const wrongEntity = decryptCorporateBlob(enc1.value, dek, {
      ...aad,
      entityId: '01JFA9X2K8M4P9Q3R7S5T1V2W4',
    });
    expect(wrongEntity.ok).toBe(false);
    if (!wrongEntity.ok) expect(wrongEntity.error.code).toBe('DECRYPTION_FAILED');
  });

  it('writes encrypted items with 0700/0600 perms and fails with DEK_MISSING if DEK is removed', async () => {
    const cacheDir = await makeTempDir('mb-corp-cache-');
    const keyStore = new InMemoryDekKeyStore();
    const cache = new CorporateCache({ cacheRootDir: cacheDir, keyStore });

    const item = makeItem({ tenant_id: 'ten_acme', title: 'Secret Architecture Note' });
    const written = await cache.writeItem('ten_acme', item);
    expect(written.ok).toBe(true);
    if (!written.ok) return;

    // On-disk content must NOT contain plaintext title/body
    const rawDisk = await fs.readFile(written.value, 'utf8');
    expect(rawDisk).not.toContain('Secret Architecture Note');
    expect(rawDisk).not.toContain('Always enforce tenant RLS');

    if (process.platform !== 'win32') {
      const tenantStat = await fs.stat(path.join(cacheDir, 'ten_acme'));
      const fileStat = await fs.stat(written.value);
      expect(tenantStat.mode & 0o777).toBe(0o700);
      expect(fileStat.mode & 0o777).toBe(0o600);
    }

    const readBack = await cache.readItem('ten_acme', item.id);
    expect(readBack.ok).toBe(true);
    if (readBack.ok) {
      expect(readBack.value).toEqual(item);
    }

    // Delete DEK -> reading encrypted file fails closed with DEK_MISSING
    await keyStore.deleteDek('ten_acme');
    const afterDelete = await cache.readItem('ten_acme', item.id);
    expect(afterDelete.ok).toBe(false);
    if (!afterDelete.ok) {
      expect(afterDelete.error.code).toBe('DEK_MISSING');
    }
  });

  it('purgeTenantCache destroys DEK, encrypted files, corporate SQLite rows, and sets revoked=1 while preserving 100% of personal vault', async () => {
    const baseDir = await makeTempDir('mb-purge-test-');
    const vaultDir = path.join(baseDir, 'personal');
    const dbPath = path.join(baseDir, 'index.sqlite');
    const cacheDir = path.join(baseDir, 'cache');

    const storageRes = LocalStorage.open({ vaultDir, dbPath });
    expect(storageRes.ok).toBe(true);
    if (!storageRes.ok) return;
    const storage = storageRes.value;

    try {
      const keyStore = new InMemoryDekKeyStore();
      const cache = new CorporateCache({ cacheRootDir: cacheDir, keyStore });

      // 1. Seed personal vault item (canonical Markdown + SQLite)
      const personalItem = makeItem({
        scope: 'personal',
        tenant_id: null,
        title: 'My Private Personal Note',
        body_md: '# Personal\n\nNever delete this note during corporate revocation.',
      });
      const savedPersonal = await storage.savePersonalItem(personalItem);
      expect(savedPersonal.ok).toBe(true);

      // 2. Seed corporate item (encrypted cache + SQLite + review audit + sync_outbox + lease_state)
      const corpItem = makeItem({
        scope: 'project',
        tenant_id: 'ten_acme',
        lifecycle: 'proposed',
        title: 'Acme Confidential Runbook',
      });
      expect((await cache.writeItem('ten_acme', corpItem)).ok).toBe(true);
      expect(storage.upsertIndexedItem(corpItem, null).ok).toBe(true);
      expect(
        storage.approveMemoryItem({
          id: corpItem.id,
          actorId: 'usr_alice',
          scopes: ['project', 'org'],
          tenantId: 'ten_acme',
        }).ok,
      ).toBe(true);
      expect(
        storage.enqueueOutboxOperation({
          tenant_id: 'ten_acme',
          entity_id: corpItem.id,
          expected_version: 0,
          operation_type: 'PROPOSE_ITEM',
          payload: { title: corpItem.title },
        }).ok,
      ).toBe(true);
      expect(
        storage.upsertLeaseState({
          tenant_id: 'ten_acme',
          user_id: 'usr_alice',
          device_id: 'dev_01',
          acl_version: 3,
          sync_cursor: 42,
          lease_issued_at: '2026-12-18T00:00:00.000Z',
          lease_expires_at: '2026-12-25T00:00:00.000Z',
          last_seen_utc: '2026-12-18T10:00:00.000Z',
          lease_signature: 'sig_placeholder',
          revoked: 0,
        }).ok,
      ).toBe(true);

      // 3. Execute crypto-shredding purge for ten_acme
      const purged = await purgeTenantCache({
        tenantId: 'ten_acme',
        corporateCache: cache,
        storage,
        userId: 'usr_alice',
        deviceId: 'dev_01',
      });
      expect(purged.ok).toBe(true);
      if (!purged.ok) return;

      expect(purged.value.dekDeleted).toBe(true);
      expect(purged.value.cacheDirRemoved).toBe(true);
      expect(purged.value.deletedItems).toBe(1);
      expect(purged.value.deletedAuditEvents).toBe(1);
      expect(purged.value.deletedOutboxOps).toBe(1);
      expect(purged.value.leaseMarkedRevoked).toBe(true);

      // Verify DEK removed
      expect(keyStore.hasDek('ten_acme')).toBe(false);

      // Verify ~/.memorybox/cache/ten_acme/ removed
      await expect(fs.stat(path.join(cacheDir, 'ten_acme'))).rejects.toThrow();

      // Verify corporate SQLite rows & outbox cleared
      const corpSearch = storage.search({
        query: 'Confidential',
        scopes: ['project', 'org'],
        tenantId: 'ten_acme',
      });
      expect(corpSearch).toEqual({ ok: true, value: [] });
      expect(storage.listOutboxOperations('ten_acme')).toEqual({ ok: true, value: [] });

      // Verify lease_state marked revoked = 1
      const lease = storage.getLeaseState('ten_acme');
      expect(lease.ok).toBe(true);
      if (lease.ok) {
        expect(lease.value?.revoked).toBe(1);
        expect(lease.value?.sync_cursor).toBe(0);
      }

      // Verify personal vault files & SQLite rows are 100% intact!
      const personalFiles = await storage.vault.listMarkdownFiles();
      expect(personalFiles.ok).toBe(true);
      if (personalFiles.ok) {
        expect(personalFiles.value.length).toBe(1);
      }
      const personalLookup = storage.getById(personalItem.id, { scopes: ['personal'] });
      expect(personalLookup.ok).toBe(true);
      if (personalLookup.ok) {
        expect(personalLookup.value?.title).toBe('My Private Personal Note');
      }
    } finally {
      storage.close();
    }
  });
});

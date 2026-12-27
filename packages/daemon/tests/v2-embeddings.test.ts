import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EMBEDDING_DIMS,
  EMBEDDING_MODEL_FILES,
  EMBEDDING_MODEL_REPO,
  EMBEDDING_MODEL_REVISION,
} from '../src/v2/embeddings/model-manifest.js';
import { sha256File, verifyModelDir } from '../src/v2/embeddings/model-verify.js';
import {
  LocalEmbedder,
  type ExtractorLoader,
  type FeatureExtractor,
} from '../src/v2/embeddings/local-embedder.js';

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-embed-test-'));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/** Writes fixture artifacts and returns pins matching them exactly (size + SHA-256). */
function writeFixtureModel(root: string): {
  modelsDir: string;
  pins: Array<{ path: string; sizeBytes: number; sha256: string }>;
} {
  const modelsDir = path.join(root, 'models');
  const modelDir = path.join(modelsDir, EMBEDDING_MODEL_REPO);
  const pins = ['config.json', 'onnx/model_quantized.onnx'].map((relative) => {
    const content = Buffer.from(`fixture:${relative}`);
    const absolute = path.join(modelDir, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
    return { path: relative, sizeBytes: content.length, sha256: sha256Hex(content) };
  });
  return { modelsDir, pins };
}

function fakeExtractor(calls: { count: number }): FeatureExtractor {
  return async (input) => {
    calls.count += 1;
    const v = new Float32Array(EMBEDDING_DIMS);
    v[input.length % EMBEDDING_DIMS] = 1;
    return { data: v };
  };
}

describe('pinned model manifest', () => {
  it('pins an immutable revision and a well-formed SHA-256 + size for every artifact', () => {
    expect(EMBEDDING_MODEL_REVISION).toMatch(/^[0-9a-f]{40}$/);
    expect(EMBEDDING_MODEL_FILES.map((f) => f.path)).toContain('onnx/model_quantized.onnx');
    for (const file of EMBEDDING_MODEL_FILES) {
      expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(file.sizeBytes).toBeGreaterThan(0);
    }
  });
});

describe('SHA-256 validation (fail-closed)', () => {
  it('computes the streaming SHA-256 of a file', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'abc.bin');
    fs.writeFileSync(file, 'abc');
    expect(await sha256File(file)).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('accepts a model dir whose artifacts match their pins exactly', async () => {
    const { modelsDir, pins } = writeFixtureModel(tempDir());
    const failure = await verifyModelDir(path.join(modelsDir, EMBEDDING_MODEL_REPO), pins);
    expect(failure).toBeNull();
  });

  it('reports a SHA mismatch and never invokes the loader', async () => {
    const { modelsDir, pins } = writeFixtureModel(tempDir());
    const tampered = path.join(modelsDir, EMBEDDING_MODEL_REPO, 'config.json');
    // Same size, different bytes: only the SHA-256 check can catch this.
    fs.writeFileSync(tampered, Buffer.alloc(fs.statSync(tampered).size, 0x41));
    const loader = vi.fn<ExtractorLoader>();
    const embedder = new LocalEmbedder({ modelsDir, loader, modelFiles: pins });

    const error = await embedder.warmup();
    expect(error?.code).toBe('INTEGRITY_MISMATCH');
    expect(error?.message).toContain('sha256_mismatch');
    expect(loader).not.toHaveBeenCalled();
  });

  it('reports a size mismatch as integrity failure before hashing', async () => {
    const { modelsDir, pins } = writeFixtureModel(tempDir());
    fs.appendFileSync(path.join(modelsDir, EMBEDDING_MODEL_REPO, 'config.json'), 'x');
    const loader = vi.fn<ExtractorLoader>();
    const error = await new LocalEmbedder({ modelsDir, loader, modelFiles: pins }).warmup();
    expect(error?.code).toBe('INTEGRITY_MISMATCH');
    expect(loader).not.toHaveBeenCalled();
  });

  it('reports a missing model as MODEL_NOT_INSTALLED (never downloads)', async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('network must not be used at runtime');
    });
    vi.stubGlobal('fetch', fetchSpy);
    const loader = vi.fn<ExtractorLoader>();
    const error = await new LocalEmbedder({ modelsDir: tempDir(), loader }).warmup();
    expect(error?.code).toBe('MODEL_NOT_INSTALLED');
    expect(error?.message).toContain('pnpm embeddings:setup');
    expect(loader).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('offline runtime behaviour', () => {
  it('loads a verified model once, performs zero network calls, and serves repeated queries from the LRU', async () => {
    const { modelsDir, pins } = writeFixtureModel(tempDir());
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const calls = { count: 0 };
    const loader = vi.fn<ExtractorLoader>(async () => fakeExtractor(calls));
    const embedder = new LocalEmbedder({ modelsDir, loader, modelFiles: pins, queryCacheSize: 4 });

    expect(await embedder.warmup()).toBeNull();
    expect(loader).toHaveBeenCalledTimes(1);

    const first = await embedder.embedQuery('  Escritor   ÚNICO  ');
    expect(first.length).toBe(EMBEDDING_DIMS);
    expect(embedder.isCached('escritor único')).toBe(true);
    const callsAfterFirst = calls.count;

    const second = await embedder.embedQuery('escritor único');
    expect(second).toBe(first); // same cached instance: normalized key hit
    expect(calls.count).toBe(callsAfterFirst);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('evicts the least recently used query when the cache is full', async () => {
    const { modelsDir, pins } = writeFixtureModel(tempDir());
    const calls = { count: 0 };
    const embedder = new LocalEmbedder({
      modelsDir,
      loader: async () => fakeExtractor(calls),
      modelFiles: pins,
      queryCacheSize: 2,
    });
    await embedder.embedQuery('um');
    await embedder.embedQuery('dois');
    await embedder.embedQuery('um'); // refresh recency of "um"
    await embedder.embedQuery('tres'); // evicts "dois"
    expect(embedder.isCached('um')).toBe(true);
    expect(embedder.isCached('dois')).toBe(false);
    expect(embedder.isCached('tres')).toBe(true);
  });

  it('rejects an extractor output with the wrong dimensionality', async () => {
    const { modelsDir, pins } = writeFixtureModel(tempDir());
    const embedder = new LocalEmbedder({
      modelsDir,
      loader: async () => async () => ({ data: new Float32Array(8) }),
      modelFiles: pins,
    });
    await expect(embedder.embedQuery('x')).rejects.toMatchObject({ code: 'DIMENSION_MISMATCH' });
  });

  it('pins the E5 query prefix and uses the default manifest model id', () => {
    const embedder = new LocalEmbedder({ modelsDir: tempDir() });
    expect(embedder.modelId).toContain(EMBEDDING_MODEL_REVISION.slice(0, 8));
    expect(embedder.dims).toBe(384);
  });
});

const REAL_MODELS_DIR = path.join(os.homedir(), '.memorybox', 'models');
const realModelInstalled = fs.existsSync(
  path.join(REAL_MODELS_DIR, EMBEDDING_MODEL_REPO, 'onnx', 'model_quantized.onnx'),
);

describe.skipIf(!realModelInstalled)(
  'real pinned model (offline, requires pnpm embeddings:setup)',
  () => {
    it('verifies the pinned artifacts and ranks a PT↔EN paraphrase above an unrelated passage', async () => {
      const embedder = new LocalEmbedder({ modelsDir: REAL_MODELS_DIR });
      expect(await embedder.warmup()).toBeNull();
      const query = await embedder.embedQuery('escritor único sqlite');
      const relevant = await embedder.embedPassage(
        'Escritor único: somente o daemon escreve no SQLite, via unix socket.',
      );
      const unrelated = await embedder.embedPassage(
        'Stripe Pix webhook provider_event_id idempotency',
      );
      const dot = (a: Float32Array, b: Float32Array) =>
        a.reduce((acc, x, i) => acc + x * (b[i] ?? 0), 0);
      expect(query.length).toBe(EMBEDDING_DIMS);
      expect(dot(query, relevant)).toBeGreaterThan(dot(query, unrelated));
    }, 120_000);
  },
);

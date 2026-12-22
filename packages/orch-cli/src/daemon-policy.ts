import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ProcessingPolicySchema, type ProcessingPolicy } from '@memorybox/contracts';
import {
  AgyCheckerAdapter,
  ClaudeMakerAdapter,
  CodexCheckerAdapter,
} from '@memorybox/orch-adapters';
import type { CheckerPoolPolicy, MakerExecutor } from '@memorybox/orch-runtime';

const DEFAULT_POLICY = {
  version: 1,
  maker: { adapter: 'claude' },
  checkers: [{ adapter: 'codex' }, { adapter: 'agy' }],
};

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected an Orchestrator policy object');
  }
  return value as Record<string, unknown>;
}

function model(entry: Record<string, unknown>): string | undefined {
  const value = entry['model'];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('Orchestrator policy model must be a nonempty string');
  }
  return value;
}

export async function loadDaemonPolicy(
  home: string,
  policyPath?: string,
): Promise<{
  readonly maker: MakerExecutor;
  readonly checkerPool: CheckerPoolPolicy;
  readonly processingPolicy?: ProcessingPolicy;
}> {
  const raw = await fs
    .readFile(policyPath ?? path.join(home, 'policy.json'), 'utf8')
    .catch((error: unknown) => {
      if (policyPath === undefined && (error as NodeJS.ErrnoException).code === 'ENOENT')
        return undefined;
      throw error;
    });
  const config = record(raw === undefined ? DEFAULT_POLICY : JSON.parse(raw));
  const maker = record(config['maker']);
  if (
    config['version'] !== 1 ||
    maker['adapter'] !== 'claude' ||
    !Array.isArray(config['checkers']) ||
    config['checkers'].length === 0
  ) {
    throw new Error('Expected policy version 1, a Claude Maker, and a nonempty Checker list');
  }
  const checkers = config['checkers'].map((value: unknown) => {
    const entry = record(value);
    const modelId = model(entry);
    if (entry['adapter'] === 'codex') return new CodexCheckerAdapter({ model: modelId });
    if (entry['adapter'] === 'agy') {
      const credentialHome = entry['credential_home'];
      if (
        credentialHome !== undefined &&
        (typeof credentialHome !== 'string' || !path.isAbsolute(credentialHome))
      ) {
        throw new Error('agy credential_home must be an absolute directory path');
      }
      return new AgyCheckerAdapter({ model: modelId, credentialHome });
    }
    throw new Error('Supported version 1 Checker adapters are codex and agy');
  });
  if (checkers.some((candidate) => !candidate.modelIdentity.identity_verified)) {
    throw new Error('Orchestrator policy contains an unverified Checker model');
  }
  const makerAdapter = new ClaudeMakerAdapter({ model: model(maker) });
  if (!makerAdapter.modelIdentity.identity_verified) {
    throw new Error('Orchestrator policy contains an unverified Maker model');
  }
  return {
    maker: makerAdapter,
    checkerPool: { version: 1, checkers },
    processingPolicy:
      config['processing_policy'] === undefined
        ? undefined
        : ProcessingPolicySchema.parse(config['processing_policy']),
  };
}

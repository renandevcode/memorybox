import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  ProcessingPolicySchema,
  type CheckerMode,
  type ProcessingPolicy,
} from '@memorybox/contracts';
import type { OrchestratorRepository } from '@memorybox/orch-persistence';
import { redactText } from '@memorybox/redaction';

interface AdapterDescriptor {
  readonly adapter: 'claude' | 'codex' | 'agy';
  readonly provider: 'claude-code' | 'codex' | 'agy';
  readonly modelProvider: 'anthropic' | 'openai' | 'google';
  readonly modelId: string;
}

const DEFAULT_MODEL_BY_ADAPTER: Readonly<Record<AdapterDescriptor['adapter'], string>> = {
  claude: 'claude-sonnet-4-6',
  codex: 'gpt-6.2-sol',
  agy: 'gemini-4-neon-medium',
};

const DEFAULT_POLICY_RAW = {
  version: 1,
  maker: { adapter: 'claude' },
  checkers: [{ adapter: 'codex' }, { adapter: 'agy' }],
} as const;

export interface WorkerEligibilityPair {
  readonly maker: string;
  readonly checker: string;
}

export interface WorkerEligibilityPreflightResult {
  readonly ok: boolean;
  readonly policyVersion: 1 | 2;
  readonly policySource: 'file' | 'default';
  readonly checkerMode: CheckerMode;
  readonly configuredMakers: readonly string[];
  readonly configuredCheckers: readonly string[];
  readonly allowedProviders: readonly string[];
  readonly excludedProviders: readonly string[];
  readonly eligiblePairs: readonly WorkerEligibilityPair[];
  readonly summary: string;
}

export interface WorkerEligibilityPreflightOptions {
  readonly repo: OrchestratorRepository;
  readonly orchestratorHome?: string;
  readonly policyPath?: string;
  readonly checkerMode?: CheckerMode;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function toDescriptor(
  value: unknown,
  allowedAdapters: readonly AdapterDescriptor['adapter'][],
): AdapterDescriptor | null {
  const entry = asRecord(value);
  if (entry === null) return null;
  const adapter = entry['adapter'];
  if (typeof adapter !== 'string' || !(allowedAdapters as readonly string[]).includes(adapter)) {
    return null;
  }
  const typedAdapter = adapter as AdapterDescriptor['adapter'];
  const rawModel = entry['model'];
  if (rawModel !== undefined && (typeof rawModel !== 'string' || rawModel.trim().length === 0)) {
    return null;
  }
  const modelId = rawModel ?? DEFAULT_MODEL_BY_ADAPTER[typedAdapter];
  if (typedAdapter === 'claude') {
    return { adapter: 'claude', provider: 'claude-code', modelProvider: 'anthropic', modelId };
  }
  if (typedAdapter === 'codex') {
    return { adapter: 'codex', provider: 'codex', modelProvider: 'openai', modelId };
  }
  return { adapter: 'agy', provider: 'agy', modelProvider: 'google', modelId };
}

function processingPolicyAllows(
  descriptor: AdapterDescriptor,
  policy: ProcessingPolicy | undefined,
): boolean {
  if (!policy) return true;
  return (
    !policy.local_only &&
    policy.external_transmission_allowed &&
    (policy.allowed_providers.length === 0 ||
      policy.allowed_providers.includes(descriptor.provider)) &&
    (policy.allowed_models === undefined || policy.allowed_models.includes(descriptor.modelId))
  );
}

async function readRawPolicyConfig(
  orchestratorHome?: string,
  policyPath?: string,
): Promise<{
  readonly source: 'file' | 'default';
  readonly raw: Record<string, unknown>;
}> {
  const target =
    policyPath ?? (orchestratorHome ? path.join(orchestratorHome, 'policy.json') : undefined);
  if (target === undefined) {
    return { source: 'default', raw: { ...DEFAULT_POLICY_RAW } };
  }
  const text = await fs.readFile(target, 'utf8').catch((error: unknown) => {
    if (policyPath === undefined && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  });
  if (text === undefined) {
    return { source: 'default', raw: { ...DEFAULT_POLICY_RAW } };
  }
  const parsed = asRecord(JSON.parse(text));
  if (parsed === null) {
    throw new Error('Orchestrator policy.json must contain a JSON object');
  }
  return { source: 'file', raw: parsed };
}

/**
 * Returns the distinct `model_provider` identifiers (`openai`, `google`, `anthropic`) configured
 * as Checkers in `<orchestratorHome>/policy.json` (falling back to the default policy's Checkers
 * when the file does not exist).
 */
export async function readConfiguredCheckerProviders(
  orchestratorHome?: string,
  policyPath?: string,
): Promise<readonly string[]> {
  try {
    const { raw } = await readRawPolicyConfig(orchestratorHome, policyPath);
    const checkersRaw = raw['checkers'];
    if (!Array.isArray(checkersRaw)) return ['openai', 'google'];
    const providers = new Set<string>();
    for (const entry of checkersRaw) {
      const desc = toDescriptor(entry, ['codex', 'agy', 'claude']);
      if (desc !== null) providers.add(desc.modelProvider);
    }
    return providers.size > 0 ? [...providers] : ['openai', 'google'];
  } catch {
    return ['openai', 'google'];
  }
}

/**
 * Pre-approval worker eligibility preflight (`SEC-006`):
 * Validates that at least one `(Maker, exogenous Checker)` pair is permitted given the daemon's
 * `policy.json` and the active SQLite `provider_policy`. Prevents approving a plan in Telegram
 * that would immediately pause with `workers.ineligible` after dispatch.
 */
export async function checkWorkerEligibilityPreflight(
  options: WorkerEligibilityPreflightOptions,
): Promise<WorkerEligibilityPreflightResult> {
  const checkerMode: CheckerMode = options.checkerMode ?? 'exogenous';
  const providerPolicy = options.repo.getProviderPolicy();
  const hasOverride = providerPolicy.updated_at !== null;
  const allowedProviders = providerPolicy.allowed_providers;
  const excludedProviders = providerPolicy.excluded_providers;

  let loaded: Awaited<ReturnType<typeof readRawPolicyConfig>>;
  try {
    loaded = await readRawPolicyConfig(options.orchestratorHome, options.policyPath);
  } catch (error) {
    return {
      ok: false,
      policyVersion: 1,
      policySource: 'file',
      checkerMode,
      configuredMakers: [],
      configuredCheckers: [],
      allowedProviders,
      excludedProviders,
      eligiblePairs: [],
      summary: redactText(
        `Unable to load daemon policy.json: ${error instanceof Error ? error.message : String(error)}`,
      ).redacted,
    };
  }

  const version = loaded.raw['version'];
  if (version !== 1 && version !== 2) {
    return {
      ok: false,
      policyVersion: 1,
      policySource: loaded.source,
      checkerMode,
      configuredMakers: [],
      configuredCheckers: [],
      allowedProviders,
      excludedProviders,
      eligiblePairs: [],
      summary: 'Daemon policy.json must declare version 1 or 2 with Makers and Checkers.',
    };
  }

  const makerEntries: unknown = version === 1 ? [loaded.raw['maker']] : loaded.raw['makers'];
  const checkerEntries: unknown = loaded.raw['checkers'];
  if (
    !Array.isArray(makerEntries) ||
    makerEntries.length === 0 ||
    !Array.isArray(checkerEntries) ||
    checkerEntries.length === 0
  ) {
    return {
      ok: false,
      policyVersion: version,
      policySource: loaded.source,
      checkerMode,
      configuredMakers: [],
      configuredCheckers: [],
      allowedProviders,
      excludedProviders,
      eligiblePairs: [],
      summary: 'Daemon policy.json must configure at least one Maker and one Checker.',
    };
  }

  const allowedMakerAdapters: readonly AdapterDescriptor['adapter'][] =
    version === 1 ? ['claude'] : ['claude', 'codex', 'agy'];
  const makers: AdapterDescriptor[] = [];
  for (const entry of makerEntries) {
    const desc = toDescriptor(entry, allowedMakerAdapters);
    if (desc === null) {
      return {
        ok: false,
        policyVersion: version,
        policySource: loaded.source,
        checkerMode,
        configuredMakers: makers.map((m) => `${m.adapter}(${m.modelProvider})`),
        configuredCheckers: [],
        allowedProviders,
        excludedProviders,
        eligiblePairs: [],
        summary: `Daemon policy.json contains an unsupported Maker adapter for policy version ${version}.`,
      };
    }
    makers.push(desc);
  }

  const checkers: AdapterDescriptor[] = [];
  for (const entry of checkerEntries) {
    const desc = toDescriptor(entry, ['codex', 'agy', 'claude']);
    if (desc === null) {
      return {
        ok: false,
        policyVersion: version,
        policySource: loaded.source,
        checkerMode,
        configuredMakers: makers.map((m) => `${m.adapter}(${m.modelProvider})`),
        configuredCheckers: checkers.map((c) => `${c.adapter}(${c.modelProvider})`),
        allowedProviders,
        excludedProviders,
        eligiblePairs: [],
        summary: 'Daemon policy.json contains an unsupported Checker adapter.',
      };
    }
    checkers.push(desc);
  }

  let processingPolicy: ProcessingPolicy | undefined;
  if (loaded.raw['processing_policy'] !== undefined) {
    const parsed = ProcessingPolicySchema.safeParse(loaded.raw['processing_policy']);
    if (!parsed.success) {
      return {
        ok: false,
        policyVersion: version,
        policySource: loaded.source,
        checkerMode,
        configuredMakers: makers.map((m) => `${m.adapter}(${m.modelProvider})`),
        configuredCheckers: checkers.map((c) => `${c.adapter}(${c.modelProvider})`),
        allowedProviders,
        excludedProviders,
        eligiblePairs: [],
        summary: 'Daemon policy.json has an invalid processing_policy section.',
      };
    }
    processingPolicy = parsed.data;
  }

  const overrideAllows = (desc: AdapterDescriptor): boolean => {
    if (!hasOverride) return true;
    const allowOk = allowedProviders.length === 0 || allowedProviders.includes(desc.modelProvider);
    const excludeOk = !excludedProviders.includes(desc.modelProvider);
    return allowOk && excludeOk;
  };

  const flexibleMakers = version === 2;
  const eligiblePairs: WorkerEligibilityPair[] = [];
  for (const maker of makers) {
    if (!processingPolicyAllows(maker, processingPolicy)) continue;
    if (flexibleMakers && !overrideAllows(maker)) continue;
    for (const checker of checkers) {
      if (!processingPolicyAllows(checker, processingPolicy)) continue;
      if (!overrideAllows(checker)) continue;
      // SEC-006: exogenous Checker must come from a distinct model_provider unless the plan
      // explicitly opted into same_provider_clean_session.
      if (
        checkerMode !== 'same_provider_clean_session' &&
        checker.modelProvider === maker.modelProvider
      ) {
        continue;
      }
      eligiblePairs.push({
        maker: `${maker.adapter}(${maker.modelProvider})`,
        checker: `${checker.adapter}(${checker.modelProvider})`,
      });
    }
  }

  const configuredMakers = makers.map((m) => `${m.adapter}(${m.modelProvider})`);
  const configuredCheckers = checkers.map((c) => `${c.adapter}(${c.modelProvider})`);

  if (eligiblePairs.length === 0) {
    const allowedText = allowedProviders.length > 0 ? allowedProviders.join(', ') : 'auto';
    const excludedText = excludedProviders.length > 0 ? excludedProviders.join(', ') : 'none';
    const requirement =
      checkerMode === 'same_provider_clean_session'
        ? 'No permitted Maker with an eligible clean-session Checker'
        : 'No permitted Maker with an eligible exogenous Checker (SEC-006)';
    return {
      ok: false,
      policyVersion: version,
      policySource: loaded.source,
      checkerMode,
      configuredMakers,
      configuredCheckers,
      allowedProviders,
      excludedProviders,
      eligiblePairs: [],
      summary: redactText(
        `${requirement} (checker_mode=${checkerMode}). Configured makers=[${configuredMakers.join(', ')}], checkers=[${configuredCheckers.join(', ')}]; provider_policy allowed=[${allowedText}], excluded=[${excludedText}]. Update policy.json, provider_policy, or opt into checker_mode="same_provider_clean_session" before submitting.`,
      ).redacted,
    };
  }

  return {
    ok: true,
    policyVersion: version,
    policySource: loaded.source,
    checkerMode,
    configuredMakers,
    configuredCheckers,
    allowedProviders,
    excludedProviders,
    eligiblePairs,
    summary: `Found ${eligiblePairs.length} eligible Maker/Checker pair(s) (checker_mode=${checkerMode}).`,
  };
}

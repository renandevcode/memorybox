import * as crypto from 'node:crypto';
import {
  PrepareContextRequestSchema,
  PrepareContextResponseSchema,
  SkillResolveRequestSchema,
  SkillResolveResponseSchema,
  type SkillAgent,
  type SkillLock,
  type PlanSpec,
  type PlanTask,
  type PrepareContextRequest,
  type PrepareContextResponse,
  type UdsOrchestratorCapability,
} from '@memorybox/contracts';
import type { ResolveSkillsPort } from './skill-packs.js';
import { generateUlid } from '@memorybox/orch-core';
import { redactText } from '@memorybox/redaction';
import {
  isOfflineTransportError,
  resolveDefaultMemoryBoxSocketPath,
  sendNdjsonOverUds,
  validateRequiredOrchestratorCapabilities,
  type UdsJsonResponse,
} from './uds-transport.js';

export interface ContextCompileFallbackInput {
  readonly plan: PlanSpec;
  readonly task: PlanTask;
  readonly role: PrepareContextRequest['execution']['role'];
  readonly reason?: string;
}

export interface ContextCompilerPort {
  readonly resolveSkills?: ResolveSkillsPort;
  compile(
    request: PrepareContextRequest,
    fallback: ContextCompileFallbackInput,
  ): Promise<PrepareContextResponse>;
}

export interface ContextCompilerClientOptions {
  readonly socketPath?: string;
  readonly token: string;
  readonly capabilities?: readonly string[];
  readonly transportTimeoutMs?: number;
}

export interface ResolvedMemoryBoxContextConfig {
  readonly token: string | undefined;
  readonly tokenSource: 'ORCH_CONTEXT_TOKEN' | 'MEMORYBOX_TOKEN' | null;
  readonly socketPath: string;
}

/**
 * Unified Orchestrator ↔ MemoryBox context integration config (`v2.2.7`):
 * - Accepts `ORCH_CONTEXT_TOKEN` first, falling back cleanly to `MEMORYBOX_TOKEN`.
 * - Resolves `MEMORYBOX_SOCKET_PATH`, falling back to `~/.memorybox/run/daemon.sock`.
 */
export function resolveMemoryBoxContextConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedMemoryBoxContextConfig {
  const socketPath = env['MEMORYBOX_SOCKET_PATH']?.trim() || resolveDefaultMemoryBoxSocketPath();
  const orchToken = env['ORCH_CONTEXT_TOKEN']?.trim();
  if (orchToken && orchToken.length > 0) {
    return { token: orchToken, tokenSource: 'ORCH_CONTEXT_TOKEN', socketPath };
  }
  const mbToken = env['MEMORYBOX_TOKEN']?.trim();
  if (mbToken && mbToken.length > 0) {
    return { token: mbToken, tokenSource: 'MEMORYBOX_TOKEN', socketPath };
  }
  return { token: undefined, tokenSource: null, socketPath };
}

function sha256Prefixed(value: string): string {
  return `sha256:${crypto.createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

/**
 * Deterministic offline fallback (`ADR-005` / `CONTRACTS_SPEC §6`):
 * When the Memory Box daemon is offline/unreachable, builds a self-contained briefing from
 * the frozen `PlanSpec.constraints[]` and task objective/criteria with `MEMORY_UNAVAILABLE`.
 */
export function buildOfflineFallbackContext(
  fallback: ContextCompileFallbackInput,
): PrepareContextResponse {
  const isChecker = fallback.role === 'checker';
  const lines: string[] = [
    isChecker
      ? '# Exogenous Verification Briefing (Offline Fallback)'
      : '# Task Context Briefing (Offline Fallback)',
    `- Objective: ${fallback.task.objective}`,
  ];

  if (fallback.task.acceptance.length > 0) {
    lines.push(
      `- Acceptance Criteria:\n${fallback.task.acceptance.map((a) => `  - [${a.cmd}] ${a.description ?? a.cmd}`).join('\n')}`,
    );
  }

  if (fallback.plan.constraints.length > 0) {
    lines.push(
      `## Frozen Plan Constraints\n${fallback.plan.constraints.map((c) => `- [${c.authority}] ${c.text}`).join('\n')}`,
    );
  }

  if (!isChecker) {
    lines.push(`## Target Paths\n${fallback.task.touches_paths.map((p) => `- ${p}`).join('\n')}`);
  } else {
    lines.push(
      '## Isolation Notice\nOffline verification briefing contains ONLY objective, acceptance criteria, and frozen PlanSpec constraints (SEC-006).',
    );
  }

  const redactedBriefing = redactText(lines.join('\n\n')).redacted;
  const warning = redactText(
    fallback.reason !== undefined
      ? `Memory Box daemon unavailable (${fallback.reason}); using frozen PlanSpec.constraints[]`
      : 'Memory Box daemon unavailable; using frozen PlanSpec.constraints[]',
  ).redacted;

  return PrepareContextResponseSchema.parse({
    schema_version: 1,
    snapshot_id: `snap_offline_${generateUlid()}`,
    briefing: redactedBriefing,
    briefing_hash: sha256Prefixed(redactedBriefing),
    knowledge_revision: 'offline:frozen_plan',
    policy_revision: `plan:${fallback.plan.plan_id}`,
    observed_sequence: {},
    fact_ids: [],
    symbols: [],
    degradation_reasons: ['MEMORY_UNAVAILABLE'],
    warnings: [warning],
  });
}

/**
 * UDS client invoking `context.compile` on the Memory Box daemon (`~/.memorybox/run/daemon.sock`).
 * - Enforces restricted orchestrator capability `context:compile` (never `facts:activate`, SEC-001).
 * - Never blocks the Orchestrator loop on daemon offline/transport errors: degrades cleanly
 *   to `buildOfflineFallbackContext()` with `MEMORY_UNAVAILABLE` (ADR-005).
 */
export class ContextCompilerClient implements ContextCompilerPort {
  private readonly socketPath: string;
  private readonly token: string;
  public readonly capabilities: readonly UdsOrchestratorCapability[];
  private readonly transportTimeoutMs: number;

  constructor(options: ContextCompilerClientOptions) {
    this.socketPath = options.socketPath ?? resolveDefaultMemoryBoxSocketPath();
    this.token = options.token;
    this.capabilities = validateRequiredOrchestratorCapabilities(
      options.capabilities ?? ['context:compile'],
      'context:compile',
    );
    this.transportTimeoutMs = Math.max(200, Math.floor(options.transportTimeoutMs ?? 1_500));
  }

  async resolveSkills(lock: SkillLock, agent: SkillAgent) {
    const id = generateUlid();
    const response = await sendNdjsonOverUds({
      socketPath: this.socketPath,
      timeoutMs: this.transportTimeoutMs,
      payloadLine: JSON.stringify({
        id,
        token: this.token,
        method: 'skills.resolve',
        params: SkillResolveRequestSchema.parse({ lock, agent }),
      }),
    });
    const parsed = JSON.parse(response) as UdsJsonResponse;
    if (parsed.id !== id || parsed.ok !== true) {
      throw new Error(
        typeof parsed.error?.message === 'string'
          ? redactText(parsed.error.message).redacted
          : 'Memory Box skill resolution failed',
      );
    }
    return SkillResolveResponseSchema.parse(parsed.result);
  }

  async compile(
    request: PrepareContextRequest,
    fallback: ContextCompileFallbackInput,
  ): Promise<PrepareContextResponse> {
    const validatedReq = PrepareContextRequestSchema.parse(request);
    const reqId = generateUlid();
    const requestLine = JSON.stringify({
      id: reqId,
      token: this.token,
      method: 'context.compile',
      params: validatedReq,
    });

    const timeoutMs = Math.max(this.transportTimeoutMs, validatedReq.deadline_ms + 250);
    let responseLine: string;
    try {
      responseLine = await sendNdjsonOverUds({
        socketPath: this.socketPath,
        payloadLine: requestLine,
        timeoutMs,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return buildOfflineFallbackContext({
        ...fallback,
        reason: isOfflineTransportError(err) ? `offline: ${msg}` : msg,
      });
    }

    let parsedResp: UdsJsonResponse;
    try {
      parsedResp = JSON.parse(responseLine) as UdsJsonResponse;
    } catch (err) {
      return buildOfflineFallbackContext({
        ...fallback,
        reason: `invalid daemon NDJSON: ${err instanceof Error ? err.message : String(err)}`,
      });
    }

    if (parsedResp.ok !== true) {
      const errCode =
        typeof parsedResp.error?.code === 'string' ? parsedResp.error.code : 'UDS_ERROR';
      const errMessage =
        typeof parsedResp.error?.message === 'string'
          ? parsedResp.error.message
          : 'Daemon returned ok=false';

      // Auth/forbidden errors from daemon are fail-closed in autonomous mode (AUTHORIZATION_UNAVAILABLE)
      if (
        errCode === 'UNAUTHORIZED' ||
        errCode === 'FORBIDDEN' ||
        errCode === 'SCOPE_VIOLATION' ||
        errCode === 'LEASE_BLOCKED'
      ) {
        const safeWarn = redactText(`[${errCode}] ${errMessage}`).redacted;
        const safeBriefing = redactText(`# Authorization Blocked\n- ${safeWarn}`).redacted;
        return PrepareContextResponseSchema.parse({
          schema_version: 1,
          snapshot_id: `snap_denied_${generateUlid()}`,
          briefing: safeBriefing,
          briefing_hash: sha256Prefixed(safeBriefing),
          knowledge_revision: 'denied',
          policy_revision: 'denied',
          observed_sequence: {},
          fact_ids: [],
          symbols: [],
          degradation_reasons: ['AUTHORIZATION_UNAVAILABLE'],
          warnings: [safeWarn],
        });
      }

      return buildOfflineFallbackContext({
        ...fallback,
        reason: `${errCode}: ${errMessage}`,
      });
    }

    const validatedResp = PrepareContextResponseSchema.safeParse(parsedResp.result);
    if (!validatedResp.success) {
      return buildOfflineFallbackContext({
        ...fallback,
        reason: `invalid PrepareContextResponse: ${validatedResp.error.message}`,
      });
    }

    return validatedResp.data;
  }
}

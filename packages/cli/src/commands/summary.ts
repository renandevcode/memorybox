import * as path from 'node:path';
import { parseArgs } from 'node:util';
import {
  SUMMARY_DEFAULT_LIMIT,
  SUMMARY_DEFAULT_MAX_COMMITS,
  SUMMARY_MAX_COMMITS,
  SUMMARY_MAX_LIMIT,
  SearchScopeSchema,
  resolveSummaryWindow,
  type CliSummaryOutput,
  type GitEvidenceSummary,
  type Scope,
  type SearchScope,
  type StaleReason,
  type SummaryApprovedItem,
  type SummaryLedgerCounts,
  type SummaryLedgerEvent,
  type SummaryReceiptStats,
  type SummaryReviewAuditEntry,
  type SummaryReviewAuditStats,
} from '@memorybox/core';
import {
  buildCommitUrl,
  deriveRepoId,
  extractGitEvidence,
  generateLocalSprintSummary,
  loadSyncConfig,
  matchApprovedItemsWithCommits,
} from '@memorybox/daemon';
import { LeaseGuard, LocalStorage } from '@memorybox/storage-local';
import { fetchTeamSummary } from '../hub-summary-client.js';
import { resolveDaemonPaths, resolveHubConnection, writeFileAtomic } from '../setup/index.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';
import { callDaemonCliSummary, isDaemonSocketActive, resolveCliToken } from '../uds-client.js';

const SUMMARY_HELP = `Usage: mb summary --since <date|window> [options]

Generate a deterministic, zero-LLM evidence-based sprint summary crossing Git commits
(including Co-authored-by trailers and PR refs), approved active decisions/gotchas/constraints,
and review audit / Sync Hub Ledger events with verifiable links only.

Required:
      --since <date|window>     Window start: YYYY-MM-DD, ISO-8601 UTC, or relative (e.g. 7d, 14d, 24h, 2w)

Options:
      --until <date|window>     Window end (default: now UTC; YYYY-MM-DD includes entire UTC day)
      --repo <dir>              Target repository directory (default: current directory)
      --project <id>            Explicit project_id filter (local default: derived from --repo)
      --scope <scope>           Local scope filter: personal | project | org | all (default: all)
      --max-commits <n>         Maximum Git commits to include (1..${SUMMARY_MAX_COMMITS}, default: ${SUMMARY_DEFAULT_MAX_COMMITS})
      --limit <n>               Maximum memory items / Ledger events (1..${SUMMARY_MAX_LIMIT}, default: ${SUMMARY_DEFAULT_LIMIT})
      --team                    Merge local Git evidence with Sync Hub Ledger (GET /v1/summary)
      --out <file>              Write formatted summary atomically to <file>
      --hub-url <url>           Sync Hub base URL override (--team only; https:// or loopback)
      --hub-token-file <file>   0600 file containing Sync Hub session Bearer JWT (--team only)
      --tenant-id <id>          Optional tenant_id hint validated by Sync Hub (--team only)
      --base-dir <dir>          Memory Box base directory (default: ~/.memorybox)
      --vault <dir>             Personal vault directory override (local offline mode)
      --db <file>               SQLite database file override (local offline mode)
      --socket <path>           Daemon Unix Domain Socket path (local mode)
      --token-file <file>       CLI auth token file (0600) for local Daemon UDS
      --json                    Print machine-readable JSON output
  -h, --help                    Show this help message
`;

export interface SprintSummaryReport {
  readonly mode: 'daemon-uds' | 'offline' | 'team-hub';
  readonly as_of: string;
  readonly since: string;
  readonly until: string;
  readonly repo_id: string | null;
  readonly tenant_id: string | null;
  readonly project_id: string | null;
  readonly stale: boolean;
  readonly stale_reason?: StaleReason;
  readonly stale_message?: string;
  readonly git: GitEvidenceSummary;
  readonly approved_items: readonly SummaryApprovedItem[];
  readonly approved_items_truncated: boolean;
  readonly review_audit_stats?: SummaryReviewAuditStats;
  readonly review_audit_events?: readonly SummaryReviewAuditEntry[];
  readonly receipt_stats?: SummaryReceiptStats;
  readonly ledger_counts?: SummaryLedgerCounts;
  readonly ledger_events?: readonly SummaryLedgerEvent[];
  readonly ledger_events_truncated?: boolean;
}

export interface RunSummaryCommandOptions {
  readonly fetchFn?: typeof fetch;
  readonly now?: () => Date;
}

function emitError(
  io: CliIo,
  jsonOutput: boolean,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): CliExitCode {
  if (jsonOutput) {
    io.stderr(
      `${JSON.stringify({ ok: false, error: { code, message, ...(details !== undefined ? { details } : {}) } })}\n`,
    );
  } else {
    io.stderr(`[${code}] ${message}\n`);
  }
  return EXIT_FAILURE;
}

function parsePositiveIntFlag(raw: string | undefined, min: number, max: number): number | null {
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return Number.NaN;
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return Number.NaN;
  }
  return value;
}

function resolveScopesFromFilter(filter: SearchScope): readonly Scope[] {
  switch (filter) {
    case 'personal':
      return ['personal'];
    case 'project':
      return ['project'];
    case 'org':
      return ['org'];
    case 'all':
      return ['personal', 'project', 'org'];
  }
}

function formatDateShort(iso: string): string {
  return iso.slice(0, 10);
}

function formatCommitRefMarkdown(shortSha: string, commitUrl: string | null): string {
  return commitUrl !== null ? `[\`${shortSha}\`](${commitUrl})` : `\`${shortSha}\``;
}

function formatPrRefMarkdown(ref: string, url: string | null): string {
  return url !== null ? `[${ref}](${url})` : ref;
}

/**
 * Formats a deterministic, factual, paste-ready Markdown sprint evidence summary.
 * Links are emitted ONLY when verifiable URLs exist in the report.
 */
export function formatSprintSummaryMarkdown(report: SprintSummaryReport): string {
  const lines: string[] = [];
  const windowLabel = `${formatDateShort(report.since)} to ${formatDateShort(report.until)}`;

  lines.push(`# Sprint Evidence Summary (${windowLabel})`);
  lines.push('');

  const metaParts: string[] = [
    `**Window (UTC):** \`${report.since}\` -> \`${report.until}\``,
    `**Mode:** \`${report.mode}\``,
  ];
  if (report.tenant_id !== null) {
    metaParts.push(`**Tenant:** \`${report.tenant_id}\``);
  }
  if (report.project_id !== null) {
    metaParts.push(`**Project:** \`${report.project_id}\``);
  }
  if (report.git.branch !== null) {
    metaParts.push(`**Branch:** \`${report.git.branch}\``);
  }
  lines.push(metaParts.join(' | '));

  if (report.stale) {
    const reason = report.stale_reason ?? 'offline_cache';
    lines.push(
      `> **Notice:** Corporate memory cache blocked (\`${reason}\`).${report.stale_message !== undefined ? ` ${report.stale_message}` : ''}`,
    );
  }
  lines.push('');

  // Overview
  const aiCoAuthors = report.git.co_authors.filter((entry) => entry.kind === 'ai');
  const humanCoAuthors = report.git.co_authors.filter((entry) => entry.kind === 'human');

  lines.push('## Overview');
  lines.push('');
  lines.push(
    `- **Commits in window:** ${report.git.commits.length}${report.git.truncated ? ' (truncated)' : ''}`,
  );
  lines.push(`- **PR references:** ${report.git.pr_refs.length}`);
  lines.push(
    `- **Co-authors (Co-authored-by):** ${report.git.co_authors.length} (${aiCoAuthors.length} AI, ${humanCoAuthors.length} human)`,
  );
  lines.push(
    `- **Approved decisions / gotchas / constraints:** ${report.approved_items.length}${report.approved_items_truncated ? ' (truncated)' : ''}`,
  );
  if (report.review_audit_stats !== undefined) {
    const s = report.review_audit_stats;
    lines.push(
      `- **Local review audit:** ${s.total} event(s) (approved=${s.approved}, rejected=${s.rejected}, contested=${s.conflict_contested}, resolved=${s.resolve_contested})`,
    );
  }
  if (report.ledger_counts !== undefined) {
    const c = report.ledger_counts;
    lines.push(
      `- **Sync Hub Ledger:** ${c.total} event(s) (proposed=${c.PROPOSE_ITEM}, superseded=${c.SUPERSEDE_ITEM}, approved=${c.APPROVE_ITEM}, rejected=${c.REJECT_ITEM}, contested=${c.CONFLICT_CONTESTED}, resolved=${c.RESOLVE_CONTESTED}, notify=${c.SEND_NOTIFY}, ack=${c.ACK_NOTIFY})`,
    );
  }
  if (report.receipt_stats !== undefined) {
    const r = report.receipt_stats;
    const agentBreakdown = Object.entries(r.by_agent)
      .map(([agent, count]) => `${agent}=${count}`)
      .join(', ');
    lines.push(
      `- **Memory receipts:** ${r.total_receipts} bootstrap(s) across ${r.unique_sessions} session(s) (avg=${r.avg_token_count} tok, max=${r.max_token_count} tok${agentBreakdown.length > 0 ? `; ${agentBreakdown}` : ''})`,
    );
  }
  lines.push('');

  // Approved Decisions, Gotchas & Constraints
  lines.push('## Approved Decisions, Gotchas & Constraints');
  lines.push('');
  if (report.approved_items.length === 0) {
    lines.push('_No active decisions, gotchas, or constraints approved in this window._');
  } else {
    const commitUrlByShortSha = new Map<string, string | null>();
    for (const commit of report.git.commits) {
      commitUrlByShortSha.set(commit.short_sha, commit.commit_url);
    }

    for (const item of report.approved_items) {
      const badge = item.epistemic_type.toUpperCase();
      const dateStr = formatDateShort(item.approved_at ?? item.valid_from);
      const approverPart = item.approved_by !== null ? ` by \`${item.approved_by}\`` : '';
      let commitPart = '';
      if (item.matched_commit_shas.length > 0) {
        const rendered = item.matched_commit_shas.map((shortSha) =>
          formatCommitRefMarkdown(shortSha, commitUrlByShortSha.get(shortSha) ?? null),
        );
        commitPart = ` | commits: ${rendered.join(', ')}`;
      } else if (item.commit_sha !== null) {
        const url = buildCommitUrl(report.git.remote, item.commit_sha);
        commitPart = ` | commit: ${formatCommitRefMarkdown(item.commit_sha.slice(0, 7), url)}`;
      }
      const pathsPart =
        item.related_paths.length > 0
          ? ` | paths: ${item.related_paths
              .slice(0, 5)
              .map((p) => `\`${p}\``)
              .join(', ')}`
          : '';
      lines.push(
        `- **[${badge}]** ${item.title} (\`${item.id}\`, scope=\`${item.scope}\`, ${dateStr}${approverPart})${commitPart}${pathsPart}`,
      );
      lines.push(`  - ${item.summary}`);
    }
  }
  lines.push('');

  // Governance & Ledger Activity
  lines.push('## Governance & Ledger Activity');
  lines.push('');
  if (report.ledger_events !== undefined) {
    if (report.ledger_events.length === 0) {
      lines.push('_No Sync Hub Ledger events recorded in this window._');
    } else {
      for (const ev of report.ledger_events) {
        const dateStr = formatDateShort(ev.created_at);
        const titlePart = ev.title !== undefined && ev.title !== null ? ` — ${ev.title}` : '';
        const reasonPart =
          ev.reason !== undefined && ev.reason !== null
            ? ` (reason: ${ev.reason})`
            : ev.conflict_reason !== undefined && ev.conflict_reason !== null
              ? ` (conflict: ${ev.conflict_reason})`
              : '';
        lines.push(
          `- \`seq #${ev.server_seq}\` **${ev.operation_type}** \`${ev.entity_id}\` by \`${ev.actor_id}\` on ${dateStr} (v${ev.expected_version}->v${ev.resulting_version})${titlePart}${reasonPart}`,
        );
      }
    }
  } else if (report.review_audit_events !== undefined) {
    if (report.review_audit_events.length === 0) {
      lines.push('_No local review audit events recorded in this window._');
    } else {
      for (const ev of report.review_audit_events) {
        const dateStr = formatDateShort(ev.created_at);
        const titlePart = ev.item_title !== null ? ` — ${ev.item_title}` : '';
        const reasonPart = ev.reason !== null ? ` (reason: ${ev.reason})` : '';
        lines.push(
          `- **${ev.action}** \`${ev.item_id}\` (${ev.previous_lifecycle} -> ${ev.new_lifecycle}) by \`${ev.actor_id}\` on ${dateStr}${titlePart}${reasonPart}`,
        );
      }
    }
  } else {
    lines.push('_No governance events available._');
  }
  lines.push('');

  // Commits & PR References
  lines.push('## Commits & PR References');
  lines.push('');
  if (report.git.commits.length === 0) {
    lines.push('_No Git commits found in this window._');
  } else {
    if (report.git.pr_refs.length > 0) {
      const prList = report.git.pr_refs.map((pr) => formatPrRefMarkdown(pr.ref, pr.url)).join(', ');
      lines.push(`**Referenced PRs:** ${prList}`);
      lines.push('');
    }
    for (const commit of report.git.commits) {
      const shaRef = formatCommitRefMarkdown(commit.short_sha, commit.commit_url);
      const dateStr = formatDateShort(commit.committed_at);
      const prSuffix =
        commit.pr_refs.length > 0
          ? ` [${commit.pr_refs.map((pr) => formatPrRefMarkdown(pr.ref, pr.url)).join(', ')}]`
          : '';
      lines.push(`- ${shaRef} (${dateStr}) ${commit.subject} — _${commit.author_name}_${prSuffix}`);
    }
  }
  lines.push('');

  // AI & Human Co-Authorship
  lines.push('## AI & Human Co-Authorship');
  lines.push('');
  if (report.git.co_authors.length === 0) {
    lines.push('_No `Co-authored-by` trailers found in commits for this window._');
  } else {
    for (const group of report.git.co_authors) {
      const badge = group.kind === 'ai' ? 'AI' : 'Human';
      const shas = group.commit_shas.map((sha) => `\`${sha}\``).join(', ');
      lines.push(
        `- **[${badge}]** ${group.name} \`<${group.email}>\` — ${group.commit_count} commit(s): ${shas}`,
      );
    }
  }
  lines.push('');

  if (report.git.warnings.length > 0) {
    lines.push('## Warnings & Scope Notes');
    lines.push('');
    for (const warning of report.git.warnings) {
      lines.push(`- ${warning}`);
    }
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

function buildLocalReport(
  mode: 'daemon-uds' | 'offline',
  output: CliSummaryOutput,
): SprintSummaryReport {
  return {
    mode,
    as_of: output.as_of,
    since: output.since,
    until: output.until,
    repo_id: output.repo_id,
    tenant_id: null,
    project_id: output.project_id,
    stale: output.stale,
    ...(output.stale_reason !== undefined ? { stale_reason: output.stale_reason } : {}),
    ...(output.stale_message !== undefined ? { stale_message: output.stale_message } : {}),
    git: output.git,
    approved_items: output.approved_items,
    approved_items_truncated: output.approved_items_truncated,
    review_audit_stats: output.review_audit_stats,
    review_audit_events: output.review_audit_events,
    receipt_stats: output.receipt_stats,
  };
}

export async function runSummaryCommand(
  args: readonly string[],
  io: CliIo,
  options: RunSummaryCommandOptions = {},
): Promise<CliExitCode> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        since: { type: 'string' },
        until: { type: 'string' },
        repo: { type: 'string' },
        project: { type: 'string' },
        scope: { type: 'string' },
        'max-commits': { type: 'string' },
        limit: { type: 'string' },
        team: { type: 'boolean', default: false },
        out: { type: 'string' },
        'hub-url': { type: 'string' },
        'hub-token-file': { type: 'string' },
        'tenant-id': { type: 'string' },
        'base-dir': { type: 'string' },
        vault: { type: 'string' },
        db: { type: 'string' },
        socket: { type: 'string' },
        'token-file': { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    io.stderr(
      `Invalid arguments for "mb summary": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(SUMMARY_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  if (values['help'] === true) {
    io.stdout(SUMMARY_HELP);
    return EXIT_OK;
  }

  const jsonOutput = values['json'] === true;
  const teamMode = values['team'] === true;
  const nowFn = options.now ?? (() => new Date());
  const now = nowFn();

  const rawSince = typeof values['since'] === 'string' ? values['since'] : undefined;
  if (rawSince === undefined || rawSince.trim().length === 0) {
    io.stderr('Missing required flag "--since <date|window>" for "mb summary".\n\n');
    io.stderr(SUMMARY_HELP);
    return EXIT_USAGE;
  }
  const rawUntil = typeof values['until'] === 'string' ? values['until'] : undefined;

  const windowRes = resolveSummaryWindow({
    since: rawSince,
    until: rawUntil,
    now,
  });
  if (!windowRes.ok) {
    io.stderr(`${windowRes.error.message}\n`);
    return EXIT_USAGE;
  }
  const { since, until } = windowRes.value;

  let scopeFilter: SearchScope = 'all';
  if (typeof values['scope'] === 'string') {
    const parsedScope = SearchScopeSchema.safeParse(values['scope'].trim());
    if (!parsedScope.success) {
      io.stderr(
        `Invalid --scope value "${values['scope']}": expected personal, project, org, or all.\n`,
      );
      return EXIT_USAGE;
    }
    scopeFilter = parsedScope.data;
  }

  const parsedMaxCommits = parsePositiveIntFlag(
    typeof values['max-commits'] === 'string' ? values['max-commits'] : undefined,
    1,
    SUMMARY_MAX_COMMITS,
  );
  if (parsedMaxCommits !== null && Number.isNaN(parsedMaxCommits)) {
    io.stderr(
      `Invalid --max-commits value: expected integer between 1 and ${SUMMARY_MAX_COMMITS}.\n`,
    );
    return EXIT_USAGE;
  }
  const maxCommits = parsedMaxCommits ?? SUMMARY_DEFAULT_MAX_COMMITS;

  const parsedLimit = parsePositiveIntFlag(
    typeof values['limit'] === 'string' ? values['limit'] : undefined,
    1,
    SUMMARY_MAX_LIMIT,
  );
  if (parsedLimit !== null && Number.isNaN(parsedLimit)) {
    io.stderr(`Invalid --limit value: expected integer between 1 and ${SUMMARY_MAX_LIMIT}.\n`);
    return EXIT_USAGE;
  }
  const limit = parsedLimit ?? SUMMARY_DEFAULT_LIMIT;

  const repoFlag = typeof values['repo'] === 'string' ? values['repo'] : undefined;
  const projectFlag = typeof values['project'] === 'string' ? values['project'].trim() : undefined;
  const outFlag = typeof values['out'] === 'string' ? values['out'].trim() : undefined;
  if (values['out'] !== undefined && (outFlag === undefined || outFlag.length === 0)) {
    io.stderr('Invalid --out value: expected a non-empty file path.\n');
    return EXIT_USAGE;
  }

  const repoPath = path.resolve(io.cwd, repoFlag ?? '.');
  const baseDirFlag = typeof values['base-dir'] === 'string' ? values['base-dir'] : undefined;
  const defaults = resolveDaemonPaths(io, { baseDirFlag });

  let report: SprintSummaryReport;

  if (teamMode) {
    const hubConn = await resolveHubConnection({
      baseDir: defaults.baseDir,
      cwd: io.cwd,
      env: io.env,
      explicitHubUrl: typeof values['hub-url'] === 'string' ? values['hub-url'] : undefined,
      explicitTokenFile:
        typeof values['hub-token-file'] === 'string' ? values['hub-token-file'] : undefined,
      explicitTenantId: typeof values['tenant-id'] === 'string' ? values['tenant-id'] : undefined,
    });
    if (!hubConn.ok) {
      return emitError(io, jsonOutput, hubConn.code, hubConn.message);
    }

    const [git, hubRes] = await Promise.all([
      extractGitEvidence({
        repoPath,
        since,
        until,
        maxCommits,
      }),
      fetchTeamSummary({
        hubUrl: hubConn.value.hubUrl,
        authToken: hubConn.value.authToken,
        tenantId: hubConn.value.tenantId,
        since,
        until,
        ...(projectFlag !== undefined && projectFlag.length > 0 ? { projectId: projectFlag } : {}),
        limit,
        fetchFn: options.fetchFn,
      }),
    ]);

    if (!hubRes.ok) {
      return emitError(
        io,
        jsonOutput,
        hubRes.error.code,
        hubRes.error.message,
        hubRes.error.details,
      );
    }

    const linkedApproved = matchApprovedItemsWithCommits(hubRes.value.approved_items, git.commits);
    report = {
      mode: 'team-hub',
      as_of: hubRes.value.as_of,
      since: hubRes.value.since,
      until: hubRes.value.until,
      repo_id: git.is_git_repo ? deriveRepoId(repoPath) : null,
      tenant_id: hubRes.value.tenant_id,
      project_id: hubRes.value.project_id,
      stale: false,
      git,
      approved_items: linkedApproved,
      approved_items_truncated: hubRes.value.approved_items_truncated,
      ledger_counts: hubRes.value.ledger_counts,
      ledger_events: hubRes.value.ledger_events,
      ledger_events_truncated: hubRes.value.ledger_events_truncated,
    };
  } else {
    const vaultFlag = typeof values['vault'] === 'string' ? values['vault'] : undefined;
    const dbFlag = typeof values['db'] === 'string' ? values['db'] : undefined;
    const socketFlag = typeof values['socket'] === 'string' ? values['socket'] : undefined;
    const tokenFileFlag =
      typeof values['token-file'] === 'string' ? values['token-file'] : undefined;

    const vaultDir = vaultFlag !== undefined ? path.resolve(io.cwd, vaultFlag) : defaults.vaultDir;
    const dbPath = dbFlag !== undefined ? path.resolve(io.cwd, dbFlag) : defaults.dbPath;
    const socketPath =
      socketFlag !== undefined ? path.resolve(io.cwd, socketFlag) : defaults.socketPath;
    const effectiveProjectId =
      projectFlag !== undefined && projectFlag.length > 0 ? projectFlag : deriveRepoId(repoPath);

    const hasExplicitVaultOrDb = vaultFlag !== undefined || dbFlag !== undefined;
    const shouldProbeDaemon = socketFlag !== undefined || !hasExplicitVaultOrDb;

    if (shouldProbeDaemon && (await isDaemonSocketActive(socketPath))) {
      // Invariant 1: Delegate via UDS when the Daemon owns the SQLite writer lock.
      const defaultTokenFile = path.join(path.dirname(socketPath), 'cli.token');
      const tokenResult = await resolveCliToken({
        explicitTokenFile: tokenFileFlag,
        defaultTokenFile,
        cwd: io.cwd,
        env: io.env,
      });
      if (!tokenResult.ok) {
        const message = `Daemon is running at "${socketPath}" (Invariant 1 forbids opening SQLite directly). Provide a valid CLI token via --token-file / MEMORYBOX_TOKEN_FILE or stop the daemon first. (${tokenResult.error.message})`;
        return emitError(io, jsonOutput, tokenResult.error.code, message);
      }

      const remote = await callDaemonCliSummary(socketPath, tokenResult.value, {
        repo_path: repoPath,
        since,
        until,
        project_id: effectiveProjectId,
        scope: scopeFilter,
        include_global_personal: true,
        max_commits: maxCommits,
        limit,
      });
      if (!remote.ok) {
        return emitError(
          io,
          jsonOutput,
          remote.error.remoteCode ?? remote.error.code,
          remote.error.message,
        );
      }

      report = buildLocalReport('daemon-uds', remote.value);
    } else {
      const storageRes = LocalStorage.open({ vaultDir, dbPath });
      if (!storageRes.ok) {
        return emitError(io, jsonOutput, storageRes.error.code, storageRes.error.message);
      }

      try {
        const requestedScopes = resolveScopesFromFilter(scopeFilter);
        let allowedScopes: readonly Scope[] = requestedScopes;
        let tenantId: string | null = null;
        let stale = false;
        let staleReason: StaleReason | undefined;
        let staleMessage: string | undefined;

        const syncCfgRes = await loadSyncConfig({ baseDir: defaults.baseDir, env: io.env });
        const configuredTenantId = syncCfgRes.ok ? syncCfgRes.value.tenantId : null;
        const hubPublicKeyPem = syncCfgRes.ok ? syncCfgRes.value.hubPublicKeyPem : null;

        if (configuredTenantId !== null) {
          tenantId = configuredTenantId;
          const hasSharedScope = requestedScopes.some((scope) => scope !== 'personal');
          if (hasSharedScope) {
            const leaseGuard = new LeaseGuard({
              repository: storageRes.value,
              hubPublicKey: hubPublicKeyPem,
              now: nowFn,
            });
            const decision = leaseGuard.checkCorporateAccess({ tenantId: configuredTenantId });
            if (!decision.allowed) {
              allowedScopes = requestedScopes.filter((scope) => scope === 'personal');
              stale = true;
              staleReason = decision.reason;
              staleMessage = decision.message;
            }
          }
        }

        const localRes = await generateLocalSprintSummary({
          storage: storageRes.value,
          repoPath,
          since,
          until,
          projectId: effectiveProjectId,
          scopes: allowedScopes,
          tenantId,
          includeGlobalPersonal: true,
          maxCommits,
          limit,
          stale,
          staleReason,
          staleMessage,
          now: nowFn,
        });
        if (!localRes.ok) {
          return emitError(io, jsonOutput, localRes.error.code, localRes.error.message);
        }

        report = buildLocalReport('offline', localRes.value);
      } finally {
        storageRes.value.close();
      }
    }
  }

  const markdown = formatSprintSummaryMarkdown(report);

  if (outFlag !== undefined) {
    const outPath = path.resolve(io.cwd, outFlag);
    const contentToWrite = jsonOutput
      ? `${JSON.stringify({ ok: true, ...report }, null, 2)}\n`
      : markdown;
    const writeRes = await writeFileAtomic(outPath, contentToWrite);
    if (!writeRes.ok) {
      return emitError(io, jsonOutput, writeRes.error.code, writeRes.error.message);
    }

    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: true, output_file: outPath, ...report }, null, 2)}\n`);
    } else {
      io.stdout(`Summary written to "${outPath}"\n`);
    }
    return EXIT_OK;
  }

  if (jsonOutput) {
    io.stdout(`${JSON.stringify({ ok: true, ...report }, null, 2)}\n`);
  } else {
    io.stdout(markdown);
  }
  return EXIT_OK;
}

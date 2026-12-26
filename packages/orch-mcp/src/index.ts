import * as os from 'node:os';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { generateUlid } from '@memorybox/orch-core';
import type { PlanSpec } from '@memorybox/contracts';
import { CouncilCliAdapter, type CouncilCliAdapterOptions } from '@memorybox/orch-adapters';
import {
  openOrchestratorDb,
  OrchestratorRepository,
  resolveDefaultStateDbPath,
  resolveDefaultOrchestratorHome,
} from '@memorybox/orch-persistence';
import {
  ContextCompilerClient,
  CouncilService,
  buildOfflineFallbackContext,
  checkWorkerEligibilityPreflight,
  deriveOrchestratorRepoId,
  daemonStatus,
  PlanSubmissionService,
  resolveMemoryBoxContextConfig,
  runOrchDoctor,
} from '@memorybox/orch-runtime';
import { HttpTelegramBotApiClient, TelegramHitlBot } from '@memorybox/orch-telegram';
import { redactText } from '@memorybox/redaction';
import { createOrchMcpServer, type OrchDoctorExecutor } from './server.js';

export { createOrchMcpServer, type OrchDoctorExecutor };
export {
  checkBlackboardSpec,
  compilePlanMarkdown,
  factsDigest,
  loadBlackboardPlan,
  policyDigest,
} from './blackboard.js';
export * from './schemas.js';

export function createDefaultCouncilModels(
  env: Readonly<Record<string, string | undefined>> = process.env,
  maskDirs: readonly string[] = [],
): readonly CouncilCliAdapter[] {
  const options: CouncilCliAdapterOptions[] = [
    { provider: 'openai', modelId: env['ORCH_COUNCIL_CODEX_MODEL'] ?? 'gpt-6.2-sol' },
    {
      provider: 'google',
      modelId: 'gemini-4-neon-medium',
      credentialHome: env['ORCH_COUNCIL_AGY_CREDENTIAL_HOME'],
    },
  ];
  if (env['ANTHROPIC_API_KEY']) {
    options.push({
      provider: 'anthropic',
      modelId: env['ORCH_COUNCIL_CLAUDE_MODEL'] ?? 'claude-sonnet-4-6',
    });
  }
  return options.map((option) => new CouncilCliAdapter({ ...option, maskDirs }));
}

function reportError(err: unknown): void {
  process.stderr.write(
    redactText(err instanceof Error ? err.message : String(err)).redacted + '\n',
  );
}

function configuredBot(repo: OrchestratorRepository): TelegramHitlBot | undefined {
  const {
    TELEGRAM_BOT_TOKEN: botToken,
    TELEGRAM_ALLOWED_USER_ID: user,
    TELEGRAM_ALLOWED_CHAT_ID: chat,
  } = process.env;
  if (!botToken || !user || !chat) return undefined;
  if (![user, chat].every((id) => /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)))) {
    throw new Error('Invalid Telegram private allowlist');
  }
  return new TelegramHitlBot({
    repo,
    api: new HttpTelegramBotApiClient({ botToken }),
    allowedUserId: Number(user),
    allowedPrivateChatId: Number(chat),
  });
}

export async function runOrchMcp(args: string[]): Promise<number> {
  if (process.env.MEMORYBOX_ROLE === 'executor') return 1;
  try {
    const { values } = parseArgs({
      args,
      options: { db: { type: 'string' }, home: { type: 'string' } },
    });
    const dbPath = values.db ?? resolveDefaultStateDbPath(values.home);
    const handle = openOrchestratorDb({ dbPath });
    let bot: TelegramHitlBot | undefined;
    try {
      const repo = new OrchestratorRepository(handle.db);
      const { token, socketPath } = resolveMemoryBoxContextConfig(process.env);
      bot = configuredBot(repo);
      const home =
        values.home ??
        (values.db ? path.dirname(path.resolve(values.db)) : resolveDefaultOrchestratorHome());
      const service = new PlanSubmissionService({
        repo,
        orchestratorHome: home,
        contextClient: token ? new ContextCompilerClient({ token, socketPath }) : undefined,
        preflightChecker: () => runOrchDoctor({ orchestratorHome: home, socketPath }),
        workerEligibilityChecker: (plan) =>
          checkWorkerEligibilityPreflight({
            repo,
            orchestratorHome: home,
            checkerMode: plan.checker_mode ?? 'exogenous',
          }),
      });
      const maskDirs = [process.cwd(), path.dirname(path.resolve(dbPath))].filter(
        (dir) => dir !== os.homedir() && dir !== path.parse(dir).root && dir !== os.tmpdir(),
      );
      const council = new CouncilService(repo, createDefaultCouncilModels(process.env, maskDirs));
      const councilSnapshot = async (brief: unknown) => {
        const parsed = brief as {
          problem: string;
          expected_results: string[];
          invariants: string[];
        };
        // A zero base SHA makes this context-only compile independent of repository Git state.
        const baseSha = '0'.repeat(40);
        const workItem = generateUlid();
        const plan: PlanSpec = {
          schema_version: 1,
          plan_id: `council-${workItem}`,
          version: 1,
          repo_path: process.cwd(),
          base_ref: 'HEAD',
          base_sha: baseSha,
          constraints: [],
          authorized_effects: [],
          tasks: [
            {
              id: 'council-context',
              title: 'Council context',
              objective: parsed.problem,
              non_goals: [],
              depends_on: [],
              touches_paths: [],
              forbidden_paths: [],
              acceptance: [],
              authorized_effects: [],
              max_repair_attempts: 0,
              max_wall_minutes: 1,
              max_idle_minutes: 1,
              max_model_calls: 1,
            },
          ],
        };
        const task = plan.tasks[0]!;
        if (!token) return buildOfflineFallbackContext({ plan, task, role: 'planner' });
        return new ContextCompilerClient({ token, socketPath, transportTimeoutMs: 300 }).compile(
          {
            schema_version: 1,
            principal: {
              principal_type: 'orchestrator',
              principal_id: 'orch-council',
              workspace_id: 'local',
            },
            execution: {
              run_id: `council_${workItem}`,
              attempt_id: `att_${workItem}`,
              execution_id: `exec_${workItem}`,
              role: 'planner',
              provider: 'codex',
            },
            work_item: {
              work_item_id: workItem,
              workspace_id: 'local',
              repo_id: deriveOrchestratorRepoId(process.cwd()),
              epoch: null,
              title: 'Council decision',
              touches_paths: [],
            },
            objective: parsed.problem,
            acceptance_criteria: parsed.expected_results,
            repository: { base_sha: baseSha, touches_paths: [] },
            token_budget: 1_500,
            deadline_ms: 300,
            processing_policy: {
              allowed_providers: [],
              local_only: false,
              external_transmission_allowed: true,
            },
          },
          { plan, task, role: 'planner' },
        );
      };
      const server = createOrchMcpServer({
        service,
        repo,
        council,
        councilSnapshot,
        orchestratorHome: home,
      });
      const closed = new Promise<void>((resolve) => {
        server.server.onclose = resolve;
      });
      server.server.onerror = reportError;
      await server.connect(new StdioServerTransport());
      process.stdin.once('end', () => {
        void server.close().catch(reportError);
      });
      bot?.startPolling({
        onError: reportError,
        shouldPoll: () => daemonStatus(home).state === 'stopped',
      });
      await closed;
      return 0;
    } finally {
      try {
        await bot?.stopPolling();
      } finally {
        handle.close();
      }
    }
  } catch (err) {
    reportError(err);
    return 1;
  }
}

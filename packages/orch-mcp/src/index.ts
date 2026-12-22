import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  openOrchestratorDb,
  OrchestratorRepository,
  resolveDefaultStateDbPath,
  resolveDefaultOrchestratorHome,
} from '@memorybox/orch-persistence';
import {
  ContextCompilerClient,
  daemonStatus,
  PlanSubmissionService,
} from '@memorybox/orch-runtime';
import { HttpTelegramBotApiClient, TelegramHitlBot } from '@memorybox/orch-telegram';
import { redactText } from '@memorybox/redaction';
import { createOrchMcpServer } from './server.js';

export { createOrchMcpServer };
export {
  checkBlackboardSpec,
  compilePlanMarkdown,
  factsDigest,
  loadBlackboardPlan,
  policyDigest,
} from './blackboard.js';
export * from './schemas.js';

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
    const handle = openOrchestratorDb({
      dbPath: values.db ?? resolveDefaultStateDbPath(values.home),
    });
    let bot: TelegramHitlBot | undefined;
    try {
      const repo = new OrchestratorRepository(handle.db);
      const { MEMORYBOX_TOKEN: token, MEMORYBOX_SOCKET_PATH: socketPath } = process.env;
      bot = configuredBot(repo);
      const service = new PlanSubmissionService({
        repo,
        contextClient:
          token && socketPath ? new ContextCompilerClient({ token, socketPath }) : undefined,
      });
      const server = createOrchMcpServer({ service, repo });
      const closed = new Promise<void>((resolve) => {
        server.server.onclose = resolve;
      });
      server.server.onerror = reportError;
      await server.connect(new StdioServerTransport());
      process.stdin.once('end', () => {
        void server.close().catch(reportError);
      });
      const home =
        values.home ??
        (values.db ? path.dirname(path.resolve(values.db)) : resolveDefaultOrchestratorHome());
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

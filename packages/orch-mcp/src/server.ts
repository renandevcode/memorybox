import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { CallToolResult, JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { PlanSubmissionService } from '@memorybox/orch-runtime';
import { redactText } from '@memorybox/redaction';
import {
  PlanDraftInputSchema,
  PlanStatusInputSchema,
  PlanSubmitInputSchema,
  PlanValidateInputSchema,
} from './schemas.js';

function safeJson(value: unknown): string {
  return JSON.stringify(value, (_key, field: unknown) =>
    typeof field === 'string' ? redactText(field).redacted : field,
  );
}

class OrchMcpServer extends McpServer {
  override async connect(transport: Transport): Promise<void> {
    // Also cover SDK-generated validation errors and unknown tool names.
    const send = transport.send.bind(transport);
    transport.send = (message, options) =>
      send(JSON.parse(safeJson(message)) as JSONRPCMessage, options);
    await super.connect(transport);
  }
}

function result(value: unknown, isError = false): CallToolResult {
  return { content: [{ type: 'text', text: safeJson(value) }], isError };
}

export function createOrchMcpServer({
  service,
}: {
  readonly service: PlanSubmissionService;
}): McpServer {
  if (process.env.MEMORYBOX_ROLE === 'executor') throw new Error('Executor cannot start orch-mcp');
  const server = new OrchMcpServer({ name: 'orch-mcp', version: '0.1.0' });
  server.registerTool(
    'plan_draft',
    {
      description: 'Draft a PlanSpec v1 from tasks and resolve the Git base. No execution.',
      inputSchema: PlanDraftInputSchema,
    },
    async (input) => result(await service.draft(input)),
  );
  server.registerTool(
    'plan_validate',
    {
      description: 'Validate a PlanSpec v1, DAG, risks and named gates.',
      inputSchema: PlanValidateInputSchema,
    },
    ({ plan }) => result(service.validate(plan)),
  );
  server.registerTool(
    'plan_submit',
    {
      description:
        'Request human approval in Telegram for this exact PlanSpec, or check an existing challenge.',
      inputSchema: PlanSubmitInputSchema,
    },
    async (input) => {
      const submitted = await service.submitFromMcp(input.plan, {
        challengeId: input.challenge_id,
        rawEnvelope: input,
      });
      return result(submitted, submitted.status === 'REJECTED');
    },
  );
  server.registerTool(
    'plan_status',
    {
      description: 'Inspect approval, task runs, outcomes and Level 2 eligibility.',
      inputSchema: PlanStatusInputSchema,
    },
    (input) =>
      result(
        service.getStatus({
          planId: input.plan_id,
          challengeId: input.challenge_id,
          specHash: input.spec_hash,
        }),
      ),
  );
  return server;
}

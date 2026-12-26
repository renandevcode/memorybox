import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CouncilService, PlanSubmissionService } from '@memorybox/orch-runtime';
import type { OrchestratorRepository } from '@memorybox/orch-persistence';
import { createOrchMcpServer, type OrchDoctorExecutor } from '../src/index.js';

export async function connectPlanner(
  service: PlanSubmissionService,
  repo?: OrchestratorRepository,
  council?: CouncilService,
  orchestratorHome?: string,
  doctorExecutor?: OrchDoctorExecutor,
) {
  const server = createOrchMcpServer({
    service,
    repo,
    council,
    orchestratorHome,
    doctorExecutor,
  });
  const client = new Client({ name: 'planner-test', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const response = await client.callTool({ name, arguments: args });
    const content = response.content;
    if (!Array.isArray(content) || content[0]?.type !== 'text')
      throw new Error('Expected MCP text result');
    return JSON.parse(content[0].text) as T;
  }
  return { client, call };
}

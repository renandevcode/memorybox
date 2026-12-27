import {
  ContextBootstrapInputSchema,
  McpContextCompileInputSchema,
  McpSkillsResolveInputSchema,
  MemoryGetInputSchema,
  MemoryHandoffInputSchema,
  MemoryProposeInputSchema,
  MemorySearchInputSchema,
  type Result,
} from '@memorybox/core';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { ShimError } from './errors.js';
import { McpNotesCaptureInputSchema } from './notes-capture-input.js';
import type { DaemonUdsClient } from './uds-client.js';

export interface McpShimServerOptions {
  readonly client: DaemonUdsClient;
  readonly name?: string;
  readonly version?: string;
}

function toMcpToolResult<T>(result: Result<T, ShimError>): CallToolResult {
  if (result.ok) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(result.value),
        },
      ],
    };
  }

  const errorBody = {
    code: result.error.daemonCode ?? result.error.code,
    message: result.error.message,
    ...(result.error.details !== undefined ? { details: result.error.details } : {}),
  };

  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify(errorBody),
      },
    ],
  };
}

/**
 * Creates a thin MCP stdio server exposing the 5 Sprint 1 tools.
 * Never opens SQLite or reads Markdown vault files directly (Invariant 1).
 */
export function createMcpShimServer(options: McpShimServerOptions): McpServer {
  const server = new McpServer({
    name: options.name ?? 'memorybox-mcp-shim',
    version: options.version ?? '0.1.0',
  });

  const { client } = options;

  server.tool(
    'context_bootstrap',
    'Compile repository bootstrap context (handoff, contested alerts, and delta memory cards) within the hard 1500-token budget and record a MemoryReceipt.',
    ContextBootstrapInputSchema.shape,
    async (args) => {
      const result = await client.contextBootstrap(args);
      return toMcpToolResult(result);
    },
  );

  server.tool(
    'memory_search',
    'Search active memory cards using SQLite FTS5 filtered by authenticated session scope and ACL before LIMIT.',
    MemorySearchInputSchema.shape,
    async (args) => {
      const result = await client.memorySearch(args);
      return toMcpToolResult(result);
    },
  );

  server.tool(
    'memory_get',
    'Expand a specific active MemoryItem by ULID with provenance metadata.',
    MemoryGetInputSchema.shape,
    async (args) => {
      const result = await client.memoryGet(args);
      return toMcpToolResult(result);
    },
  );

  server.tool(
    'memory_propose',
    'Store a personal memory item (active) or propose a project/org memory item into human approval quarantine (proposed).',
    MemoryProposeInputSchema.shape,
    async (args) => {
      const result = await client.memoryPropose(args);
      return toMcpToolResult(result);
    },
  );

  server.tool(
    'memory_handoff',
    'Record an explicit handoff summary and next steps for seamless Claude Code <-> Codex <-> Antigravity switching.',
    MemoryHandoffInputSchema.shape,
    async (args) => {
      const result = await client.memoryHandoff(args);
      return toMcpToolResult(result);
    },
  );

  server.tool(
    'context_compile',
    'Compile task-oriented surgical context (applicable policies, anchored decisions, and code.db snippets) with strict session ACL enforcement and explicit abstention when nothing applies.',
    McpContextCompileInputSchema.shape,
    async (args) => {
      const result = await client.contextCompile(args);
      return toMcpToolResult(result);
    },
  );

  server.tool(
    'notes_capture',
    'Capture a personal observation note (redacted, scope personal). Agents cannot declare authority, channel or human approval; notes are observations only (SEC-003).',
    McpNotesCaptureInputSchema.shape,
    async (args) => {
      const result = await client.notesCapture(args);
      return toMcpToolResult(result);
    },
  );

  server.tool(
    'skills_resolve',
    'Discover verified Skill Packs progressively (mode="catalog" returns name/description/scope/version only) or load full verified content for a selected skill (mode="full").',
    McpSkillsResolveInputSchema.shape,
    async (args) => {
      const result = await client.skillsResolve(args);
      return toMcpToolResult(result);
    },
  );

  return server;
}

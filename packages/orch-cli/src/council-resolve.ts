import * as readline from 'node:readline/promises';
import { OrchestratorRepository, openOrchestratorDb } from '@memorybox/orch-persistence';
import { CouncilService } from '@memorybox/orch-runtime';

/**
 * Resolução humana de uma sessão do Conselho (confirmação FORA DE BANDA).
 *
 * O `council_resolve` do MCP NÃO grava a decisão: agentes não têm TTY nem acesso ao
 * prompt do humano. Esta é a única via que grava `RESOLVED` e exige:
 *  1) stdin/stdout TTY interativo (um agente via Bash não tem TTY);
 *  2) digitação do `session_id` exato como confirmação.
 * Silêncio, EOF ou divergência = recusa (fail-closed).
 */
export interface CouncilResolveInput {
  readonly dbPath: string;
  readonly sessionId: string;
  readonly choice: string;
  readonly justification: string;
  readonly memoryBoxRule?: {
    readonly title: string;
    readonly bodyMd: string;
    readonly relatedPaths: readonly string[];
  };
  readonly isInteractive: boolean;
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
}

export type CouncilResolveOutcome =
  | { readonly status: 'resolved'; readonly exitCode: 0; readonly resolution: unknown }
  | { readonly status: 'refused'; readonly exitCode: 1 | 2; readonly message: string };

export async function runCouncilResolveCli(
  input: CouncilResolveInput,
): Promise<CouncilResolveOutcome> {
  if (!input.isInteractive) {
    return {
      status: 'refused',
      exitCode: 2,
      message:
        'Resolução do Conselho exige terminal interativo (confirmação humana fora de banda). Nada foi gravado.',
    };
  }

  const rl = readline.createInterface({ input: input.input, output: input.output });
  // Fail-closed: EOF/close before an answer is a refusal, never a silent confirmation.
  const answer = await new Promise<string | null>((resolve) => {
    rl.once('close', () => resolve(null));
    rl.question(
      `Confirme digitando o session_id exato (${input.sessionId}) para registrar a decisão: `,
    ).then(
      (text) => resolve(text),
      () => resolve(null),
    );
  });
  rl.close();
  if (answer === null) {
    return {
      status: 'refused',
      exitCode: 1,
      message: 'Confirmação não recebida. Nada foi gravado.',
    };
  }
  const typed = answer.trim();

  if (typed !== input.sessionId) {
    return {
      status: 'refused',
      exitCode: 1,
      message: 'Confirmação não confere com o session_id. Nada foi gravado.',
    };
  }

  const handle = openOrchestratorDb({ dbPath: input.dbPath });
  try {
    const repo = new OrchestratorRepository(handle.db);
    const service = new CouncilService(repo, []);
    const resolution = service.resolve({
      sessionId: input.sessionId,
      choice: input.choice,
      justification: input.justification,
      memoryBoxRule: input.memoryBoxRule,
    });
    return { status: 'resolved', exitCode: 0, resolution };
  } catch (error) {
    return {
      status: 'refused',
      exitCode: 1,
      message: error instanceof Error ? error.message : 'Não foi possível registrar a decisão.',
    };
  } finally {
    handle.close();
  }
}

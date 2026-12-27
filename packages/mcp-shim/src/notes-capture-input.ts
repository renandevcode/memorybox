import { NotesCaptureInputSchema } from '@memorybox/core';

/**
 * Entrada MCP de `notes_capture` (SEC-003).
 * O agente NÃO declara autoridade (`authority`), canal (`channel`) nem `human_message_id`:
 * o daemon deriva o canal da credencial autenticada e rebaixa a `observation`.
 */
export const McpNotesCaptureInputSchema = NotesCaptureInputSchema.omit({
  authority: true,
  channel: true,
  human_message_id: true,
});

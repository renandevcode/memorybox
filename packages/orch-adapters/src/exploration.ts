import { redactText } from '@memorybox/redaction';

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
const explorationTools = new Set(['Read', 'Glob', 'Grep', 'LS']);
const observableTools = new Set([
  ...explorationTools,
  'Edit',
  'MultiEdit',
  'Write',
  'NotebookEdit',
  'TodoWrite',
]);
interface Sample {
  readonly calls: number;
  readonly estimatedTokens: number;
}
export function readClaudeExploration(stdout: string): { result: string; sample: Sample | null } {
  const uses = new Map<string, string>();
  const results = new Map<string, number>();
  let envelope = '';
  let valid = true;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let event;
    try {
      event = object(JSON.parse(line));
    } catch {
      valid = false;
      continue;
    }
    if (event?.['type'] === 'result') {
      if (envelope) valid = false;
      envelope = line;
    }
    const msg = object(event?.['message']);
    const content: unknown[] = Array.isArray(msg?.['content']) ? msg['content'] : [];
    for (const item of content) {
      const block = object(item);
      if (
        block?.['type'] === 'tool_use' &&
        typeof block['id'] === 'string' &&
        typeof block['name'] === 'string'
      ) {
        uses.set(block['id'], block['name']);
        if (!observableTools.has(block['name'])) valid = false;
      }
      if (block?.['type'] === 'tool_result' && typeof block['tool_use_id'] === 'string') {
        const text =
          typeof block['content'] === 'string'
            ? block['content']
            : JSON.stringify(block['content'] ?? '');
        results.set(
          block['tool_use_id'],
          Math.ceil(Buffer.byteLength(redactText(text).redacted, 'utf8') / 4),
        );
      }
    }
  }
  const observed = [...uses].filter(([, name]) => explorationTools.has(name));
  if (!envelope || observed.some(([id]) => !results.has(id))) valid = false;
  return {
    result: envelope,
    sample: valid
      ? {
          calls: observed.length,
          estimatedTokens: observed.reduce((sum, [id]) => sum + results.get(id)!, 0),
        }
      : null,
  };
}

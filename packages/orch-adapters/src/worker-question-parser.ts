import { WorkerQuestionSchema, type WorkerQuestion } from '@memorybox/contracts';

function tryParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractCandidateJsonStrings(text: string): string[] {
  const candidates: string[] = [];
  const trimmed = text.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    candidates.push(trimmed);
  }

  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(text)) !== null) {
    const inner = match[1]?.trim();
    if (inner !== undefined && inner.startsWith('{')) {
      candidates.push(inner);
    }
  }

  return candidates;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Extracts and validates a structured `NEEDS_DECISION` `WorkerQuestion` from a headless
 * Maker's response text. Returns `null` if the response is a normal completion.
 */
export function extractWorkerQuestionFromText(
  responseText: string,
  executionId: string,
): WorkerQuestion | null {
  if (!responseText.includes('NEEDS_DECISION') && !responseText.includes('question_id')) {
    return null;
  }

  for (const candidate of extractCandidateJsonStrings(responseText)) {
    const parsed = tryParseJson(candidate);
    if (!isRecord(parsed)) continue;

    let rawQuestion: unknown = null;
    if (parsed['status'] === 'NEEDS_DECISION' && isRecord(parsed['question'])) {
      rawQuestion = { ...parsed['question'], execution_id: executionId };
    } else if (parsed['status'] === 'NEEDS_DECISION' && typeof parsed['question_id'] === 'string') {
      rawQuestion = { ...parsed, execution_id: executionId };
    } else if (
      typeof parsed['question_id'] === 'string' &&
      Array.isArray(parsed['options']) &&
      typeof parsed['question'] === 'string'
    ) {
      rawQuestion = { ...parsed, execution_id: executionId };
    }

    if (rawQuestion !== null) {
      const validated = WorkerQuestionSchema.safeParse(rawQuestion);
      if (validated.success) {
        return validated.data;
      }
    }
  }

  return null;
}

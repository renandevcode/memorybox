/**
 * Pure, idempotent upsert of the Memory Box managed block inside an AGENTS.md-style file.
 * Content outside the markers is preserved byte-for-byte. Malformed marker layouts are
 * refused (never guessed), so a hand-edited file cannot be silently corrupted.
 */

export const AGENTS_BLOCK_START = '<!-- memorybox:start -->';
export const AGENTS_BLOCK_END = '<!-- memorybox:end -->';

export class AgentsBlockError extends Error {
  readonly code: 'MALFORMED_MARKERS';
  constructor(message: string) {
    super(message);
    this.name = 'AgentsBlockError';
    this.code = 'MALFORMED_MARKERS';
  }
}

export function renderManagedBlock(body: string): string {
  const trimmed = body.replace(/\s+$/g, '');
  return `${AGENTS_BLOCK_START}\n${trimmed}\n${AGENTS_BLOCK_END}`;
}

export type AgentsUpsertAction = 'created' | 'appended' | 'replaced' | 'unchanged';

export function upsertManagedBlock(
  existing: string | null,
  body: string,
): { readonly text: string; readonly action: AgentsUpsertAction } {
  const block = renderManagedBlock(body);

  if (existing === null || existing.trim().length === 0) {
    return { text: `${block}\n`, action: 'created' };
  }

  const startCount = countOccurrences(existing, AGENTS_BLOCK_START);
  const endCount = countOccurrences(existing, AGENTS_BLOCK_END);

  if (startCount === 0 && endCount === 0) {
    const separator = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
    return { text: `${existing}${separator}${block}\n`, action: 'appended' };
  }

  if (startCount !== 1 || endCount !== 1) {
    throw new AgentsBlockError(
      `Marcadores memorybox malformados (start=${startCount}, end=${endCount}); esperado exatamente 1 de cada.`,
    );
  }

  const startIdx = existing.indexOf(AGENTS_BLOCK_START);
  const endIdx = existing.indexOf(AGENTS_BLOCK_END);
  if (endIdx < startIdx) {
    throw new AgentsBlockError('Marcador memorybox:end aparece antes de memorybox:start.');
  }

  const before = existing.slice(0, startIdx);
  const after = existing.slice(endIdx + AGENTS_BLOCK_END.length);
  const text = `${before}${block}${after}`;
  return { text, action: text === existing ? 'unchanged' : 'replaced' };
}

/**
 * Removes exactly one managed block (markers inclusive). Returns the input unchanged when
 * no well-formed block exists. Never touches content outside the markers.
 */
export function removeManagedBlock(existing: string): {
  readonly text: string;
  readonly removed: boolean;
} {
  const startCount = countOccurrences(existing, AGENTS_BLOCK_START);
  const endCount = countOccurrences(existing, AGENTS_BLOCK_END);
  if (startCount !== 1 || endCount !== 1) {
    if (startCount === 0 && endCount === 0) {
      return { text: existing, removed: false };
    }
    throw new AgentsBlockError(
      `Marcadores memorybox malformados (start=${startCount}, end=${endCount}); remoção recusada.`,
    );
  }
  const startIdx = existing.indexOf(AGENTS_BLOCK_START);
  const endIdx = existing.indexOf(AGENTS_BLOCK_END);
  if (endIdx < startIdx) {
    throw new AgentsBlockError('Marcador memorybox:end aparece antes de memorybox:start.');
  }
  const before = existing.slice(0, startIdx).replace(/\n{2,}$/, '\n');
  let after = existing.slice(endIdx + AGENTS_BLOCK_END.length);
  if (after.startsWith('\n')) {
    after = after.slice(1);
  }
  const joined =
    before.length > 0 && after.length > 0 && !before.endsWith('\n')
      ? `${before}\n${after}`
      : `${before}${after}`;
  return { text: joined, removed: true };
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count += 1;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

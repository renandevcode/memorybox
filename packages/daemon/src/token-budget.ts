const CHARS_PER_TOKEN_CONSERVATIVE = 3.5;

/**
 * Conservative deterministic token estimator for JSON payloads.
 * Uses UTF-8 byte length / 3.5 so Portuguese text, code identifiers, and JSON punctuation
 * are never undercounted against the hard <= 1500 bootstrap budget.
 */
export function estimateJsonTokens(value: unknown): number {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    return 0;
  }
  const bytes = Buffer.byteLength(serialized, 'utf8');
  return Math.ceil(bytes / CHARS_PER_TOKEN_CONSERVATIVE);
}

/**
 * Conservative deterministic token estimator for Markdown documents (e.g. compiled Constitution).
 * Uses UTF-8 byte length / 3.5 to match the JSON bootstrap estimator.
 */
export function estimateMarkdownTokens(markdown: string): number {
  if (markdown.length === 0) {
    return 0;
  }
  const bytes = Buffer.byteLength(markdown, 'utf8');
  return Math.ceil(bytes / CHARS_PER_TOKEN_CONSERVATIVE);
}

export function truncateText(input: string, maxChars: number): string {
  const normalized = input.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  if (maxChars <= 1) {
    return normalized.slice(0, Math.max(0, maxChars));
  }
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Deterministically derives a concise summary (<= 280 chars) from Markdown body,
 * falling back to title if body has no extractable text.
 */
export function deriveSummaryFromBody(bodyMd: string, fallbackTitle: string): string {
  const lines = bodyMd
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^#{1,6}\s+/, '')
        .replace(/^[-*+]\s+/, '')
        .trim(),
    )
    .filter((line) => line.length > 0 && !line.startsWith('```'));

  const candidate = lines[0] ?? fallbackTitle;
  const result = truncateText(candidate, 280);
  return result.length > 0 ? result : truncateText(fallbackTitle, 280);
}

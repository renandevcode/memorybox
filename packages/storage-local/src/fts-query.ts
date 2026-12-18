const TOKEN_REGEX = /[\p{L}\p{N}_]+/gu;

export function buildFts5Query(rawQuery: string): string | null {
  const matches = rawQuery.match(TOKEN_REGEX);
  if (matches === null || matches.length === 0) {
    return null;
  }

  const seen = new Set<string>();
  const terms: string[] = [];

  for (const token of matches) {
    const normalized = token.toLowerCase();
    if (seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    const escaped = token.replace(/"/g, '""');
    terms.push(`"${escaped}"`);
  }

  return terms.length > 0 ? terms.join(' AND ') : null;
}

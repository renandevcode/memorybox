const TOKEN_REGEX = /[\p{L}\p{N}_]+/gu;
const SIMPLE_ALNUM_REGEX = /^[\p{L}\p{N}]+$/u;
const WORD_SPLIT_REGEX = /[\p{L}\p{N}]+/gu;

const STOPWORDS = new Set<string>([
  // Portuguese (normalized without diacritics)
  'a',
  'o',
  'as',
  'os',
  'um',
  'uma',
  'uns',
  'umas',
  'de',
  'da',
  'do',
  'das',
  'dos',
  'em',
  'no',
  'na',
  'nos',
  'nas',
  'para',
  'pra',
  'por',
  'com',
  'sem',
  'sobre',
  'entre',
  'ate',
  'apos',
  'antes',
  'contra',
  'desde',
  'sob',
  'que',
  'qual',
  'quais',
  'como',
  'onde',
  'quando',
  'porque',
  'pq',
  'quem',
  'quanto',
  'quanta',
  'quantos',
  'quantas',
  'e',
  'ou',
  'mas',
  'se',
  'nem',
  'tambem',
  'ainda',
  'ja',
  'so',
  'apenas',
  'muito',
  'mais',
  'menos',
  'nao',
  'sim',
  'ser',
  'estar',
  'ter',
  'haver',
  'eh',
  'sao',
  'era',
  'foi',
  'foram',
  'esta',
  'estao',
  'estava',
  'tem',
  'pode',
  'podem',
  'podemos',
  'deve',
  'devem',
  'devemos',
  'fazer',
  'faz',
  'funciona',
  'funcionam',
  'usar',
  'usa',
  'usamos',
  'usando',
  'este',
  'estes',
  'estas',
  'esse',
  'essa',
  'esses',
  'essas',
  'isso',
  'isto',
  'aquele',
  'aquela',
  'aquilo',
  'nosso',
  'nossa',
  'nossos',
  'nossas',
  'meu',
  'minha',
  'seu',
  'sua',
  'ao',
  'aos',
  'pelo',
  'pela',
  'pelos',
  'pelas',
  'num',
  'numa',
  'dele',
  'dela',
  'aqui',
  'ali',
  'la',
  'todo',
  'toda',
  'todos',
  'todas',
  'outro',
  'outra',
  'outros',
  'outras',
  'mesmo',
  'mesma',
  'qualquer',
  'cada',

  // English
  'an',
  'the',
  'and',
  'or',
  'but',
  'if',
  'in',
  'on',
  'at',
  'to',
  'for',
  'of',
  'with',
  'by',
  'from',
  'into',
  'about',
  'over',
  'after',
  'before',
  'between',
  'through',
  'during',
  'without',
  'under',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'have',
  'has',
  'had',
  'do',
  'does',
  'did',
  'can',
  'could',
  'should',
  'would',
  'may',
  'might',
  'must',
  'will',
  'shall',
  'what',
  'why',
  'how',
  'where',
  'when',
  'which',
  'who',
  'whom',
  'whose',
  'that',
  'this',
  'these',
  'those',
  'it',
  'its',
  'we',
  'our',
  'us',
  'you',
  'your',
  'they',
  'their',
  'them',
  'not',
  'only',
  'also',
  'still',
  'just',
  'very',
  'more',
  'most',
  'some',
  'use',
  'used',
  'using',
]);

export interface SearchQueryTerm {
  readonly raw: string;
  readonly normalized: string;
  readonly stem: string | null;
  readonly hasUnderscore: boolean;
}

export interface RelaxedFts5Query {
  readonly ftsQuery: string;
  readonly terms: readonly SearchQueryTerm[];
  readonly minMatchedTerms: number;
}

export function normalizeSearchText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();
}

function escapeFtsPhrase(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

function computePrefixStem(normalized: string, hasUnderscore: boolean): string | null {
  if (hasUnderscore || !SIMPLE_ALNUM_REGEX.test(normalized) || normalized.length < 5) {
    return null;
  }

  let stem = normalized;

  if (
    (normalized.endsWith('oes') || normalized.endsWith('aes') || normalized.endsWith('eis')) &&
    normalized.length >= 6
  ) {
    stem = normalized.slice(0, -3);
  } else if (normalized.endsWith('ies') && normalized.length >= 6) {
    stem = normalized.slice(0, -3);
  } else if (
    normalized.endsWith('es') &&
    normalized.length >= 7 &&
    /(?:r|z|n|l)es$/.test(normalized)
  ) {
    stem = normalized.slice(0, -2);
  } else if (
    normalized.endsWith('s') &&
    !normalized.endsWith('ss') &&
    !normalized.endsWith('us') &&
    !normalized.endsWith('is') &&
    normalized.length >= 5
  ) {
    stem = normalized.slice(0, -1);
  }

  return stem.length >= 4 && SIMPLE_ALNUM_REGEX.test(stem) ? stem : null;
}

export function extractSearchTerms(rawQuery: string): readonly SearchQueryTerm[] {
  const matches = rawQuery.match(TOKEN_REGEX);
  if (matches === null || matches.length === 0) {
    return [];
  }

  const seen = new Set<string>();
  const terms: SearchQueryTerm[] = [];

  for (const raw of matches) {
    const normalized = normalizeSearchText(raw);
    if (normalized.length === 0 || STOPWORDS.has(normalized) || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    const hasUnderscore = raw.includes('_');
    terms.push({
      raw,
      normalized,
      stem: computePrefixStem(normalized, hasUnderscore),
      hasUnderscore,
    });
  }

  return terms;
}

/**
 * Stage 1 (high-precision) FTS5 query: joins all non-stopword content tokens with AND.
 * Returns null safely for empty, punctuation-only, or stopword-only queries.
 */
export function buildFts5Query(rawQuery: string): string | null {
  const terms = extractSearchTerms(rawQuery);
  if (terms.length === 0) {
    return null;
  }

  return terms.map((term) => escapeFtsPhrase(term.raw)).join(' AND ');
}

/**
 * Stage 2 (relaxed fallback) FTS5 query: used only when Stage 1 returns 0 results and
 * there are at least 2 content tokens. Pairs FTS5 OR + safe prefix stemming with a
 * deterministic minimum distinct-term coverage threshold (>= 2 and >= 50%).
 */
export function buildRelaxedFts5Query(rawQuery: string): RelaxedFts5Query | null {
  const terms = extractSearchTerms(rawQuery);
  if (terms.length < 2) {
    return null;
  }

  const clauses: string[] = [];
  for (const term of terms) {
    if (term.stem !== null) {
      clauses.push(`${escapeFtsPhrase(term.stem)}*`);
    } else {
      clauses.push(escapeFtsPhrase(term.raw));
    }
  }

  return {
    ftsQuery: clauses.join(' OR '),
    terms,
    minMatchedTerms: Math.max(2, Math.ceil(terms.length * 0.5)),
  };
}

export function countMatchedSearchTerms(
  searchableText: string,
  terms: readonly SearchQueryTerm[],
): number {
  if (terms.length === 0) {
    return 0;
  }

  const normalizedDoc = normalizeSearchText(searchableText);
  const words = normalizedDoc.match(WORD_SPLIT_REGEX) ?? [];
  const wordSet = new Set<string>(words);

  let matched = 0;
  for (const term of terms) {
    if (term.hasUnderscore) {
      const spacePhrase = term.normalized.replace(/_+/g, ' ');
      if (normalizedDoc.includes(term.normalized) || normalizedDoc.includes(spacePhrase)) {
        matched += 1;
        continue;
      }
      const parts = term.normalized.split('_').filter((part) => part.length > 0);
      if (parts.length > 0 && parts.every((part) => wordSet.has(part))) {
        matched += 1;
      }
      continue;
    }

    if (wordSet.has(term.normalized)) {
      matched += 1;
      continue;
    }

    if (term.stem !== null) {
      const prefix = term.stem;
      let prefixHit = false;
      for (const word of wordSet) {
        if (word.startsWith(prefix)) {
          prefixHit = true;
          break;
        }
      }
      if (prefixHit) {
        matched += 1;
      }
    }
  }

  return matched;
}

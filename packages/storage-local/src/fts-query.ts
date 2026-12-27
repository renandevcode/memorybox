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
  'posso',
  'acontece',
  'acontecer',
  'nunca',
  'devo',
  'preciso',
  'deixar',
  'qualquer',
  'cada',
  'todo',
  'toda',
  'todos',
  'todas',
  'algum',
  'alguma',
  'alguns',
  'algumas',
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
  readonly minWeightedCoverage: number;
}

/** Piso de termos casados no fallback relaxado (um termo genérico sozinho não basta). */
export const RELAXED_MIN_MATCHED_TERMS = 2;
/** Cobertura mínima, ponderada por IDF, dos termos da consulta no fallback relaxado. */
export const RELAXED_MIN_WEIGHTED_COVERAGE = 0.34;

export interface SearchableDocumentFields {
  readonly title: string;
  readonly summary: string;
  readonly bodyMd: string;
  readonly relatedPathsJson: string;
}

export interface IsolatedBm25CorpusStats {
  readonly totalDocs: number;
  readonly avgDocTokens: number;
  readonly termDocFrequencies: ReadonlyMap<string, number>;
}

export const FTS_COLUMN_WEIGHTS = {
  title: 4.0,
  summary: 2.0,
  bodyMd: 1.0,
  relatedPathsJson: 1.5,
} as const;

export const BM25_K1 = 1.2;
export const BM25_B = 0.75;

export function normalizeSearchText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();
}

export function tokenizeSearchField(text: string): readonly string[] {
  const normalized = normalizeSearchText(text);
  return normalized.match(WORD_SPLIT_REGEX) ?? [];
}

export function countDocumentSearchTokens(doc: SearchableDocumentFields): number {
  return (
    tokenizeSearchField(doc.title).length +
    tokenizeSearchField(doc.summary).length +
    tokenizeSearchField(doc.bodyMd).length +
    tokenizeSearchField(doc.relatedPathsJson).length
  );
}

function escapeFtsPhrase(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

export function buildFts5TermClause(term: SearchQueryTerm, allowStemPrefix: boolean): string {
  if (allowStemPrefix && term.stem !== null) {
    return `${escapeFtsPhrase(term.stem)}*`;
  }
  return escapeFtsPhrase(term.raw);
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

  return terms.map((term) => buildFts5TermClause(term, false)).join(' AND ');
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

  const clauses = terms.map((term) => buildFts5TermClause(term, true));

  return {
    ftsQuery: clauses.join(' OR '),
    terms,
    // Regra por contagem (contrato anterior: metade dos termos, piso de 2).
    minMatchedTerms: Math.max(RELAXED_MIN_MATCHED_TERMS, Math.ceil(terms.length * 0.5)),
    minWeightedCoverage: RELAXED_MIN_WEIGHTED_COVERAGE,
  };
}

function countTermOccurrencesInTokens(
  tokens: readonly string[],
  term: SearchQueryTerm,
  allowStemPrefix: boolean,
): number {
  if (tokens.length === 0) {
    return 0;
  }

  if (term.hasUnderscore) {
    const parts = term.normalized.split('_').filter((part) => part.length > 0);
    if (parts.length === 0) {
      return 0;
    }
    if (parts.length === 1) {
      const target = parts[0]!;
      let count = 0;
      for (const token of tokens) {
        if (token === target) {
          count += 1;
        }
      }
      return count;
    }

    let phraseCount = 0;
    const limit = tokens.length - parts.length;
    for (let i = 0; i <= limit; i += 1) {
      let allMatch = true;
      for (let j = 0; j < parts.length; j += 1) {
        if (tokens[i + j] !== parts[j]) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        phraseCount += 1;
      }
    }
    if (phraseCount > 0 || !allowStemPrefix) {
      return phraseCount;
    }

    let minPartCount = Number.POSITIVE_INFINITY;
    for (const part of parts) {
      let partCount = 0;
      for (const token of tokens) {
        if (token === part) {
          partCount += 1;
        }
      }
      if (partCount === 0) {
        return 0;
      }
      if (partCount < minPartCount) {
        minPartCount = partCount;
      }
    }
    return Number.isFinite(minPartCount) ? minPartCount : 0;
  }

  let count = 0;
  const stem = allowStemPrefix ? term.stem : null;
  for (const token of tokens) {
    if (token === term.normalized) {
      count += 1;
    } else if (stem !== null && token.startsWith(stem)) {
      count += 0.9;
    }
  }
  return count;
}

/**
 * Deterministic BM25 scorer computed strictly over an already-authorized, active, and
 * temporally-valid corpus boundary. Never reads global FTS5 IDF/BM25 statistics.
 */
export function scoreDocumentIsolatedBm25(
  doc: SearchableDocumentFields,
  terms: readonly SearchQueryTerm[],
  stats: IsolatedBm25CorpusStats,
  options: { readonly allowStemPrefix?: boolean } = {},
): number {
  if (terms.length === 0) {
    return 0;
  }

  const allowStemPrefix = options.allowStemPrefix === true;
  const titleTokens = tokenizeSearchField(doc.title);
  const summaryTokens = tokenizeSearchField(doc.summary);
  const bodyTokens = tokenizeSearchField(doc.bodyMd);
  const pathsTokens = tokenizeSearchField(doc.relatedPathsJson);

  const docLen = titleTokens.length + summaryTokens.length + bodyTokens.length + pathsTokens.length;
  const avgdl = Math.max(1, stats.avgDocTokens);
  const totalDocs = Math.max(1, stats.totalDocs);
  const lengthNorm = 1 - BM25_B + BM25_B * (Math.max(1, docLen) / avgdl);

  let score = 0;
  for (const term of terms) {
    const tf =
      FTS_COLUMN_WEIGHTS.title * countTermOccurrencesInTokens(titleTokens, term, allowStemPrefix) +
      FTS_COLUMN_WEIGHTS.summary *
        countTermOccurrencesInTokens(summaryTokens, term, allowStemPrefix) +
      FTS_COLUMN_WEIGHTS.bodyMd * countTermOccurrencesInTokens(bodyTokens, term, allowStemPrefix) +
      FTS_COLUMN_WEIGHTS.relatedPathsJson *
        countTermOccurrencesInTokens(pathsTokens, term, allowStemPrefix);

    if (tf <= 0) {
      continue;
    }

    const rawDf = stats.termDocFrequencies.get(term.normalized) ?? 0;
    const df = Math.max(0, Math.min(totalDocs, rawDf));
    const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
    score += idf * ((tf * (BM25_K1 + 1)) / (tf + BM25_K1 * lengthNorm));
  }

  return Math.round(score * 1e12) / 1e12;
}

/** Chaves normalizadas dos termos casados no texto (mesma semântica de casamento de antes). */
export function matchedSearchTermKeys(
  searchableText: string,
  terms: readonly SearchQueryTerm[],
): Set<string> {
  const matchedKeys = new Set<string>();
  if (terms.length === 0) {
    return matchedKeys;
  }

  const normalizedDoc = normalizeSearchText(searchableText);
  const words = normalizedDoc.match(WORD_SPLIT_REGEX) ?? [];
  const wordSet = new Set<string>(words);

  for (const term of terms) {
    if (term.hasUnderscore) {
      const spacePhrase = term.normalized.replace(/_+/g, ' ');
      if (normalizedDoc.includes(term.normalized) || normalizedDoc.includes(spacePhrase)) {
        matchedKeys.add(term.normalized);
        continue;
      }
      const parts = term.normalized.split('_').filter((part) => part.length > 0);
      if (parts.length > 0 && parts.every((part) => wordSet.has(part))) {
        matchedKeys.add(term.normalized);
      }
      continue;
    }

    if (wordSet.has(term.normalized)) {
      matchedKeys.add(term.normalized);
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
        matchedKeys.add(term.normalized);
      }
    }
  }

  return matchedKeys;
}

export function countMatchedSearchTerms(
  searchableText: string,
  terms: readonly SearchQueryTerm[],
): number {
  return matchedSearchTermKeys(searchableText, terms).size;
}

/**
 * Aceite do fallback relaxado (união de duas regras, ambas com piso de 2 termos casados):
 *  - contagem: casa pelo menos `minMatchedTerms` (metade dos termos) — contrato anterior;
 *  - cobertura ponderada por IDF >= `minWeightedCoverage` — recupera consultas longas em que
 *    poucos termos reais casam, sem que termo ausente do corpus dilua a cobertura do resto.
 */
export function relaxedMatchAccepted(
  relaxed: RelaxedFts5Query,
  matchedCount: number,
  coverage: number,
): boolean {
  if (matchedCount < RELAXED_MIN_MATCHED_TERMS) {
    return false;
  }
  if (matchedCount >= relaxed.minMatchedTerms) {
    return true;
  }
  return coverage >= relaxed.minWeightedCoverage;
}

/** IDF estilo BM25 (sempre positivo). df = documentos autorizados que contêm o termo. */
export function idfWeight(df: number, totalDocs: number): number {
  return Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
}

/**
 * Fração do peso IDF total da consulta coberta pelos termos casados. Termo ausente do corpus
 * tem peso alto e conta como não coberto: palavra rara sem casamento derruba a cobertura.
 */
export function weightedCoverage(
  terms: readonly SearchQueryTerm[],
  matchedKeys: ReadonlySet<string>,
  termDocFrequencies: ReadonlyMap<string, number>,
  totalDocs: number,
): number {
  let total = 0;
  let hit = 0;
  for (const term of terms) {
    const weight = idfWeight(termDocFrequencies.get(term.normalized) ?? 0, totalDocs);
    total += weight;
    if (matchedKeys.has(term.normalized)) {
      hit += weight;
    }
  }
  return total > 0 ? hit / total : 0;
}

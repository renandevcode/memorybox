/**
 * Candidate extraction for silent capture (Etapa 2a). Pure and deterministic: no I/O, no network,
 * no LLM. Consumers depend on the `CandidateExtractor` interface so an external extractor can be
 * injected without changing the pipeline (tests always use the heuristic one).
 */
export type CaptureEpistemicType = 'decision' | 'gotcha' | 'observation';

export interface CaptureCandidate {
  readonly title: string;
  readonly body: string;
  readonly epistemic_type: CaptureEpistemicType;
}

export interface CandidateExtractor {
  readonly id: string;
  extract(text: string): readonly CaptureCandidate[];
}

export const CAPTURE_MIN_CANDIDATE_CHARS = 40;
export const CAPTURE_MAX_CANDIDATE_CHARS = 600;
export const CAPTURE_TITLE_MAX_CHARS = 120;

const MARKERS: ReadonlyArray<{ readonly re: RegExp; readonly type: CaptureEpistemicType }> = [
  { re: /^(decis[ãa]o|decidimos|decidi|decided|decision)\s*[:\-–]\s*/i, type: 'decision' },
  {
    re: /^(li[çc][ãa]o|aprendizado|lesson|gotcha|armadilha|cuidado|warning|n[ãa]o fa[çc]a|never|do not|don't)\s*[:\-–]?\s*/i,
    type: 'gotcha',
  },
  {
    re: /^(fato|fact|observa[çc][ãa]o|observation|descoberta|found)\s*[:\-–]\s*/i,
    type: 'observation',
  },
];

const TRIVIAL_LINE_PATTERNS: readonly RegExp[] = [
  /^(oi|ol[áa]|obrigad[oa]|thanks?|ok|beleza|tudo bem|bom dia|boa noite)\b/i,
  /^\[(info|debug|warn|error|trace)\]/i,
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/,
  /^(npm|pnpm|yarn) (err|warn)/i,
  /^at .+:\d+:\d+\)?$/,
];

/** Lines that are greetings, log noise or otherwise ephemeral are never candidates. */
export function isTrivialCaptureLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < CAPTURE_MIN_CANDIDATE_CHARS) return true;
  return TRIVIAL_LINE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export class HeuristicCandidateExtractor implements CandidateExtractor {
  public readonly id = 'heuristic-v1';

  public extract(text: string): readonly CaptureCandidate[] {
    const out: CaptureCandidate[] = [];
    const seen = new Set<string>();
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim();
      if (isTrivialCaptureLine(line)) continue;
      const marker = MARKERS.find((entry) => entry.re.test(line));
      if (marker === undefined) continue;
      const body = line.slice(0, CAPTURE_MAX_CANDIDATE_CHARS);
      const stripped = line.replace(marker.re, '').trim();
      const title = (stripped.length > 0 ? stripped : line).slice(0, CAPTURE_TITLE_MAX_CHARS);
      const key = `${marker.type}:${body.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ title, body, epistemic_type: marker.type });
    }
    return out;
  }
}

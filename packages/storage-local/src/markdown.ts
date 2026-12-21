import {
  MemoryItemSchema,
  computeMemoryContentHash,
  err,
  ok,
  type MemoryItem,
  type Result,
} from '@memorybox/core';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { StorageError } from './errors.js';

export interface SerializedMarkdownResult {
  readonly markdown: string;
  readonly normalizedItem: MemoryItem;
}

export interface ParseMarkdownOptions {
  readonly strictHash?: boolean;
  readonly fallbackUpdatedAt?: string;
}

export interface ParsedMarkdownResult {
  readonly item: MemoryItem;
  readonly hashDrift: boolean;
  readonly declaredContentHash: string | null;
}

const MAX_SLUG_LENGTH = 60;
const MAX_SUMMARY_LENGTH = 280;

export function slugifyTitle(title: string): string {
  return title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, '');
}

export function buildRelativeItemPath(
  item: Pick<MemoryItem, 'id' | 'epistemic_type' | 'title'>,
): string {
  const slug = slugifyTitle(item.title);
  const filename = slug.length > 0 ? `${item.id}-${slug}.md` : `${item.id}.md`;
  return `${item.epistemic_type}/${filename}`;
}

export function serializeMemoryItemMarkdown(item: MemoryItem): SerializedMarkdownResult {
  const computedHash = computeMemoryContentHash({
    title: item.title,
    summary: item.summary,
    body_md: item.body_md,
  });

  const normalizedItem: MemoryItem = {
    ...item,
    content_hash: computedHash,
  };

  const provenanceBlock: Record<string, unknown> = {
    author_id: normalizedItem.provenance.author_id,
    source_ref: normalizedItem.provenance.source_ref,
  };
  if (normalizedItem.provenance.session_id !== undefined) {
    provenanceBlock['session_id'] = normalizedItem.provenance.session_id;
  }

  const frontmatter: Record<string, unknown> = {
    id: normalizedItem.id,
    ...(normalizedItem.tenant_id !== null ? { tenant_id: normalizedItem.tenant_id } : {}),
    project_id: normalizedItem.project_id,
    scope: normalizedItem.scope,
    epistemic_type: normalizedItem.epistemic_type,
    lifecycle: normalizedItem.lifecycle,
    origin: normalizedItem.origin,
    summary: normalizedItem.summary,
    valid_from: normalizedItem.valid_from,
    valid_to: normalizedItem.valid_to,
    replaces_id: normalizedItem.replaces_id,
    ...(normalizedItem.supersedes !== undefined ? { supersedes: normalizedItem.supersedes } : {}),
    ...(normalizedItem.authority !== undefined ? { authority: normalizedItem.authority } : {}),
    ...(normalizedItem.anchor !== undefined ? { anchor: normalizedItem.anchor } : {}),
    ...(normalizedItem.audience !== undefined ? { audience: [...normalizedItem.audience] } : {}),
    related_paths: [...normalizedItem.related_paths],
    commit_sha: normalizedItem.commit_sha,
    provenance: provenanceBlock,
    version: normalizedItem.version,
    content_hash: normalizedItem.content_hash,
    updated_at: normalizedItem.updated_at,
  };

  const yamlBlock = stringifyYaml(frontmatter, {
    lineWidth: 0,
    singleQuote: false,
  }).trimEnd();

  const markdown = `---\n${yamlBlock}\n---\n\n# ${normalizedItem.title}\n\n${normalizedItem.body_md}\n`;

  return { markdown, normalizedItem };
}

function splitFrontmatter(
  raw: string,
): Result<{ frontmatterRaw: string; bodyRaw: string }, StorageError> {
  const normalized = raw.replace(/\r\n/g, '\n');

  if (!normalized.startsWith('---\n')) {
    return err(
      new StorageError(
        'MARKDOWN_PARSE_ERROR',
        'Markdown file must begin with YAML frontmatter delimited by "---"',
      ),
    );
  }

  const closingIndex = normalized.indexOf('\n---', 4);
  if (closingIndex === -1) {
    return err(
      new StorageError(
        'MARKDOWN_PARSE_ERROR',
        'Unterminated YAML frontmatter block ("---" missing)',
      ),
    );
  }

  const afterClosing = closingIndex + 4;
  const nextChar = normalized[afterClosing];
  if (nextChar !== undefined && nextChar !== '\n') {
    return err(
      new StorageError('MARKDOWN_PARSE_ERROR', 'Closing "---" delimiter must be on its own line'),
    );
  }

  const frontmatterRaw = normalized.slice(4, closingIndex);
  const bodyRaw = nextChar === '\n' ? normalized.slice(afterClosing + 1) : '';
  return ok({ frontmatterRaw, bodyRaw });
}

function extractTitleAndBody(
  bodyRaw: string,
  frontmatterTitle: unknown,
): Result<{ title: string; bodyMd: string }, StorageError> {
  const withoutLeadingBlankLines = bodyRaw.replace(/^\n+/, '');
  const withoutTrailingPosixNewline = withoutLeadingBlankLines.endsWith('\n')
    ? withoutLeadingBlankLines.slice(0, -1)
    : withoutLeadingBlankLines;

  if (withoutTrailingPosixNewline.startsWith('# ')) {
    const firstNewline = withoutTrailingPosixNewline.indexOf('\n');
    if (firstNewline === -1) {
      return err(
        new StorageError('MARKDOWN_PARSE_ERROR', 'Markdown body after "# <title>" cannot be empty'),
      );
    }

    const title = withoutTrailingPosixNewline.slice(2, firstNewline).trim();
    let rest = withoutTrailingPosixNewline.slice(firstNewline + 1);
    if (rest.startsWith('\n')) {
      rest = rest.slice(1);
    }

    return ok({ title, bodyMd: rest });
  }

  if (typeof frontmatterTitle === 'string' && frontmatterTitle.trim().length > 0) {
    return ok({
      title: frontmatterTitle.trim(),
      bodyMd: withoutTrailingPosixNewline,
    });
  }

  return err(
    new StorageError(
      'MARKDOWN_PARSE_ERROR',
      'Markdown content must start with a "# <title>" heading or define "title" in frontmatter',
    ),
  );
}

function deriveSummary(title: string, bodyMd: string): string {
  const firstNonEmptyLine = bodyMd
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);

  const candidate = firstNonEmptyLine ?? title;
  if (candidate.length <= MAX_SUMMARY_LENGTH) {
    return candidate;
  }
  return candidate.slice(0, MAX_SUMMARY_LENGTH);
}

export function parseMemoryItemMarkdown(
  raw: string,
  options: ParseMarkdownOptions = {},
): Result<ParsedMarkdownResult, StorageError> {
  const split = splitFrontmatter(raw);
  if (!split.ok) {
    return split;
  }

  let parsedYaml: unknown;
  try {
    parsedYaml = parseYaml(split.value.frontmatterRaw, { schema: 'core' });
  } catch (cause) {
    return err(
      new StorageError('MARKDOWN_PARSE_ERROR', 'Failed to parse YAML frontmatter', { cause }),
    );
  }

  if (typeof parsedYaml !== 'object' || parsedYaml === null || Array.isArray(parsedYaml)) {
    return err(
      new StorageError('MARKDOWN_PARSE_ERROR', 'YAML frontmatter must be a key-value mapping'),
    );
  }

  const fm = parsedYaml as Record<string, unknown>;
  const extracted = extractTitleAndBody(split.value.bodyRaw, fm['title']);
  if (!extracted.ok) {
    return extracted;
  }

  const { title, bodyMd } = extracted.value;
  const summary =
    typeof fm['summary'] === 'string' && fm['summary'].trim().length > 0
      ? fm['summary'].trim()
      : deriveSummary(title, bodyMd);

  const computedHash = computeMemoryContentHash({
    title,
    summary,
    body_md: bodyMd,
  });

  const declaredContentHash = typeof fm['content_hash'] === 'string' ? fm['content_hash'] : null;
  const hashDrift = declaredContentHash !== computedHash;

  if (hashDrift && options.strictHash === true) {
    return err(
      new StorageError(
        'CONTENT_HASH_MISMATCH',
        'Markdown content_hash does not match computed hash of (title, summary, body_md)',
        {
          details: {
            declared: declaredContentHash,
            computed: computedHash,
          },
        },
      ),
    );
  }

  const validFrom = fm['valid_from'];
  const updatedAt =
    typeof fm['updated_at'] === 'string'
      ? fm['updated_at']
      : (options.fallbackUpdatedAt ?? validFrom);

  const rawSupersedes = fm['supersedes'];
  const hasSupersedes = rawSupersedes !== undefined;
  const rawReplacesId = fm['replaces_id'];
  const effectiveReplacesId =
    rawReplacesId !== undefined && rawReplacesId !== null
      ? rawReplacesId
      : rawSupersedes !== undefined
        ? rawSupersedes
        : null;

  const rawAudience = fm['audience'];
  const normalizedAudience =
    typeof rawAudience === 'string' && rawAudience.trim().length > 0
      ? [rawAudience.trim()]
      : Array.isArray(rawAudience)
        ? rawAudience
        : undefined;

  const candidate: Record<string, unknown> = {
    id: fm['id'],
    tenant_id: fm['tenant_id'] ?? null,
    project_id: fm['project_id'] ?? null,
    scope: fm['scope'],
    epistemic_type: fm['epistemic_type'],
    lifecycle: fm['lifecycle'],
    origin: fm['origin'],
    title,
    summary,
    body_md: bodyMd,
    valid_from: validFrom,
    valid_to: fm['valid_to'] ?? null,
    replaces_id: effectiveReplacesId,
    ...(hasSupersedes ? { supersedes: rawSupersedes } : {}),
    ...(fm['authority'] !== undefined ? { authority: fm['authority'] } : {}),
    ...(fm['anchor'] !== undefined ? { anchor: fm['anchor'] } : {}),
    ...(normalizedAudience !== undefined ? { audience: normalizedAudience } : {}),
    related_paths: fm['related_paths'] ?? [],
    commit_sha: fm['commit_sha'] ?? null,
    provenance: fm['provenance'],
    version: fm['version'],
    content_hash: computedHash,
    updated_at: updatedAt,
  };

  const validated = MemoryItemSchema.safeParse(candidate);
  if (!validated.success) {
    return err(
      new StorageError(
        'MARKDOWN_VALIDATION_ERROR',
        'Markdown item failed MemoryItemSchema validation',
        {
          details: {
            issues: validated.error.issues,
          },
        },
      ),
    );
  }

  return ok({
    item: validated.data,
    hashDrift,
    declaredContentHash,
  });
}

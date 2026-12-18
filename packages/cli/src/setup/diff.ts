type EditOp =
  | { readonly kind: 'equal'; readonly line: string }
  | { readonly kind: 'delete'; readonly line: string }
  | { readonly kind: 'insert'; readonly line: string };

function splitLines(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function computeLineDiff(beforeLines: readonly string[], afterLines: readonly string[]): EditOp[] {
  const n = beforeLines.length;
  const m = afterLines.length;

  // Guard against huge files: fall back to prefix/suffix diffing when DP matrix would be large.
  if (n * m > 400_000) {
    let prefix = 0;
    while (prefix < n && prefix < m && beforeLines[prefix] === afterLines[prefix]) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < n - prefix &&
      suffix < m - prefix &&
      beforeLines[n - 1 - suffix] === afterLines[m - 1 - suffix]
    ) {
      suffix += 1;
    }

    const ops: EditOp[] = [];
    for (let i = 0; i < prefix; i += 1) {
      ops.push({ kind: 'equal', line: beforeLines[i]! });
    }
    for (let i = prefix; i < n - suffix; i += 1) {
      ops.push({ kind: 'delete', line: beforeLines[i]! });
    }
    for (let j = prefix; j < m - suffix; j += 1) {
      ops.push({ kind: 'insert', line: afterLines[j]! });
    }
    for (let i = n - suffix; i < n; i += 1) {
      ops.push({ kind: 'equal', line: beforeLines[i]! });
    }
    return ops;
  }

  // Standard LCS dynamic programming table.
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = m - 1; j >= 0; j -= 1) {
      if (beforeLines[i] === afterLines[j]) {
        row[j] = (nextRow[j + 1] ?? 0) + 1;
      } else {
        const down = nextRow[j] ?? 0;
        const right = row[j + 1] ?? 0;
        row[j] = down >= right ? down : right;
      }
    }
  }

  const ops: EditOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (beforeLines[i] === afterLines[j]) {
      ops.push({ kind: 'equal', line: beforeLines[i]! });
      i += 1;
      j += 1;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      ops.push({ kind: 'delete', line: beforeLines[i]! });
      i += 1;
    } else {
      ops.push({ kind: 'insert', line: afterLines[j]! });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ kind: 'delete', line: beforeLines[i]! });
    i += 1;
  }
  while (j < m) {
    ops.push({ kind: 'insert', line: afterLines[j]! });
    j += 1;
  }
  return ops;
}

export interface UnifiedDiffOptions {
  readonly filePath: string;
  readonly beforeContent: string | null;
  readonly afterContent: string | null;
  readonly contextLines?: number;
}

/**
 * Generates a deterministic unified diff suitable for --dry-run inspection.
 * Returns an empty string when before and after content are identical.
 */
export function createUnifiedDiff(options: UnifiedDiffOptions): string {
  const { filePath, beforeContent, afterContent, contextLines = 3 } = options;
  if (beforeContent === afterContent) {
    return '';
  }

  const beforeLines = beforeContent === null ? [] : splitLines(beforeContent);
  const afterLines = afterContent === null ? [] : splitLines(afterContent);

  const cleanPath = filePath.startsWith('/') ? filePath.slice(1) : filePath;
  const oldLabel = beforeContent === null ? '/dev/null' : `a/${cleanPath}`;
  const newLabel = afterContent === null ? '/dev/null' : `b/${cleanPath}`;

  const ops = computeLineDiff(beforeLines, afterLines);
  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx]!.kind !== 'equal') {
      changedIndices.push(idx);
    }
  }

  if (changedIndices.length === 0) {
    // Only trailing newline or empty-file creation/deletion changed.
    return `--- ${oldLabel}\n+++ ${newLabel}\n`;
  }

  // Group change indices into contiguous hunks separated by > 2*contextLines equal lines.
  const hunks: Array<{ start: number; end: number }> = [];
  let hunkStart = Math.max(0, changedIndices[0]! - contextLines);
  let hunkEnd = Math.min(ops.length - 1, changedIndices[0]! + contextLines);

  for (let k = 1; k < changedIndices.length; k += 1) {
    const idx = changedIndices[k]!;
    const nextStart = Math.max(0, idx - contextLines);
    const nextEnd = Math.min(ops.length - 1, idx + contextLines);
    if (nextStart <= hunkEnd + 1) {
      hunkEnd = Math.max(hunkEnd, nextEnd);
    } else {
      hunks.push({ start: hunkStart, end: hunkEnd });
      hunkStart = nextStart;
      hunkEnd = nextEnd;
    }
  }
  hunks.push({ start: hunkStart, end: hunkEnd });

  const out: string[] = [`--- ${oldLabel}`, `+++ ${newLabel}`];

  for (const hunk of hunks) {
    let oldLineNum = 1;
    let newLineNum = 1;
    for (let idx = 0; idx < hunk.start; idx += 1) {
      const op = ops[idx]!;
      if (op.kind !== 'insert') {
        oldLineNum += 1;
      }
      if (op.kind !== 'delete') {
        newLineNum += 1;
      }
    }

    let oldCount = 0;
    let newCount = 0;
    const hunkBody: string[] = [];
    for (let idx = hunk.start; idx <= hunk.end; idx += 1) {
      const op = ops[idx]!;
      if (op.kind === 'equal') {
        oldCount += 1;
        newCount += 1;
        hunkBody.push(` ${op.line}`);
      } else if (op.kind === 'delete') {
        oldCount += 1;
        hunkBody.push(`-${op.line}`);
      } else {
        newCount += 1;
        hunkBody.push(`+${op.line}`);
      }
    }

    const oldStart = oldCount === 0 ? Math.max(0, oldLineNum - 1) : oldLineNum;
    const newStart = newCount === 0 ? Math.max(0, newLineNum - 1) : newLineNum;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    out.push(...hunkBody);
  }

  return `${out.join('\n')}\n`;
}

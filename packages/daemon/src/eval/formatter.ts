import type { EvalReport } from './schema.js';

function padRight(value: string, width: number): string {
  return value.length >= width ? value : `${value}${' '.repeat(width - value.length)}`;
}

function padLeft(value: string, width: number): string {
  return value.length >= width ? value : `${' '.repeat(width - value.length)}${value}`;
}

export interface FormatEvalReportOptions {
  readonly verbose?: boolean;
}

export function formatEvalReportText(
  report: EvalReport,
  options: FormatEvalReportOptions = {},
): string {
  const lines: string[] = [];
  const pct = (report.accuracy * 100).toFixed(1);
  const thresholdPct = (report.min_accuracy * 100).toFixed(1);
  const verdict = report.gate_passed ? 'PASS' : 'FAIL';

  lines.push(`Memory Box Eval — ${report.dataset_name}`);
  if (report.dataset_path !== null) {
    lines.push(`Dataset: ${report.dataset_path} (as_of=${report.as_of})`);
  } else {
    lines.push(`Clock: as_of=${report.as_of}`);
  }
  lines.push(
    `Result: ${report.passed}/${report.total} (${pct}%) | Critical: ${report.critical_total - report.critical_failed}/${report.critical_total} | Kill Gate (>= ${thresholdPct}% & 0 critical failures): ${verdict}`,
  );
  lines.push(
    `Latency: mean=${report.latency.mean_ms.toFixed(2)}ms | p50=${report.latency.p50_ms.toFixed(2)}ms | p95=${report.latency.p95_ms.toFixed(2)}ms | max=${report.latency.max_ms.toFixed(2)}ms | total=${report.latency.total_ms.toFixed(2)}ms`,
  );
  lines.push('');

  lines.push('Category Breakdown:');
  lines.push(
    `  ${padRight('Category', 22)} ${padLeft('Passed', 8)} ${padLeft('Failed', 8)} ${padLeft('Accuracy', 10)}`,
  );
  lines.push(`  ${'-'.repeat(52)}`);
  for (const cat of report.categories) {
    const catPct = `${(cat.accuracy * 100).toFixed(1)}%`;
    lines.push(
      `  ${padRight(cat.category, 22)} ${padLeft(`${cat.passed}/${cat.total}`, 8)} ${padLeft(String(cat.failed), 8)} ${padLeft(catPct, 10)}`,
    );
  }

  if (options.verbose === true) {
    lines.push('');
    lines.push('All Cases:');
    for (const r of report.results) {
      const status = r.passed ? 'PASS' : 'FAIL';
      const critTag = r.critical ? ' [CRITICAL]' : '';
      lines.push(
        `  [${status}] ${padRight(r.id, 5)} (${padRight(r.category, 19)}) ${r.title}${critTag} (${r.duration_ms.toFixed(2)}ms)`,
      );
    }
  }

  const failedCases = report.results.filter((r) => !r.passed);
  if (failedCases.length > 0) {
    lines.push('');
    lines.push(`Failed Cases (${failedCases.length}):`);
    for (const r of failedCases) {
      const critTag = r.critical ? ' [CRITICAL]' : '';
      lines.push(`  - ${r.id} (${r.category})${critTag}: ${r.title}`);
      for (const reason of r.failures) {
        lines.push(`      * ${reason}`);
      }
    }
  }

  if (!report.gate_passed && report.gate_failure_reasons.length > 0) {
    lines.push('');
    lines.push('Kill Gate Failure Reasons:');
    for (const reason of report.gate_failure_reasons) {
      lines.push(`  ! ${reason}`);
    }
  }

  return lines.join('\n');
}

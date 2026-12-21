import * as fs from 'node:fs';
import * as path from 'node:path';
import { OrchestratorRepository, openOrchestratorDb } from '@memorybox/orch-persistence';
import {
  gitAncestryChecker,
  redactString,
  renderReportMarkdown,
  runShadowLearning,
} from '@memorybox/orch-runtime';
import type { OrchCliIO } from './cli.js';

export interface LearnCommandInput {
  readonly subcommand: string | undefined;
  readonly dbPath: string;
  readonly orchestratorHome: string;
  readonly sinceIso: string | undefined;
  readonly outputDir: string | undefined;
  readonly emitProposals: boolean;
  readonly asJson: boolean;
  readonly io: OrchCliIO;
}

function insideGitWorkTree(dir: string): boolean {
  let current = path.resolve(dir);
  for (;;) {
    const dotGit = path.join(current, '.git');
    if (fs.existsSync(dotGit)) {
      const stat = fs.statSync(dotGit);
      if (stat.isFile() || fs.existsSync(path.join(dotGit, 'HEAD'))) return true;
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * `orch learn report`: shadow-mode Outcome-Grounded report (P4). Reports are written OUTSIDE any
 * Git work tree (default `~/.orchestrator/reports/learning/<ts>/`).
 */
export async function runLearnCommand(input: LearnCommandInput): Promise<number> {
  const { io } = input;
  if (input.subcommand !== 'report') {
    io.stderr(
      '[orch] Usage: orch learn report [--since <iso>] [--output-dir <dir>] [--emit-proposals]\n',
    );
    return 2;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = path.resolve(
    input.outputDir ?? path.join(input.orchestratorHome, 'reports', 'learning', stamp),
  );
  if (insideGitWorkTree(outDir)) {
    io.stderr(`[orch] Refusing to write learning reports inside a Git work tree: ${outDir}\n`);
    return 2;
  }

  const handle = openOrchestratorDb({ dbPath: input.dbPath });
  try {
    const repo = new OrchestratorRepository(handle.db);
    const report = runShadowLearning({
      repo,
      sinceIso: input.sinceIso,
      emitProposals: input.emitProposals,
      ancestry: gitAncestryChecker,
    });
    const markdown = redactString(renderReportMarkdown(report));
    const json = redactString(JSON.stringify(report, null, 2));
    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(outDir, 'report.md'), `${markdown}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(outDir, 'report.json'), `${json}\n`, { mode: 0o600 });
    let skillIdx = 0;
    for (const f of report.findings) {
      if (f.skillDraftMd !== undefined) {
        skillIdx += 1;
        fs.writeFileSync(
          path.join(outDir, `skill-candidate-${skillIdx}.SKILL.md.draft`),
          redactString(f.skillDraftMd),
          { mode: 0o600 },
        );
      }
    }
    if (input.asJson) {
      io.stdout(`${json}\n`);
    } else {
      io.stdout(
        `[orch learn] SHADOW report: findings=${report.findings.length} utility=${report.utilitySignals.length} emitted=${report.emittedProposalIds.length} hash=${report.reportHash.slice(0, 12)} -> ${outDir}\n`,
      );
    }
    return 0;
  } finally {
    handle.close();
  }
}

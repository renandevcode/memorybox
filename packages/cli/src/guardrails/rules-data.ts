/**
 * Stage 1 declarative rule DATA (no Zod import, so the hook process stays light).
 * Validated at load/test/doctor time by rules.ts. Data-only: no code, no eval.
 */
import type { DeclarativeGuardrailRule } from './schema.js';

export const STAGE1_RULE_DATA: readonly DeclarativeGuardrailRule[] = [
  {
    id: 'G1_MCP_UNREDACTED_SPREAD',
    title: 'Redação estrutural obrigatória em handlers MCP (orch-mcp)',
    kind: 'forbidden_pattern',
    mode: 'warn',
    surfaces: ['git_diff'],
    path_globs: ['packages/orch-mcp/src/**/*.ts'],
    diff_added_patterns: [
      {
        regex: String.raw`\bresult\s*\(\s*\{\s*\.\.\.`,
      },
      {
        regex: String.raw`\breturn\s+result\s*\(\s*(?:report|digest|doctorReport|payload)\s*\)`,
      },
    ],
    diff_line_allow_patterns: [
      {
        regex: String.raw`^\s*(?://|\*)`,
      },
      {
        regex: String.raw`\bsafeJson\s*\(`,
      },
      {
        regex: String.raw`\bredact(?:Object|Report|Payload|Value)\s*\(`,
      },
    ],
    message:
      'Handler MCP em packages/orch-mcp/src retorna objeto/spread sem passar por safeJson() (@memorybox/redaction).',
    remediation:
      'Envolva o payload estruturado inteiro em safeJson(...) antes de retornar via result(...).',
    stage0_evidence:
      'Stage 0 #6: rev_01MAT650 (orch_digest ...report sem safeJson), rev_01MAT4G6 (orch_doctor)',
  },
  {
    id: 'G2_PYTHON_BYTECODE_WORKTREE',
    title: 'Proibição de bytecode Python (__pycache__/*.pyc) em worktrees e sandboxes',
    kind: 'protected_path',
    mode: 'warn',
    surfaces: ['shell_command', 'git_diff'],
    forbidden_paths: [
      {
        regex: String.raw`(?:^|/)__pycache__(?:/|$)`,
      },
      {
        regex: String.raw`\.py[co]$`,
      },
    ],
    command_patterns: [
      {
        regex: String.raw`(?:^|[;&|]\s*)(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:\/[\w./-]*\/)?python3?(?:\s|$)`,
      },
    ],
    command_allow_patterns: [
      {
        regex: String.raw`\bPYTHONDONTWRITEBYTECODE=1\b`,
      },
      {
        regex: String.raw`\bpython3?\s+(?:-[A-Za-z]*B\b|--version\b|-V\b|--help\b|-h\b)`,
      },
    ],
    message:
      'Execução Python sem -B / PYTHONDONTWRITEBYTECODE=1 ou artefato __pycache__/*.pyc detectado na worktree.',
    remediation:
      'Use PYTHONDONTWRITEBYTECODE=1 ou python3 -B e remova __pycache__/*.pyc antes do gate scope_guard.',
    stage0_evidence:
      'Stage 0 #2 (4x): gate_01MAS4E3/46J/3VY (__pycache__ OUTSIDE_TOUCHES_PATHS) + git@1465a43',
  },
  {
    id: 'G3_BWRAP_SANDBOX_INVARIANT',
    title: 'Invariante de mount/nesting bwrap (worktree fora de diretório mascarado)',
    kind: 'forbidden_command',
    mode: 'warn',
    surfaces: ['shell_command', 'git_diff'],
    path_globs: ['packages/orch-*/src/**/*.ts', 'scripts/**/*.mjs'],
    command_patterns: [
      {
        regex: String.raw`\bbwrap\b[^\n]*\.orchestrator/worktrees\b`,
      },
      {
        regex: String.raw`\bbwrap\b[^\n]*\bbwrap\b`,
      },
    ],
    diff_added_patterns: [
      {
        regex: String.raw`\.orchestrator/worktrees\b`,
      },
      {
        regex: String.raw`path\.join\s*\(\s*(?:orchestratorHome|orchHome|config\.homeDir)\s*,\s*['"]worktrees['"]\s*\)`,
      },
    ],
    diff_line_allow_patterns: [
      {
        regex: String.raw`^\s*(?://|\*)`,
      },
      {
        regex: String.raw`(?:forbid|reject|outside|never|assert|expect)`,
        flags: 'i',
      },
    ],
    message:
      'Worktree colocada dentro de ~/.orchestrator/worktrees (mascarado) ou invocação aninhada de bwrap detectada.',
    remediation:
      'Mantenha worktrees fora do orchestratorHome mascarado (ex.: ~/.orchestrator-worktrees) e evite bwrap aninhado quando /var/tmp for read-only.',
    stage0_evidence:
      'Stage 0 #1 (7x): gate_01MASZFCD, git@676f860, 3150b41, 0f69455, run_01MAD4PK, session#138',
  },
  {
    id: 'G4_GATE_ECOSYSTEM_AND_ZERO_TEST',
    title: 'Compatibilidade de ecossistema de gates + proibição de zero-test',
    kind: 'forbidden_command',
    mode: 'warn',
    surfaces: ['shell_command', 'git_diff'],
    path_globs: ['packages/orch-*/src/**/*.ts'],
    require_missing_package_json: true,
    command_patterns: [
      {
        regex: String.raw`(?:^|[;&|]\s*)pnpm\s+(?:test|typecheck|build|lint|run)\b`,
      },
    ],
    diff_added_patterns: [
      {
        regex: String.raw`unittest[^\n]*discover`,
      },
    ],
    diff_file_allow_patterns: [
      {
        regex: String.raw`Ran 0 tests|zero[-_ ]?test|NO_TESTS_EXECUTED`,
        flags: 'i',
      },
    ],
    message:
      'Gate incompatível com o ecossistema do repo (pnpm sem package.json) ou runner unittest sem guarda contra "Ran 0 tests".',
    remediation:
      'Verifique existência de package.json antes de invocar pnpm e bloqueie suites unittest que retornem "Ran 0 tests".',
    stage0_evidence:
      'Stage 0 #7 (2x): gate_01MAJT4WG (ERR_PNPM_NO_IMPORTER_MANIFEST_FOUND em repo Python) + git@d7e545f, 0f69455',
  },
  {
    id: 'G5_ZOD_SEMANTIC_AND_REDACTION_TEST',
    title: 'Higiene semântica Zod e inputs reais em testes de redaction (orch-mcp)',
    kind: 'zod_semantic_guard',
    mode: 'warn',
    surfaces: ['git_diff'],
    path_globs: ['packages/orch-mcp/**/*.ts'],
    diff_added_patterns: [
      {
        regex: String.raw`\b(?:since|[a-z0-9_]+_at|[a-z0-9_]+_path)\s*:\s*id\b(?:\s*\.optional\(\))?`,
      },
      {
        regex: String.raw`\b(?:const|let|var)\s+[A-Za-z0-9_]*(?:secret|token|key|password)[A-Za-z0-9_]*\s*=\s*['"]\[REDACTED:`,
        flags: 'i',
      },
    ],
    diff_line_allow_patterns: [
      {
        regex: String.raw`^\s*(?://|\*)`,
      },
      {
        regex: String.raw`\bexpect\s*\(`,
      },
    ],
    message:
      'Schema Zod `id` reusado em campo de data/caminho (`since`/`*_at`/`*_path`) ou literal `[REDACTED:...]` usado como input de teste de secret scanner.',
    remediation:
      'Use z.string().datetime() / z.string().min(1) para datas e caminhos; em testes de redaction, injete padrões sintéticos reais (ex.: ghp_..., sk-...) e asserte `[REDACTED:...]`.',
    stage0_evidence:
      'Stage 0: rev_01MAT650#2 (since: id.optional()), rev_01MAT5J0#3 (secretGithub = "[REDACTED:...]")',
  },
];

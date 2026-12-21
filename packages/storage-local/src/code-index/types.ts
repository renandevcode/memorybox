export type CodeLanguage = 'ts' | 'tsx' | 'mts' | 'cts' | 'js' | 'jsx' | 'mjs' | 'cjs';

export type CodeSymbolKind =
  'file' | 'function' | 'class' | 'method' | 'interface' | 'type' | 'enum' | 'const' | 'test';

export type CodeEdgeKind = 'imports' | 'calls' | 'extends' | 'tests';

export interface ParsedCodeSymbol {
  readonly symbol_key: string;
  readonly path: string;
  readonly name: string;
  readonly kind: CodeSymbolKind;
  readonly start_line: number;
  readonly end_line: number;
  readonly signature: string;
  readonly body_hash: string;
  readonly exported: boolean;
}

export interface ParsedCodeEdge {
  readonly from_symbol_key: string;
  readonly to_symbol_key: string;
  readonly edge_kind: CodeEdgeKind;
  readonly from_path: string;
  readonly to_path: string | null;
  readonly target_name: string | null;
}

export interface ParsedCodeFile {
  readonly path: string;
  readonly language: CodeLanguage;
  readonly is_test: boolean;
  readonly line_count: number;
  readonly symbols: readonly ParsedCodeSymbol[];
  readonly edges: readonly ParsedCodeEdge[];
}

export interface CodeParserContext {
  readonly relativePath: string;
  readonly content: string;
  readonly knownRepoFiles: ReadonlySet<string>;
}

/**
 * Pluggable parser interface for `code.db`.
 * P3A implements TypeScript/JS via syntax-only `ts.createSourceFile` (zero `ts.createProgram`
 * typechecker overhead, zero native ABI risk), keeping future language plugins (e.g. tree-sitter)
 * strictly behind this contract.
 */
export interface CodeParser {
  readonly name: string;
  supports(relativePath: string): boolean;
  parse(context: CodeParserContext): ParsedCodeFile;
}

export interface CodeIndexMetaRecord {
  readonly repo_id: string;
  readonly repo_path: string;
  readonly base_commit: string | null;
  readonly index_revision: string;
  readonly file_count: number;
  readonly symbol_count: number;
  readonly edge_count: number;
  readonly updated_at: string;
}

export interface CodeFileRecord {
  readonly repo_id: string;
  readonly path: string;
  readonly sha256: string;
  readonly base_commit: string | null;
  readonly language: CodeLanguage;
  readonly is_test: boolean;
  readonly line_count: number;
  readonly indexed_at: string;
}

export interface CodeSymbolRecord {
  readonly repo_id: string;
  readonly symbol_key: string;
  readonly path: string;
  readonly name: string;
  readonly kind: CodeSymbolKind;
  readonly start_line: number;
  readonly end_line: number;
  readonly signature: string;
  readonly body_hash: string;
  readonly exported: boolean;
}

export interface CodeEdgeRecord {
  readonly repo_id: string;
  readonly from_symbol_key: string;
  readonly to_symbol_key: string;
  readonly edge_kind: CodeEdgeKind;
  readonly from_path: string;
  readonly to_path: string | null;
  readonly target_name: string | null;
}

export interface IndexRepositoryInput {
  readonly repoId: string;
  readonly repoPath: string;
  readonly baseCommit: string | null;
  readonly forceRebuild?: boolean;
  readonly nowIso?: string;
}

export interface CodeIndexReport {
  readonly repoId: string;
  readonly repoPath: string;
  readonly baseCommit: string | null;
  readonly indexRevision: string;
  readonly filesScanned: number;
  readonly filesIndexed: number;
  readonly filesSkipped: number;
  readonly filesRemoved: number;
  readonly symbolCount: number;
  readonly edgeCount: number;
  readonly durationMs: number;
}

export type CodeSnippetRelation = 'direct' | 'imports' | 'caller' | 'extends' | 'test';

export interface CodeSnippet {
  readonly symbol_key: string;
  readonly path: string;
  readonly name: string;
  readonly kind: CodeSymbolKind;
  readonly start_line: number;
  readonly end_line: number;
  readonly relation: CodeSnippetRelation;
  readonly depth: 0 | 1;
  readonly signature: string;
  readonly code: string;
}

export interface CodeExpansionPointer {
  readonly symbol_key: string;
  readonly path: string;
  readonly start_line: number;
  readonly end_line: number;
  readonly relation: CodeSnippetRelation;
  readonly signature: string;
}

export interface CodeBfsQueryInput {
  readonly repoId: string;
  readonly repoPath?: string;
  readonly baseSha: string;
  readonly touchesPaths: readonly string[];
  readonly maxBudgetMs?: number;
  readonly maxSnippets?: number;
  readonly maxLinesPerSnippet?: number;
  readonly maxPointers?: number;
}

export interface CodeBfsQueryResult {
  readonly stale: boolean;
  readonly staleReason?: 'not_indexed' | 'base_commit_mismatch' | 'db_unavailable';
  readonly indexRevision?: string;
  readonly indexedBaseCommit?: string | null;
  readonly snippets: readonly CodeSnippet[];
  readonly pointers: readonly CodeExpansionPointer[];
  readonly symbols: readonly string[];
  readonly elapsedMs: number;
  readonly budgetExceeded: boolean;
}

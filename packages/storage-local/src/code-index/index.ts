export { CODE_INDEX_SCHEMA_DDL } from './schema.js';
export { TypeScriptCodeParser, isTestFilePath } from './ts-parser.js';
export { CodeIndexDatabase, type CodeIndexDatabaseOptions } from './code-db.js';
export {
  ModuleMapResolver,
  isExplicitGlobalPolicy,
  scoreMemoryItemAffinity,
  type CodeGraphAffinityHints,
  type ModuleResolution,
  type ModuleRule,
  type ModulesConfig,
} from './module-map.js';
export type {
  CodeBfsQueryInput,
  CodeBfsQueryResult,
  CodeEdgeKind,
  CodeEdgeRecord,
  CodeExpansionPointer,
  CodeFileRecord,
  CodeIndexMetaRecord,
  CodeIndexReport,
  CodeLanguage,
  CodeParser,
  CodeParserContext,
  CodeSnippet,
  CodeSnippetRelation,
  CodeSymbolKind,
  CodeSymbolRecord,
  IndexRepositoryInput,
  ParsedCodeEdge,
  ParsedCodeFile,
  ParsedCodeSymbol,
} from './types.js';

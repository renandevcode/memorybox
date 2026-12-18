export { StorageError, type StorageErrorCode } from './errors.js';
export {
  buildRelativeItemPath,
  parseMemoryItemMarkdown,
  serializeMemoryItemMarkdown,
  slugifyTitle,
  type ParseMarkdownOptions,
  type ParsedMarkdownResult,
  type SerializedMarkdownResult,
} from './markdown.js';
export { PersonalVault, type VaultReadResult, type VaultWriteResult } from './personal-vault.js';
export {
  buildFts5Query,
  buildRelaxedFts5Query,
  countMatchedSearchTerms,
  extractSearchTerms,
  normalizeSearchText,
  type RelaxedFts5Query,
  type SearchQueryTerm,
} from './fts-query.js';
export { LOCAL_SCHEMA_DDL } from './schema.js';
export {
  DEFAULT_SEARCH_LIMIT,
  LocalDatabase,
  MAX_SEARCH_LIMIT,
  type ActiveItemsForLintFilter,
  type ApproveMemoryItemInput,
  type ApproveMemoryItemResult,
  type BootstrapActiveCard,
  type ContestedFilter,
  type IndexedPersonalEntry,
  type InvalidatedItemsFilter,
  type InvalidatedLifecycle,
  type InvalidatedMemoryRef,
  type MemorySearchQuery,
  type ReadAccessFilter,
  type ReceiptAuditAccessFilter,
  type RecentActiveCardsFilter,
  type RecentMemoryReceiptsFilter,
  type RejectMemoryItemInput,
  type RejectMemoryItemResult,
  type ReviewQueueFilter,
  type SqliteIntegrityStatus,
  type SqlitePragmaStatus,
} from './db.js';
export {
  LocalStorage,
  type LocalStorageOptions,
  type ReindexFileError,
  type ReindexOptions,
  type ReindexReport,
} from './local-storage.js';

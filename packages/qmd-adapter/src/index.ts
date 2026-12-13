// Types
export type {
  QmdError,
  CommandResult,
  CommandFailure,
  QmdHealthStatus,
  QmdSearchResult,
  StalenessProbe,
} from './types.js';

// Config
export type { DenseConfig, QmdAdapterConfig } from './config.js';
export {
  QMD_INDEX_DIR,
  DEFAULT_DENSE_URL,
  getQmdIndexBasePath,
  getQmdTenantIndexPath,
  getQmdCollectionIndexPath,
  getQmdTenantEnv,
  withQmdTenantSelector,
  getDefaultDenseConfig,
  DEFAULT_QMD_BINARY,
  DEFAULT_TIMEOUT,
  DEFAULT_MAINTENANCE_TIMEOUT,
  QMD_TIMEOUT_ENV,
  parseTimeoutMs,
  resolveMaintenanceTimeoutMs,
} from './config.js';

// Executor
export type { QmdExecutor } from './executor/executor.js';
export {
  RealQmdExecutor,
  isMaintenanceCommand,
  QMD_TIMEOUT_EXIT_CODE,
  DEFAULT_KILL_GRACE_MS,
} from './executor/real-executor.js';
export { describeQmdFailure, stderrTail } from './executor/describe-failure.js';
export { MockQmdExecutor } from './executor/mock-executor.js';
export type {
  ResolvedQmdBinary,
  ResolveQmdBinaryOptions,
  QmdBinarySource,
} from './executor/resolve-binary.js';
export {
  resolveQmdCommand,
  inspectOwnedQmdRuntime,
  OwnedQmdRuntimeError,
  QMD_RUNTIME_ENV,
} from './executor/resolve-command.js';
export type {
  OwnedQmdRuntime,
  OwnedQmdProvenance,
  QmdCommandProvenance,
  ResolvedQmdCommand,
  ResolveQmdCommandOptions,
} from './executor/resolve-command.js';
export {
  resolveQmdBinary,
  QmdBinaryNotFoundError,
  QMD_BIN_ENV,
  QMD_NOT_FOUND_EXIT_CODE,
} from './executor/resolve-binary.js';

// Collections
export type { CollectionDef } from './collections/collection-registry.js';
export {
  KNOWN_COLLECTIONS,
  getDefaultSearchCollections,
  getAllCollectionNames,
  getExportableCollections,
  isKnownCollection,
  isDefaultSearchCollection,
} from './collections/collection-registry.js';
export { CollectionManager } from './collections/collection-manager.js';

// Index management
export { getTenantDataDir, getCollectionDataDir } from './index-manager/index-paths.js';
export { IndexLifecycleManager } from './index-manager/index-lifecycle.js';

// Search
export { SearchClient } from './search/search-client.js';
export { parseQueryOutput, deriveCollectionFromPath } from './search/result-parser.js';

// Health
export { checkHealth } from './health/health-check.js';

// Facade
export { QmdAdapter } from './adapter.js';

// Weights — retrieval-model integrity pinning (bead 0t9.5)
export {
  verifyWeights,
  assertWeightsVerified,
  resolveQmdModelsDir,
  WeightIntegrityError,
  QMD_WEIGHTS_MANIFEST,
} from './weights/index.js';
export type {
  PinnedModel,
  WeightsManifest,
  ModelVerifyStatus,
  ModelVerifyResult,
  WeightsVerifyResult,
} from './weights/index.js';

// Eval — retrieval-quality harness, gates BM25 vs native semantic (bead 0t9.6)
export {
  recallAtK,
  ndcgAtK,
  reciprocalRank,
  runEval,
  formatReport,
  bm25IsSufficient,
  BM25_SUFFICIENCY_RECALL_THRESHOLD,
  SEED_EVAL_DATASET,
} from './eval/index.js';
export type {
  EvalQuery,
  EvalDataset,
  RetrievalFn,
  QueryEvalResult,
  EvalReport,
} from './eval/index.js';

// Native FTS5 — model-free keyword backend, no external binary (bead 0t9.2)
export {
  Fts5Backend,
  fts5RetrievalFn,
  buildFts5MatchQuery,
  NativeIndexManager,
  getNativeIndexManager,
} from './native/index.js';
export { fuseReciprocalRank, RRF_K } from './search/rrf-fusion.js';
export { resolveScopeCollections } from './search/search-client.js';
export type { IndexedDoc, Fts5SearchHit } from './native/index.js';

// Rerank — opt-in local cross-encoder stage, fail-open to the fused order (B1, 044-AT-DECR)
export {
  RerankClient,
  RerankCache,
  RerankStage,
  rerankScore,
  resolveCitationPath,
  DEFAULT_RERANK_TIMEOUT_MS,
  DEFAULT_CANDIDATE_WINDOW,
  DEFAULT_RERANK_TOP_N,
  DEFAULT_MAX_DOC_CHARS,
} from './rerank/index.js';
export type {
  RerankScore,
  RerankScoredDoc,
  RerankClientOptions,
  RerankStageOptions,
} from './rerank/index.js';

// Dense — production-default sqlite-vec + EmbeddingGemma retrieval arm,
// fail-open (B4, 038/044-AT-DECR)
export {
  EmbedClient,
  denseScore,
  DenseVecIndex,
  DenseIndexer,
  DENSE_SNIPPET_CHARS,
  DEFAULT_EMBED_TIMEOUT_MS,
  DEFAULT_DENSE_MAX_DOC_CHARS,
  DEFAULT_DENSE_BATCH_SIZE,
  EMBEDDINGGEMMA_QUERY_PREFIX,
  EMBEDDINGGEMMA_DOCUMENT_PREFIX,
} from './dense/index.js';
export type {
  DenseScore,
  EmbedRole,
  EmbedClientOptions,
  DenseSearchHit,
  DenseDocEntry,
  DenseIndexReport,
  DenseIndexerOptions,
  DensePendingReport,
} from './dense/index.js';

// Reindex — idempotent rebuild of the derived qmd-index from kb-export (e06.13)
export { reindex } from './reindex/reindex.js';
export type { ReindexReport } from './reindex/reindex.js';

// Search-health canary — fails loudly when a known-positive control returns 0 hits (e06.13)
export {
  runSearchCanary,
  formatCanaryReport,
  DEFAULT_CANARY_CONTROLS,
} from './canary/search-canary.js';
export type {
  CanaryControl,
  CanaryControlResult,
  CanaryStalenessResult,
  SearchCanaryReport,
  SearchCanaryOptions,
} from './canary/search-canary.js';

// Index scrub — remove redacted text from every tenant's derived indexes (39z.19)
export {
  scrubIndexes,
  formatIndexScrub,
  indexScrubJson,
  readFragmentsFile,
  PINNED_QMD_VERSION,
  QMD_INDEX_SCHEMA,
  NATIVE_INDEX_SCHEMA,
  DENSE_INDEX_SCHEMA,
  checkSchema,
} from './scrub/index.js';
export type {
  IndexScrubOptions,
  IndexScrubReport,
  IndexFileReport,
  IndexFileStatus,
  IndexFragmentScan,
  TenantScrubReport,
  RemovalCounts,
  TableShape,
} from './scrub/index.js';

// Read-only strict recovery registry verification, separate from legacy setup.
export {
  inspectRecoveryQmdRegistry,
  verifyRecoveryQmdRegistry,
  assertRecoveryQmdRegistryBinding,
} from './recovery/registry.js';
export type {
  RecoveryQmdRegistryOptions,
  RecoveryQmdRegistryInspection,
} from './recovery/registry.js';

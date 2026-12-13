import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import type { Result } from '@qmd-team-intent-kb/common';
import type { SearchScope } from '@qmd-team-intent-kb/schema';
import type { QmdError, QmdHealthStatus, QmdSearchResult } from './types.js';
import type { QmdExecutor } from './executor/executor.js';
import type { QmdAdapterConfig } from './config.js';
import { RealQmdExecutor } from './executor/real-executor.js';
import { CollectionManager } from './collections/collection-manager.js';
import { getExportableCollections } from './collections/collection-registry.js';
import { SearchClient, resolveScopeCollections } from './search/search-client.js';
import { fuseReciprocalRank } from './search/rrf-fusion.js';
import { IndexLifecycleManager } from './index-manager/index-lifecycle.js';
import { checkHealth } from './health/health-check.js';
import { getQmdTenantIndexPath } from './config.js';
import { getNativeIndexManager, type NativeIndexManager } from './native/native-index-manager.js';
import type { Fts5SearchHit } from './native/fts5-backend.js';
import { RerankClient } from './rerank/rerank-client.js';
import { RerankCache } from './rerank/rerank-cache.js';
import { RerankStage } from './rerank/rerank-stage.js';
import {
  EmbedClient,
  type EmbedFailure,
  EMBEDDINGGEMMA_DOCUMENT_PREFIX,
  EMBEDDINGGEMMA_QUERY_PREFIX,
} from './dense/embed-client.js';
import { DenseVecIndex, type DenseSearchHit } from './dense/dense-index.js';
import {
  DenseIndexer,
  type DenseIndexReport,
  type DensePendingReport,
} from './dense/dense-indexer.js';
import { QMD_WEIGHTS_MANIFEST } from './weights/weights-manifest.js';

/** How many native FTS5 hits to feed the fusion (pre scope-filter). */
const NATIVE_SEARCH_K = 50;

/** How many dense KNN hits to feed the fusion (pre scope-filter). */
const DENSE_SEARCH_K = 50;

/** Default timeout for a document-batch embed call during indexing. */
const DENSE_INDEX_TIMEOUT_MS = 120_000;

/** The dense arm's composed pieces (built only when `config.dense.enabled`). */
interface DenseArm {
  index: DenseVecIndex;
  queryClient: EmbedClient;
  indexer: DenseIndexer;
  searchK: number;
  /** Optional degradation observer — unset in serving, set by the eval harness. */
  onQueryDegraded?: (reason: unknown) => void;
}

/** Facade class composing all qmd adapter managers */
export class QmdAdapter {
  readonly executor: QmdExecutor;
  readonly collections: CollectionManager;
  readonly search: SearchClient;
  readonly indexLifecycle: IndexLifecycleManager;
  private readonly native: NativeIndexManager | null;
  private readonly rerankStage: RerankStage | null;
  private readonly dense: DenseArm | null;
  private readonly denseObserver: ((reason: unknown) => void) | undefined;
  private readonly exportDir: string;
  /** The single tenant this adapter's qmd registry + index are bound to. */
  private readonly tenantId: string;
  /** Optional index-freshness probe (D2) — see QmdAdapterConfig.stalenessProbe. */
  private readonly stalenessProbe?: () => number | null;

  /** The tenant this adapter serves (read-only; used by the search canary's fail-closed guard). */
  get boundTenantId(): string {
    return this.tenantId;
  }
  /** True when this adapter has a dense (embedding) arm configured. */
  get denseEnabled(): boolean {
    return this.dense !== null;
  }

  constructor(config: QmdAdapterConfig, executor?: QmdExecutor) {
    this.exportDir = config.exportDir;
    this.tenantId = config.tenantId;
    this.stalenessProbe = config.stalenessProbe;
    this.executor =
      executor ??
      new RealQmdExecutor({
        binary: config.qmdBinary,
        ownedRuntime: config.qmdRuntime,
        tenant: { id: config.tenantId, basePath: config.basePath },
        timeout: config.timeout,
        maintenanceTimeout: config.maintenanceTimeout,
      });
    this.collections = new CollectionManager(this.executor);
    this.search = new SearchClient(this.executor);
    this.indexLifecycle = new IndexLifecycleManager(this.executor);
    // Native FTS5 fusion half (vps.2). Failure to open the index (read-only
    // fs, missing native dep) degrades to qmd-only search rather than
    // breaking the adapter.
    if (config.disableNativeFusion === true) {
      this.native = null;
    } else {
      try {
        this.native = getNativeIndexManager({
          exportDir: config.exportDir,
          indexPath:
            config.nativeIndexPath ??
            join(getQmdTenantIndexPath(config.tenantId, config.basePath), 'native-fts5.sqlite'),
        });
      } catch {
        this.native = null;
      }
    }
    // OPT-IN cross-encoder rerank stage (B1, 044-AT-DECR). Read-path only and
    // fail-open by construction: a construction failure (e.g. the sidecar
    // cache's dir is unwritable) or any runtime failure degrades to the
    // deterministic fused order. With rerank absent/disabled this block is
    // inert and the query path is unchanged.
    this.rerankStage = config.rerank?.enabled === true ? buildRerankStage(config) : null;
    // OPT-IN dense retrieval arm (B4, 038/044-AT-DECR). Candidate-generation
    // side of the read path, fail-open by construction: a construction
    // failure (e.g. the sqlite-vec native extension cannot load, or the index
    // path is unwritable) or any runtime failure serves the lexical fusion
    // with no dense list. With dense absent/disabled this block is inert and
    // the query path is unchanged.
    this.denseObserver = config.dense?.enabled === true ? config.dense.onQueryDegraded : undefined;
    this.dense = config.dense?.enabled === true ? buildDenseArm(config) : null;
  }

  /**
   * Run a search with curated-only default scope.
   *
   * This adapter instance is bound to a single tenant at construction (its qmd
   * registry + index are XDG-isolated to `config.tenantId`). The requested
   * tenant MUST equal the bound tenant for the index to be served; anything
   * else (a different tenant OR an unscoped/omitted tenant) returns an empty
   * result rather than serving the bound tenant's index unlabelled.
   *
   * The guard is fail-closed and NOT inert when tenantId is undefined (c5k.2):
   * the prior `tenantId !== undefined && tenantId !== this.tenantId` form
   * short-circuited the whole check on `undefined`, so an unscoped call fell
   * through to `this.search.search()` with no tenant assertion at all — the
   * exact path the API-layer omission bug fed. The API tenancy guard now
   * resolves the effective tenant from the token before the service calls
   * `query()`, so every legitimate call arrives with a defined, matching
   * tenantId; a missing tenantId is a contract violation and is refused here
   * as the last line of defense rather than served.
   */
  async query(
    queryText: string,
    scope?: SearchScope,
    tenantId?: string,
  ): Promise<Result<QmdSearchResult[], QmdError>> {
    if (tenantId !== this.tenantId) {
      // Requested tenant is undefined or not the one this adapter serves —
      // refuse rather than serve the bound tenant's index unscoped/mislabelled.
      return { ok: true, value: [] };
    }

    // Two lexical backends plus the opt-in dense arm, one deterministic
    // fusion (vps.2 + B4): the external qmd binary (keyword-AND tokenizer),
    // the native FTS5 index over the same export tree (unicode61 tokenizer,
    // catches hyphen/dot-joined terms qmd misses), and — when configured —
    // the sqlite-vec dense KNN list (catches paraphrase queries sharing no
    // tokens with the doc). All ranked lists join by qmd:// citation and fuse
    // via reciprocal-rank fusion, which consumes ranks only. Any backend
    // failing degrades to the others; with dense absent (the default) this
    // path is identical to the lexical-only fusion.
    const effectiveScope: SearchScope = scope ?? 'curated';
    const qmdResult = await this.search.search(queryText, effectiveScope);
    let nativeHits = this.nativeSearch(queryText, effectiveScope);
    const denseHits = await this.denseSearch(queryText, effectiveScope);

    if (
      nativeHits.length === 0 &&
      denseHits.length === 0 &&
      (!qmdResult.ok || qmdResult.value.length === 0)
    ) {
      nativeHits = this.nativeSearch(queryText, effectiveScope, true);
    }

    if (!qmdResult.ok) {
      // qmd unavailable — the other lists alone still serve the query (this
      // also makes local search work when the qmd binary is not installed).
      if (nativeHits.length > 0 || denseHits.length > 0) {
        return {
          ok: true,
          value: await this.maybeRerank(queryText, fuseReciprocalRank([], nativeHits, denseHits)),
        };
      }
      return qmdResult;
    }
    if (nativeHits.length === 0 && denseHits.length === 0) {
      return { ok: true, value: await this.maybeRerank(queryText, qmdResult.value) };
    }
    return {
      ok: true,
      value: await this.maybeRerank(
        queryText,
        fuseReciprocalRank(qmdResult.value, nativeHits, denseHits),
      ),
    };
  }

  /**
   * Opt-in rerank pass over the final fused list (B1). Identity when the stage
   * is not configured; fail-open inside the stage otherwise, so the
   * deterministic fused order is always the fallback the caller receives.
   */
  private async maybeRerank(
    queryText: string,
    fused: QmdSearchResult[],
  ): Promise<QmdSearchResult[]> {
    if (this.rerankStage === null) return fused;
    return this.rerankStage.apply(queryText, fused);
  }

  /** Native FTS5 half of the fused query. Any failure degrades to []. */
  private nativeSearch(
    queryText: string,
    scope: SearchScope,
    questionFallback = false,
  ): Fts5SearchHit[] {
    if (this.native === null) return [];
    try {
      const collections = resolveScopeCollections(scope);
      return questionFallback
        ? this.native.searchQuestionFallback(queryText, NATIVE_SEARCH_K, collections)
        : this.native.search(queryText, NATIVE_SEARCH_K, collections);
    } catch {
      return [];
    }
  }

  /**
   * Dense KNN list for the fusion (B4). Fail-open: dense not configured,
   * embedder down/slow, empty index, or anything thrown all degrade to [] —
   * the lexical fusion is always the floor the serving path stands on.
   */
  private async denseSearch(queryText: string, scope: SearchScope): Promise<DenseSearchHit[]> {
    if (this.dense === null) {
      if (this.denseObserver !== undefined) {
        this.notifyDenseDegraded(new Error('dense arm unavailable after construction'));
      }
      return [];
    }
    try {
      if (
        this.denseObserver !== undefined &&
        (this.dense.index.dimensions === null || this.dense.index.count() === 0)
      ) {
        this.notifyDenseDegraded(new Error('dense index is empty or unbuilt'));
        return [];
      }
      let embedFailure: EmbedFailure | undefined;
      const vectors = await this.dense.queryClient.embed([queryText], 'query', (failure) => {
        embedFailure = failure;
      });
      const queryVec = vectors?.[0];
      if (queryVec === undefined) {
        this.notifyDenseDegraded(
          embedFailure ?? new Error('embedder returned no vector for the query'),
        );
        return [];
      }
      if (queryVec.length !== this.dense.index.dimensions) {
        this.notifyDenseDegraded(new Error('query vector dimension does not match dense index'));
        return [];
      }
      // Scope is pushed INTO the KNN (vec0 partition key), not applied after —
      // so out-of-scope collections (e.g. archive under a curated search)
      // never occupy one of the k slots and starve in-scope recall.
      return this.dense.index.search(queryVec, this.dense.searchK, resolveScopeCollections(scope));
    } catch (err: unknown) {
      this.notifyDenseDegraded(err);
      return [];
    }
  }

  /**
   * Tell an observer the dense arm degraded for this query, then carry on
   * failing open.
   *
   * The callback is optional and unset in serving, so this is a no-op there and
   * the fail-open contract is unchanged. The eval harness sets it to turn a
   * SILENT degradation into a loud one — see `QmdAdapterConfig.dense.onQueryDegraded`
   * for why a silently-degraded measurement is worse than a failed one.
   *
   * Swallows any throw from the observer: this runs inside the fail-open catch,
   * and a broken observer must not convert a degraded query into a failed one.
   */
  private notifyDenseDegraded(reason: unknown): void {
    try {
      this.denseObserver?.(reason);
    } catch {
      /* an observer that throws must not break the fail-open path */
    }
  }

  /**
   * Bring the dense sidecar index up to date with the export tree (B4).
   * Returns `null` when the dense arm is not configured; never throws.
   * Called by `reindex()` after the lexical index update — an embedder outage
   * reports `serviceDown: true` and leaves the dense index stale (degrade),
   * it never fails the reindex.
   */
  async denseSync(): Promise<DenseIndexReport | null> {
    if (this.dense === null) return null;
    try {
      return await this.dense.indexer.sync();
    } catch {
      return {
        embedded: 0,
        removed: 0,
        skipped: 0,
        totalDocs: 0,
        serviceDown: true,
      };
    }
  }

  /**
   * How far the dense index is behind the export tree, read-only (nothing is
   * embedded or removed). `null` when the dense arm is not configured or the
   * count could not be taken.
   */
  densePending(): DensePendingReport | null {
    if (this.dense === null) return null;
    try {
      return this.dense.indexer.pending();
    } catch {
      return null;
    }
  }

  /** Check health of qmd and index state (incl. stalenessSeconds when a probe is wired). */
  async health(): Promise<QmdHealthStatus> {
    return checkHealth(this.executor, this.stalenessProbe);
  }

  /** Update the index */
  async update(): Promise<Result<void, QmdError>> {
    return this.indexLifecycle.update();
  }

  /**
   * Ensure all exportable collections are registered against the git-exporter
   * output tree. Creates each collection's source subdir first so empty
   * categories (e.g. no archived memories yet) still register cleanly —
   * `qmd collection add` against a missing dir would fail.
   */
  async ensureCollections(): Promise<Result<string[], QmdError>> {
    for (const def of getExportableCollections()) {
      mkdirSync(join(this.exportDir, def.sourceSubdir), { recursive: true });
    }
    return this.collections.ensureCollections(this.exportDir);
  }
}

/**
 * Construct the opt-in rerank stage from adapter config (B1). The sidecar
 * score cache is keyed on the PINNED reranker weights (file + sha256 from the
 * weights manifest), so a model bump invalidates prior scores automatically.
 * Returns null instead of throwing when construction fails (e.g. the cache
 * path is unwritable — the stage then simply runs uncached) — rerank is never allowed
 * to take the serving path down.
 */
/**
 * Construct the opt-in dense arm from adapter config (B4). The sqlite-vec
 * sidecar index is keyed on the PINNED embedding weights (file + sha256 from
 * the weights manifest) AND the two EmbeddingGemma prompt prefixes, so a model
 * bump OR a prefix change wipes and rebuilds automatically — the query is
 * always embedded with the exact prefixes the stored doc vectors used.
 * Returns null instead of throwing when construction fails (e.g. the
 * sqlite-vec native extension cannot load, or the index dir is unwritable) —
 * dense is never allowed to take the serving path down.
 */
function buildDenseArm(config: QmdAdapterConfig): DenseArm | null {
  const dense = config.dense;
  if (dense === undefined) return null;
  try {
    const pinned = QMD_WEIGHTS_MANIFEST.models.find((m) => m.id === 'embedding');
    // Prompt prefixes are part of what produced every stored vector; fold them
    // into the invalidation key so editing a prefix can never leave the index
    // serving old-prefix doc vectors against a new-prefix query vector.
    const modelVersion =
      `${pinned?.sha256 ?? 'unpinned'}|q:${EMBEDDINGGEMMA_QUERY_PREFIX}` +
      `|d:${EMBEDDINGGEMMA_DOCUMENT_PREFIX}`;
    const index = new DenseVecIndex({
      path:
        dense.indexPath ??
        join(getQmdTenantIndexPath(config.tenantId, config.basePath), 'dense-vec.sqlite'),
      modelId: pinned?.file ?? 'unknown-embedding',
      modelVersion,
    });
    const queryClient = new EmbedClient({ url: dense.url, timeoutMs: dense.timeoutMs });
    // Passed through verbatim: serving leaves it undefined (fail-open, silent),
    // the eval sets it so a degraded query is observable instead of scored as a
    // genuine miss.
    const onQueryDegraded = dense.onQueryDegraded;
    const indexClient = new EmbedClient({
      url: dense.url,
      timeoutMs: dense.indexTimeoutMs ?? DENSE_INDEX_TIMEOUT_MS,
    });
    const indexer = new DenseIndexer({
      index,
      client: indexClient,
      exportDir: config.exportDir,
      maxDocChars: dense.maxDocChars,
      batchSize: dense.batchSize,
    });
    return {
      index,
      queryClient,
      indexer,
      searchK: dense.searchK ?? DENSE_SEARCH_K,
      ...(onQueryDegraded ? { onQueryDegraded } : {}),
    };
  } catch {
    return null;
  }
}

function buildRerankStage(config: QmdAdapterConfig): RerankStage | null {
  const rerank = config.rerank;
  if (rerank === undefined) return null;
  try {
    const client = new RerankClient({ url: rerank.url, timeoutMs: rerank.timeoutMs });
    const pinned = QMD_WEIGHTS_MANIFEST.models.find((m) => m.id === 'reranker');
    let cache: RerankCache | null = null;
    try {
      cache = new RerankCache({
        path:
          rerank.cachePath ??
          join(getQmdTenantIndexPath(config.tenantId, config.basePath), 'rerank-cache.sqlite'),
        modelId: pinned?.file ?? 'unknown-reranker',
        modelVersion: pinned?.sha256 ?? 'unpinned',
      });
    } catch {
      cache = null; // cache failure degrades to uncached calls, never to no service
    }
    return new RerankStage({
      client,
      cache,
      exportDir: config.exportDir,
      candidateWindow: rerank.candidateWindow,
      topN: rerank.topN,
      maxDocChars: rerank.maxDocChars,
    });
  } catch {
    return null;
  }
}

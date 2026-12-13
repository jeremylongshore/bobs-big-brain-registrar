/**
 * Real-file fixtures for the index-scrub tests (bead 39z.19).
 *
 * The native FTS5 and dense sidecar files are built with the PRODUCTION
 * classes (`NativeIndexManager`, `DenseVecIndex`). The qmd BM25 cache is built
 * with the real pinned qmd binary where a test needs it (see
 * index-scrub-qmd-integration.test.ts); unit tests that must control the qmd
 * cache's rows exactly (orphans, schema drift, mass removal) write a SQLite
 * file with qmd 2.5.3's DDL, copied verbatim from a live index's `.schema`, or
 * qmd 2.9.0's ({@link QMD_290_DDL}) plus the rows 2.9.0 adds ({@link addQmd290Rows}).
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import Database from 'better-sqlite3';
import { computeContentHash } from '@qmd-team-intent-kb/common';

import { DenseVecIndex } from '../dense/dense-index.js';
import { DEFAULT_DENSE_MAX_DOC_CHARS } from '../dense/dense-indexer.js';
import { DENSE_SNIPPET_CHARS } from '../dense/dense-index.js';
import { NativeIndexManager } from '../native/native-index-manager.js';
import { listFilesUnder } from '../scrub/index-scrub.js';

/** Assembled from parts so no scanner treats this file as holding a credential. */
export const SECRET = 'zq' + 'Synth' + 'Ember' + '5Rt7Lp2Nw9Qx';
export const SURVIVOR_TERM = 'heliotrope';

export const MEMORY_A = '0a000000-0000-5000-8000-00000000000a';
export const MEMORY_B = '0b000000-0000-5000-8000-00000000000b';

export const LEAKED = `# Credential note\n\nThe vault passphrase is ${SECRET} until rotation.\n`;
export const REDACTED = '# Credential note\n\n[REDACTED] The passphrase was removed.\n';
export const SURVIVOR = `# Survivor\n\nThe ${SURVIVOR_TERM} convention stays searchable after a scrub.\n`;

/** qmd 2.5.3 index.sqlite DDL (from `.schema` on a live index). */
export const QMD_253_DDL = `
CREATE TABLE content (hash TEXT PRIMARY KEY, doc TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT, collection TEXT NOT NULL, path TEXT NOT NULL,
  title TEXT NOT NULL, hash TEXT NOT NULL, created_at TEXT NOT NULL, modified_at TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY (hash) REFERENCES content(hash) ON DELETE CASCADE, UNIQUE(collection, path));
CREATE TABLE llm_cache (hash TEXT PRIMARY KEY, result TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE content_vectors (
  hash TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0, pos INTEGER NOT NULL DEFAULT 0,
  model TEXT NOT NULL, embedded_at TEXT NOT NULL, embed_fingerprint TEXT NOT NULL DEFAULT '',
  total_chunks INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (hash, seq));
CREATE VIRTUAL TABLE documents_fts USING fts5(filepath, title, body, tokenize='porter unicode61');
CREATE TRIGGER documents_ai AFTER INSERT ON documents WHEN new.active = 1 BEGIN
  INSERT INTO documents_fts(rowid, filepath, title, body)
  SELECT new.id, new.collection || '/' || new.path, new.title,
    (SELECT doc FROM content WHERE hash = new.hash) WHERE new.active = 1;
END;
CREATE TRIGGER documents_ad AFTER DELETE ON documents BEGIN
  DELETE FROM documents_fts WHERE rowid = old.id;
END;
CREATE TRIGGER documents_au AFTER UPDATE ON documents BEGIN
  DELETE FROM documents_fts WHERE rowid = old.id AND new.active = 0;
  INSERT OR REPLACE INTO documents_fts(rowid, filepath, title, body)
  SELECT new.id, new.collection || '/' || new.path, new.title,
    (SELECT doc FROM content WHERE hash = new.hash) WHERE new.active = 1;
END;
`;

export function writeExport(exportDir: string, subdir: string, name: string, body: string): void {
  const dir = join(exportDir, subdir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), body, 'utf8');
}

export interface QmdFixtureDoc {
  collection: string;
  path: string;
  content: string;
  active?: boolean;
}

/**
 * qmd 2.9.0 index.sqlite DDL, copied verbatim from `sqlite_master` of an index
 * qmd 2.9.0 built with `collection add` + `update` (keyword only, no embed).
 * FTS5 shadow tables are omitted; SQLite creates them with documents_fts.
 */
export const QMD_290_DDL = `
CREATE TABLE content (
      hash TEXT PRIMARY KEY,
      doc TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
CREATE TABLE content_vectors (
      hash TEXT NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0,
      pos INTEGER NOT NULL DEFAULT 0,
      model TEXT NOT NULL,
      embed_fingerprint TEXT NOT NULL DEFAULT '',
      total_chunks INTEGER NOT NULL DEFAULT 1,
      embedded_at TEXT NOT NULL,
      PRIMARY KEY (hash, seq)
    );
CREATE TABLE document_metadata (
      document_id INTEGER PRIMARY KEY,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      extraction_version INTEGER NOT NULL,
      extraction_error TEXT,
      extracted_at TEXT NOT NULL,
      FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
    );
CREATE TABLE document_metadata_values (
      document_id INTEGER NOT NULL,
      key TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      value_type TEXT NOT NULL,
      text_value TEXT,
      number_value REAL,
      boolean_value INTEGER,
      PRIMARY KEY (document_id, key, ordinal),
      FOREIGN KEY (document_id)
        REFERENCES document_metadata(document_id)
        ON DELETE CASCADE,
      CHECK (value_type IN ('string', 'number', 'boolean')),
      CHECK (
        (value_type = 'string' AND text_value IS NOT NULL AND number_value IS NULL AND boolean_value IS NULL)
        OR (value_type = 'number' AND number_value IS NOT NULL AND text_value IS NULL AND boolean_value IS NULL)
        OR (value_type = 'boolean' AND boolean_value IN (0, 1) AND text_value IS NULL AND number_value IS NULL)
      )
    );
CREATE TABLE documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      collection TEXT NOT NULL,
      path TEXT NOT NULL,
      title TEXT NOT NULL,
      hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      modified_at TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY (hash) REFERENCES content(hash) ON DELETE CASCADE,
      UNIQUE(collection, path)
    );
CREATE VIRTUAL TABLE documents_fts USING fts5(
    filepath, title, body,
    tokenize='porter unicode61'
  );
CREATE TABLE file_sync_state (
      collection    TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      mtime_ms      INTEGER NOT NULL,
      size          INTEGER NOT NULL,
      content_hash  TEXT NOT NULL,
      document_id   INTEGER NOT NULL,
      PRIMARY KEY (collection, relative_path)
    );
CREATE TABLE llm_cache (
      hash TEXT PRIMARY KEY,
      result TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
CREATE TABLE processor_modes (collection TEXT PRIMARY KEY);
CREATE TABLE processor_outputs (
      collection TEXT NOT NULL, source TEXT NOT NULL, path TEXT NOT NULL, hash TEXT NOT NULL, current INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(collection, path)
    );
CREATE TABLE processor_sources (
      collection TEXT NOT NULL, source TEXT NOT NULL, fingerprint TEXT NOT NULL, output_count INTEGER NOT NULL,
      PRIMARY KEY(collection, source)
    );
CREATE TABLE processor_specs (collection TEXT PRIMARY KEY, spec TEXT NOT NULL);
CREATE TABLE store_collections (
      name TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      pattern TEXT NOT NULL DEFAULT '**/*.md',
      ignore_patterns TEXT,
      include_by_default INTEGER DEFAULT 1,
      update_command TEXT,
      context TEXT
    );
CREATE TABLE store_config (
      key TEXT PRIMARY KEY,
      value TEXT
    );
CREATE TABLE vector_collection_ids (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE
    );
CREATE TABLE vector_rows (
      id INTEGER PRIMARY KEY,
      hash TEXT NOT NULL,
      seq INTEGER NOT NULL,
      collection_id INTEGER NOT NULL,
      UNIQUE(hash, seq, collection_id)
    );
CREATE INDEX idx_content_vectors_model_fingerprint
      ON content_vectors(model, embed_fingerprint, hash, total_chunks);
CREATE INDEX idx_documents_collection ON documents(collection, active);
CREATE INDEX idx_documents_hash ON documents(hash);
CREATE INDEX idx_documents_path ON documents(path, active);
CREATE INDEX idx_file_sync_state_collection ON file_sync_state(collection);
CREATE INDEX idx_metadata_boolean_lookup
    ON document_metadata_values(key, boolean_value, document_id)
    WHERE value_type = 'boolean';
CREATE INDEX idx_metadata_number_lookup
    ON document_metadata_values(key, number_value, document_id)
    WHERE value_type = 'number';
CREATE INDEX idx_metadata_text_lookup
    ON document_metadata_values(key, text_value, document_id)
    WHERE value_type = 'string';
CREATE INDEX idx_processor_outputs_source ON processor_outputs(collection, source);
CREATE INDEX idx_vector_rows_collection ON vector_rows(collection_id);
CREATE TRIGGER documents_ad AFTER DELETE ON documents BEGIN
      DELETE FROM documents_fts WHERE rowid = old.id;
    END;
CREATE TRIGGER documents_ai AFTER INSERT ON documents
    WHEN new.active = 1
    BEGIN
      INSERT INTO documents_fts(rowid, filepath, title, body)
      SELECT
        new.id,
        new.collection || '/' || new.path,
        new.title,
        (SELECT doc FROM content WHERE hash = new.hash)
      WHERE new.active = 1;
    END;
CREATE TRIGGER documents_au AFTER UPDATE ON documents
    BEGIN
      -- Delete from FTS if no longer active
      DELETE FROM documents_fts WHERE rowid = old.id AND new.active = 0;

      -- Update FTS if still/newly active
      INSERT OR REPLACE INTO documents_fts(rowid, filepath, title, body)
      SELECT
        new.id,
        new.collection || '/' || new.path,
        new.title,
        (SELECT doc FROM content WHERE hash = new.hash)
      WHERE new.active = 1;
    END;
`;

/**
 * Fill the tables qmd 2.9.0 adds per document, the way its update does: each
 * document's front matter as JSON and one row per value, its path and hash in
 * file_sync_state. Also leave the per-process FTS rebuild and snapshot copies an
 * interrupted 2.9 rebuild leaves behind, which hold document text.
 */
export function addQmd290Rows(path: string, opts: { transient?: boolean } = {}): void {
  const db = new Database(path);
  try {
    const docs = db
      .prepare(
        'SELECT d.id, d.collection, d.path, d.hash, c.doc FROM documents d JOIN content c ON c.hash = d.hash',
      )
      .all() as Array<{ id: number; collection: string; path: string; hash: string; doc: string }>;
    const now = '2026-12-13T00:00:00.000Z';
    const meta = db.prepare('INSERT INTO document_metadata VALUES (?, ?, 1, NULL, ?)');
    const value = db.prepare(
      "INSERT INTO document_metadata_values VALUES (?, 'summary', 0, 'string', ?, NULL, NULL)",
    );
    const sync = db.prepare('INSERT INTO file_sync_state VALUES (?, ?, 1, ?, ?, ?)');
    for (const doc of docs) {
      const summary = doc.doc.split('\n').slice(2).join(' ').trim();
      meta.run(doc.id, JSON.stringify({ summary }), now);
      value.run(doc.id, summary);
      sync.run(doc.collection, doc.path, doc.doc.length, doc.hash, doc.id);
    }
    if (opts.transient === true) {
      const suffix = '4242_1797146587197_k3x9';
      db.exec(
        `CREATE VIRTUAL TABLE "documents_fts_rebuild_${suffix}" USING fts5(filepath, title, body, tokenize='porter unicode61')`,
      );
      db.exec(
        `CREATE TABLE "documents_fts_snapshot_${suffix}" (rowid_ref INTEGER PRIMARY KEY, body TEXT)`,
      );
      const rebuild = db.prepare(
        `INSERT INTO "documents_fts_rebuild_${suffix}"(filepath, title, body) VALUES (?, 'title', ?)`,
      );
      const snapshot = db.prepare(
        `INSERT INTO "documents_fts_snapshot_${suffix}"(rowid_ref, body) VALUES (?, ?)`,
      );
      for (const doc of docs) {
        rebuild.run(`${doc.collection}/${doc.path}`, doc.doc);
        snapshot.run(doc.id, doc.doc);
      }
    }
  } finally {
    db.close();
  }
}

/** Write a qmd-2.5.3-shaped index.sqlite holding `docs`. Extra content rows become orphans. */
export function buildQmdFixture(
  path: string,
  docs: readonly QmdFixtureDoc[],
  orphanContent: readonly string[] = [],
  ddl: string = QMD_253_DDL,
): void {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  try {
    db.pragma('journal_mode = WAL');
    db.exec(ddl);
    const now = '2026-10-04T00:00:00.000Z';
    const addContent = db.prepare('INSERT OR IGNORE INTO content VALUES (?, ?, ?)');
    for (const text of orphanContent) addContent.run(computeContentHash(text), text, now);
    const addDoc = db.prepare(
      'INSERT INTO documents (collection, path, title, hash, created_at, modified_at, active) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    for (const doc of docs) {
      const hash = computeContentHash(doc.content);
      addContent.run(hash, doc.content, now);
      addDoc.run(doc.collection, doc.path, 'title', hash, now, now, doc.active === false ? 0 : 1);
    }
    db.prepare('INSERT INTO llm_cache VALUES (?, ?, ?)').run('k', 'cached', now);
  } finally {
    db.close();
  }
}

/** Build a native FTS5 index from the export tree with the production manager. */
export function buildNative(path: string, exportDir: string): void {
  const manager = new NativeIndexManager({ exportDir, indexPath: path, refreshTtlMs: 0 });
  try {
    manager.ensureFresh(Date.now());
  } finally {
    manager.close();
  }
}

/** A deterministic unit vector so the dense index can be built without the embedder. */
function fakeEmbedding(seed: number): Float32Array {
  const v = new Float32Array(8).map((_, i) => Math.sin(seed + i) + 1.5);
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => x / norm);
}

/** Build a dense sidecar for the given export docs, exactly as DenseIndexer.sync stores them. */
export function buildDense(
  path: string,
  docs: ReadonlyArray<{ collection: string; name: string; content: string }>,
): void {
  const index = new DenseVecIndex({ path, modelId: 'fixture-model', modelVersion: 'fixture-v1' });
  try {
    docs.forEach((doc, i) => {
      index.upsert({
        docId: `qmd://${doc.collection}/${doc.name}`,
        collection: doc.collection,
        contentHash: computeContentHash(doc.content.slice(0, DEFAULT_DENSE_MAX_DOC_CHARS)),
        snippet: doc.content.slice(0, DENSE_SNIPPET_CHARS),
        embedding: fakeEmbedding(i),
      });
    });
  } finally {
    index.close();
  }
}

/** Files under `dir` (relative) whose bytes contain `needle`. */
export function filesContaining(dir: string, needle: string): string[] {
  const bytes = Buffer.from(needle, 'utf8');
  return listFilesUnder(dir)
    .filter((file) => readFileSync(file).includes(bytes))
    .map((file) => relative(dir, file));
}

/** sha256 + mtime of every file under `dir`, keyed by relative path. */
export function fingerprint(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const file of listFilesUnder(dir)) {
    const hash = createHash('sha256').update(readFileSync(file)).digest('hex');
    out[relative(dir, file)] = `${hash}@${statSync(file).mtimeMs}`;
  }
  return out;
}

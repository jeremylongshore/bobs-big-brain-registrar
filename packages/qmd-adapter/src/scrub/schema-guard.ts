import type Database from 'better-sqlite3';

import { PINNED_QMD_VERSION } from '../qmd-pin.js';

/**
 * Schema guard for the index scrub (umbrella bead compile-then-govern-39z.19).
 *
 * The scrub deletes rows from three SQLite files it does not all own. The qmd
 * BM25 cache (`cache/qmd/index.sqlite`) is written by the pinned `@tobilu/qmd`
 * binary, so its layout can change under us on a version bump. Deleting rows
 * from a table whose meaning we guessed is how a scrub corrupts an index or,
 * worse, reports "clean" while the text sits in a column it never looked at.
 * So the scrub FAILS CLOSED: before it reads or writes a file it compares the
 * tables and columns it depends on with the layout recorded here, and refuses
 * the file on any difference.
 *
 * The qmd layout is tied to {@link PINNED_QMD_VERSION}. A unit test asserts the
 * root `package.json` pins exactly that version, so bumping qmd without
 * re-checking this layout fails CI rather than drifting silently.
 *
 * The qmd file is also checked STRICTLY ({@link QMD_INDEX_STRICT}): any table
 * this file does not name is refused, so a qmd release that adds a table able to
 * hold document text cannot pass the guard unexamined. qmd 2.9.0 added three
 * such tables (document_metadata, document_metadata_values, file_sync_state).
 */

/** The `@tobilu/qmd` version whose index layout {@link QMD_INDEX_SCHEMA} records. */
export { PINNED_QMD_VERSION };

/** One table's expected columns (exact set, order-insensitive). */
export interface TableShape {
  table: string;
  columns: readonly string[];
  /** Absent tables are allowed (created lazily by the owner); present ones must match. */
  optional?: boolean;
  /** FTS5 virtual table: its CREATE statement must use fts5 and keep its own content. */
  fts5?: boolean;
  /**
   * The scrub does not clean this table, so it must hold no rows. Used for
   * tables of qmd features this system never enables (document processors).
   */
  mustBeEmpty?: boolean;
}

/** Strict mode: tables allowed in the file beyond the listed shapes, by name pattern. */
export interface StrictTables {
  /** Tables qmd or SQLite own whose rows mirror a checked table, or carry no document data. */
  allowed: readonly RegExp[];
}

/**
 * Per-process FTS shadow and snapshot tables qmd 2.9 builds during a CJK rebuild
 * (and the legacy fixed-name `documents_fts_rebuild`). A crash mid-rebuild leaves
 * them behind holding document text; the scrub drops them.
 */
export const QMD_TRANSIENT_FTS_TABLE = /^documents_fts_(rebuild|snapshot)(_|$)/;

/** qmd 2.9.0 `index.sqlite`: every table the file may hold, and what each may contain. */
export const QMD_INDEX_SCHEMA: readonly TableShape[] = [
  {
    table: 'documents',
    columns: ['id', 'collection', 'path', 'title', 'hash', 'created_at', 'modified_at', 'active'],
  },
  { table: 'content', columns: ['hash', 'doc', 'created_at'] },
  { table: 'documents_fts', columns: ['filepath', 'title', 'body'], fts5: true },
  {
    table: 'content_vectors',
    columns: ['hash', 'seq', 'pos', 'model', 'embedded_at', 'embed_fingerprint', 'total_chunks'],
    optional: true,
  },
  { table: 'llm_cache', columns: ['hash', 'result', 'created_at'], optional: true },
  // Added in qmd 2.9.0 and filled on every update, even keyword-only: the
  // document's front matter as JSON, its values one per row, and its path and
  // hash. The scrub deletes these rows for every document it removes.
  {
    table: 'document_metadata',
    columns: [
      'document_id',
      'metadata_json',
      'extraction_version',
      'extraction_error',
      'extracted_at',
    ],
    optional: true,
  },
  {
    table: 'document_metadata_values',
    columns: [
      'document_id',
      'key',
      'ordinal',
      'value_type',
      'text_value',
      'number_value',
      'boolean_value',
    ],
    optional: true,
  },
  {
    table: 'file_sync_state',
    columns: ['collection', 'relative_path', 'mtime_ms', 'size', 'content_hash', 'document_id'],
    optional: true,
  },
  // qmd 2.9.0 vector layout (empty unless `qmd embed` runs; this system never
  // runs it). Rows are removed with their content hash.
  { table: 'vector_rows', columns: ['id', 'hash', 'seq', 'collection_id'], optional: true },
  { table: 'vector_collection_ids', columns: ['id', 'name'], optional: true },
  // Collection registry and settings: names, paths and globs, no document text.
  {
    table: 'store_collections',
    columns: [
      'name',
      'path',
      'pattern',
      'ignore_patterns',
      'include_by_default',
      'update_command',
      'context',
    ],
    optional: true,
  },
  { table: 'store_config', columns: ['key', 'value'], optional: true },
  // qmd document processors: never enabled here, so never cleaned. Any row is a refusal.
  { table: 'processor_modes', columns: ['collection'], optional: true, mustBeEmpty: true },
  {
    table: 'processor_outputs',
    columns: ['collection', 'source', 'path', 'hash', 'current'],
    optional: true,
    mustBeEmpty: true,
  },
  {
    table: 'processor_sources',
    columns: ['collection', 'source', 'fingerprint', 'output_count'],
    optional: true,
    mustBeEmpty: true,
  },
  {
    table: 'processor_specs',
    columns: ['collection', 'spec'],
    optional: true,
    mustBeEmpty: true,
  },
];

/**
 * Tables the qmd file may hold beyond {@link QMD_INDEX_SCHEMA}:
 * - SQLite's own (`sqlite_sequence`, `sqlite_stat*`);
 * - the FTS5 shadow tables of `documents_fts`, which mirror it and are rebuilt by the scrub;
 * - the vec0 tables and their shadows (`vectors_vec` from qmd 2.5, `vectors_by_collection`
 *   from 2.9), whose rows the scrub removes by hash;
 * - leftover per-process FTS rebuild and snapshot copies from an interrupted qmd 2.9
 *   rebuild, which hold document text and are DROPPED by the scrub.
 */
export const QMD_INDEX_STRICT: StrictTables = {
  allowed: [
    /^sqlite_/,
    /^documents_fts_(config|content|data|docsize|idx)$/,
    /^vectors_vec(_|$)/,
    /^vectors_by_collection(_|$)/,
    QMD_TRANSIENT_FTS_TABLE,
  ],
};

/** `native-fts5.sqlite` (owned by this package: native/fts5-backend.ts + native-index-manager.ts). */
export const NATIVE_INDEX_SCHEMA: readonly TableShape[] = [
  { table: 'docs', columns: ['id', 'collection', 'content'], fts5: true },
  { table: 'files', columns: ['path', 'doc_id', 'mtime_ms'], optional: true },
];

/** `dense-vec.sqlite` (owned by this package: dense/dense-index.ts). */
export const DENSE_INDEX_SCHEMA: readonly TableShape[] = [
  {
    table: 'dense_docs',
    columns: ['rowid', 'doc_id', 'collection', 'content_hash', 'snippet', 'embedded_ms'],
  },
  { table: 'dense_meta', columns: ['key', 'value'] },
];

function columnsOf(db: Database.Database, table: string): string[] {
  const rows = db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as Array<{
    name: string;
  }>;
  return rows.map((row) => row.name);
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((item) => set.has(item));
}

/** Problems with one table, or [] when it matches. */
function checkTable(db: Database.Database, shape: TableShape): string[] {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(shape.table) as { sql: string | null } | undefined;
  if (row === undefined) {
    return shape.optional === true ? [] : [`table ${shape.table} is missing`];
  }
  const problems: string[] = [];
  if (shape.fts5 === true) {
    const sql = (row.sql ?? '').toLowerCase();
    if (!/using\s+fts5\s*\(/.test(sql)) problems.push(`${shape.table} is not an FTS5 table`);
    // External-content and contentless tables keep no text of their own, so a
    // 'rebuild' would read it from somewhere this guard has not checked.
    if (/\bcontent\s*=/.test(sql)) {
      problems.push(`${shape.table} is an external-content or contentless FTS5 table`);
    }
  }
  if (shape.mustBeEmpty === true) {
    const row = db.prepare(`SELECT count(*) AS n FROM "${shape.table}"`).get() as { n: number };
    if (row.n > 0) {
      problems.push(`${shape.table} holds ${row.n} row(s); the scrub does not clean it`);
    }
  }
  const actual = columnsOf(db, shape.table);
  if (!sameSet(actual, shape.columns)) {
    problems.push(
      `${shape.table} columns are [${[...actual].sort().join(', ')}], expected [${[...shape.columns]
        .sort()
        .join(', ')}]`,
    );
  }
  return problems;
}

/**
 * Compare a database with an expected layout. Returns one message per
 * difference (table and column NAMES only — never row data); [] means match.
 */
export function checkSchema(
  db: Database.Database,
  expected: readonly TableShape[],
  strict?: StrictTables,
): string[] {
  const problems = expected.flatMap((shape) => checkTable(db, shape));
  if (strict !== undefined) {
    const known = new Set(expected.map((shape) => shape.table));
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;
    for (const { name } of tables) {
      if (known.has(name) || strict.allowed.some((pattern) => pattern.test(name))) continue;
      problems.push(`table ${name} is not known to the scrub`);
    }
  }
  return problems;
}

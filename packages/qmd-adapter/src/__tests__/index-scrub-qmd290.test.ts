/**
 * Index scrub against the qmd 2.9.0 index layout.
 *
 * qmd 2.9.0 added tables that hold per-document data even in keyword-only use:
 * document_metadata (front matter as JSON), document_metadata_values (one value
 * per row) and file_sync_state (path + content hash). An interrupted 2.9 FTS
 * rebuild can also leave per-process copies of the full-text table behind. A
 * scrub that knew only the 2.5.3 tables would report "clean" while a redacted
 * secret sat in any of them, so these tests seed the secret into every one and
 * scan the files' bytes afterwards. Synthetic secret only.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { QMD_INDEX_SCHEMA, QMD_INDEX_STRICT, checkSchema } from '../scrub/schema-guard.js';
import { scrubIndexes } from '../scrub/index-scrub.js';
import {
  LEAKED,
  MEMORY_A,
  MEMORY_B,
  QMD_253_DDL,
  QMD_290_DDL,
  REDACTED,
  SECRET,
  SURVIVOR,
  addQmd290Rows,
  buildQmdFixture,
  filesContaining,
  writeExport,
} from './index-scrub-fixtures.js';

let work: string;
let indexDir: string;
let exportDir: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'index-scrub-290-'));
  indexDir = join(work, 'qmd-index');
  exportDir = join(work, 'kb-export');
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

const TENANT = 'intent-solutions';
const qmdPath = (): string => join(indexDir, TENANT, 'cache', 'qmd', 'index.sqlite');

/** A 2.9.0 index holding leaked memory A and survivor B, then A's export is redacted. */
function buildLeaked290(opts: { transient?: boolean } = {}): void {
  writeExport(exportDir, 'curated', `${MEMORY_A}.md`, LEAKED);
  writeExport(exportDir, 'curated', `${MEMORY_B}.md`, SURVIVOR);
  buildQmdFixture(
    qmdPath(),
    [
      { collection: 'kb-curated', path: `${MEMORY_A}.md`, content: LEAKED },
      { collection: 'kb-curated', path: `${MEMORY_B}.md`, content: SURVIVOR },
    ],
    [],
    QMD_290_DDL,
  );
  addQmd290Rows(qmdPath(), opts);
  writeExport(exportDir, 'curated', `${MEMORY_A}.md`, REDACTED);
}

function count(sql: string): number {
  const db = new Database(qmdPath(), { readonly: true });
  try {
    return (db.prepare(sql).get() as { n: number }).n;
  } finally {
    db.close();
  }
}

describe('schema guard — qmd 2.9.0 layout', () => {
  it('accepts the recorded 2.9.0 layout, strictly', () => {
    buildLeaked290({ transient: true });
    const db = new Database(qmdPath(), { readonly: true });
    try {
      expect(checkSchema(db, QMD_INDEX_SCHEMA, QMD_INDEX_STRICT)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('still accepts a 2.5.3 index, which 2.9.0 migrates on first open', () => {
    buildQmdFixture(
      qmdPath(),
      [{ collection: 'kb', path: 'a.md', content: SURVIVOR }],
      [],
      QMD_253_DDL,
    );
    const db = new Database(qmdPath(), { readonly: true });
    try {
      expect(checkSchema(db, QMD_INDEX_SCHEMA, QMD_INDEX_STRICT)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('refuses a table it does not know, naming it', () => {
    buildLeaked290();
    const db = new Database(qmdPath());
    try {
      db.exec('CREATE TABLE future_notes (doc_id INTEGER, body TEXT)');
      expect(checkSchema(db, QMD_INDEX_SCHEMA, QMD_INDEX_STRICT)).toEqual([
        'table future_notes is not known to the scrub',
      ]);
    } finally {
      db.close();
    }
  });

  it('refuses document-processor rows, which the scrub does not clean', () => {
    buildLeaked290();
    const db = new Database(qmdPath());
    try {
      db.prepare('INSERT INTO processor_outputs VALUES (?, ?, ?, ?, 1)').run(
        'kb-curated',
        'pdf',
        'derived.md',
        'h',
      );
      expect(checkSchema(db, QMD_INDEX_SCHEMA, QMD_INDEX_STRICT)).toEqual([
        'processor_outputs holds 1 row(s); the scrub does not clean it',
      ]);
    } finally {
      db.close();
    }
  });

  it('does not apply the strict check unless asked (native and dense files)', () => {
    buildLeaked290();
    const db = new Database(qmdPath());
    try {
      db.exec('CREATE TABLE future_notes (doc_id INTEGER, body TEXT)');
      expect(checkSchema(db, QMD_INDEX_SCHEMA)).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe('scrubIndexes — qmd 2.9.0 per-document tables', () => {
  it('removes the secret from metadata, metadata values and sync state, and keeps the survivor', () => {
    buildLeaked290();
    expect(filesContaining(indexDir, SECRET).length).toBeGreaterThan(0);
    expect(count('SELECT count(*) AS n FROM document_metadata')).toBe(2);

    const report = scrubIndexes({ indexDir, exportDir, fragments: [SECRET] });

    expect(report.complete).toBe(true);
    const qmd = report.tenants[0]!.files.find((f) => f.kind === 'qmd')!;
    expect(qmd.status).toBe('scrubbed');
    expect(qmd.removed.metadataRows).toBe(2);
    expect(qmd.removed.syncRows).toBe(1);
    expect(filesContaining(indexDir, SECRET)).toEqual([]);
    // The survivor keeps every 2.9.0 row.
    expect(count('SELECT count(*) AS n FROM document_metadata')).toBe(1);
    expect(count('SELECT count(*) AS n FROM document_metadata_values')).toBe(1);
    expect(
      count(`SELECT count(*) AS n FROM file_sync_state WHERE relative_path = '${MEMORY_B}.md'`),
    ).toBe(1);
    expect(
      count(`SELECT count(*) AS n FROM file_sync_state WHERE relative_path = '${MEMORY_A}.md'`),
    ).toBe(0);
  });

  it('drops leftover FTS rebuild and snapshot copies, which hold document text', () => {
    buildLeaked290({ transient: true });
    const report = scrubIndexes({ indexDir, exportDir, fragments: [SECRET] });

    expect(report.complete).toBe(true);
    const qmd = report.tenants[0]!.files.find((f) => f.kind === 'qmd')!;
    expect(qmd.removed.transientTables).toBe(2);
    expect(filesContaining(indexDir, SECRET)).toEqual([]);
    expect(
      count(
        "SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'documents_fts_rebuild%' OR name LIKE 'documents_fts_snapshot%'",
      ),
    ).toBe(0);
  });

  it('removes qmd 2.9.0 vector rows for removed content', () => {
    buildLeaked290();
    const db = new Database(qmdPath());
    try {
      const hashes = db.prepare('SELECT hash FROM documents ORDER BY id').all() as Array<{
        hash: string;
      }>;
      db.prepare("INSERT INTO vector_collection_ids(id, name) VALUES (1, 'kb-curated')").run();
      const add = db.prepare('INSERT INTO vector_rows(hash, seq, collection_id) VALUES (?, 0, 1)');
      for (const { hash } of hashes) add.run(hash);
    } finally {
      db.close();
    }

    const report = scrubIndexes({ indexDir, exportDir, fragments: [SECRET] });

    expect(report.complete).toBe(true);
    expect(count('SELECT count(*) AS n FROM vector_rows')).toBe(1);
  });

  it('is idempotent on the 2.9.0 layout', () => {
    buildLeaked290({ transient: true });
    scrubIndexes({ indexDir, exportDir, fragments: [SECRET] });
    const second = scrubIndexes({ indexDir, exportDir, fragments: [SECRET] });
    const qmd = second.tenants[0]!.files.find((f) => f.kind === 'qmd')!;
    // A live run reports 'scrubbed'; idempotent means it removed nothing.
    expect(second.complete).toBe(true);
    expect(qmd.status).toBe('scrubbed');
    expect(Object.values(qmd.removed).every((n) => n === 0)).toBe(true);
  });
});

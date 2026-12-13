import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { KNOWN_COLLECTIONS } from '../collections/collection-registry.js';
import type { EvalDataset, EvalQuery } from './eval-types.js';

/**
 * A known-item retrieval set built from a brain's own exported memories, for an
 * install that has no hand-labeled queries (any business on day one).
 *
 * Each selected memory contributes one query, its title, whose gold answer is
 * that memory's own `qmd://` citation. Every other memory with the identical
 * title is gold too, so a duplicate title is never scored as a miss.
 *
 * What it measures: whether the index still finds what it holds. It catches a
 * broken or partial index, a tokenizer or qmd upgrade that stops matching, and
 * a dense outage that drops results. It does NOT measure answer quality for
 * questions people really ask; hand-labeled queries in the same file format can
 * be added for that.
 *
 * Deterministic: the same export tree always yields the same queries in the
 * same order (selection is by SHA-256 of the citation, not by file order or
 * time), so a floor measured once stays comparable.
 */

/** Default number of memories sampled; small enough to run in minutes. */
export const DEFAULT_KNOWN_ITEMS = 50;

/** Titles shorter than this carry too little signal to be a fair query. */
const MIN_TITLE_CHARS = 8;

export interface KnownItemOptions {
  /** How many memories to sample (default {@link DEFAULT_KNOWN_ITEMS}). */
  maxItems?: number;
  /** Dataset name recorded in the file and the report. */
  name?: string;
}

interface ExportedMemory {
  citation: string;
  title: string;
}

/** The `title:` value of an exported memory's frontmatter, or null. */
export function readExportedTitle(markdown: string): string | null {
  if (!markdown.startsWith('---\n')) return null;
  const end = markdown.indexOf('\n---', 4);
  if (end < 0) return null;
  for (const line of markdown.slice(4, end).split('\n')) {
    const m = /^title: "((?:[^"\\]|\\.)*)"$/.exec(line);
    // The exporter escapes only backslash and double quote.
    if (m) return m[1]!.replace(/\\(["\\])/g, '$1');
  }
  return null;
}

/**
 * Every memory in the collections the default (`curated`) search covers, with
 * its citation and title. Collections outside that scope (archive, bulk) are
 * skipped: the eval queries the default scope, so their memories could never be
 * found and would only measure the scope rule.
 */
export function listExportedMemories(exportDir: string): ExportedMemory[] {
  const memories: ExportedMemory[] = [];
  for (const collection of KNOWN_COLLECTIONS) {
    if (!collection.includeInDefaultSearch || collection.sourceSubdir === null) continue;
    const dir = join(exportDir, collection.sourceSubdir);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith('.md')) continue;
      const title = readExportedTitle(readFileSync(join(dir, file), 'utf8'));
      if (title === null) continue;
      memories.push({ citation: `qmd://${collection.name}/${file}`, title });
    }
  }
  return memories;
}

function rank(citation: string): string {
  return createHash('sha256').update(citation).digest('hex');
}

/** Build the known-item dataset for `exportDir`. Throws when nothing qualifies. */
export function buildKnownItemDataset(
  exportDir: string,
  options: KnownItemOptions = {},
): EvalDataset {
  const maxItems = options.maxItems ?? DEFAULT_KNOWN_ITEMS;
  if (!Number.isInteger(maxItems) || maxItems < 1) {
    throw new Error(`maxItems must be a positive whole number, got ${maxItems}`);
  }
  const memories = listExportedMemories(exportDir);
  const byTitle = new Map<string, string[]>();
  for (const m of memories) {
    const key = m.title.trim().toLowerCase();
    byTitle.set(key, [...(byTitle.get(key) ?? []), m.citation]);
  }
  const eligible = memories
    .filter((m) => m.title.trim().length >= MIN_TITLE_CHARS)
    .sort((a, b) => (rank(a.citation) < rank(b.citation) ? -1 : 1));

  const seenTitles = new Set<string>();
  const queries: EvalQuery[] = [];
  for (const m of eligible) {
    if (queries.length >= maxItems) break;
    const key = m.title.trim().toLowerCase();
    // One query per distinct title: duplicates share one gold set.
    if (seenTitles.has(key)) continue;
    seenTitles.add(key);
    queries.push({
      id: `k${String(queries.length + 1).padStart(3, '0')}`,
      kind: 'lexical',
      query: m.title.trim(),
      relevant: [...byTitle.get(key)!].sort(),
      notes: 'Known item: the memory titled this query.',
    });
  }
  if (queries.length === 0) {
    throw new Error(
      `no exported memory in ${exportDir} has a usable title (in the default search ` +
        `collections, at least ${MIN_TITLE_CHARS} characters); export the brain first`,
    );
  }
  return {
    name: options.name ?? 'known-item',
    idSpace: 'qmd:// citation',
    queries,
  };
}

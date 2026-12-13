import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  buildKnownItemDataset,
  listExportedMemories,
  readExportedTitle,
} from '../eval/known-item-dataset.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** The exporter's file shape: frontmatter with an escaped title, heading, body. */
function memoryFile(title: string, body = 'Body text.'): string {
  const escaped = title.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `---\nid: "x"\ntitle: "${escaped}"\ncategory: "convention"\n---\n\n# ${title}\n\n${body}\n`;
}

function exportTree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'known-item-'));
  dirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

describe('readExportedTitle', () => {
  it('reads the frontmatter title and undoes the exporter escaping', () => {
    expect(readExportedTitle(memoryFile('Plain title here'))).toBe('Plain title here');
    expect(readExportedTitle(memoryFile('Say "hi" to C:\\temp'))).toBe('Say "hi" to C:\\temp');
  });

  it('returns null without frontmatter or a title line', () => {
    expect(readExportedTitle('# Just a heading\n')).toBeNull();
    expect(readExportedTitle('---\nid: "x"\n---\n')).toBeNull();
    expect(readExportedTitle('---\ntitle: "never closed"\n')).toBeNull();
  });
});

describe('listExportedMemories', () => {
  it('covers only the default search collections and names citations by collection', () => {
    const root = exportTree({
      'curated/a.md': memoryFile('Curated memory title'),
      'decisions/b.md': memoryFile('Decision memory title'),
      'guides/c.md': memoryFile('Guide memory title'),
      'archive/d.md': memoryFile('Archived memory title'),
      'bulk/e.md': memoryFile('Bulk memory title'),
      'curated/notes.txt': 'not markdown',
    });
    const citations = listExportedMemories(root).map((m) => m.citation);
    expect(citations).toContain('qmd://kb-curated/a.md');
    expect(citations).toContain('qmd://kb-decisions/b.md');
    expect(citations).toContain('qmd://kb-guides/c.md');
    expect(citations).not.toContain('qmd://kb-archive/d.md');
    expect(citations).not.toContain('qmd://kb-bulk/e.md');
    expect(citations).toHaveLength(3);
  });
});

describe('buildKnownItemDataset', () => {
  it('makes one title query per memory whose gold is that memory', () => {
    const root = exportTree({
      'curated/a.md': memoryFile('Harbor ferry schedule'),
      'guides/b.md': memoryFile('Lighthouse lamp log'),
    });
    const ds = buildKnownItemDataset(root);
    expect(ds.name).toBe('known-item');
    expect(ds.idSpace).toBe('qmd:// citation');
    const byQuery = Object.fromEntries(ds.queries.map((q) => [q.query, q.relevant]));
    expect(byQuery).toEqual({
      'Harbor ferry schedule': ['qmd://kb-curated/a.md'],
      'Lighthouse lamp log': ['qmd://kb-guides/b.md'],
    });
    expect(ds.queries.every((q) => q.kind === 'lexical')).toBe(true);
  });

  it('gives a duplicated title one query with every memory of that title as gold', () => {
    const root = exportTree({
      'curated/a.md': memoryFile('Shared memory title'),
      'curated/b.md': memoryFile('shared memory TITLE'),
    });
    const ds = buildKnownItemDataset(root);
    expect(ds.queries).toHaveLength(1);
    expect(ds.queries[0]!.relevant).toEqual(['qmd://kb-curated/a.md', 'qmd://kb-curated/b.md']);
  });

  it('skips titles too short to be a fair query', () => {
    const root = exportTree({
      'curated/a.md': memoryFile('Short'),
      'curated/b.md': memoryFile('Long enough title'),
    });
    expect(buildKnownItemDataset(root).queries.map((q) => q.query)).toEqual(['Long enough title']);
  });

  it('caps the sample and picks the same memories regardless of file order', () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 30; i++) files[`curated/m${i}.md`] = memoryFile(`Memory number ${i}`);
    const first = buildKnownItemDataset(exportTree(files), { maxItems: 7 });
    const reversed = Object.fromEntries(Object.entries(files).reverse());
    const second = buildKnownItemDataset(exportTree(reversed), { maxItems: 7 });
    expect(first.queries).toHaveLength(7);
    expect(second.queries).toEqual(first.queries);
    expect(first.queries.map((q) => q.id)).toEqual([
      'k001',
      'k002',
      'k003',
      'k004',
      'k005',
      'k006',
      'k007',
    ]);
  });

  it('refuses an export with nothing usable, and a bad sample size', () => {
    const empty = exportTree({ 'curated/a.md': memoryFile('Tiny') });
    expect(() => buildKnownItemDataset(empty)).toThrow(/no exported memory/);
    const root = exportTree({ 'curated/a.md': memoryFile('Long enough title') });
    expect(() => buildKnownItemDataset(root, { maxItems: 0 })).toThrow(/maxItems/);
    expect(() => buildKnownItemDataset(root, { maxItems: 2.5 })).toThrow(/maxItems/);
  });
});

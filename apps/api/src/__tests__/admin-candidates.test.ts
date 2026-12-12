import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import {
  AuditRepository,
  CandidateRepository,
  MemoryRepository,
  PolicyRepository,
  createDatabase,
} from '@qmd-team-intent-kb/store';
import { computeContentHash } from '@qmd-team-intent-kb/common';
import { buildRecommendedPolicy } from '@qmd-team-intent-kb/policy-engine';
import { makeCandidate } from '@qmd-team-intent-kb/test-fixtures';
import { runAdmin } from '../admin/admin-cli.js';
import { PromotionService } from '../services/promotion-service.js';

// A teammate's capture reaches the server as an untrusted member proposal. The
// recommended policy flags it (rec-source-trust), so no API approval can promote
// it. These tests prove the server-side person's review (brain-admin candidates)
// clears that flag, names it on the receipt, and clears nothing stronger.

const TENANT = 'acme';
const MEMBER_CONTENT =
  'Support requests go to the shared queue, and nobody answers them from personal mail.';

describe('brain-admin candidates', () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  let db: Database.Database;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'brain-admin-cand-'));
    env = { TEAMKB_BASE_PATH: dir, TEAMKB_TENANT_ID: TENANT };
    db = createDatabase({ path: join(dir, 'teamkb.db') });
    new PolicyRepository(db).insert(buildRecommendedPolicy(TENANT, new Date().toISOString()));
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function seed(overrides: Record<string, unknown> = {}) {
    const candidate = makeCandidate({
      tenantId: TENANT,
      status: 'quarantined',
      source: 'mcp',
      trustLevel: 'untrusted',
      content: MEMBER_CONTENT,
      title: 'Support queue',
      author: { type: 'human', id: 'bob' },
      metadata: { filePaths: [], tags: [], proposedByRole: 'member' },
      ...overrides,
    });
    new CandidateRepository(db).insert(candidate, computeContentHash(candidate.content));
    return candidate;
  }

  async function run(argv: string[], e: NodeJS.ProcessEnv = env) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runAdmin(argv, { out: (l) => out.push(l), err: (l) => err.push(l) }, e);
    return { code, out, err };
  }

  it('an API approval of a flagged member capture is still refused', () => {
    const c = seed();
    const service = new PromotionService(
      new CandidateRepository(db),
      new MemoryRepository(db),
      new PolicyRepository(db),
      new AuditRepository(db),
    );
    expect(() =>
      service.promoteCandidate(c.id, TENANT, { type: 'human', id: 'alice' }, 'looks fine'),
    ).toThrow(/flagged for manual review \(rec-source-trust\)/);
    expect(new CandidateRepository(db).findById(c.id)?.status).toBe('quarantined');
  });

  it('lists captures waiting for a decision', async () => {
    const c = seed();
    const r = await run(['candidates', 'list', '--json']);
    expect(r.code).toBe(0);
    const rows = JSON.parse(r.out[0]!) as Array<Record<string, unknown>>;
    expect(rows).toEqual([
      expect.objectContaining({ id: c.id, status: 'quarantined', author: 'bob', role: 'member' }),
    ]);
  });

  it('a person approving on the server clears the flag and the receipt names it', async () => {
    const c = seed();
    const r = await run([
      'candidates',
      'approve',
      '--id',
      c.id,
      '--actor',
      'alice',
      '--reason',
      'checked with the team',
    ]);
    expect(r.err).toEqual([]);
    expect(r.code).toBe(0);
    expect(new CandidateRepository(db).findById(c.id)?.status).toBe('promoted');
    const memoryId = r.out[0]!.split('memory ')[1]!;
    const promoted = new AuditRepository(db)
      .findByMemory(memoryId)
      .find((e) => e.action === 'promoted');
    expect(promoted?.actor).toEqual({ type: 'human', id: 'alice' });
    expect(promoted?.reason).toContain('checked with the team');
    expect(promoted?.reason).toContain('approved by a person over flags: rec-source-trust');
  });

  it('a person approval never clears a policy rejection', async () => {
    const c = seed({ content: 'too short to keep' });
    const r = await run([
      'candidates',
      'approve',
      '--id',
      c.id,
      '--actor',
      'alice',
      '--reason',
      'keep it anyway',
    ]);
    expect(r.code).toBe(1);
    expect(r.err.join(' ')).toMatch(/rejected by policy/);
    expect(new CandidateRepository(db).findById(c.id)?.status).toBe('quarantined');
  });

  it('approving the same capture twice is refused the second time', async () => {
    // (Secret-bearing captures never get this far: the store refuses to insert them.)
    const c = seed();
    const argv = ['candidates', 'approve', '--id', c.id, '--actor', 'alice', '--reason', 'checked'];
    expect((await run(argv)).code).toBe(0);
    const again = await run(argv);
    expect(again.code).toBe(1);
    expect(again.err.join(' ')).toMatch(/already promoted/);
  });

  it('rejects one capture with a receipt', async () => {
    const c = seed();
    const r = await run([
      'candidates',
      'reject',
      '--id',
      c.id,
      '--actor',
      'alice',
      '--reason',
      'not a team rule',
    ]);
    expect(r.code).toBe(0);
    expect(new CandidateRepository(db).findById(c.id)?.status).toBe('rejected');
  });

  it('refuses without a tenant, a reason or an existing database', async () => {
    const c = seed();
    const noTenant = await run(['candidates', 'list'], { TEAMKB_BASE_PATH: dir });
    expect(noTenant.code).toBe(2);
    const noReason = await run(['candidates', 'approve', '--id', c.id, '--actor', 'alice']);
    expect(noReason.code).toBe(2);
    const noDb = await run(['candidates', 'list'], {
      TEAMKB_BASE_PATH: join(dir, 'missing'),
      TEAMKB_TENANT_ID: TENANT,
    });
    expect(noDb.code).toBe(1);
    expect(noDb.err.join(' ')).toMatch(/no brain database/);
  });
});

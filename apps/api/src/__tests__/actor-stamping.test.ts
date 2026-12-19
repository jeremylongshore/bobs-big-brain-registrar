import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { createTestDatabase, MemoryRepository, AuditRepository } from '@qmd-team-intent-kb/store';
import { buildApp } from '../app.js';
import { makeMemory } from './fixtures.js';

/**
 * A governed write's receipt names the token that made it, not whoever the
 * request body claims. Before this, the transition and recategorize routes
 * forwarded the body's `actor`, so any admin could file a receipt under
 * another person's name; promote, reject and the hold routes already stamped
 * the token's identity.
 */
const ADMIN = 'admin-token';
const AGENT = 'agent-token';
const TENANT = 'team-alpha';

const TOKENS = [
  { token: ADMIN, actor: 'adam', role: 'admin' as const },
  { token: AGENT, actor: 'teamkb-review-agent', role: 'admin' as const },
];

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

describe('receipts name the authenticated actor', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let memoryRepo: MemoryRepository;
  let auditRepo: AuditRepository;

  beforeEach(async () => {
    db = createTestDatabase();
    memoryRepo = new MemoryRepository(db);
    auditRepo = new AuditRepository(db);
    app = buildApp({ db, silent: true, tokens: TOKENS });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  const seed = () => {
    const memory = makeMemory({ tenantId: TENANT, lifecycle: 'active', category: 'reference' });
    memoryRepo.insert(memory);
    return memory;
  };
  const lastActor = (memoryId: string) => auditRepo.findByMemory(memoryId).at(-1)?.actor;

  it('a transition claiming another identity is recorded under the token', async () => {
    const memory = seed();
    const res = await app.inject({
      method: 'POST',
      url: `/api/memories/${memory.id}/transition`,
      headers: auth(ADMIN),
      payload: {
        to: 'archived',
        reason: 'retire it',
        actor: { type: 'human', id: 'olivia', name: 'Olivia' },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(lastActor(memory.id)).toEqual({ type: 'human', id: 'adam' });
  });

  it('a transition without an actor in the body succeeds and names the token', async () => {
    const memory = seed();
    const res = await app.inject({
      method: 'POST',
      url: `/api/memories/${memory.id}/transition`,
      headers: auth(ADMIN),
      payload: { to: 'deprecated', reason: 'outdated' },
    });
    expect(res.statusCode).toBe(200);
    expect(lastActor(memory.id)).toEqual({ type: 'human', id: 'adam' });
  });

  it('keeps a declared system type but still takes the identity from the token', async () => {
    const memory = seed();
    const res = await app.inject({
      method: 'POST',
      url: `/api/memories/${memory.id}/transition`,
      headers: auth(ADMIN),
      payload: { to: 'deprecated', reason: 'sweep', actor: { type: 'system', id: 'cron' } },
    });
    expect(res.statusCode).toBe(200);
    expect(lastActor(memory.id)).toEqual({ type: 'system', id: 'adam' });
  });

  it('records an agent token as ai even when the body says human', async () => {
    const memory = seed();
    const res = await app.inject({
      method: 'POST',
      url: `/api/memories/${memory.id}/transition`,
      headers: auth(AGENT),
      payload: { to: 'deprecated', reason: 'stale', actor: { type: 'human', id: 'adam' } },
    });
    expect(res.statusCode).toBe(200);
    expect(lastActor(memory.id)).toEqual({ type: 'ai', id: 'teamkb-review-agent' });
  });

  it('a recategorize claiming another identity is recorded under the token', async () => {
    const memory = seed();
    const res = await app.inject({
      method: 'POST',
      url: `/api/memories/${memory.id}/recategorize`,
      headers: auth(ADMIN),
      payload: {
        category: 'decision',
        reason: 'miscategorized',
        actor: { type: 'human', id: 'olivia' },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(memoryRepo.findById(memory.id)?.category).toBe('decision');
    expect(lastActor(memory.id)).toEqual({ type: 'human', id: 'adam' });
  });
});

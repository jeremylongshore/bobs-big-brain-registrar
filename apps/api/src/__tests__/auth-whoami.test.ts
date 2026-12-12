import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '@qmd-team-intent-kb/store';
import { buildApp } from '../app.js';

/**
 * GET /api/auth/whoami — a client learns its own role so it can hide tools it
 * may not call (bead bd_000-projects-gy905.13). It must work for every role,
 * reject a missing/unknown token, and never echo the secret.
 */
describe('GET /api/auth/whoami', () => {
  let db: Database.Database;
  let app: FastifyInstance;

  const ADMIN = 'admin-token-abc';
  const MEMBER = 'member-token-xyz';
  const AGENT = 'agent-token-123';

  beforeEach(async () => {
    db = createTestDatabase();
    app = buildApp({
      db,
      silent: true,
      tokens: [
        { token: ADMIN, actor: 'jeremy', role: 'admin' },
        { token: MEMBER, actor: 'pablo', role: 'member', tenants: ['team-a'] },
        {
          token: AGENT,
          actor: 'catalyst-lessons',
          role: 'member',
          agent: true,
          tenants: ['team-a'],
        },
      ],
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  const whoami = (token?: string) =>
    app.inject({
      method: 'GET',
      url: '/api/auth/whoami',
      headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    });

  it('reports an admin', async () => {
    const res = await whoami(ADMIN);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      actor: 'jeremy',
      role: 'admin',
      agent: false,
      tenants: [],
      tenant: null,
    });
  });

  it('reports a scoped member and is allowed for members', async () => {
    const res = await whoami(MEMBER);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      actor: 'pablo',
      role: 'member',
      agent: false,
      tenants: ['team-a'],
      tenant: 'team-a',
    });
  });

  it('reports the agent flag', async () => {
    expect((await whoami(AGENT)).json()).toMatchObject({ actor: 'catalyst-lessons', agent: true });
  });

  it('reports the server tenant for an unscoped token; a multi-tenant token must name one', async () => {
    const scoped = buildApp({
      db,
      silent: true,
      serverTenant: 'acme',
      tokens: [
        { token: 'unscoped-token', actor: 'ada', role: 'member' },
        { token: 'multi-token', actor: 'bob', role: 'member', tenants: ['team-a', 'team-b'] },
        { token: 'single-token', actor: 'cy', role: 'member', tenants: ['team-a'] },
      ],
    });
    await scoped.ready();
    try {
      const ask = (token: string) =>
        scoped.inject({
          method: 'GET',
          url: '/api/auth/whoami',
          headers: { authorization: `Bearer ${token}` },
        });
      expect((await ask('unscoped-token')).json()).toMatchObject({ tenants: [], tenant: 'acme' });
      expect((await ask('single-token')).json()).toMatchObject({ tenant: 'team-a' });
      // The tenancy guard answers before whoami: such a client sets its tenant explicitly.
      expect((await ask('multi-token')).statusCode).toBe(400);
    } finally {
      await scoped.close();
    }
  });

  it('rejects a missing or unknown token and never echoes a secret', async () => {
    expect((await whoami()).statusCode).toBe(401);
    expect((await whoami('not-a-token')).statusCode).toBe(401);
    for (const t of [ADMIN, MEMBER, AGENT]) expect((await whoami(t)).body).not.toContain(t);
  });
});

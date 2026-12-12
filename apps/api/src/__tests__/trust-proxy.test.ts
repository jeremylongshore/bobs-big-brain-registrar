import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { createTestDatabase } from '@qmd-team-intent-kb/store';

import { buildApp } from '../app.js';
import { parseTrustProxy } from '../config.js';

// Behind a TLS proxy every request arrives from the proxy's address. Without a
// trusted-proxy list the per-address rate limit would put the whole team in
// one bucket; with a careless one a direct client could pick its own address.

describe('parseTrustProxy', () => {
  it('reads addresses and CIDR ranges, and treats unset or blank as none', () => {
    expect(parseTrustProxy(undefined)).toEqual([]);
    expect(parseTrustProxy('  ')).toEqual([]);
    expect(parseTrustProxy('172.30.0.0/24, 10.0.0.5 ,::1,fd00::/8,')).toEqual([
      '172.30.0.0/24',
      '10.0.0.5',
      '::1',
      'fd00::/8',
    ]);
  });

  it.each([
    'true',
    '*',
    'loopback',
    '10.0.0.0/33',
    '::1/129',
    '1.2.3.4/8/1',
    '1.2.3.4/x',
    '300.1.1.1',
  ])('refuses %s instead of trusting every peer or none', (raw) => {
    expect(() => parseTrustProxy(raw)).toThrow(/TEAMKB_TRUST_PROXY/);
  });
});

describe('rate limiting behind a proxy', () => {
  let db: Database.Database;
  let app: FastifyInstance;

  afterEach(async () => {
    await app.close();
    db.close();
  });

  async function start(trustProxy?: string[]) {
    db = createTestDatabase();
    app = buildApp({ db, silent: true, rateLimitMax: 2, ...(trustProxy ? { trustProxy } : {}) });
    await app.ready();
  }
  // app.inject connects from 127.0.0.1, standing in for the proxy.
  const hit = (client: string) =>
    app
      .inject({ method: 'GET', url: '/api/health', headers: { 'x-forwarded-for': client } })
      .then((r) => r.statusCode);

  it('a trusted proxy gives each forwarded client its own limit', async () => {
    await start(['127.0.0.1']);
    expect([await hit('203.0.113.1'), await hit('203.0.113.1')]).toEqual([200, 200]);
    expect(await hit('203.0.113.1')).toBe(429);
    expect(await hit('203.0.113.2')).toBe(200);
  });

  it('with no trusted proxy, X-Forwarded-For is ignored and all share the peer limit', async () => {
    await start();
    expect([await hit('203.0.113.1'), await hit('203.0.113.2')]).toEqual([200, 200]);
    expect(await hit('203.0.113.3')).toBe(429);
  });

  it('a peer outside the trusted list cannot choose its own address', async () => {
    await start(['10.0.0.1']);
    expect([await hit('203.0.113.1'), await hit('203.0.113.2')]).toEqual([200, 200]);
    expect(await hit('203.0.113.3')).toBe(429);
  });
});

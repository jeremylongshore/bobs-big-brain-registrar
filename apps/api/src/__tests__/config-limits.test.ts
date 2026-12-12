import { afterEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { createTestDatabase } from '@qmd-team-intent-kb/store';

import { buildApp } from '../app.js';
import { loadConfig, parseLogLevel, parsePositiveInt, requireTenantId } from '../config.js';

// The log level, rate limit and body limit used to be parsed and then dropped
// on the way to the app. These pin the parsing and that buildApp applies them.

describe('parsePositiveInt', () => {
  it('reads whole numbers and treats unset or blank as the default', () => {
    expect(parsePositiveInt('X', undefined, 7)).toBe(7);
    expect(parsePositiveInt('X', '  ', 7)).toBe(7);
    expect(parsePositiveInt('X', ' 250 ', 7)).toBe(250);
  });

  it.each(['abc', '1.5', '0', '-3', '100k', '1e3', '99999999999999999999'])('refuses %s', (raw) => {
    expect(() => parsePositiveInt('TEAMKB_RATE_LIMIT_MAX', raw, 100)).toThrow(
      /TEAMKB_RATE_LIMIT_MAX/,
    );
  });
});

describe('requireTenantId', () => {
  it('returns the trimmed tenant', () => {
    expect(requireTenantId(' acme ')).toBe('acme');
  });

  it.each([undefined, '', '   '])('refuses %j: there is no default tenant', (raw) => {
    expect(() => requireTenantId(raw)).toThrow(/TEAMKB_TENANT_ID is not set/);
  });
});

describe('parseLogLevel', () => {
  it('accepts the logger levels in any case and defaults to info', () => {
    expect(parseLogLevel(undefined)).toBe('info');
    expect(parseLogLevel('WARN')).toBe('warn');
    expect(parseLogLevel('silent')).toBe('silent');
  });

  it('refuses a level the logger does not have', () => {
    expect(() => parseLogLevel('verbose')).toThrow(/TEAMKB_LOG_LEVEL/);
  });
});

describe('loadConfig reads the limits from the environment', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('uses the configured values', () => {
    vi.stubEnv('TEAMKB_LOG_LEVEL', 'debug');
    vi.stubEnv('TEAMKB_RATE_LIMIT_MAX', '5');
    vi.stubEnv('TEAMKB_RATE_LIMIT_WINDOW_MS', '1000');
    vi.stubEnv('TEAMKB_MAX_BODY_SIZE', '2048');
    const config = loadConfig();
    expect([
      config.logLevel,
      config.rateLimitMax,
      config.rateLimitWindowMs,
      config.maxBodySize,
    ]).toEqual(['debug', 5, 1000, 2048]);
  });

  it('stops at start on a malformed limit', () => {
    vi.stubEnv('TEAMKB_MAX_BODY_SIZE', '1mb');
    expect(() => loadConfig()).toThrow(/TEAMKB_MAX_BODY_SIZE/);
  });
});

describe('buildApp applies the limits', () => {
  let db: Database.Database;
  let app: FastifyInstance;

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('enforces the configured request rate', async () => {
    db = createTestDatabase();
    app = buildApp({ db, silent: true, rateLimitMax: 2 });
    await app.ready();
    const codes = [];
    for (let i = 0; i < 3; i++)
      codes.push((await app.inject({ method: 'GET', url: '/api/health' })).statusCode);
    expect(codes).toEqual([200, 200, 429]);
  });

  it('enforces the configured body size', async () => {
    db = createTestDatabase();
    app = buildApp({ db, silent: true, maxBodySize: 64 });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/api/search',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ query: 'x'.repeat(200) }),
    });
    expect(res.statusCode).toBe(413);
  });

  it('sets the logger level', async () => {
    db = createTestDatabase();
    app = buildApp({ db, logLevel: 'warn' });
    await app.ready();
    expect(app.log.level).toBe('warn');
  });
});

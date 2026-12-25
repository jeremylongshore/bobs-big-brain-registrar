import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestDatabase } from '@qmd-team-intent-kb/store';

import { parseWhen, recordId, runAdmin } from '../admin/admin-cli.js';
import { buildTokenRegistry } from '../auth/token-registry.js';
import { buildApp } from '../app.js';

// brain-admin edits the files the API reads at start. Every test works in a
// private temp directory and checks the outcome the way the server sees it:
// buildTokenRegistry over the same tokens and revocation files.

const NOW = Date.parse('2026-12-12T12:00:00Z');

interface Run {
  code: number;
  out: string[];
  err: string[];
}

describe('brain-admin', () => {
  let dir: string;
  let tokens: string;
  let revoked: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'brain-admin-'));
    tokens = join(dir, 'tokens.json');
    revoked = join(dir, 'revoked-actors.json');
    env = { TEAMKB_BASE_PATH: dir };
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  async function run(
    argv: string[],
    extra: Partial<Parameters<typeof runAdmin>[1]> = {},
  ): Promise<Run> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runAdmin(
      argv,
      { out: (l) => out.push(l), err: (l) => err.push(l), now: () => NOW, ...extra },
      env,
    );
    return { code, out, err };
  }
  const stored = () => JSON.parse(readFileSync(tokens, 'utf8')) as Record<string, unknown>[];
  const registry = (at = NOW) => {
    vi.setSystemTime(at);
    const reg = buildTokenRegistry({ tokensFile: tokens, revokedFile: revoked });
    vi.useRealTimers();
    return reg;
  };
  // resolve() checks expiry against the clock at call time, so the fixed test
  // clock must stay in place for the call too, not only while building.
  const resolveAt = (secret: string, at = NOW) => {
    vi.setSystemTime(at);
    try {
      return buildTokenRegistry({ tokensFile: tokens, revokedFile: revoked }).resolve(secret);
    } finally {
      vi.useRealTimers();
    }
  };

  it('init mints one owner admin token bound to the tenant, stored hashed and private', async () => {
    const r = await run(['init', '--tenant', 'acme', '--actor', 'alice']);
    expect(r.code).toBe(0);
    expect(r.out).toHaveLength(1);
    const secret = r.out[0]!;
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    const [record] = stored();
    expect(record).toMatchObject({ actor: 'alice', role: 'admin', owner: true, tenants: ['acme'] });
    expect(String(record!['token'])).toMatch(/^scrypt\$/);
    expect(readFileSync(tokens, 'utf8')).not.toContain(secret);
    expect(statSync(tokens).mode & 0o777).toBe(0o600);
    expect(registry().resolve(secret)).toEqual({
      actor: 'alice',
      role: 'admin',
      owner: true,
      tenants: ['acme'],
    });
    expect(r.err.join('\n')).toContain('Restart the server');
  });

  it('init refuses when tokens already exist and leaves the file alone', async () => {
    await run(['init', '--tenant', 'acme', '--actor', 'alice']);
    const before = readFileSync(tokens, 'utf8');
    const r = await run(['init', '--tenant', 'acme', '--actor', 'bob']);
    expect(r.code).toBe(1);
    expect(r.out).toEqual([]);
    expect(readFileSync(tokens, 'utf8')).toBe(before);
  });

  it('mint defaults to a member on TEAMKB_TENANT_ID and keeps earlier records and unknown keys', async () => {
    writeFileSync(
      tokens,
      JSON.stringify([{ token: 'scrypt$aa$bb', actor: 'old', role: 'member', note: 'keep me' }]),
    );
    env['TEAMKB_TENANT_ID'] = 'acme';
    const r = await run(['token', 'mint', '--actor', 'bob']);
    expect(r.code).toBe(0);
    const records = stored();
    expect(records).toHaveLength(2);
    expect(records[0]).toEqual({
      token: 'scrypt$aa$bb',
      actor: 'old',
      role: 'member',
      note: 'keep me',
    });
    expect(records[1]).toMatchObject({ actor: 'bob', role: 'member', tenants: ['acme'] });
    expect(records[1]).not.toHaveProperty('owner');
    expect(registry().resolve(r.out[0]!)).toEqual({
      actor: 'bob',
      role: 'member',
      tenants: ['acme'],
    });
  });

  it('mint needs a tenant unless --all-tenants, and refuses inconsistent flags', async () => {
    for (const argv of [
      ['token', 'mint', '--actor', 'bob'],
      ['token', 'mint', '--actor', 'bob', '--owner'],
      ['token', 'mint', '--actor', 'bob', '--tenant', 'a', '--all-tenants'],
      ['token', 'mint', '--actor', 'bob', '--tenant', '../x'],
      ['token', 'mint', '--actor', 'bob', '--tenant', 'a', '--role', 'root'],
      ['token', 'mint', '--tenant', 'a'],
      ['token', 'mint', '--actor', 'bad\nname', '--tenant', 'a'],
      ['token', 'mint', '--actor', 'bob', '--tenant', 'a', '--expires', 'tomorrow'],
      ['token', 'mint', '--actor', 'bob', '--tenant', 'a', '--bogus'],
    ]) {
      const r = await run(argv);
      expect(r.code, argv.join(' ')).toBe(2);
      expect(r.out, argv.join(' ')).toEqual([]);
    }
    expect(existsSync(tokens)).toBe(false);
    const all = await run(['token', 'mint', '--actor', 'ops', '--role', 'admin', '--all-tenants']);
    expect(all.code).toBe(0);
    expect(stored()[0]).not.toHaveProperty('tenants');
  });

  it('refuses to mint for an actor on the revocation list', async () => {
    writeFileSync(
      revoked,
      JSON.stringify([{ actor: 'mallory', revokedAt: '2026-01-01T00:00:00Z' }]),
    );
    const r = await run(['token', 'mint', '--actor', 'mallory', '--tenant', 'acme']);
    expect(r.code).toBe(1);
    expect(r.out).toEqual([]);
    expect(r.err.join('\n')).toContain('revocation list');
    expect(existsSync(tokens)).toBe(false);
  });

  it('expire by id cuts that token off at the next start and leaves the others', async () => {
    const a = (await run(['token', 'mint', '--actor', 'alice', '--tenant', 'acme'])).out[0]!;
    const b = (await run(['token', 'mint', '--actor', 'bob', '--tenant', 'acme'])).out[0]!;
    const id = recordId(stored()[0] as { token: string });
    const r = await run(['token', 'expire', '--id', id]);
    expect(r.code).toBe(0);
    expect(stored()[0]!['expiresAt']).toBe(new Date(NOW).toISOString());
    const reg = registry(NOW + 1000);
    expect(reg.resolve(a)).toBeUndefined();
    expect(reg.resolve(b)).toMatchObject({ actor: 'bob' });
  });

  it('expire --at sets a future expiry; mint --expires accepts durations', async () => {
    const s = (
      await run(['token', 'mint', '--actor', 'temp', '--tenant', 'acme', '--expires', '2d'])
    ).out[0]!;
    expect(stored()[0]!['expiresAt']).toBe('2026-12-14T12:00:00.000Z');
    expect(resolveAt(s)).toMatchObject({ actor: 'temp' });
    expect(resolveAt(s, NOW + 3 * 86_400_000)).toBeUndefined();
    expect((await run(['token', 'expire', '--actor', 'temp', '--at', '12h'])).code).toBe(0);
    expect(stored()[0]!['expiresAt']).toBe('2026-12-13T00:00:00.000Z');
    expect((await run(['token', 'expire', '--actor', 'nobody'])).code).toBe(1);
    expect((await run(['token', 'expire'])).code).toBe(2);
  });

  it('revoke without --api records the actor durably and the next start refuses every token of it', async () => {
    const one = (await run(['token', 'mint', '--actor', 'tim', '--tenant', 'acme'])).out[0]!;
    const two = (await run(['token', 'mint', '--actor', 'tim', '--tenant', 'acme'])).out[0]!;
    const r = await run(['token', 'revoke', '--actor', 'tim', '--reason', 'laptop stolen']);
    expect(r.code).toBe(0);
    const entries = JSON.parse(readFileSync(revoked, 'utf8')) as Record<string, unknown>[];
    expect(entries).toEqual([expect.objectContaining({ actor: 'tim', reason: 'laptop stolen' })]);
    const reg = registry();
    expect(reg.resolve(one)).toBeUndefined();
    expect(reg.resolve(two)).toBeUndefined();
  });

  it('revoke --api calls the running server with the admin token and reports a refusal', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const ok = (async (url: URL | string, init?: RequestInit) => {
      calls.push({ url: String(url), init: init! });
      return new Response('{"revoked":2}', { status: 200 });
    }) as typeof fetch;
    expect(
      (
        await run(['token', 'revoke', '--actor', 'tim', '--api', 'http://127.0.0.1:3847'], {
          fetch: ok,
        })
      ).code,
    ).toBe(2);
    env['TEAMKB_ADMIN_TOKEN'] = 'admin-secret';
    const r = await run(
      ['token', 'revoke', '--actor', 'tim', '--reason', 'left', '--api', 'http://127.0.0.1:3847'],
      { fetch: ok },
    );
    expect(r.code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://127.0.0.1:3847/api/auth/revoke-actor');
    expect(calls[0]!.init.headers).toMatchObject({ authorization: 'Bearer admin-secret' });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ actor: 'tim', reason: 'left' });
    expect(existsSync(revoked)).toBe(false); // the server writes the durable list itself
    const denied = (async () =>
      new Response('{"error":"admin only"}', { status: 403 })) as typeof fetch;
    const refused = await run(
      ['token', 'revoke', '--actor', 'tim', '--api', 'http://127.0.0.1:3847'],
      { fetch: denied },
    );
    expect(refused.code).toBe(1);
    expect(refused.err.join('\n')).toContain('403');
    const notDurable = (async () =>
      new Response('{"revoked":2,"persisted":false}', { status: 200 })) as typeof fetch;
    const partial = await run(
      ['token', 'revoke', '--actor', 'tim', '--api', 'http://127.0.0.1:3847'],
      { fetch: notDurable },
    );
    expect(partial.code).toBe(1);
    expect(partial.err.join('\n')).toContain('will not survive a restart');
  });

  it('refuses to revoke or list over a damaged revocation list, and leaves it alone', async () => {
    writeFileSync(revoked, 'damaged{');
    for (const args of [
      ['token', 'revoke', '--actor', 'tim'],
      ['token', 'list'],
    ]) {
      const r = await run(args);
      expect(r.code).toBe(1);
      expect(r.err.join('\n')).toMatch(/revocation list .* is damaged/);
    }
    expect(readFileSync(revoked, 'utf8')).toBe('damaged{');
  });

  it('list shows id, status and scope, never a hash; flags plaintext records', async () => {
    writeFileSync(
      tokens,
      JSON.stringify([{ token: 'plain-secret', actor: 'legacy', role: 'admin' }]),
    );
    await run([
      'token',
      'mint',
      '--actor',
      'alice',
      '--role',
      'admin',
      '--owner',
      '--tenant',
      'acme',
    ]);
    await run([
      'token',
      'mint',
      '--actor',
      'gone',
      '--tenant',
      'acme',
      '--expires',
      '2026-12-01T00:00:00Z',
    ]);
    writeFileSync(
      revoked,
      JSON.stringify([{ actor: 'legacy', revokedAt: '2026-01-01T00:00:00Z' }]),
    );
    const r = await run(['token', 'list', '--json']);
    expect(r.code).toBe(0);
    const rows = JSON.parse(r.out[0]!) as Record<string, unknown>[];
    expect(rows.map((row) => [row['actor'], row['status'], row['hashedAtRest']])).toEqual([
      ['legacy', 'revoked', false],
      ['alice', 'live', true],
      ['gone', 'expired', true],
    ]);
    expect(rows[1]).toMatchObject({ role: 'admin', owner: true, tenants: ['acme'] });
    expect(r.out[0]).not.toContain('scrypt$');
    expect(r.out[0]).not.toContain('plain-secret');
    const text = await run(['token', 'list']);
    expect(text.out).toHaveLength(3);
    expect(text.out[0]).toMatch(/^[0-9a-f]{12} {2}revoked {2}admin\(PLAINTEXT\) {2}legacy/);
    expect(text.err.join('\n')).toContain('PLAINTEXT');
  });

  it('refuses while another command holds the lock, and never overwrites a corrupt file', async () => {
    writeFileSync(`${tokens}.lock`, '');
    expect((await run(['token', 'mint', '--actor', 'a', '--tenant', 'acme'])).code).toBe(1);
    expect(existsSync(tokens)).toBe(false);
    rmSync(`${tokens}.lock`);
    writeFileSync(tokens, '{not json');
    const r = await run(['token', 'mint', '--actor', 'a', '--tenant', 'acme']);
    expect(r.code).toBe(1);
    expect(r.out).toEqual([]);
    expect(readFileSync(tokens, 'utf8')).toBe('{not json');
    expect(existsSync(`${tokens}.lock`)).toBe(false);
  });

  it('uses TEAMKB_TOKENS_FILE and warns when TEAMKB_TOKENS would hide the file', async () => {
    const custom = join(dir, 'elsewhere', 'tok.json');
    env['TEAMKB_TOKENS_FILE'] = custom;
    env['TEAMKB_TOKENS'] = '[]';
    const r = await run(['token', 'mint', '--actor', 'a', '--tenant', 'acme']);
    expect(r.code).toBe(0);
    expect(existsSync(custom)).toBe(true);
    expect(existsSync(tokens)).toBe(false);
    expect(r.err.join('\n')).toContain('TEAMKB_TOKENS is set');
    env['TEAMKB_TOKENS_FILE'] = '';
    expect((await run(['token', 'list'])).code).toBe(1);
  });

  it('a minted token works against the real API after a restart', async () => {
    const secret = (await run(['init', '--tenant', 'acme', '--actor', 'alice'])).out[0]!;
    vi.stubEnv('TEAMKB_TOKENS_FILE', tokens);
    vi.stubEnv('TEAMKB_REVOKED_FILE', revoked);
    const db = createTestDatabase();
    const app = buildApp({ db, silent: true });
    try {
      await app.ready();
      const who = await app.inject({
        method: 'GET',
        url: '/api/auth/whoami',
        headers: { Authorization: `Bearer ${secret}` },
      });
      expect(who.statusCode).toBe(200);
      expect(who.json()).toMatchObject({ actor: 'alice', role: 'admin', tenants: ['acme'] });
      const anon = await app.inject({ method: 'GET', url: '/api/auth/whoami' });
      expect(anon.statusCode).toBe(401);
    } finally {
      await app.close();
      db.close();
    }
  });

  it('parseWhen reads instants and durations and rejects the rest', () => {
    expect(parseWhen('30d', NOW)).toBe('2027-01-11T12:00:00.000Z');
    expect(parseWhen('12h', NOW)).toBe('2026-12-13T00:00:00.000Z');
    expect(parseWhen('2027-01-31T00:00:00Z', NOW)).toBe('2027-01-31T00:00:00.000Z');
    for (const bad of ['0h', '2027-01-31', 'soon', '5m']) {
      expect(() => parseWhen(bad, NOW), bad).toThrow();
    }
  });

  it('help exits 0 and unknown commands exit 2', async () => {
    expect((await run(['help'])).code).toBe(0);
    expect((await run([])).code).toBe(0);
    expect((await run(['tenant', 'create'])).code).toBe(2);
    expect((await run(['token', 'rotate'])).code).toBe(2);
  });
});

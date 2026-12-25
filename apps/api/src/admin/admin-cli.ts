/**
 * brain-admin — set up a tenant and manage the API's bearer tokens without
 * hand-editing tokens.json.
 *
 *   brain-admin init  --tenant <id> --actor <name> [--expires <when>]
 *   brain-admin token mint   --actor <name> [--role member|admin] [--tenant <id>]...
 *                            [--all-tenants] [--owner] [--agent] [--expires <when>]
 *   brain-admin token list   [--json]
 *   brain-admin token expire (--id <id> | --actor <name>) [--at <when>]
 *   brain-admin token revoke --actor <name> [--reason <text>] [--api <url>]
 *   brain-admin help
 *
 * It reads and writes the same files the server does: TEAMKB_TOKENS_FILE (else
 * <base>/tokens.json) and TEAMKB_REVOKED_FILE (else <base>/revoked-actors.json),
 * where <base> is TEAMKB_BASE_PATH, then TEAMKB_HOME, then ~/.teamkb. A
 * `--file` / `--revoked-file` flag overrides either.
 *
 * Rules it keeps:
 *   - A minted secret is printed once, alone on stdout, and stored only as a
 *     salted scrypt hash (the server's own hashToken).
 *   - Every write goes to a temporary file in the same directory, is flushed,
 *     then renamed over the original with mode 0600, under an exclusive lock
 *     file, so a crash or a second admin command never leaves half a file.
 *   - It refuses to mint for an actor on the revocation list: the server
 *     revokes every token of that actor at start, so the token would be dead.
 *   - The server reads tokens.json once at start. Mint and expire take effect
 *     after a restart; revoke --api takes effect immediately.
 *
 * <when> is an ISO-8601 instant (2027-01-31T00:00:00Z) or a duration from now:
 * <n>d or <n>h. Exit codes: 0 done, 1 refused or failed, 2 bad usage.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  appendRevokedActor,
  hashToken,
  loadRevokedActors,
  RevocationListError,
} from '../auth/token-registry.js';
import {
  AuditRepository,
  CandidateRepository,
  MemoryLinksRepository,
  MemoryRepository,
  PolicyRepository,
  openExistingDatabase,
} from '@qmd-team-intent-kb/store';
import { loadOrCreateOriginSecret } from '@qmd-team-intent-kb/common';
import { holdLimitsFromEnv, loadBrainignoreRuleset } from '@qmd-team-intent-kb/curator';
import { PromotionService } from '../services/promotion-service.js';

/** Where output goes; injectable for tests. */
export interface AdminIo {
  out: (line: string) => void;
  err: (line: string) => void;
  /** Live revoke call; defaults to global fetch. */
  fetch?: typeof fetch;
  /** Clock; defaults to Date.now. */
  now?: () => number;
}

/** A stored token record, as tokens.json holds it. Unknown keys are kept. */
type StoredRecord = Record<string, unknown> & { token: string; actor: string };

class UsageError extends Error {}
class RefusedError extends Error {}

const TENANT_RULE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

const HELP = `brain-admin — tenants and tokens for the brain API

  brain-admin init  --tenant <id> --actor <name> [--expires <when>]
      Mint the tenant owner's admin token. Refuses if tokens already exist.
  brain-admin token mint   --actor <name> [--role member|admin] [--tenant <id>]...
                           [--all-tenants] [--owner] [--agent] [--expires <when>]
      Print a new secret once and store its hash. Tenant defaults to
      TEAMKB_TENANT_ID; --all-tenants mints a token with no tenant restriction.
  brain-admin token list   [--json]
  brain-admin token expire (--id <id> | --actor <name>) [--at <when>]
      Set an expiry (default: now). Applies at the next server restart.
  brain-admin token revoke --actor <name> [--reason <text>] [--api <url>]
      Revoke every token of an actor, permanently. With --api and an admin
      token in TEAMKB_ADMIN_TOKEN, the running server applies it at once.

  brain-admin candidates list    [--tenant <id>] [--json]
      Captures waiting for a decision (inbox and review queue).
  brain-admin candidates approve --id <id> --actor <name> --reason <text> [--tenant <id>]
      Promote one capture as a person's review. It runs the full policy; a flag
      is cleared by this approval and named on the receipt. Rejections, holds
      and the secret gate still refuse it.
  brain-admin candidates reject  --id <id> --actor <name> --reason <text> [--tenant <id>]
      Retire one capture without promoting it, with a receipt.
      Candidate commands use TEAMKB_DB_PATH or <base>/teamkb.db; the tenant
      defaults to TEAMKB_TENANT_ID. No restart is needed.

  --file <path>          tokens file (default TEAMKB_TOKENS_FILE or <base>/tokens.json)
  --revoked-file <path>  revocation list (default TEAMKB_REVOKED_FILE or <base>/revoked-actors.json)
  <when>                 ISO-8601 instant, or <n>d / <n>h from now

Mint and expire edit the file the server reads once at start: restart it after.`;

/** Run one admin command. Returns the process exit code. */
export async function runAdmin(
  argv: readonly string[],
  io: AdminIo,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  try {
    const [group, sub, ...rest] = argv;
    if (group === undefined || group === 'help' || group === '--help' || group === '-h') {
      io.out(HELP);
      return 0;
    }
    if (group === 'init') return cmdInit(parse(argv.slice(1), INIT_FLAGS), io, env);
    if (group === 'token') {
      const flags = (spec: FlagSpec) => parse(rest, spec);
      if (sub === 'mint') return cmdMint(flags(MINT_FLAGS), io, env);
      if (sub === 'list') return cmdList(flags(LIST_FLAGS), io, env);
      if (sub === 'expire') return cmdExpire(flags(EXPIRE_FLAGS), io, env);
      if (sub === 'revoke') return await cmdRevoke(flags(REVOKE_FLAGS), io, env);
      throw new UsageError(`unknown token command: ${String(sub)} (mint, list, expire, revoke)`);
    }
    if (group === 'candidates') {
      if (sub === 'list') return cmdCandidatesList(parse(rest, CAND_LIST_FLAGS), io, env);
      if (sub === 'approve' || sub === 'reject') {
        return cmdCandidateDecide(sub, parse(rest, CAND_DECIDE_FLAGS), io, env);
      }
      throw new UsageError(`unknown candidates command: ${String(sub)} (list, approve, reject)`);
    }
    throw new UsageError(`unknown command: ${group} (init, token, candidates, help)`);
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`brain-admin: ${error.message}`);
      io.err('run "brain-admin help" for usage');
      return 2;
    }
    if (error instanceof RefusedError || error instanceof RevocationListError) {
      io.err(`brain-admin: ${error.message}`);
      return 1;
    }
    const code = (error as NodeJS.ErrnoException).code;
    io.err(`brain-admin: failed: ${code ?? (error as Error).message}`);
    return 1;
  }
}

// ── argument parsing ────────────────────────────────────────────────────────

type FlagSpec = Record<string, 'value' | 'multi' | 'bool'>;
type Flags = Record<string, string | string[] | boolean | undefined>;

const COMMON: FlagSpec = { file: 'value', 'revoked-file': 'value' };
const INIT_FLAGS: FlagSpec = { ...COMMON, tenant: 'value', actor: 'value', expires: 'value' };
const MINT_FLAGS: FlagSpec = {
  ...COMMON,
  actor: 'value',
  role: 'value',
  tenant: 'multi',
  'all-tenants': 'bool',
  owner: 'bool',
  agent: 'bool',
  expires: 'value',
};
const LIST_FLAGS: FlagSpec = { ...COMMON, json: 'bool' };
const EXPIRE_FLAGS: FlagSpec = { ...COMMON, id: 'value', actor: 'value', at: 'value' };
const REVOKE_FLAGS: FlagSpec = { ...COMMON, actor: 'value', reason: 'value', api: 'value' };
const CAND_LIST_FLAGS: FlagSpec = { tenant: 'value', json: 'bool' };
const CAND_DECIDE_FLAGS: FlagSpec = {
  tenant: 'value',
  id: 'value',
  actor: 'value',
  reason: 'value',
};

function parse(args: readonly string[], spec: FlagSpec): Flags {
  const flags: Flags = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) throw new UsageError(`unexpected argument: ${arg}`);
    const name = arg.slice(2);
    const kind = spec[name];
    if (kind === undefined) throw new UsageError(`unknown flag: ${arg}`);
    if (kind === 'bool') {
      flags[name] = true;
      continue;
    }
    const value = args[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new UsageError(`${arg} needs a value`);
    }
    i++;
    if (kind === 'multi') {
      flags[name] = [...((flags[name] as string[] | undefined) ?? []), value];
    } else {
      if (flags[name] !== undefined) throw new UsageError(`${arg} given twice`);
      flags[name] = value;
    }
  }
  return flags;
}

const str = (flags: Flags, name: string): string | undefined =>
  typeof flags[name] === 'string' ? (flags[name] as string) : undefined;

// ── paths ───────────────────────────────────────────────────────────────────

function basePath(env: NodeJS.ProcessEnv): string {
  for (const key of ['TEAMKB_BASE_PATH', 'TEAMKB_HOME']) {
    const value = env[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return join(homedir(), '.teamkb');
}

function tokensPath(flags: Flags, env: NodeJS.ProcessEnv): string {
  const path =
    str(flags, 'file') ?? env['TEAMKB_TOKENS_FILE'] ?? join(basePath(env), 'tokens.json');
  if (path === '') throw new RefusedError('TEAMKB_TOKENS_FILE is set but empty; pass --file');
  return path;
}

function revokedPath(flags: Flags, env: NodeJS.ProcessEnv): string {
  return (
    str(flags, 'revoked-file') ??
    env['TEAMKB_REVOKED_FILE'] ??
    join(basePath(env), 'revoked-actors.json')
  );
}

function warnInlineTokens(io: AdminIo, env: NodeJS.ProcessEnv): void {
  if (env['TEAMKB_TOKENS'] !== undefined) {
    io.err(
      'warning: TEAMKB_TOKENS is set, so the server ignores the tokens file this command edits',
    );
  }
}

// ── the tokens file ─────────────────────────────────────────────────────────

function readRecords(path: string): StoredRecord[] {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, 'utf8');
  if (raw.trim() === '') return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new RefusedError(`${path} is not valid JSON; fix or move it before editing`);
  }
  if (!Array.isArray(data)) throw new RefusedError(`${path} must hold a JSON array of tokens`);
  return data as StoredRecord[];
}

/** Write `records` atomically under `<path>.lock`. */
function writeRecords(path: string, records: readonly StoredRecord[]): void {
  writeAtomic(path, `${JSON.stringify(records, null, 2)}\n`);
}

function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** Hold `<path>.lock` (created exclusively) while `fn` runs. */
function withLock<T>(path: string, fn: () => T): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = `${path}.lock`;
  let fd: number;
  try {
    fd = openSync(lock, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new RefusedError(
        `${lock} exists: another brain-admin command is running, or one crashed. ` +
          'If none is running, remove the lock file and try again.',
      );
    }
    throw error;
  }
  try {
    return fn();
  } finally {
    closeSync(fd);
    rmSync(lock, { force: true });
  }
}

/** Short stable identifier for a record, derived from its stored hash. */
export function recordId(record: { token: string }): string {
  return createHash('sha256').update(record.token).digest('hex').slice(0, 12);
}

// ── values ──────────────────────────────────────────────────────────────────

function checkActor(actor: string | undefined): string {
  if (actor === undefined || actor.trim() === '') throw new UsageError('--actor is required');
  if (actor.length > 128 || CONTROL.test(actor)) {
    throw new UsageError('--actor must be 1-128 characters with no control characters');
  }
  return actor;
}

function checkTenant(tenant: string): string {
  if (!TENANT_RULE.test(tenant)) {
    throw new UsageError(
      `tenant "${tenant}" must start with a letter or digit and use only letters, digits, ".", "_" and "-" (at most 128)`,
    );
  }
  return tenant;
}

/** Parse <when>: an ISO-8601 instant or <n>d / <n>h from now. */
export function parseWhen(value: string, now: number): string {
  const relative = /^(\d{1,5})([dh])$/.exec(value);
  if (relative) {
    const hours = Number(relative[1]) * (relative[2] === 'd' ? 24 : 1);
    if (hours === 0) throw new UsageError(`"${value}" must be at least 1h`);
    return new Date(now + hours * 3_600_000).toISOString();
  }
  if (!/^\d{4}-\d{2}-\d{2}T/.test(value) || Number.isNaN(Date.parse(value))) {
    throw new UsageError(`"${value}" is not an ISO-8601 instant or a duration like 30d or 12h`);
  }
  return new Date(Date.parse(value)).toISOString();
}

function status(record: StoredRecord, revoked: ReadonlySet<string>, now: number): string {
  if (revoked.has(record.actor)) return 'revoked';
  const expiry = record['expiresAt'];
  if (typeof expiry === 'string') {
    const ms = Date.parse(expiry);
    if (Number.isNaN(ms) || ms <= now) return 'expired';
  }
  return 'live';
}

// ── commands ────────────────────────────────────────────────────────────────

interface MintRequest {
  actor: string;
  role: 'admin' | 'member';
  tenants?: string[];
  owner: boolean;
  agent: boolean;
  expiresAt?: string;
}

function mint(
  path: string,
  revokedFile: string,
  request: MintRequest,
  io: AdminIo,
  mustBeEmpty: boolean,
): string {
  if (loadRevokedActors(revokedFile).includes(request.actor)) {
    throw new RefusedError(
      `actor "${request.actor}" is on the revocation list (${revokedFile}); the server would ` +
        'revoke this token at start. Use a new actor name.',
    );
  }
  const secret = randomBytes(32).toString('hex');
  return withLock(path, () => {
    const records = readRecords(path);
    if (mustBeEmpty && records.length > 0) {
      throw new RefusedError(`${path} already holds ${records.length} token(s); use "token mint"`);
    }
    const record: StoredRecord = {
      token: hashToken(secret),
      actor: request.actor,
      role: request.role,
    };
    if (request.owner) record['owner'] = true;
    if (request.agent) record['agent'] = true;
    if (request.tenants !== undefined) record['tenants'] = request.tenants;
    if (request.expiresAt !== undefined) record['expiresAt'] = request.expiresAt;
    writeRecords(path, [...records, record]);
    io.out(secret);
    const scope = request.tenants === undefined ? 'all tenants' : request.tenants.join(', ');
    io.err(
      `minted ${request.role}${request.owner ? ' (owner)' : ''} token ${recordId(record)} for ` +
        `${request.actor} on ${scope}${request.expiresAt ? `, expires ${request.expiresAt}` : ''}`,
    );
    io.err(`stored its hash in ${path}. The secret above is shown once; hand it over now.`);
    io.err('Restart the server so it loads the new token.');
    return secret;
  });
}

function cmdInit(flags: Flags, io: AdminIo, env: NodeJS.ProcessEnv): number {
  const now = (io.now ?? Date.now)();
  const tenantFlag = str(flags, 'tenant');
  if (tenantFlag === undefined) throw new UsageError('--tenant is required');
  const tenant = checkTenant(tenantFlag);
  const actor = checkActor(str(flags, 'actor'));
  const expires = str(flags, 'expires');
  warnInlineTokens(io, env);
  const configured = env['TEAMKB_TENANT_ID'];
  if (configured !== undefined && configured.trim() !== '' && configured.trim() !== tenant) {
    io.err(`warning: TEAMKB_TENANT_ID is "${configured.trim()}", not "${tenant}"`);
  }
  mint(
    tokensPath(flags, env),
    revokedPath(flags, env),
    {
      actor,
      role: 'admin',
      tenants: [tenant],
      owner: true,
      agent: false,
      ...(expires !== undefined ? { expiresAt: parseWhen(expires, now) } : {}),
    },
    io,
    true,
  );
  io.err(`Set TEAMKB_TENANT_ID=${tenant} in the server's environment file if it is not set.`);
  return 0;
}

function cmdMint(flags: Flags, io: AdminIo, env: NodeJS.ProcessEnv): number {
  const now = (io.now ?? Date.now)();
  const actor = checkActor(str(flags, 'actor'));
  const roleFlag = str(flags, 'role') ?? 'member';
  if (roleFlag !== 'admin' && roleFlag !== 'member') {
    throw new UsageError('--role must be admin or member');
  }
  const owner = flags['owner'] === true;
  if (owner && roleFlag !== 'admin') throw new UsageError('--owner needs --role admin');
  const listed = (flags['tenant'] as string[] | undefined) ?? [];
  const all = flags['all-tenants'] === true;
  if (all && listed.length > 0) throw new UsageError('--all-tenants and --tenant conflict');
  let tenants: string[] | undefined;
  if (!all) {
    const fallback = env['TEAMKB_TENANT_ID']?.trim();
    const chosen = listed.length > 0 ? listed : fallback ? [fallback] : [];
    if (chosen.length === 0) {
      throw new UsageError(
        'name a tenant with --tenant (or set TEAMKB_TENANT_ID), or pass --all-tenants',
      );
    }
    tenants = [...new Set(chosen.map(checkTenant))];
  }
  const expires = str(flags, 'expires');
  warnInlineTokens(io, env);
  mint(
    tokensPath(flags, env),
    revokedPath(flags, env),
    {
      actor,
      role: roleFlag,
      owner,
      agent: flags['agent'] === true,
      ...(tenants !== undefined ? { tenants } : {}),
      ...(expires !== undefined ? { expiresAt: parseWhen(expires, now) } : {}),
    },
    io,
    false,
  );
  return 0;
}

function cmdList(flags: Flags, io: AdminIo, env: NodeJS.ProcessEnv): number {
  const now = (io.now ?? Date.now)();
  const path = tokensPath(flags, env);
  const revoked = new Set(loadRevokedActors(revokedPath(flags, env)));
  const rows = readRecords(path)
    .filter((r) => r && typeof r === 'object' && typeof r.token === 'string')
    .map((r) => ({
      id: recordId(r),
      actor: typeof r.actor === 'string' ? r.actor : '',
      role: r['role'] === 'admin' ? 'admin' : 'member',
      owner: r['owner'] === true,
      agent: r['agent'] === true,
      tenants: Array.isArray(r['tenants']) ? (r['tenants'] as string[]) : 'all',
      expiresAt: typeof r['expiresAt'] === 'string' ? (r['expiresAt'] as string) : null,
      hashedAtRest: r.token.startsWith('scrypt$'),
      status: status(r, revoked, now),
    }));
  if (flags['json'] === true) {
    io.out(JSON.stringify(rows, null, 2));
    return 0;
  }
  if (rows.length === 0) {
    io.out(`no tokens in ${path}`);
    return 0;
  }
  for (const row of rows) {
    const tags = [
      row.owner ? 'owner' : '',
      row.agent ? 'agent' : '',
      row.hashedAtRest ? '' : 'PLAINTEXT',
    ]
      .filter(Boolean)
      .join(',');
    const tenants = typeof row.tenants === 'string' ? 'all-tenants' : row.tenants.join(',');
    io.out(
      [
        row.id,
        row.status,
        row.role + (tags ? `(${tags})` : ''),
        row.actor,
        tenants,
        row.expiresAt ?? 'no-expiry',
      ].join('  '),
    );
  }
  if (rows.some((r) => !r.hashedAtRest)) {
    io.err('warning: PLAINTEXT tokens are stored unhashed; re-mint them and expire the old ones');
  }
  return 0;
}

function cmdExpire(flags: Flags, io: AdminIo, env: NodeJS.ProcessEnv): number {
  const now = (io.now ?? Date.now)();
  const id = str(flags, 'id');
  const actorFlag = str(flags, 'actor');
  if ((id === undefined) === (actorFlag === undefined)) {
    throw new UsageError('give exactly one of --id or --actor');
  }
  const atFlag = str(flags, 'at');
  const at = atFlag === undefined ? new Date(now).toISOString() : parseWhen(atFlag, now);
  const path = tokensPath(flags, env);
  warnInlineTokens(io, env);
  return withLock(path, () => {
    const records = readRecords(path);
    const matches = records.filter((r) =>
      id !== undefined ? recordId(r) === id : r.actor === actorFlag,
    );
    if (matches.length === 0) {
      throw new RefusedError(
        `no token matches ${id !== undefined ? `id ${id}` : `actor ${actorFlag}`}`,
      );
    }
    for (const record of matches) record['expiresAt'] = at;
    writeRecords(path, records);
    io.err(
      `set expiresAt ${at} on ${matches.length} token(s): ${matches.map(recordId).join(', ')}`,
    );
    io.err(
      'The server applies this at its next restart. For an immediate cut-off use "token revoke".',
    );
    return 0;
  });
}

async function cmdRevoke(flags: Flags, io: AdminIo, env: NodeJS.ProcessEnv): Promise<number> {
  const actor = checkActor(str(flags, 'actor'));
  const reason = str(flags, 'reason');
  const api = str(flags, 'api');
  if (api === undefined) {
    const file = revokedPath(flags, env);
    withLock(file, () => appendRevokedActor(file, actor, reason));
    io.err(
      `recorded ${actor} in ${file}. Every token of this actor is refused from the next server start.`,
    );
    io.err(
      'For an immediate cut-off, run this again with --api <server url> and TEAMKB_ADMIN_TOKEN set.',
    );
    return 0;
  }
  const adminToken = env['TEAMKB_ADMIN_TOKEN'];
  if (adminToken === undefined || adminToken === '') {
    throw new UsageError('--api needs an admin bearer token in TEAMKB_ADMIN_TOKEN');
  }
  let url: URL;
  try {
    url = new URL('/api/auth/revoke-actor', api);
  } catch {
    throw new UsageError(`--api "${api}" is not a URL`);
  }
  const doFetch = io.fetch ?? fetch;
  const response = await doFetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
    body: JSON.stringify(reason !== undefined ? { actor, reason } : { actor }),
  });
  const body = await response.text();
  if (!response.ok) {
    throw new RefusedError(`server answered ${response.status}: ${body.slice(0, 200)}`);
  }
  if (/"persisted"\s*:\s*false/.test(body)) {
    throw new RefusedError(
      `${actor} is cut off on the running server, but the server could not update its revocation ` +
        'list, so this will not survive a restart. Repair the list, then run this again.',
    );
  }
  io.err(`server revoked ${actor}: ${body.slice(0, 200)}`);
  return 0;
}

// ── candidates: a person's review on the server ─────────────────────────────

function candidateTenant(flags: Flags, env: NodeJS.ProcessEnv): string {
  const tenant = str(flags, 'tenant') ?? env['TEAMKB_TENANT_ID']?.trim();
  if (tenant === undefined || tenant === '') {
    throw new UsageError('set --tenant or TEAMKB_TENANT_ID (there is no default tenant)');
  }
  return checkTenant(tenant);
}

function openBrain(env: NodeJS.ProcessEnv) {
  const path = env['TEAMKB_DB_PATH']?.trim() || join(basePath(env), 'teamkb.db');
  if (!existsSync(path)) throw new RefusedError(`no brain database at ${path}`);
  return openExistingDatabase({ path, readonly: false });
}

function cmdCandidatesList(flags: Flags, io: AdminIo, env: NodeJS.ProcessEnv): number {
  const tenant = candidateTenant(flags, env);
  const db = openBrain(env);
  try {
    const repo = new CandidateRepository(db);
    const rows = (['inbox', 'quarantined'] as const).flatMap((s) => repo.findByStatus(s, tenant));
    const view = rows.map((c) => ({
      id: c.id,
      status: c.status,
      author: c.author.id,
      role: (c.metadata as Record<string, unknown> | undefined)?.['proposedByRole'] ?? null,
      trust: c.trustLevel,
      title: c.title,
      capturedAt: c.capturedAt,
    }));
    if (flags['json'] === true) {
      io.out(JSON.stringify(view));
      return 0;
    }
    if (view.length === 0) {
      io.out(`no captures waiting for tenant ${tenant}`);
      return 0;
    }
    for (const c of view) {
      io.out(`${c.id}  ${c.status.padEnd(11)}  ${String(c.author).padEnd(16)}  ${c.title}`);
    }
    return 0;
  } finally {
    db.close();
  }
}

function cmdCandidateDecide(
  verb: 'approve' | 'reject',
  flags: Flags,
  io: AdminIo,
  env: NodeJS.ProcessEnv,
): number {
  const tenant = candidateTenant(flags, env);
  const id = str(flags, 'id');
  if (id === undefined || id.trim() === '') throw new UsageError('--id is required');
  const actor = checkActor(str(flags, 'actor'));
  const reason = str(flags, 'reason');
  if (reason === undefined || reason.trim() === '') {
    throw new UsageError('--reason is required: it is recorded on the receipt');
  }
  const db = openBrain(env);
  try {
    let originSecret: string | undefined;
    try {
      originSecret = loadOrCreateOriginSecret(basePath(env));
    } catch {
      originSecret = undefined; // origin-claiming candidates then refuse fail-closed
    }
    const service = new PromotionService(
      new CandidateRepository(db),
      new MemoryRepository(db),
      new PolicyRepository(db),
      new AuditRepository(db),
      new MemoryLinksRepository(db),
      originSecret,
      loadBrainignoreRuleset({ onWarn: (m) => io.err(`brain-admin: ${m}`) }),
      holdLimitsFromEnv(),
    );
    const person = { type: 'human' as const, id: actor };
    try {
      if (verb === 'approve') {
        const memory = service.promoteCandidate(id, tenant, person, reason, {
          personClearsFlags: true,
        });
        io.out(`approved ${id} -> memory ${memory.id}`);
      } else {
        service.rejectCandidate(id, tenant, person, reason);
        io.out(`rejected ${id}`);
      }
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      if (status !== undefined) throw new RefusedError((error as Error).message);
      throw error;
    }
    return 0;
  } finally {
    db.close();
  }
}

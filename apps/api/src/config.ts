import { isIP } from 'node:net';

import { resolveTeamKbPath } from '@qmd-team-intent-kb/common';

/** Runtime configuration for the control plane API */
export interface AppConfig {
  port: number;
  host: string;
  dbPath: string;
  logLevel: string;
  /** Optional API key for bearer token auth. If unset, auth is skipped (dev mode). */
  apiKey?: string;
  /** Max requests per window for rate limiting (default 100) */
  rateLimitMax: number;
  /** Rate limit window in milliseconds (default 60000 = 1 minute) */
  rateLimitWindowMs: number;
  /** Maximum request body size in bytes (default 1MB) */
  maxBodySize: number;
  /**
   * Addresses or CIDR ranges of reverse proxies whose X-Forwarded-For the API
   * believes (TEAMKB_TRUST_PROXY). Empty = believe no proxy: request.ip is the
   * TCP peer. See {@link parseTrustProxy}.
   */
  trustProxy: string[];
}

/**
 * The tenant this server holds (TEAMKB_TENANT_ID). Required: there is no
 * built-in tenant, so a server started without one stops instead of writing
 * into somebody else's.
 */
export function requireTenantId(raw: string | undefined): string {
  const value = raw?.trim() ?? '';
  if (value === '') {
    throw new Error(
      'TEAMKB_TENANT_ID is not set: set it to the tenant this server holds (there is no default)',
    );
  }
  return value;
}

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

/**
 * Parse a whole number setting. Unset or blank = the default. Anything that is
 * not a plain positive whole number (`abc`, `1.5`, `0`, `-3`, `100k`) stops the
 * server at start: a typo must not silently become NaN or a disabled limit.
 */
export function parsePositiveInt(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = raw.trim();
  if (!/^\d+$/.test(value) || Number(value) <= 0 || !Number.isSafeInteger(Number(value))) {
    throw new Error(`${name}: "${raw}" is not a positive whole number`);
  }
  return Number(value);
}

/** Parse TEAMKB_LOG_LEVEL: one of the logger's levels. Unset or blank = info. */
export function parseLogLevel(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') return 'info';
  const value = raw.trim().toLowerCase();
  if (!(LOG_LEVELS as readonly string[]).includes(value)) {
    throw new Error(`TEAMKB_LOG_LEVEL: "${raw}" is not one of ${LOG_LEVELS.join(', ')}`);
  }
  return value;
}

/**
 * Parse TEAMKB_TRUST_PROXY: a comma-separated list of IP addresses or CIDR
 * ranges (`172.30.0.0/24`, `10.0.0.5`, `::1`). Unset or blank = trust none.
 *
 * Only a listed peer's X-Forwarded-For is believed, so a client connecting
 * directly cannot set its own address and dodge the per-address rate limit.
 * Anything that is not an address or a CIDR (including `true` or `*`, which
 * would trust every peer) is refused at start rather than silently ignored.
 */
export function parseTrustProxy(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [];
  const entries = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  for (const entry of entries) {
    const [address = '', prefix, extra] = entry.split('/');
    const family = isIP(address);
    const max = family === 4 ? 32 : 128;
    const prefixOk = prefix === undefined || (/^\d{1,3}$/.test(prefix) && Number(prefix) <= max);
    if (family === 0 || extra !== undefined || !prefixOk) {
      throw new Error(
        `TEAMKB_TRUST_PROXY: "${entry}" is not an IP address or CIDR range (example: 172.30.0.0/24)`,
      );
    }
  }
  return entries;
}

/**
 * Load configuration from environment variables with sensible defaults.
 * The API port defaults to 3847, host to loopback, and database path
 * to ~/.teamkb/teamkb.db — the SAME file the plugin's local mode + the govern
 * sweep use, so a no-override deployment writes where the brain reads.
 */
export function loadConfig(): AppConfig {
  const apiKeyRaw = process.env['TEAMKB_API_KEY'];
  return {
    port: parseInt(process.env['TEAMKB_API_PORT'] ?? '3847', 10),
    // Coerce empty / whitespace-only TEAMKB_API_HOST to loopback. A bare ''
    // would otherwise pass the nullish-coalesce unchanged, be classified as
    // loopback by isLoopbackHost, and then bind :: (all interfaces) at listen
    // time (an unauthenticated brain reachable off-host). `||` collapses '' and
    // whitespace-only values to 127.0.0.1 before anything else sees them.
    host: process.env['TEAMKB_API_HOST']?.trim() || '127.0.0.1',
    // Default aligned to the plugin/brain path `~/.teamkb/teamkb.db` (jfv.10
    // footgun): the prior `data/teamkb.db` default diverged from the plugin's
    // `teamkb.db`, so a deployment without the TEAMKB_DB_PATH override silently
    // wrote teammate captures to a DB the govern sweep never read. TEAMKB_DB_PATH
    // still overrides for any bespoke layout.
    dbPath: process.env['TEAMKB_DB_PATH'] ?? resolveTeamKbPath('teamkb.db'),
    logLevel: parseLogLevel(process.env['TEAMKB_LOG_LEVEL']),
    apiKey: apiKeyRaw !== undefined && apiKeyRaw !== '' ? apiKeyRaw : undefined,
    rateLimitMax: parsePositiveInt(
      'TEAMKB_RATE_LIMIT_MAX',
      process.env['TEAMKB_RATE_LIMIT_MAX'],
      100,
    ),
    rateLimitWindowMs: parsePositiveInt(
      'TEAMKB_RATE_LIMIT_WINDOW_MS',
      process.env['TEAMKB_RATE_LIMIT_WINDOW_MS'],
      60000,
    ),
    maxBodySize: parsePositiveInt(
      'TEAMKB_MAX_BODY_SIZE',
      process.env['TEAMKB_MAX_BODY_SIZE'],
      1048576,
    ),
    trustProxy: parseTrustProxy(process.env['TEAMKB_TRUST_PROXY']),
  };
}

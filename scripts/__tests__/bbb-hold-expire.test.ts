import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// The shipped script runs for real against a stand-in curator (a node script at
// apps/curator/dist/main.js under a fake registrar root) and a stand-in alert
// command, so these tests exercise its configuration and exit handling.
const script = resolve('scripts', 'bbb-hold-expire.sh');

let dir: string;
let root: string;
let db: string;

function curator(exitCode: number): void {
  const dist = join(root, 'apps/curator/dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(
    join(dist, 'main.js'),
    `require('fs').appendFileSync(process.env.HOME + '/curator-args', JSON.stringify(process.argv.slice(2)) + '\\n');
     console.log(JSON.stringify({ swept: 0 }));
     process.exit(${exitCode});`,
  );
}

function run(env: Record<string, string | undefined>) {
  const alert = join(dir, 'alert.sh');
  writeFileSync(alert, '#!/bin/sh\nprintf "%s|%s|%s\\n" "$1" "$2" "$3" >> "$HOME/alerts"\n');
  chmodSync(alert, 0o755);
  const base: Record<string, string> = {
    PATH: process.env['PATH'] ?? '/usr/bin:/bin',
    HOME: dir,
    BBB_REGISTRAR_ROOT: root,
    TEAMKB_DB_PATH: db,
    TEAMKB_TENANT_ID: 'acme',
    TEAMKB_ALERT_CMD: alert,
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete base[k];
    else base[k] = v;
  }
  return spawnSync('bash', [script], { encoding: 'utf8', env: base });
}

const read = (name: string) =>
  existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bbb-hold-expire-'));
  root = join(dir, 'registrar');
  db = join(dir, 'teamkb.db');
  writeFileSync(db, '');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('bbb-hold-expire.sh', () => {
  it('sweeps the configured tenant and database, logs the result and stays quiet', () => {
    curator(0);
    const r = run({});
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(read('curator-args').trim())).toEqual([
      'holds',
      'expire',
      '--db',
      db,
      '--tenant',
      'acme',
      '--json',
    ]);
    expect(read('.local/state/brain-hold-notify/expire-sweep.log')).toMatch(/rc=0 \{"swept":0\}/);
    expect(read('alerts')).toBe('');
  });

  it('treats a hold waiting for its final escalation (curator exit 3) as success', () => {
    curator(3);
    const r = run({});
    expect(r.status).toBe(0);
    expect(read('alerts')).toBe('');
  });

  it('passes a curator failure through and alerts', () => {
    curator(5);
    const r = run({});
    expect(r.status).toBe(5);
    expect(read('alerts')).toMatch(
      /^high\|brain-ops\|bbb-hold-expire: the hold expiry sweep failed \(exit 5\) for tenant acme/,
    );
  });

  it('refuses to run without a tenant: there is no default', () => {
    curator(0);
    const r = run({ TEAMKB_TENANT_ID: undefined });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/TEAMKB_TENANT_ID is not set/);
    expect(read('curator-args')).toBe('');
    expect(read('alerts')).toMatch(/^high\|brain-ops\|bbb-hold-expire cannot run/);
  });

  it('refuses when the curator is not built or the database is missing', () => {
    expect(run({}).status).toBe(2);
    curator(0);
    const r = run({ TEAMKB_DB_PATH: join(dir, 'absent.db') });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/brain database not found/);
  });

  it('logs only when no alert command is configured', () => {
    curator(5);
    const r = run({ TEAMKB_ALERT_CMD: undefined });
    expect(r.status).toBe(5);
    expect(read('alerts')).toBe('');
  });
});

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

// The shipped script runs for real against a stand-in curator that prints the
// findings in STUB_FINDINGS and exits STUB_RC, and a stand-in alert command.
const script = resolve('scripts', 'bbb-secret-sweep.sh');
const SECRET_TITLE = 'title-that-must-never-be-logged';

let dir: string;
let root: string;
let db: string;
let state: string;

function finding(id: string) {
  return {
    id,
    title: SECRET_TITLE,
    lifecycle: 'active',
    category: 'reference',
    patterns: ['prose-password'],
  };
}

function run(
  opts: {
    findings?: unknown[];
    rc?: number;
    env?: Record<string, string | undefined>;
    args?: string[];
  } = {},
) {
  const alert = join(dir, 'alert.sh');
  writeFileSync(alert, '#!/bin/sh\nprintf "%s|%s|%s\\n" "$1" "$2" "$3" >> "$HOME/alerts"\n');
  chmodSync(alert, 0o755);
  const env: Record<string, string> = {
    PATH: process.env['PATH'] ?? '/usr/bin:/bin',
    HOME: dir,
    BBB_REGISTRAR_ROOT: root,
    TEAMKB_DB_PATH: db,
    TEAMKB_TENANT_ID: 'acme',
    TEAMKB_ALERT_CMD: alert,
    BBB_SECRET_SWEEP_STATE: state,
    STUB_FINDINGS: JSON.stringify(opts.findings ?? []),
    STUB_RC: String(opts.rc ?? ((opts.findings ?? []).length > 0 ? 3 : 0)),
  };
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return spawnSync('bash', [script, ...(opts.args ?? [])], { encoding: 'utf8', env });
}

const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bbb-secret-sweep-'));
  root = join(dir, 'registrar');
  db = join(dir, 'teamkb.db');
  state = join(dir, 'state');
  writeFileSync(db, '');
  const dist = join(root, 'apps/curator/dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(
    join(dist, 'main.js'),
    `require('fs').writeFileSync(process.env.HOME + '/curator-args', JSON.stringify(process.argv.slice(2)));
     const findings = JSON.parse(process.env.STUB_FINDINGS);
     console.log(JSON.stringify({ scanned: 42, findings }));
     process.exit(Number(process.env.STUB_RC));`,
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('bbb-secret-sweep.sh', () => {
  it('sweeps the configured tenant read-only with the high-precision patterns, and is quiet when clean', () => {
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    const argv = JSON.parse(read(join(dir, 'curator-args'))) as string[];
    expect(argv.slice(0, 5)).toEqual(['secret-sweep', '--db', db, '--tenant', 'acme']);
    expect(argv.filter((a) => a === '--pattern')).toHaveLength(13);
    expect(argv).not.toContain('high-entropy-hex');
    expect(argv.at(-1)).toBe('--json');
    expect(read(join(state, 'history.log'))).toMatch(
      /rc=0 scanned 42 memories; findings 0; in baseline 0; NEW 0/,
    );
    expect(read(join(dir, 'alerts'))).toBe('');
  });

  it('accepts findings in the baseline and notes baseline ids that no longer match', () => {
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'baseline.txt'), '# awaiting redaction\nmem-1\nmem-gone\n');
    const r = run({ findings: [finding('mem-1')] });
    expect(r.status, read(join(state, 'last-run.log'))).toBe(0);
    const log = read(join(state, 'last-run.log'));
    expect(log).toMatch(/in baseline 1; NEW 0/);
    expect(log).toMatch(/baseline id mem-gone no longer matches/);
    expect(read(join(dir, 'alerts'))).toBe('');
  });

  it('fails and alerts once on a new finding, without logging or sending its title', () => {
    const r = run({ findings: [finding('mem-new')] });
    expect(r.status).toBe(1);
    const log = read(join(state, 'last-run.log'));
    expect(log).toMatch(/NEW: mem-new lifecycle=active category=reference patterns=prose-password/);
    const alerts = read(join(dir, 'alerts')).trim().split('\n');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatch(
      /^high\|brain-security\|bbb-secret-sweep \(tenant acme\): scanned 42 memories; findings 1; in baseline 0; NEW 1/,
    );
    for (const text of [
      log,
      read(join(dir, 'alerts')),
      read(join(state, 'history.log')),
      r.stdout,
      r.stderr,
    ]) {
      expect(text).not.toContain(SECRET_TITLE);
    }
  });

  it('fails and alerts when the curator errors', () => {
    const r = run({ rc: 2 });
    expect(r.status).toBe(1);
    expect(read(join(state, 'last-run.log'))).toMatch(/FATAL: secret-sweep exited 2/);
    expect(read(join(dir, 'alerts'))).toMatch(
      /^high\|brain-security\|bbb-secret-sweep \(tenant acme\): FATAL/,
    );
  });

  it('refuses to run without a tenant: there is no default', () => {
    const r = run({ env: { TEAMKB_TENANT_ID: undefined } });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/TEAMKB_TENANT_ID is not set/);
    expect(existsSync(join(dir, 'curator-args'))).toBe(false);
  });

  it('prints the verdict and never alerts with --check-only', () => {
    const r = run({ findings: [finding('mem-new')], args: ['--check-only'] });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/NEW 1/);
    expect(read(join(dir, 'alerts'))).toBe('');
  });

  it('reports a missing database as a failed sweep', () => {
    const r = run({ env: { TEAMKB_DB_PATH: join(dir, 'absent.db') } });
    expect(r.status).toBe(1);
    expect(read(join(state, 'last-run.log'))).toMatch(/FATAL: brain database not found/);
  });
});

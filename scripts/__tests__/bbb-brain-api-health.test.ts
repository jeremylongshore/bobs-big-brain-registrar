import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// The probe is run for real with stub `systemctl` and `curl` first on PATH, so these tests
// exercise the shipped script, not a reimplementation of it. --check-only keeps it from paging.
const script = resolve('scripts', 'bbb-brain-api-health.sh');

let dir: string;
let bin: string;

function stub(name: string, body: string): void {
  const path = join(bin, name);
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

function run(env: Record<string, string>) {
  return spawnSync('bash', [script, '--check-only'], {
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin',
      HOME: dir,
      BBB_API_PATH_PREFIX: bin,
      BBB_API_STATE_DIR: join(dir, 'state'),
      ...env,
    },
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bbb-api-health-'));
  bin = join(dir, 'bin');
  spawnSync('mkdir', ['-p', bin]);
  // systemctl: STUB_UNIT_STATE for is-active; STUB_UNIT_ENV for `show --property=Environment`.
  stub(
    'systemctl',
    `case "$*" in
  *is-active*) echo "\${STUB_UNIT_STATE:-active}" ;;
  *show*) echo "\${STUB_UNIT_ENV-TEAMKB_API_HOST=127.0.0.9 TEAMKB_API_PORT=3999}" ;;
esac`,
  );
  // curl: prints the status code for the route it was asked for; records every URL it saw.
  stub(
    'curl',
    `url="\${@: -1}"; for a in "$@"; do case "$a" in http*) url="$a";; esac; done
echo "$url" >> "${dir}/curl.log"
case "$url" in
  */api/health) printf '%s' "\${STUB_HEALTH:-200}" ;;
  */api/search) printf '%s' "\${STUB_SEARCH:-401}" ;;
esac`,
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('bbb-brain-api-health.sh', () => {
  it('passes when the unit is active, health is 200 and the unauthenticated search is refused', () => {
    const r = run({});
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('OK: teamkb-brain-api active');
    // The address comes from the unit's own Environment, not a hardcoded IP.
    expect(readFileSync(join(dir, 'curl.log'), 'utf8')).toContain(
      'http://127.0.0.9:3999/api/health',
    );
    expect(readFileSync(join(dir, 'state', 'history.log'), 'utf8')).toMatch(/rc=0 problems=0/);
  });

  it('fails when the health route does not answer 200', () => {
    const r = run({ STUB_HEALTH: '502' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('/api/health answered 502 (expected 200)');
    expect(r.stdout).toMatch(/Down since .*reminder 0\.$/m);
  });

  it('names an open auth gate as such when an unauthenticated search succeeds', () => {
    const r = run({ STUB_SEARCH: '200' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('AUTH GATE OFF');
  });

  it('fails when the unit is not active', () => {
    const r = run({ STUB_UNIT_STATE: 'failed' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("teamkb-brain-api is 'failed', not active");
  });

  it('fails without probing when the unit has no API host configured', () => {
    const r = run({ STUB_UNIT_ENV: 'TEAMKB_API_PORT=3999' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('cannot resolve the API address');
    expect(() => readFileSync(join(dir, 'curl.log'), 'utf8')).toThrow();
  });

  it('never sends a bearer token', () => {
    const r = run({});
    expect(r.status).toBe(0);
    expect(readFileSync(script, 'utf8')).not.toMatch(/authorization|bearer\s+\$/i);
  });
});

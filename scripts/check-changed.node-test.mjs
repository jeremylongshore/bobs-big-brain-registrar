// Selection rules of scripts/check-changed.sh, exercised through --files so no
// git state or test run is involved. Run: node --test scripts/check-changed.node-test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function select(...files) {
  const run = spawnSync('bash', ['scripts/check-changed.sh', '--files', ...files], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  const line = (label) =>
    run.stdout
      .split('\n')
      .find((l) => l.startsWith(`check-changed: ${label}`))
      ?.slice(`check-changed: ${label}`.length)
      .trim();
  return {
    verdict: line('verdict:'),
    reason: line('reason:'),
    packages: (line('packages (changed + dependents):') ?? '').split(' ').filter(Boolean),
    tests: line('tests:'),
  };
}

test('a leaf package change selects that package and not its dependencies', () => {
  const s = select('apps/api/src/server.ts');
  assert.equal(s.verdict, 'narrowed');
  assert.ok(s.packages.includes('apps/api'));
  assert.ok(!s.packages.includes('packages/schema'));
  assert.match(s.tests, /vitest run .*apps\/api\//);
});

test('a shared package change selects every package that depends on it', () => {
  const s = select('packages/schema/src/index.ts');
  assert.equal(s.verdict, 'narrowed');
  for (const dependent of [
    'packages/schema',
    'packages/store',
    'packages/policy-engine',
    'apps/api',
  ]) {
    assert.ok(s.packages.includes(dependent), `${dependent} missing from ${s.packages}`);
  }
});

test('a lockfile change runs the full suite even beside a leaf change', () => {
  const s = select('apps/api/src/server.ts', 'pnpm-lock.yaml');
  assert.equal(s.verdict, 'full');
  assert.match(s.reason, /pnpm-lock\.yaml can affect any test/);
  assert.equal(s.tests, 'pnpm -s test');
});

test('workflow, root test and script changes run the full suite', () => {
  for (const f of [
    '.github/workflows/ci.yml',
    'tests/support/fixture-environment.ts',
    'scripts/check-changed.sh',
    'vitest.config.ts',
  ]) {
    assert.equal(select(f).verdict, 'full', f);
  }
});

test('a path outside every package runs the full suite', () => {
  const s = select('somewhere/new/file.txt');
  assert.equal(s.verdict, 'full');
  assert.match(s.reason, /outside every workspace package/);
});

test('a path in a package directory that has no package.json runs the full suite', () => {
  const s = select('packages/not-a-real-package/src/a.ts');
  assert.equal(s.verdict, 'full');
  assert.match(s.reason, /has no package\.json/);
});

test('root documentation alone needs no tests', () => {
  const s = select('README.md', '000-docs/040-OD-OPSM-brain-api-tailnet-deploy.md');
  assert.equal(s.verdict, 'none');
  assert.equal(s.tests, undefined);
});

test('markdown inside a package is not ignored, because tests may read it', () => {
  const s = select('packages/schema/README.md');
  assert.equal(s.verdict, 'narrowed');
  assert.ok(s.packages.includes('packages/schema'));
});

test('an unknown argument is refused', () => {
  const run = spawnSync('bash', ['scripts/check-changed.sh', '--bogus'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(run.status, 2);
});

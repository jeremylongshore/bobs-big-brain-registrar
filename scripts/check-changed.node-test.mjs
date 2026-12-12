// Selection rules of scripts/check-changed.sh, exercised through --files so no
// git state or test run is involved. Run: node --test scripts/check-changed.node-test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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

// Environment without any variable that binds git to a repository, so the
// fixture below is never confused with the repository this test runs from.
function unboundEnv(extra = {}) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')),
  );
  return { ...env, ...extra };
}

test('a run started from a git hook does not hand the repository binding to the tests', () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-changed-hook-env-'));
  try {
    const git = (...args) => {
      const run = spawnSync(
        'git',
        ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args],
        { cwd: dir, encoding: 'utf8', env: unboundEnv() },
      );
      assert.equal(run.status, 0, run.stderr);
    };
    mkdirSync(join(dir, 'scripts'));
    mkdirSync(join(dir, 'bin'));
    cpSync(join(root, 'scripts/check-changed.sh'), join(dir, 'scripts/check-changed.sh'));
    writeFileSync(join(dir, '.gitignore'), 'bin/\nseen-env\n');
    // Stands in for pnpm: records the git variables each test command would inherit.
    writeFileSync(join(dir, 'bin/pnpm'), '#!/bin/sh\nenv | grep "^GIT_" >> "$SEEN_ENV"\nexit 0\n');
    chmodSync(join(dir, 'bin/pnpm'), 0o755);
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'fixture');
    writeFileSync(join(dir, 'unmapped.txt'), 'forces the full suite\n');
    const seen = join(dir, 'seen-env');
    writeFileSync(seen, '');

    const run = spawnSync('bash', ['scripts/check-changed.sh'], {
      cwd: dir,
      encoding: 'utf8',
      env: unboundEnv({
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        SEEN_ENV: seen,
        CHECK_CHANGED_BASE: 'HEAD',
        // What git exports to a hook in a linked worktree.
        GIT_DIR: join(dir, '.git'),
        GIT_WORK_TREE: dir,
        GIT_INDEX_FILE: join(dir, '.git/index'),
        GIT_PREFIX: '',
      }),
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /verdict: full/);
    assert.match(run.stdout, /check-changed: passed/);
    assert.equal(
      readFileSync(seen, 'utf8'),
      '',
      'test commands inherited git repository variables',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

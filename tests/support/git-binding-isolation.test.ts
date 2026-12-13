import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scaled } from '../../packages/test-fixtures/src/load-scale.js';

import { describe, expect, it } from 'vitest';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const vitest = join(repo, 'node_modules/vitest/vitest.mjs');
// Tests in this file build their own repositories and reconfigure them.
const gitUsingSuite = 'packages/repo-resolver/src/__tests__/fixture-cases.test.ts';

/** The caller's environment without any git variable, for this test's own git calls. */
function unbound(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
}

describe('inherited git repository binding', () => {
  it(
    'a suite started with a hook-style git binding leaves the bound repository untouched',
    () => {
      const scratch = mkdtempSync(join(tmpdir(), 'teamkb-git-binding-'));
      try {
        const bound = join(scratch, 'bound');
        const git = (...args: string[]) =>
          execFileSync(
            'git',
            ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args],
            { cwd: scratch, env: unbound(), encoding: 'utf8' },
          ).trim();
        git('init', '-q', '-b', 'main', bound);
        git('-C', bound, 'commit', '-q', '--allow-empty', '-m', 'bound repository');
        const state = () => ({
          config: readFileSync(join(bound, '.git/config'), 'utf8'),
          refs: git('-C', bound, 'for-each-ref'),
          head: git('-C', bound, 'rev-parse', 'HEAD'),
        });
        const before = state();

        // What git exports to a hook, most visibly in a linked worktree.
        const result = spawnSync(process.execPath, [vitest, 'run', gitUsingSuite], {
          cwd: repo,
          encoding: 'utf8',
          timeout: 120_000,
          env: {
            ...unbound(),
            GIT_DIR: join(bound, '.git'),
            GIT_WORK_TREE: bound,
            GIT_INDEX_FILE: join(bound, '.git/index'),
            GIT_PREFIX: '',
          },
        });

        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(state()).toEqual(before);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    scaled(150_000),
  );
});

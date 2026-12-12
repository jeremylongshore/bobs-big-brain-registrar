import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { API_VERSION, resolveApiVersion } from '../version.js';

describe('resolveApiVersion', () => {
  const dirs: string[] = [];
  const tree = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'api-version-'));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('reads the workspace root manifest above the module, skipping package manifests', () => {
    const root = tree();
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: '@qmd-team-intent-kb/root', version: '9.8.7' }),
    );
    const api = join(root, 'apps/api');
    mkdirSync(join(api, 'dist'), { recursive: true });
    writeFileSync(
      join(api, 'package.json'),
      JSON.stringify({ name: '@qmd-team-intent-kb/api', version: '0.1.0' }),
    );
    expect(resolveApiVersion(join(api, 'dist'))).toBe('9.8.7');
  });

  it('prefers the BUILD_VERSION stamp the container build writes', () => {
    const app = tree();
    mkdirSync(join(app, 'dist'));
    writeFileSync(
      join(app, 'package.json'),
      JSON.stringify({ name: '@qmd-team-intent-kb/api', version: '0.1.0' }),
    );
    writeFileSync(join(app, 'BUILD_VERSION'), '1.2.3\n');
    expect(resolveApiVersion(join(app, 'dist'))).toBe('1.2.3');
  });

  it('says unknown rather than inventing a version', () => {
    const empty = tree();
    writeFileSync(join(empty, 'package.json'), '{not json');
    expect(resolveApiVersion(empty)).toBe('unknown');
  });

  it('resolves this checkout to its root release version', () => {
    expect(API_VERSION).toMatch(/^\d+\.\d+\.\d+/);
    expect(API_VERSION).not.toBe('0.4.0');
  });
});

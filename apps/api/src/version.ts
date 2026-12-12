import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_PACKAGE = '@qmd-team-intent-kb/root';

/**
 * The release version of this checkout or image, found by walking up from
 * `start`: the first directory holding either a `BUILD_VERSION` file (written by
 * the container build, which ships no root manifest) or the workspace root
 * `package.json` wins. `unknown` when neither is found: better than a number
 * that names some other release.
 */
export function resolveApiVersion(start: string): string {
  let dir = start;
  for (;;) {
    const stamp = join(dir, 'BUILD_VERSION');
    if (existsSync(stamp)) {
      const value = readFileSync(stamp, 'utf8').trim();
      if (value !== '') return value;
    }
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      try {
        const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as {
          name?: unknown;
          version?: unknown;
        };
        if (pkg.name === ROOT_PACKAGE && typeof pkg.version === 'string') return pkg.version;
      } catch {
        // An unreadable manifest is not the root; keep walking.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return 'unknown';
    dir = parent;
  }
}

/** Resolved once at load from this module's own location. */
export const API_VERSION = resolveApiVersion(dirname(fileURLToPath(import.meta.url)));

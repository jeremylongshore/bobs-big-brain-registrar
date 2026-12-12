import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// Guards the install package in apps/api/deploy (unit, env template, Dockerfile,
// compose file) against silent drift from the code it packages. Docker-free:
// the image itself is proven by apps/api/deploy/smoke-image.sh.
//
// The centre of it is the env-template check. It walks the import graph from the
// API entry point (apps/api/src/main.ts), collects every environment variable
// those files read, and compares that set with the names documented in
// brain-api.env.example — in both directions.

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const deployDir = join(repo, 'apps', 'api', 'deploy');
const entryPoint = join(repo, 'apps', 'api', 'src', 'main.ts');

const read = (path: string): string => readFileSync(path, 'utf8');
const rel = (path: string): string => relative(repo, path);

/** Workspace package name -> directory, for every package under apps/ and packages/. */
function workspacePackages(): Map<string, string> {
  const out = new Map<string, string>();
  for (const group of ['apps', 'packages']) {
    for (const entry of readdirSync(join(repo, group))) {
      const manifest = join(repo, group, entry, 'package.json');
      if (!existsSync(manifest)) continue;
      const name = (JSON.parse(read(manifest)) as { name?: string }).name;
      if (name !== undefined) out.set(name, join(repo, group, entry));
    }
  }
  return out;
}

// A static or dynamic import/re-export specifier. Type-only statements are
// skipped: they are erased at build time and cannot run code.
const IMPORT =
  /(?:^|\n)\s*(?:import|export)\s+(?!type\s)(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

/** Every source file the API entry point can load, following workspace packages into their source. */
function reachableSources(): { files: string[]; unresolved: string[] } {
  const packages = workspacePackages();
  const seen = new Set<string>();
  const unresolved: string[] = [];
  const queue = [entryPoint];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file)) continue;
    if (!existsSync(file)) {
      unresolved.push(rel(file));
      continue;
    }
    seen.add(file);
    for (const match of read(file).matchAll(IMPORT)) {
      const spec = match[1] ?? match[2] ?? '';
      if (spec.startsWith('.')) {
        queue.push(resolve(dirname(file), spec.replace(/\.js$/, '.ts')));
      } else {
        const dir = packages.get(spec);
        if (dir !== undefined) queue.push(join(dir, 'src', 'index.ts'));
      }
    }
  }
  return { files: [...seen].sort(), unresolved };
}

interface EnvScan {
  /** Variable name -> the places that read it (`path:line`). */
  reads: Map<string, string[]>;
  /** Indexed reads whose key is neither a literal nor a resolvable constant. */
  dynamic: string[];
}

// `X_ENV = 'TEAMKB_X'` style constants, so `process.env[X_ENV]` resolves to a name.
const STRING_CONSTANT = /const\s+([A-Z][A-Z0-9_]*)\s*=\s*'([A-Z][A-Z0-9_]*)'/g;
// An index into an env object: `process.env[...]`, `env[...]`, `(a ?? process.env)[...]`.
const ENV_INDEX = /\benv\b(?:\s*\?\?\s*process\.env)?\s*\)?\s*\[\s*([^\]]+?)\s*\]/g;
const ENV_DOT = /\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)/g;
const ENV_DESTRUCTURE = /\{([^}]*)\}\s*=\s*process\.env\b/g;

function scanEnvReads(files: readonly string[]): EnvScan {
  const constants = new Map<string, string>();
  for (const file of files) {
    for (const match of read(file).matchAll(STRING_CONSTANT)) {
      constants.set(match[1]!, match[2]!);
    }
  }

  const reads = new Map<string, string[]>();
  const dynamic: string[] = [];
  const add = (name: string, where: string): void => {
    reads.set(name, [...(reads.get(name) ?? []), where]);
  };

  for (const file of files) {
    read(file)
      .split('\n')
      .forEach((line, index) => {
        if (/^\s*(\*|\/\/|\/\*)/.test(line)) return; // comment lines describe, they do not read
        const where = `${rel(file)}:${index + 1}`;
        for (const match of line.matchAll(ENV_INDEX)) {
          const key = match[1]!;
          const literal = /^['"]([A-Za-z_][A-Za-z0-9_]*)['"]$/.exec(key);
          if (literal) add(literal[1]!, where);
          else if (constants.has(key)) add(constants.get(key)!, where);
          else dynamic.push(`${where} [${key}]`);
        }
        for (const match of line.matchAll(ENV_DOT)) add(match[1]!, where);
        for (const match of line.matchAll(ENV_DESTRUCTURE)) {
          for (const part of match[1]!.split(',')) {
            const name = part.split(':')[0]!.trim();
            if (name !== '') add(name, where);
          }
        }
        // os.homedir() reads HOME; the defaults under "$HOME/..." come from it.
        if (/\bhomedir\(\)/.test(line)) add('HOME', where);
      });
  }
  return { reads, dynamic };
}

/**
 * Names the scan finds that the API process does NOT read from its own
 * environment, each with the reason. An entry here must still be found by the
 * scan (so a stale entry fails) and must not be in the template.
 */
const NOT_READ_BY_THE_API: Record<string, string> = {
  INDEX_PATH:
    'read from the per-tenant environment the adapter builds for the qmd child process (getQmdTenantEnv), not from process.env',
  QMD_CONFIG_DIR:
    'read from the per-tenant environment the adapter builds for the qmd child process (getQmdTenantEnv), not from process.env',
  XDG_CACHE_HOME:
    'read only by resolveQmdModelsDir(), used by the weights-verification helpers that the API never calls',
};

/**
 * Indexed env reads whose key is a run-time value. Each needs a reason; a new
 * one fails the test until someone decides whether it belongs in the template.
 */
const KNOWN_DYNAMIC_READS: Record<string, string> = {
  'packages/repo-resolver/src/tenant.ts [envVarName]':
    'deriveTenantId() is called by capture clients, never by the API; its default key is TEAMKB_TENANT_ID, which is documented',
};

interface TemplateEntry {
  name: string;
  value: string;
  commented: boolean;
}

/** `NAME=value` and `#NAME=value` lines of the env template. */
function templateEntries(text: string): TemplateEntry[] {
  const out: TemplateEntry[] = [];
  for (const line of text.split('\n')) {
    const match = /^(#?)([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (match) out.push({ name: match[2]!, value: match[3]!, commented: match[1] === '#' });
  }
  return out;
}

const template = read(join(deployDir, 'brain-api.env.example'));
const entries = templateEntries(template);
const documented = new Set(entries.map((e) => e.name));

describe('brain-api.env.example lists what the API reads', () => {
  const { files, unresolved } = reachableSources();
  const { reads, dynamic } = scanEnvReads(files);

  it('walks a real import graph, not an empty one', () => {
    expect(unresolved).toEqual([]);
    expect(files.length).toBeGreaterThan(100);
    const paths = new Set(files.map(rel));
    for (const expected of [
      'apps/api/src/config.ts',
      'apps/api/src/middleware/api-key-auth.ts',
      'packages/common/src/paths.ts',
      'packages/common/src/origin-token.ts',
      'packages/qmd-adapter/src/executor/resolve-binary.ts',
      'apps/curator/src/hold/hold.ts',
    ]) {
      expect(paths, `import graph should reach ${expected}`).toContain(expected);
    }
    for (const name of ['TEAMKB_TENANT_ID', 'TEAMKB_BASE_PATH', 'TEAMKB_QMD_BIN', 'NODE_ENV']) {
      expect([...reads.keys()], `scan should find ${name}`).toContain(name);
    }
  });

  it('documents every variable the API reads', () => {
    const missing = [...reads.entries()]
      .filter(([name]) => !documented.has(name) && !(name in NOT_READ_BY_THE_API))
      .map(([name, where]) => `${name} (read at ${where.join(', ')})`);
    expect(
      missing,
      'add these to apps/api/deploy/brain-api.env.example with what they do, the default and whether they are required',
    ).toEqual([]);
  });

  it('documents no variable the API does not read', () => {
    const stale = [...documented].filter((name) => !reads.has(name));
    expect(
      stale,
      'these names are in brain-api.env.example but nothing reachable from apps/api/src/main.ts reads them',
    ).toEqual([]);
  });

  it('keeps its exclusion list honest', () => {
    for (const name of Object.keys(NOT_READ_BY_THE_API)) {
      expect([...reads.keys()], `${name} is excluded but no longer found by the scan`).toContain(
        name,
      );
      expect(documented.has(name), `${name} is both excluded and documented`).toBe(false);
    }
  });

  it('has a reason for every env read whose key is not a fixed name', () => {
    const seen = dynamic.map((d) => d.replace(/:\d+ /, ' '));
    expect(seen.sort()).toEqual(Object.keys(KNOWN_DYNAMIC_READS).sort());
  });

  it('describes each variable and lists it once', () => {
    const names = entries.map((e) => e.name);
    expect(names.length).toBe(new Set(names).size);
    for (const name of names) {
      expect(template, `${name} needs a "# ${name} — ..." description`).toMatch(
        new RegExp(`^# ${name} — \\S`, 'm'),
      );
    }
  });

  it('requires the tenant and defaults nothing else', () => {
    const active = entries.filter((e) => !e.commented);
    // The one uncommented line is the tenant, left empty for the operator. Every
    // optional setting stays commented: an empty value is not the same as unset.
    expect(active).toEqual([{ name: 'TEAMKB_TENANT_ID', value: '', commented: false }]);
  });
});

describe('the install package never carries our own deployment values', () => {
  const packaged = readdirSync(deployDir).map((name) => join(deployDir, name));

  it.each([
    ['our home directory path', /\/home\/jeremy/i],
    ['tailnet addresses', /\b100\.(?:x\b|\d{1,3}\.\d{1,3}\.\d{1,3}\b)/],
    ['our tenant id', /intent-solutions/i],
  ])('is free of %s', (_label, pattern) => {
    for (const file of packaged) {
      const hit = read(file)
        .split('\n')
        .find((line) => pattern.test(line));
      expect(hit, `${rel(file)} contains: ${hit}`).toBeUndefined();
    }
  });

  it('never gives TEAMKB_TENANT_ID a value', () => {
    for (const name of [
      'Dockerfile',
      'compose.yaml',
      'brain-api.service',
      'brain-api.env.example',
    ]) {
      // The only assignment allowed is the required-variable check in compose.
      const assigned = read(join(deployDir, name))
        .split('\n')
        .filter((line) => /TEAMKB_TENANT_ID\s*[=:]\s*\S/.test(line))
        .filter((line) => !line.includes('${TEAMKB_TENANT_ID:?'));
      expect(assigned, `${name} assigns a tenant`).toEqual([]);
    }
  });
});

describe('compose.yaml', () => {
  const compose = read(join(deployDir, 'compose.yaml'));
  const code = compose
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');

  it('refuses to start without a tenant', () => {
    expect(code).toMatch(/TEAMKB_TENANT_ID: \$\{TEAMKB_TENANT_ID:\?[^}]+\}/);
  });

  it('publishes on the loopback interface by default, and only there', () => {
    const published = code.split('\n').filter((line) => /^\s+- ['"]?\S*:\d+['"]?\s*$/.test(line));
    expect(published).toEqual(["      - '${BRAIN_API_PUBLISH:-127.0.0.1:3847}:3847'"]);
    expect(code).not.toMatch(/0\.0\.0\.0:\d/);
  });

  it('keeps state in a named volume and reads the env file', () => {
    expect(code).toMatch(/^\s+- brain-data:\/var\/lib\/brain$/m);
    expect(code).toMatch(/^volumes:\n {2}brain-data:/m);
    expect(code).toMatch(/env_file:\n\s+- brain-api\.env$/m);
  });
});

describe('compose.tls.yaml', () => {
  const overlay = read(join(deployDir, 'compose.tls.yaml'));
  const code = overlay
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  const proxyDefault = /ipv4_address: \$\{BRAIN_API_PROXY_IP:-([\d.]+)\}/.exec(code)?.[1];
  const subnetDefault = /subnet: \$\{BRAIN_API_SUBNET:-([\d.]+)\/(\d+)\}/.exec(code);

  it('removes the API port, so the proxy is the only way in', () => {
    expect(code).toMatch(/brain-api:\n\s+ports: !reset \[\]/);
  });

  it('trusts exactly the proxy address it assigns, inside its own subnet', () => {
    expect(proxyDefault).toBeDefined();
    expect(code).toContain(`TEAMKB_TRUST_PROXY: \${BRAIN_API_PROXY_IP:-${proxyDefault}}`);
    const toInt = (ip: string) => ip.split('.').reduce((n, part) => n * 256 + Number(part), 0);
    const bits = Number(subnetDefault?.[2]);
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    expect((toInt(proxyDefault!) & mask) >>> 0).toBe((toInt(subnetDefault![1]!) & mask) >>> 0);
  });

  it("keeps its default subnet out of Docker's own default pools", () => {
    // Docker hands out 172.17.0.0/16-172.31.0.0/16 and 192.168.0.0/16 by default.
    expect(subnetDefault?.[1]).not.toMatch(/^172\.(1[7-9]|2\d|3[01])\.|^192\.168\./);
  });

  it('pins the proxy image by digest and requires a domain and certificate mode', () => {
    expect(code).toMatch(/image: caddy:[\w.-]+@sha256:[0-9a-f]{64}$/m);
    expect(code).toMatch(/BRAIN_API_DOMAIN: \$\{BRAIN_API_DOMAIN:\?[^}]+\}/);
    expect(code).toMatch(/BRAIN_API_TLS: \$\{BRAIN_API_TLS:\?[^}]+\}/);
  });

  it('mounts the Caddyfile that proxies to the API service', () => {
    expect(code).toMatch(/- \.\/Caddyfile:\/etc\/caddy\/Caddyfile:ro$/m);
    const caddyfile = read(join(deployDir, 'Caddyfile'));
    expect(caddyfile).toMatch(/^\{\$BRAIN_API_DOMAIN\} \{$/m);
    expect(caddyfile).toMatch(/^\s+tls \{\$BRAIN_API_TLS\}$/m);
    expect(caddyfile).toMatch(/^\s+reverse_proxy brain-api:3847$/m);
  });
});

describe('Dockerfile', () => {
  const dockerfile = read(join(deployDir, 'Dockerfile'));
  const instructions = dockerfile.split('\n').filter((line) => !/^\s*#/.test(line));

  it('runs as a non-root user', () => {
    const users = instructions.filter((line) => /^USER\s/.test(line));
    expect(users.at(-1)).toBe('USER brain');
  });

  it('starts through the tenant check and probes the public health route', () => {
    expect(dockerfile).toContain('ENTRYPOINT ["/bin/sh", "/app/deploy/brain-api-start.sh"]');
    expect(instructions.join('\n')).toMatch(/HEALTHCHECK[\s\S]*\/api\/health/);
    expect(instructions.join('\n')).toMatch(/^VOLUME \["\/var\/lib\/brain"\]$/m);
  });

  it('pins the pnpm version the workspace declares', () => {
    const declared = (JSON.parse(read(join(repo, 'package.json'))) as { packageManager: string })
      .packageManager;
    const pinned = /^ENV PNPM_VERSION=(\S+)$/m.exec(dockerfile)?.[1];
    expect(`pnpm@${pinned}`).toBe(declared);
  });
});

describe('brain-api.service', () => {
  const unit = read(join(deployDir, 'brain-api.service'));

  it('reads an environment file and starts through the tenant check', () => {
    expect(unit).toMatch(/^EnvironmentFile=\/etc\/brain-api\/brain-api\.env$/m);
    expect(unit).toMatch(/^ExecStart=\/bin\/sh \/opt\/brain-api\/deploy\/brain-api-start\.sh /m);
    expect(unit).toMatch(/^RestartPreventExitStatus=78$/m);
  });
});

describe('brain-api-start.sh', () => {
  const script = join(deployDir, 'brain-api-start.sh');
  const start = (tenant: string | undefined, args: string[]) => {
    const env: Record<string, string> = { PATH: process.env['PATH'] ?? '/usr/bin:/bin' };
    if (tenant !== undefined) env['TEAMKB_TENANT_ID'] = tenant;
    return spawnSync('sh', [script, ...args], { encoding: 'utf8', env });
  };
  const exitWith7 = [process.execPath, '-e', 'process.exit(7)'];

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['blank', ' \t '],
  ])('refuses to start when the tenant is %s', (_label, tenant) => {
    const result = start(tenant, exitWith7);
    expect(result.status).toBe(78);
    expect(result.stderr).toContain('TEAMKB_TENANT_ID is not set');
  });

  it('hands over to the given command when a tenant is set', () => {
    expect(start('acme', exitWith7).status).toBe(7);
  });
});

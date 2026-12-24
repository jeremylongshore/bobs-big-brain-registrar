# Installing the brain API on your own server

This folder packages `apps/api` — the governed brain API (bearer-token auth, SQLite
store, governed capture and search) — so it can run on a server you control. It
offers two install paths:

| Path                                      | Files                                                              | Proof so far                                                                                                       |
| ----------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Container (Docker or Podman with Compose) | `Dockerfile`, `compose.yaml`, `brain-api.env.example`              | `smoke-image.sh` passes against a freshly built image on an empty volume (see "Checking it is up").                |
| HTTPS in front of the container           | `compose.tls.yaml`, `Caddyfile`                                    | Run by hand with an `internal` certificate: see the PR that added it. **The public-certificate path is untested.** |
| Bare Linux with systemd                   | `brain-api.service`, `brain-api-start.sh`, `brain-api.env.example` | `systemd-analyze verify` only. **Untested under a running systemd.**                                               |

Both paths start through `brain-api-start.sh`, which refuses to start without
`TEAMKB_TENANT_ID` (exit 78). The API itself has no built-in tenant either: it
stops at start without one. `GET /api/auth/whoami` reports the tenant a token
acts on (`tenant`), so clients need no tenant of their own.

Nothing here is certified as production-ready. Read "What this does not do yet"
before exposing it to anyone.

## Minimum configuration

1. Copy `brain-api.env.example` and set one line:

   ```
   TEAMKB_TENANT_ID=your-team
   ```

   Every other setting is optional and stays commented out. The template
   documents every variable the API reads, with its default; a test
   (`apps/api/src/__tests__/deploy-packaging.test.ts`) fails if the code starts
   reading a variable the template does not list.

2. Create a tokens file (next section). In production mode the server refuses to
   start with no token at all.

## Tokens: `brain-admin`

`brain-admin` writes the tokens file for you. It stores each secret only as a
salted scrypt hash, prints the plaintext once on stdout, and writes atomically
under a lock. It reads and writes the files the server uses: `tokens.json` and
`revoked-actors.json` in the data directory (`/var/lib/brain` in both layouts),
or `TEAMKB_TOKENS_FILE` / `TEAMKB_REVOKED_FILE` when set.

How to run it:

- container: `docker compose --env-file brain-api.env run --rm brain-api node dist/admin/main.js <command>`
- bare Linux: `sudo -u brain-api env TEAMKB_BASE_PATH=/var/lib/brain node /opt/brain-api/dist/admin/main.js <command>`

| Command                                                                                                      | What it does                                                                                             |
| ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `init --tenant <id> --actor <name>`                                                                          | First token: an admin, tenant owner, bound to the tenant. Refuses if any token exists.                   |
| `token mint --actor <name> [--role member\|admin] [--tenant <id>]... [--owner] [--agent] [--expires <when>]` | Another token. Defaults to a member on `TEAMKB_TENANT_ID`; `--all-tenants` drops the tenant restriction. |
| `token list [--json]`                                                                                        | Id, status (live, expired, revoked), role, actor, tenants and expiry. Never prints a hash.               |
| `token expire (--id <id> \| --actor <name>) [--at <when>]`                                                   | Sets an expiry, default now.                                                                             |
| `token revoke --actor <name> [--reason <text>] [--api <url>]`                                                | Revokes every token of an actor, permanently.                                                            |

`<when>` is an ISO-8601 instant or a duration from now (`30d`, `12h`).

**The server reads `tokens.json` once, at start.** After `init`, `mint` or
`expire`, restart it. For an immediate cut-off, use `revoke --api
http://127.0.0.1:3847` with an admin secret in `TEAMKB_ADMIN_TOKEN`: the running
server revokes the actor at once and records it in `revoked-actors.json`.
Without `--api`, `revoke` records the actor and the ban applies from the next
start. A revoked actor name cannot get a new token; mint under a new name.

A token record, for reference:

| Field       | Meaning                                                                                                                                                   |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `token`     | The salted scrypt hash. A plaintext value is also accepted and hashed at load, but then it sits in the file; `token list` marks such records `PLAINTEXT`. |
| `actor`     | The name recorded in the audit trail for everything this token does.                                                                                      |
| `role`      | `admin` may write and promote; `member` is read-only.                                                                                                     |
| `owner`     | Admin only: may read owner-audience memories.                                                                                                             |
| `tenants`   | The tenants the token may use. Absent means no tenant restriction.                                                                                        |
| `agent`     | An automated agent's token. It may recommend, not resolve, a human-review hold.                                                                           |
| `expiresAt` | ISO-8601 instant after which the token stops working.                                                                                                     |

## Container install

```bash
cd apps/api/deploy
cp brain-api.env.example brain-api.env      # set TEAMKB_TENANT_ID
# The build records the commit it was built from (the build context has no .git).
BBB_SOURCE_COMMIT=$(git rev-parse HEAD) docker compose --env-file brain-api.env build
# The first token, minted into the data volume before the first start: in
# production mode the server refuses to start with no token at all.
docker compose --env-file brain-api.env run --rm brain-api \
  node dist/admin/main.js init --tenant your-team --actor alice
docker compose --env-file brain-api.env up -d
```

`init` prints the new secret once; hand it to the person it is for.
`--env-file` is needed twice over: Compose reads `TEAMKB_TENANT_ID` from it for
its own refusal check, and `env_file:` passes the whole file to the container.
Without a tenant Compose stops before it creates anything.

The port is published on `127.0.0.1:3847` only. The container runs as uid
10001 with a read-only root filesystem, no capabilities and no new privileges.
All state is in the named volume `brain-api_brain-data`: back it up.

`compose.yaml` fixes the project name (`name: brain-api`), so a second stack on
the same host needs its own name on every command (`docker compose -p <name>
…`). Its volume is then `<name>_brain-data`, and the commands below that name
`brain-api_brain-data` need that name in its place. Give it its own
`BRAIN_API_IMAGE` and `BRAIN_API_PUBLISH` too, and, with the HTTPS overlay, its
own `BRAIN_API_SUBNET`, `BRAIN_API_PROXY_IP` and published ports.

A signed image is built by `.github/workflows/release.yml` on release tags
(`ghcr.io/jeremylongshore/bobs-big-brain-registrar-api:<tag>`, cosign keyless,
SLSA provenance). **No release has published it yet.** Once one has, set
`BRAIN_API_IMAGE` to it, skip the build, and verify the signature with the
`cosign verify` command in that workflow's comments.

## HTTPS for other machines (container)

`compose.tls.yaml` adds a Caddy reverse proxy in front of the API. Caddy
terminates HTTPS on ports 443 and 80 (80 redirects to HTTPS and answers
certificate challenges). The API's own port is no longer published, so Caddy is
the only way in.

Set two more values in `brain-api.env`:

| Variable           | Value                                                                                                                                                                                               |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BRAIN_API_DOMAIN` | The host name clients use, for example `brain.example.com`.                                                                                                                                         |
| `BRAIN_API_TLS`    | An e-mail address for a public certificate from Let's Encrypt (the name must resolve to this server and ports 80 and 443 must be reachable from the internet), or `internal` for a private network. |

Then start with both files (needs Docker Compose 2.24 or later):

```bash
docker compose -f compose.yaml -f compose.tls.yaml --env-file brain-api.env up -d
```

With `internal`, Caddy signs the certificate with its own authority, and clients
must trust that authority's root certificate:

```bash
docker compose -f compose.yaml -f compose.tls.yaml --env-file brain-api.env \
  cp tls:/data/caddy/pki/authorities/local/root.crt ./brain-root.crt
# then, for example: curl --cacert brain-root.crt https://brain.example.internal/api/health
```

Give each client two things. First, a way to resolve `BRAIN_API_DOMAIN` to this
server: a private name such as `brain.example.internal` needs an entry in your
DNS or the client's hosts file. Second, the root certificate: `curl --cacert`
as above, and for the plugin (a Node process) set
`NODE_EXTRA_CA_CERTS=/path/to/brain-root.crt` in the environment it starts
from. At start Caddy logs an error, `failed to install root certificate`: it
tries to add the root to its own container's trust store, which is read-only.
The certificate is still issued and served; the message is harmless.

The API believes the client address Caddy forwards (`TEAMKB_TRUST_PROXY` is set
to Caddy's fixed address on the private network the overlay creates), so each
client keeps its own rate limit. Caddy replaces any `X-Forwarded-For` a client
sends, so no client can choose its own address. If `10.231.247.0/28` is already
used on your network, set `BRAIN_API_SUBNET` and `BRAIN_API_PROXY_IP`
(see the comments in `compose.tls.yaml`). The Caddy volumes hold the
certificates and the internal authority's key: back them up with the brain's
volume.

The tailnet or VPN alternative still works: skip the overlay and publish on that
interface with `BRAIN_API_PUBLISH` (traffic is then protected by the VPN, not
by TLS).

On the bare-Linux path, run your own reverse proxy on the host in front of
`127.0.0.1:3847` and set `TEAMKB_TRUST_PROXY=127.0.0.1` in the env file.

## Bare-Linux install (systemd)

Untested under a running systemd; treat this as a starting point.

```bash
# 1. Production tree (needs Node 22 and pnpm 9.15.4 on the build machine).
pnpm install --frozen-lockfile
pnpm --filter @qmd-team-intent-kb/api... build
pnpm --filter @qmd-team-intent-kb/api --prod deploy /opt/brain-api
# The deployed tree carries the api package's manifest, not the root one, so
# stamp the release version /api/health reports (as the image build does).
node -p "require('./package.json').version" > /opt/brain-api/BUILD_VERSION

# 2. Service user and configuration.
sudo useradd --system --home-dir /var/lib/brain --shell /usr/sbin/nologin brain-api
sudo install -d -m 0750 -o root -g brain-api /etc/brain-api
sudo install -m 0640 -o root -g brain-api brain-api.env.example /etc/brain-api/brain-api.env
sudoedit /etc/brain-api/brain-api.env          # set TEAMKB_TENANT_ID

# 3. Data directory and the first token, before the first start: in production
#    mode the server refuses to start with no token at all.
sudo install -d -m 0700 -o brain-api -g brain-api /var/lib/brain
sudo -u brain-api env TEAMKB_BASE_PATH=/var/lib/brain \
  node /opt/brain-api/dist/admin/main.js init --tenant your-team --actor alice

# 4. Unit.
sudo cp brain-api.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now brain-api
```

The Node that runs the service must be the same major version that built the
tree: the SQLite addon is compiled for one Node ABI. The unit listens on
`127.0.0.1:3847` unless `TEAMKB_API_HOST` says otherwise, and refuses a
non-loopback address when no token is configured.

## Checking it is up

```bash
curl -s http://127.0.0.1:3847/api/health
# {"status":"healthy","uptime":…,"dbConnected":true,"version":"…"}
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:3847/api/search \
  -H 'content-type: application/json' -d '{"query":"x"}'
# 401
curl -s -H "Authorization: Bearer $SECRET" http://127.0.0.1:3847/api/auth/whoami
# {"actor":"alice","role":"admin",…,"tenants":["your-team"]}
```

`GET /api/health` needs no token. It answers 200 when the database opens and 503
otherwise; the image's `HEALTHCHECK` uses it. The `version` it reports is the
release version: in the image, the `BUILD_VERSION` file the build writes from
the root `package.json`; on the bare-Linux install, the `BUILD_VERSION` file
step 1 writes; from a source checkout, that `package.json` itself. It reads
`unknown` when none is found, for example on a bare-Linux tree deployed without
that step.

`smoke-image.sh <image>` runs all of these, plus a refused start without a
tenant, a wrong-token 401, an authenticated search, a non-root check and
Docker's health status, against a new empty volume on a random loopback port,
and removes what it created. The release workflow runs it before pushing.

## Governing teammates' captures

The API records each teammate's `brain_capture` as a candidate. **It never
governs them itself**: until a governance pass runs, captures wait and search
does not show them. Two steps, both on the server host:

**1. A governance pass on a timer.** The plugin's `govern` command runs
dedupe, policy, secret checks and promotion over every waiting candidate, with
receipts. Admin captures are promoted; member captures move to the review queue.
It needs Node 22 and the plugin at version 1.3.1 or later: a git checkout at
tag `v1.3.1`, as below, or the npm package `governed-second-brain@1.3.1`. The
1.3.0 npm package leaves out the file this command loads
(`plugin-runtime/govern.cjs`), so it cannot run it.

```bash
# once: a plugin checkout the server's user owns (its native modules are
# installed into it on the first run)
sudo git clone --branch v1.3.1 https://github.com/jeremylongshore/bobs-big-brain-plugin /opt/bobs-big-brain-plugin
# to move to a newer release later: sudo git -C /opt/bobs-big-brain-plugin fetch --tags,
# sudo git -C /opt/bobs-big-brain-plugin checkout <tag>, then repeat the chown below

# container install: the data is in the compose volume (<project>_brain-data;
# brain-api_brain-data unless you set -p)
sudo chown -R 10001:10001 /opt/bobs-big-brain-plugin
docker run --rm --user 10001:10001 -e HOME=/tmp \
  -e TEAMKB_BASE_PATH=/var/lib/brain -e TEAMKB_TENANT_ID=your-team \
  -v brain-api_brain-data:/var/lib/brain -v /opt/bobs-big-brain-plugin:/opt/plugin \
  node:22-bookworm node /opt/plugin/plugin-runtime/bootstrap.cjs govern

# bare-Linux install
sudo chown -R brain-api /opt/bobs-big-brain-plugin
sudo -u brain-api env TEAMKB_BASE_PATH=/var/lib/brain TEAMKB_TENANT_ID=your-team \
  node /opt/bobs-big-brain-plugin/plugin-runtime/bootstrap.cjs govern
```

It prints the pass as JSON and exits 0 on success, 1 on failure, 2 when
`TEAMKB_TENANT_ID` is missing or team mode is configured. Run it from cron or a
systemd timer, for example every 15 minutes. A pass with nothing waiting writes
nothing. What it promotes becomes searchable at the API's next stale-index check
(within a minute with the shipped defaults; see "Keeping the index current").

**2. A person reviews member captures.** The recommended policy flags a member's
capture (`rec-source-trust`), so no API or agent approval can promote it. A
person with access to the server decides:

```bash
# container: prefix with  docker compose --env-file brain-api.env run --rm brain-api node dist/admin/main.js
brain-admin candidates list
brain-admin candidates approve --id <id> --actor <your name> --reason "<why>"
brain-admin candidates reject  --id <id> --actor <your name> --reason "<why>"
```

An approval here runs the full policy again. It clears a flag, and the receipt
names the flags you approved over. It never clears a rejection, a human-review
hold or the secret gate. No restart is needed.

## What search needs

At start the API selects qmd once, in this order: `TEAMKB_QMD_BIN` if set; else
a declared owned runtime (`TEAMKB_QMD_RUNTIME`, a root plus its manifest
SHA-256), verified file by file against its manifest; else a `qmd` binary on
`PATH`, then `$HOME/.bun/bin/qmd`. A binary found by path is only
version-checked.

- **The container image carries qmd** as an owned runtime at
  `/opt/bbb-qmd-runtime`, built from the lockfile-pinned version with the
  keyword-only profile (no local-model binaries). The start wrapper selects it;
  set `TEAMKB_QMD_RUNTIME` yourself only to choose a different one, and leave
  `TEAMKB_QMD_BIN` unset, because it takes precedence. The start log says
  `qmd wired — cited search enabled`.
- **qmd found:** search goes through qmd over the exported Markdown in
  `TEAMKB_EXPORT_DIR`, results carry `qmd://` citations, and the tenant's index
  lives under `<base>/qmd-index/<tenant>`.
- **qmd not found** (a bare-Linux install without qmd): search is a plain text
  match over the database, with no citations, for the life of the process. The
  log says `qmd unavailable — falling back to SQLite text-match (no citations)`.
  **The plugin's team mode shows only cited results**, so teammates searching
  through the plugin see nothing from a server in this mode.
- **Keeping the index current.** A promotion through the API re-indexes right
  away. Promotions made elsewhere (`brain-admin`, a scheduled govern pass) are
  picked up by the API's stale-index check:
  `TEAMKB_INDEX_REFRESH_INTERVAL_SECONDS` (the image and `brain-api.service` set
  60; unset or `0` turns it off; 10 to 86400 otherwise). It re-indexes only when the tenant's index is
  behind, and also builds the first index of a new or restored server. Leave it
  off on a host that already re-indexes on its own schedule, so two jobs never
  write one index.
- **Dense (embedding) search** only applies when qmd is found. It calls an
  embedding service at `http://127.0.0.1:8098`, an address fixed in the code.
  With nothing there, each search still answers from the lexical indexes.
  `TEAMKB_DENSE_ENABLED=false` turns it off.

## Checking that search still finds what it holds

A retrieval check you can run on a timer, built from your own brain: no labeled
queries, floor or corpus of ours is involved. `freeze` snapshots your export
tree and picks up to 50 memories (deterministically, by hash); each memory's
title becomes a query whose right answer is that memory's own `qmd://`
citation. `run` builds a **throwaway** index from the snapshot (your live index
is never read or written), runs the queries through the same search path the
API uses, and compares Recall@10 with your floor.

It catches a broken or partial index, a qmd upgrade that stops matching, and a
lost result. It does not measure how well search answers the questions people
really ask; it measures only the lexical arms (dense search needs the embedding
service and a full embedding, and is left out).

```bash
# container (WORKDIR /app; the entrypoint selects the image's qmd)
E="docker compose --env-file brain-api.env run --rm brain-api node node_modules/@qmd-team-intent-kb/qmd-adapter/dist/eval/install-eval.js"
$E freeze      # once, after the brain holds memories
$E run         # first run: exit 3, writes <base>/eval/floor.proposed.json

# bare-Linux install (the qmd the service uses must be on this PATH or in
# TEAMKB_QMD_BIN)
cd /opt/brain-api && sudo -u brain-api env HOME=/var/lib/brain TEAMKB_BASE_PATH=/var/lib/brain \
  node node_modules/@qmd-team-intent-kb/qmd-adapter/dist/eval/install-eval.js run
```

Review `floor.proposed.json`, then rename it to `floor.json` in the same
directory (`<base>/eval/`, or `TEAMKB_EVAL_DIR`). From then on `run` exits 0
when the floor holds and 1 when a score falls below it. Exit 2 means it could
not run (qmd unavailable, an empty index, or the snapshot or queries no longer
match `lock.json`). With `TEAMKB_ALERT_CMD` set, exits 1 and 2 call it as
`high brain-eval <text>`; without it the result is only printed. Schedule `run`
from cron or a systemd timer, for example daily.

`freeze` refuses to replace an existing snapshot unless given `--force`, because
the floor belongs to the snapshot it was measured on; with `--force` the old
floor is kept aside as `floor.superseded-<time>.json` and the next `run`
proposes a new one. `--max-items N` changes the sample size.

## What this does not do yet

- **TLS only through a proxy.** The API itself speaks plain HTTP. Use
  `compose.tls.yaml`, your own reverse proxy, or a VPN; never publish port 3847
  to an untrusted network.
- **No sign-in other than bearer tokens.** Reaching it from public web apps
  (OAuth) is a separate decision and is not offered here.
- **Token changes need a restart** except `revoke --api`; the server reads
  `tokens.json` only at start.
- **Keyword search only from the image's qmd.** Its qmd has no local models, so
  qmd's own meaning-based modes (`vsearch`, `query`) are unavailable; the API's
  dense arm needs the separate embedder service (see "What search needs").
- **One tenant per server process.** Several businesses need several installs.
- **The systemd path is untested** beyond `systemd-analyze verify`.
- **No compile, backup or monitoring** is set up by this folder. Those are
  separate parts of the install kit and are not finished. Governance is a step
  you schedule yourself (see "Governing teammates' captures").

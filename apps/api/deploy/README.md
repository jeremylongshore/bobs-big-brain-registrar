# Installing the brain API on your own server

This folder packages `apps/api` — the governed brain API (bearer-token auth, SQLite
store, governed capture and search) — so it can run on a server you control. It
offers two install paths:

| Path                                      | Files                                                              | Proof so far                                                                                        |
| ----------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| Container (Docker or Podman with Compose) | `Dockerfile`, `compose.yaml`, `brain-api.env.example`              | `smoke-image.sh` passes against a freshly built image on an empty volume (see "Checking it is up"). |
| Bare Linux with systemd                   | `brain-api.service`, `brain-api-start.sh`, `brain-api.env.example` | `systemd-analyze verify` only. **Untested under a running systemd.**                                |

Both paths start through `brain-api-start.sh`, which refuses to start without
`TEAMKB_TENANT_ID` (exit 78). The API code itself still has a built-in fallback
tenant; this packaging never relies on it.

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

## The first token (as things work today)

There is no admin command for tokens yet; you write the file by hand. The file
is a JSON array of records:

```json
[
  {
    "token": "scrypt$<salt-hex>$<hash-hex>",
    "actor": "alice",
    "role": "admin",
    "owner": true,
    "tenants": ["your-team"]
  }
]
```

| Field       | Meaning                                                                                                                                                                             |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `token`     | The bearer secret, stored as a salted scrypt hash. A plaintext value is also accepted and hashed when the server loads it, but then the plaintext sits in the file. Store the hash. |
| `actor`     | The name recorded in the audit trail for everything this token does.                                                                                                                |
| `role`      | `admin` may write and promote; `member` is read-only.                                                                                                                               |
| `owner`     | Optional, admin only: may read owner-audience memories.                                                                                                                             |
| `tenants`   | The tenants this token may use. Put your `TEAMKB_TENANT_ID` here. Absent or empty means no tenant restriction.                                                                      |
| `agent`     | Optional: marks a token an automated agent runs under. It may recommend, not resolve, a human-review hold.                                                                          |
| `expiresAt` | Optional ISO-8601 instant after which the token stops working.                                                                                                                      |

To make a secret and its hash with the code the server itself uses (the
container path; the plaintext never touches the host disk):

```bash
IMAGE=brain-api:local
SECRET="$(docker run --rm --entrypoint node "$IMAGE" \
  -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))")"
HASH="$(printf '%s' "$SECRET" | docker run --rm -i --entrypoint node "$IMAGE" \
  --input-type=module -e '
import { hashToken } from "/app/dist/auth/token-registry.js";
let s = ""; for await (const c of process.stdin) s += c;
process.stdout.write(hashToken(s.trim()));')"
echo "give this to the person, once: $SECRET"
```

On a bare-Linux install run the same `node` snippets from `/opt/brain-api`
(`import { hashToken } from "/opt/brain-api/dist/auth/token-registry.js"`).

Put the record in `tokens.json` inside the data directory (`/var/lib/brain` in
both layouts), mode 0600, owned by the service user. The file is read once at
start: restart after editing it. `POST /api/auth/revoke-actor` revokes every
token of one actor immediately and records it in `revoked-actors.json`.

## Container install

```bash
cd apps/api/deploy
cp brain-api.env.example brain-api.env      # set TEAMKB_TENANT_ID
docker compose --env-file brain-api.env build
docker compose --env-file brain-api.env up -d
```

`--env-file` is needed twice over: Compose reads `TEAMKB_TENANT_ID` from it for
its own refusal check, and `env_file:` passes the whole file to the container.
Without a tenant Compose stops before it creates anything.

Put `tokens.json` into the volume (it is named `brain-api_brain-data`):

```bash
docker compose --env-file brain-api.env run --rm --entrypoint sh brain-api \
  -c 'umask 077 && cat > /var/lib/brain/tokens.json' < tokens.json
docker compose --env-file brain-api.env restart
```

The port is published on `127.0.0.1:3847` only. The container runs as uid
10001 with a read-only root filesystem, no capabilities and no new privileges.
All state is in the named volume: back it up.

A signed image is built by `.github/workflows/release.yml` on release tags
(`ghcr.io/jeremylongshore/bobs-big-brain-registrar-api:<tag>`, cosign keyless,
SLSA provenance). **No release has published it yet.** Once one has, set
`BRAIN_API_IMAGE` to it, skip the build, and verify the signature with the
`cosign verify` command in that workflow's comments.

## Bare-Linux install (systemd)

Untested under a running systemd; treat this as a starting point.

```bash
# 1. Production tree (needs Node 22 and pnpm 9.15.4 on the build machine).
pnpm install --frozen-lockfile
pnpm --filter @qmd-team-intent-kb/api... build
pnpm --filter @qmd-team-intent-kb/api --prod deploy /opt/brain-api

# 2. Service user, configuration, unit.
sudo useradd --system --home-dir /var/lib/brain --shell /usr/sbin/nologin brain-api
sudo install -d -m 0750 -o root -g brain-api /etc/brain-api
sudo install -m 0640 -o root -g brain-api brain-api.env.example /etc/brain-api/brain-api.env
sudoedit /etc/brain-api/brain-api.env          # set TEAMKB_TENANT_ID
sudo cp brain-api.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now brain-api           # creates /var/lib/brain (0700)

# 3. Tokens, then restart.
sudo install -m 0600 -o brain-api -g brain-api tokens.json /var/lib/brain/tokens.json
sudo systemctl restart brain-api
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
otherwise; the image's `HEALTHCHECK` uses it. The `version` it reports is a
fixed string in the code, not the release version.

`smoke-image.sh <image>` runs all of these, plus a refused start without a
tenant, a wrong-token 401, an authenticated search, a non-root check and
Docker's health status, against a new empty volume on a random loopback port,
and removes what it created. The release workflow runs it before pushing.

## What search needs

At start the API looks once for the `qmd` binary (`TEAMKB_QMD_BIN`, then `qmd`
on `PATH`, then `$HOME/.bun/bin/qmd`).

- **qmd found:** search goes through qmd over the exported Markdown in
  `TEAMKB_EXPORT_DIR`, results carry `qmd://` citations, and the tenant's index
  lives under `<base>/qmd-index/<tenant>`.
- **qmd not found:** search is a plain text match over the database, with no
  citations, for the life of the process. The log says
  `qmd unavailable — falling back to SQLite text-match (no citations)`.
  **The container image does not include qmd**, so the container is in this
  mode.
- **Dense (embedding) search** only applies when qmd is found. It calls an
  embedding service at `http://127.0.0.1:8098`, an address fixed in the code.
  With nothing there, each search still answers from the lexical indexes.
  `TEAMKB_DENSE_ENABLED=false` turns it off.

## What this does not do yet

- **No TLS.** The API speaks plain HTTP and bearer tokens travel in the clear.
  Keep the loopback binding and put a TLS-terminating reverse proxy in front, or
  bind to one private interface you trust (a VPN address).
- **No token admin command.** Tokens are written by hand as above.
- **No qmd in the image**, so no citations from the container (see above).
- **Four settings are parsed but do nothing:** `TEAMKB_LOG_LEVEL`,
  `TEAMKB_RATE_LIMIT_MAX`, `TEAMKB_RATE_LIMIT_WINDOW_MS`, `TEAMKB_MAX_BODY_SIZE`.
  The values in force are fixed in the code (listed in the env template).
- **One tenant per server process.** Several businesses need several installs.
- **The systemd path is untested** beyond `systemd-analyze verify`.
- **No compile, backup or monitoring** is set up by this folder. Those are
  separate parts of the install kit and are not finished.

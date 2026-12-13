# Multi-stage Dockerfile for apps/api — the governed brain API.
#
# Build context: repo root
#   docker build -f apps/api/deploy/Dockerfile -t brain-api:local .
#
# The context is filtered by Dockerfile.dockerignore next to this file (an
# allowlist), so the host's node_modules, dist and .git never enter the build.
#
# Stage 1 (builder) installs the workspace, compiles the API and everything it
# depends on, then asks pnpm for a self-contained production tree.
# Stage 2 (runtime) holds only that tree. It runs as a non-root user and keeps
# all state under /var/lib/brain, which is declared as a volume.
#
# Base image: Debian (glibc) on Node 22. The workspace requires Node >= 22, and
# the sqlite-vec extension the search code loads is published for glibc Linux.
#
# The image ships qmd as an OWNED runtime: staged in the builder from the
# lockfile-pinned @tobilu/qmd by scripts/stage-qmd-runtime.mjs, hash-inventoried
# in its runtime-manifest.json, and verified again by the API every time it is
# selected. It uses the keyword-only profile: node-llama-cpp's local-model
# binaries (~700 MB of CPU/CUDA/Vulkan builds) are left out, because the API only
# runs qmd's keyword commands. Meaning-based search comes from the API's own
# dense arm, which needs the separate embedder service.
#
# Build argument (required): BBB_SOURCE_COMMIT, the full commit SHA being built
# (git rev-parse HEAD). The build context has no .git, so the runtime manifest
# records this commit as declared by the build, not observed.

# ---- Stage 1: builder -------------------------------------------------------
FROM node:22-bookworm-slim AS builder

# pnpm is pinned to match the packageManager field in the root package.json.
ENV PNPM_VERSION=9.15.4
# No git hooks inside an image build; no interactive prompts.
ENV HUSKY=0
ENV CI=true

RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate

# Fallback toolchain for better-sqlite3: it normally downloads a prebuilt
# binary, and compiles with node-gyp only when no prebuild matches. Builder
# stage only; nothing here reaches the runtime image.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /build

COPY . .

# Full workspace install (frozen; fails if the lockfile is stale), WITH optional
# dependencies: the qmd stager verifies the installed qmd closure against the
# lockfile, and that includes host-matching optional packages such as the
# sqlite-vec platform build. The local-LLM binaries this pulls in stay in this
# stage; the keyword-only profile leaves them out of the staged runtime.
RUN --mount=type=cache,id=brain-api-pnpm-store,target=/pnpm-store \
    pnpm install --frozen-lockfile --store-dir /pnpm-store

# Build the API and every workspace package it depends on, in dependency order.
RUN pnpm --filter @qmd-team-intent-kb/api... build

# Self-contained production tree: the API package, its workspace dependencies
# and their external production dependencies. `deploy` takes exactly one
# project, so the filter has no `...` suffix.
RUN --mount=type=cache,id=brain-api-pnpm-store,target=/pnpm-store \
    pnpm --filter @qmd-team-intent-kb/api --prod deploy --store-dir /pnpm-store /out \
    && test -f /out/dist/main.js \
    && test -f /out/deploy/brain-api-start.sh \
    && node -p "require('./package.json').version" > /out/BUILD_VERSION \
    && test -s /out/BUILD_VERSION

# Stage the owned qmd runtime. The stager refuses (non-zero) if the installed
# closure differs from the lockfile, if any staged byte differs from the source
# install, or if the launcher's pinned hash changed. Its manifest SHA-256 is
# written next to the API code; the start wrapper turns it into
# TEAMKB_QMD_RUNTIME, so the API verifies exactly this runtime.
ARG BBB_SOURCE_COMMIT=
RUN case "$BBB_SOURCE_COMMIT" in \
      [0-9a-f][0-9a-f][0-9a-f][0-9a-f]*) ;; \
      *) echo "Set the build argument BBB_SOURCE_COMMIT to the full commit SHA being built," \
              "for example: --build-arg BBB_SOURCE_COMMIT=\$(git rev-parse HEAD)" >&2; exit 1 ;; \
    esac \
    && mkdir -p /tmp/qmd-stage \
    && TMPDIR=/tmp/qmd-stage node scripts/stage-qmd-runtime.mjs \
         --profile keyword-only --shared --source-commit "$BBB_SOURCE_COMMIT" \
         > /tmp/qmd-stage.json \
    && node -e "\
const r = JSON.parse(require('fs').readFileSync('/tmp/qmd-stage.json', 'utf8'));\
require('fs').renameSync(r.target, '/opt/bbb-qmd-runtime');\
require('fs').writeFileSync('/out/deploy/qmd-runtime.json',\
  JSON.stringify({ root: '/opt/bbb-qmd-runtime', manifestSha256: r.manifestSha256 }) + '\\n');" \
    && test -f /opt/bbb-qmd-runtime/runtime-manifest.json


# ---- Stage 2: runtime -------------------------------------------------------
FROM node:22-bookworm-slim AS runtime

# Fixed ids so a bind-mounted data directory can be chown'd predictably.
RUN groupadd --system --gid 10001 brain \
    && useradd --system --uid 10001 --gid brain --home-dir /var/lib/brain \
       --shell /usr/sbin/nologin brain \
    && mkdir -p /var/lib/brain \
    && chown brain:brain /var/lib/brain \
    && chmod 0700 /var/lib/brain

WORKDIR /app

# Application code is owned by root and read-only to the runtime user. The tree
# includes deploy/brain-api-start.sh, the start wrapper used as the entrypoint.
COPY --from=builder /out/ ./
# The owned qmd runtime, root-owned and read-only to the runtime user. Its path
# must stay exactly /opt/bbb-qmd-runtime: deploy/qmd-runtime.json names it and
# the API refuses a redirected root.
COPY --from=builder /opt/bbb-qmd-runtime /opt/bbb-qmd-runtime

# Fail the build, not the first request, if a native module did not survive
# packaging: better-sqlite3 backs the database and sqlite-vec the dense index.
# The packages are resolved from the workspace packages that depend on them.
RUN node --input-type=module -e "\
import { createRequire } from 'node:module';\
const store = createRequire(createRequire('/app/').resolve('@qmd-team-intent-kb/store'));\
const adapter = createRequire(createRequire('/app/').resolve('@qmd-team-intent-kb/qmd-adapter'));\
const Database = store('better-sqlite3');\
const db = new Database(':memory:');\
adapter('sqlite-vec').load(db);\
console.log('native modules ok: sqlite', db.prepare('select sqlite_version() v').get().v, 'vec', db.prepare('select vec_version() v').get().v);"

# Same for qmd: verify the staged runtime against its manifest under THIS
# image's Node, and confirm its launcher answers.
RUN node --input-type=module -e "\
const { verifyRuntime } = await import('/opt/bbb-qmd-runtime/lib/runtime-inventory.mjs');\
const { manifest } = verifyRuntime('/opt/bbb-qmd-runtime');\
console.log('owned qmd runtime ok: profile', manifest.profile, 'commit', manifest.sourceSnapshot.baseCommit, manifest.sourceSnapshot.observation);" \
    && node /opt/bbb-qmd-runtime/bin/owned-qmd.mjs --version

# Container defaults. Every value can be overridden at run time EXCEPT that
# TEAMKB_TENANT_ID has no default on purpose: the start wrapper refuses to run
# without one (exit 78).
ENV NODE_ENV=production
# Inside a container the server must listen on all interfaces of the
# container's own network namespace; what is reachable from outside is decided
# by how the port is published (compose.yaml publishes on 127.0.0.1 only).
ENV TEAMKB_API_HOST=0.0.0.0
ENV TEAMKB_API_PORT=3847
# All state lives under the volume: database, tokens file, origin secret,
# revocation list, export tree and derived indexes.
ENV HOME=/var/lib/brain
ENV TEAMKB_BASE_PATH=/var/lib/brain
ENV TEAMKB_BRAINIGNORE=/var/lib/brain/brainignore
# Nothing else re-indexes inside this container, so promotions made outside the
# API (brain-admin, a govern timer) are picked up by the API's own stale-index
# check. Set 0 to turn it off.
ENV TEAMKB_INDEX_REFRESH_INTERVAL_SECONDS=60

VOLUME ["/var/lib/brain"]
EXPOSE 3847

USER brain

# GET /api/health needs no token. It answers 200 when the database opens and
# 503 otherwise.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.TEAMKB_API_PORT || '3847') + '/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

ENTRYPOINT ["/bin/sh", "/app/deploy/brain-api-start.sh"]
CMD ["node", "dist/main.js"]

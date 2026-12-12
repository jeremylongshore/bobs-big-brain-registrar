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
# This image does NOT contain the qmd binary. See README.md in this directory
# for what search does without it.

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

# Full workspace install (frozen; fails if the lockfile is stale). Optional
# dependencies are skipped here: they are large local-LLM binaries the API never
# loads, and the build needs none of them. The production tree below is
# installed separately WITH its optional dependencies.
RUN --mount=type=cache,id=brain-api-pnpm-store,target=/pnpm-store \
    pnpm install --frozen-lockfile --no-optional --store-dir /pnpm-store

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

VOLUME ["/var/lib/brain"]
EXPOSE 3847

USER brain

# GET /api/health needs no token. It answers 200 when the database opens and
# 503 otherwise.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.TEAMKB_API_PORT || '3847') + '/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

ENTRYPOINT ["/bin/sh", "/app/deploy/brain-api-start.sh"]
CMD ["node", "dist/main.js"]

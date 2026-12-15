# Moderator app (apps/moderator) — SvelteKit + adapter-node, built from the pnpm monorepo.
#
# IMPORTANT: build with the REPO ROOT as the context, pointing at this file:
#   docker build -f apps/moderator/Dockerfile -t civitai-moderator .
#
# Runtime needs REAL env vars (see apps/moderator/.env.example / the deploy checklist) — the .env file
# and Vite's loadEnv are dev-only; the prod node server reads process.env.

##### deps — install only the spoke + its workspace deps (lean, frozen) #########
FROM node:22.24.0-alpine3.24@sha256:c61d3350ca158f233d0089b94230c2225bbad04cf25d7c7b9f7dd1a113ff8a75 AS deps
RUN apk add --no-cache libc6-compat && corepack enable && corepack prepare pnpm@10.28.1 --activate
WORKDIR /app

# Workspace manifests + the packages the spoke depends on, so the filtered frozen install resolves.
# patches/ is required because the root package.json declares pnpm.patchedDependencies — pnpm hashes
# the patch file during install (even with --ignore-scripts), so it must be in the build context.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY patches ./patches
COPY packages ./packages
COPY apps/moderator/package.json ./apps/moderator/package.json

# --ignore-scripts skips the root's `db:generate` (Prisma) — the spoke reads the DB through Kysely
# (@civitai/db/kysely + the hand-written @civitai/db-schema types) and never imports the Prisma
# client, so it doesn't need generation.
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter @civitai/moderator-app... --ignore-scripts

##### build — vite build → apps/moderator/build (adapter-node output) ###########
FROM deps AS build
WORKDIR /app
# Build-only placeholders: db.ts (src/lib/server/db.ts) calls createKyselyClients with
# required('DATABASE_URL') AND required('DATABASE_REPLICA_URL') at module load, so SvelteKit's
# `analyse` postbuild step — which imports the server modules — throws "DATABASE_URL is not
# configured" if either is unset. The pools never connect during build; these dummies only satisfy
# the required() guard. They live ONLY in this stage and are NOT carried into `runtime` (separate
# FROM), so the real values come from the k8s secret at run time.
#
# Redis, ClickHouse and the orchestrator client are all lazily constructed (getRedis/getClickhouse/
# getOrchestratorClient), so they need no build-time placeholder.
ENV DATABASE_URL=postgres://build:build@localhost:5432/build
ENV DATABASE_REPLICA_URL=postgres://build:build@localhost:5432/build
COPY packages ./packages
COPY apps/moderator ./apps/moderator
RUN pnpm --filter @civitai/moderator-app build

##### prod-deps — pruned, flattened production node_modules for the runtime #####
# `pnpm deploy` produces a self-contained dir (no workspace symlinks). If your pnpm needs it,
# add `inject-workspace-packages=true` to .npmrc or pass `--legacy`.
FROM deps AS prod-deps
WORKDIR /app
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm --filter @civitai/moderator-app deploy --prod --legacy --ignore-scripts /app/deploy

##### runtime ###################################################################
FROM node:22.24.0-alpine3.24@sha256:c61d3350ca158f233d0089b94230c2225bbad04cf25d7c7b9f7dd1a113ff8a75 AS runtime
ENV NODE_ENV=production
WORKDIR /app
RUN addgroup -S nodejs -g 1001 && adduser -S sveltekit -u 1001

COPY --from=prod-deps --chown=sveltekit:nodejs /app/deploy/node_modules ./node_modules
COPY --from=build --chown=sveltekit:nodejs /app/apps/moderator/build ./build
COPY --from=build --chown=sveltekit:nodejs /app/apps/moderator/package.json ./package.json

USER sveltekit
EXPOSE 3000
ENV PORT=3000
# adapter-node's default body limit refuses a full abuse report POSTed to /api/mod/abuse-report.
# abuse-report-body-limit.pglite.test.ts checks this value against the largest report the schema allows.
ENV BODY_SIZE_LIMIT=16M
# adapter-node uses ORIGIN (+ PROTOCOL_HEADER/HOST_HEADER if behind a proxy) for correct url.origin.
CMD ["node", "build"]

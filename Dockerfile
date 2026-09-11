# syntax=docker/dockerfile:1

FROM oven/bun:1 AS base
WORKDIR /app

FROM base AS deps
COPY package.json bun.lock ./
COPY prisma ./prisma
RUN bun install --frozen-lockfile

# ── dev : source montée en volume, hot-reload ────────────────────────────
FROM deps AS dev
ENV NODE_ENV=development
COPY . .
RUN bunx prisma generate
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh
EXPOSE 9000 3467 9001
ENTRYPOINT ["entrypoint.sh"]
CMD ["bun", "run", "--hot", "src/index.ts"]

# ── build : compile le serveur pour la prod ──────────────────────────────
FROM deps AS build
COPY . .
RUN bunx prisma generate
RUN bun run build

# ── prod : image minimale, artefact compilé uniquement ───────────────────
FROM oven/bun:1-slim AS prod
WORKDIR /app
ENV NODE_ENV=production

# oven/bun:1-slim est basée sur Debian et n'embarque pas `git` — requis par
# le module Repos (src/services/git/gitRemoteClient.ts) pour la plomberie
# git read-only (ls-remote, fetch --filter=tree:0, merge-base, rev-list, log).
RUN apt-get update && apt-get install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/package.json ./package.json
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh
EXPOSE 9000 3467 9001
ENTRYPOINT ["entrypoint.sh"]
CMD ["bun", "dist/index.js"]

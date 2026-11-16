# syntax=docker/dockerfile:1

FROM oven/bun:1 AS base
WORKDIR /app

FROM base AS deps
COPY package.json bun.lock ./
COPY prisma ./prisma
RUN bun install --frozen-lockfile

# node_modules dédié à l'image de production : --production exclut les
# devDependencies, notamment @swc/cli dont la chaîne transitive porte des
# avis critiques (piscina — RCE par pollution de prototype). L'étape `build`
# ci-dessous continue d'utiliser `deps` (devDependencies comprises, requises
# pour compiler), mais `prod` copie le node_modules de CETTE étape, pas de
# `build` (audit QI12).
FROM base AS prod-deps
COPY package.json bun.lock ./
COPY prisma ./prisma
RUN bun install --frozen-lockfile --production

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
# bun build fige process.env.NODE_ENV dans le bundle : sans ça il vaut
# "development" et toutes les branches prod sautent (erreurs détaillées
# exposées, garde SSRF et contrôle des variables requises désactivés).
ENV NODE_ENV=production
COPY . .
RUN bunx prisma generate
RUN bun run build

# ── prod : image minimale, artefact compilé uniquement ───────────────────
FROM oven/bun:1-slim AS prod
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/dist ./dist
COPY --from=prod-deps /app/node_modules ./node_modules
# `prisma generate` (étape build) écrit le client généré dans
# node_modules/.prisma — prod-deps ne l'a jamais exécuté, donc ces deux
# chemins sont superposés par-dessus l'install de production.
COPY --from=build /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=build /app/node_modules/@prisma/client ./node_modules/@prisma/client
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/package.json ./package.json
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh
EXPOSE 9000 3467 9001
ENTRYPOINT ["entrypoint.sh"]
# Identité du build, lue par GET /api/system/info. Déclarés en dernier pour ne
# pas invalider le cache des couches précédentes à chaque commit.
ARG APP_VERSION=""
ARG GIT_SHA=""
ARG BUILD_DATE=""
ENV APP_VERSION=$APP_VERSION GIT_SHA=$GIT_SHA BUILD_DATE=$BUILD_DATE
CMD ["bun", "dist/index.js"]

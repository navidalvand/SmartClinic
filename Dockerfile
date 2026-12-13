FROM node:24.24.0-bookworm-slim AS base
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates openssl && rm -rf /var/lib/apt/lists/* \
    && corepack enable && corepack prepare pnpm@11.25.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/contracts/package.json packages/contracts/package.json

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY . .
ARG API_ORIGIN=http://api:4100
ENV API_ORIGIN=${API_ORIGIN} NEXT_TELEMETRY_DISABLED=1
RUN pnpm build

FROM base AS migration
RUN pnpm install --frozen-lockfile
COPY packages/database/prisma packages/database/prisma
COPY scripts/migrate.mjs scripts/migrate.mjs
USER node
CMD ["pnpm", "db:migrate"]

FROM base AS runtime
RUN pnpm install --frozen-lockfile --prod
COPY --from=build --chown=node:node /app/apps/api/dist /app/apps/api/dist
COPY --from=build --chown=node:node /app/apps/web/.next /app/apps/web/.next
COPY --from=build /app/apps/web/next.config.ts /app/apps/web/next.config.ts
COPY --from=build /app/packages/contracts/src /app/packages/contracts/src
COPY --from=build /app/config /app/config
ENV NEXT_TELEMETRY_DISABLED=1
USER node
CMD ["pnpm", "start:api"]

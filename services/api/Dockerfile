# syntax=docker/dockerfile:1.7
# Build context: repository root (needs prompts/ and docs/openapi.yaml)
FROM node:22-alpine AS deps
WORKDIR /app
COPY services/api/package.json services/api/package-lock.json ./
RUN npm ci --ignore-scripts

FROM deps AS build
COPY services/api/tsconfig.json services/api/tsconfig.build.json ./
COPY services/api/src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    PROMPTS_DIR=/app/prompts \
    OPENAPI_PATH=/app/docs/openapi.yaml \
    MIGRATIONS_DIR=/app/migrations
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node services/api/package.json ./
COPY --chown=node:node services/api/migrations ./migrations
COPY --chown=node:node prompts ./prompts
COPY --chown=node:node docs/openapi.yaml ./docs/openapi.yaml
# never run as root; filesystem is read-only at runtime (see compose read_only: true)
USER node
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 CMD wget -qO- http://127.0.0.1:4000/health/live || exit 1
# PID 1 signal handling: compose sets `init: true` (docker-init), no extra package needed
CMD ["node", "dist/server.js"]

# Dev/test image with dev dependencies (migrate+seed via tsx, test runner)
FROM deps AS dev
ENV PROMPTS_DIR=/app/prompts OPENAPI_PATH=/app/docs/openapi.yaml MIGRATIONS_DIR=/app/migrations
COPY services/api/ ./
COPY prompts /app/prompts
COPY docs/openapi.yaml /app/docs/openapi.yaml
USER node
CMD ["npx", "tsx", "src/server.ts"]

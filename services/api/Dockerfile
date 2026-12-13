# syntax=docker/dockerfile:1.7
# Build context: THIS folder (services/api), e.g. Render "Root Directory" = services/api.
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

FROM deps AS build
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# Dev/test image with dev dependencies (migrate+seed via tsx, test runner)
FROM deps AS dev
ENV PROMPTS_DIR=/app/prompts OPENAPI_PATH=/app/openapi.yaml MIGRATIONS_DIR=/app/migrations
COPY . ./
USER node
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 CMD wget -qO- http://127.0.0.1:${PORT:-4000}/health/live || exit 1
CMD ["npx", "tsx", "src/server.ts"]

# Runtime image is the LAST stage, so platforms without a build-target option (e.g. Render) build it by default.
FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    PROMPTS_DIR=/app/prompts \
    OPENAPI_PATH=/app/openapi.yaml \
    MIGRATIONS_DIR=/app/migrations
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json openapi.yaml ./
COPY --chown=node:node migrations ./migrations
COPY --chown=node:node prompts ./prompts
# seed + migrations runnable from the runtime image (tsx is a runtime dependency): `npm run release`
COPY --chown=node:node tsconfig.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node scripts ./scripts
# never run as root; filesystem is read-only at runtime (see compose read_only: true)
USER node
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 CMD wget -qO- http://127.0.0.1:${PORT:-4000}/health/live || exit 1
# PID 1 signal handling: compose sets `init: true` (docker-init), no extra package needed
CMD ["node", "dist/server.js"]

# syntax=docker/dockerfile:1
# E2E sandbox tools image: simulators (sims, edge), scenario runner and conversation helpers, compiled from
# e2e/ with the repository's own TypeScript and dependencies. Never contains the platform code.
FROM node:20.19-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY e2e ./e2e
RUN node_modules/.bin/tsc -p e2e/tsconfig.build.json && pnpm prune --prod

FROM node:20.19-bookworm-slim
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/e2e-dist ./e2e-dist
COPY package.json ./
USER node

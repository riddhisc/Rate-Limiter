# syntax=docker/dockerfile:1
# Build from the repository root: docker build -f apps/dashboard/Dockerfile .
FROM node:22-slim AS build
WORKDIR /app
RUN npm install -g pnpm@9.15.4
COPY . .
RUN pnpm install --frozen-lockfile --filter "@gatekeeper/dashboard..." \
 && pnpm --filter "@gatekeeper/dashboard..." build \
 && pnpm --filter "@gatekeeper/dashboard" deploy --prod /deploy \
 && cp -r packages/db/migrations /deploy/migrations

FROM node:22-slim AS run
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /deploy ./
USER node
EXPOSE 3002
CMD ["node", "dist/main.js"]

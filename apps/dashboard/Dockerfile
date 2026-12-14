# syntax=docker/dockerfile:1
# Build from the repository root: docker build -f apps/dashboard/Dockerfile .
#
# Build stage: installs everything, compiles, then copies out only what the dashboard needs to run.
# To pin the base image exactly, replace the tag with name@sha256:<digest>
# (docker buildx imagetools inspect node:22-slim shows it). Dependabot then keeps the digest fresh.
FROM node:22-slim AS build
WORKDIR /app
RUN npm install -g pnpm@9.15.4
COPY . .
RUN pnpm install --frozen-lockfile --filter "@gatekeeper/dashboard..." \
 && pnpm --filter "@gatekeeper/dashboard..." build \
 && pnpm --filter "@gatekeeper/dashboard" deploy --prod /deploy \
 && cp -r packages/db/migrations /deploy/migrations

# Run stage: the compiled code (dist), the screens (public), the common-password list (data), the
# migrations and production dependencies only, as an unprivileged user. No source, tests or dev
# tools; CI checks this (the "dashboard-docker" job). Pin this base image the same way as above.
FROM node:22-slim AS run
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /deploy ./
USER node
EXPOSE 3002
CMD ["node", "dist/main.js"]

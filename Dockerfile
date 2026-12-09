# syntax=docker/dockerfile:1

# Build stage: installs everything, compiles, then copies out only what the API needs to run.
# To pin the base image exactly, replace the tag with name@sha256:<digest>
# (docker buildx imagetools inspect node:22-slim shows it). Dependabot then keeps the digest fresh.
FROM node:25-slim AS build
WORKDIR /app
RUN npm install -g pnpm@9.15.4
COPY . .
RUN pnpm install --frozen-lockfile --filter "@gatekeeper/api..." \
 && pnpm --filter "@gatekeeper/api..." build \
 && pnpm --filter "@gatekeeper/api" deploy --prod /deploy

# Run stage: production dependencies and compiled code only, as an unprivileged user.
FROM node:25-slim AS run
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /deploy ./
USER node
EXPOSE 3001
CMD ["node", "dist/main.js"]

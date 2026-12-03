FROM node:22-slim
WORKDIR /app
RUN npm install -g pnpm@9.15.4
COPY . .
RUN pnpm install --frozen-lockfile --filter "@gatekeeper/api..." && pnpm --filter "@gatekeeper/api..." build
WORKDIR /app/apps/api
ENV NODE_ENV=production
EXPOSE 3001
CMD ["node", "dist/main.js"]
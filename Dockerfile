# Hub + web UI. Agents/runners run elsewhere (desktop app or `npm run runner`).
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/hub/package.json apps/hub/
COPY apps/web/package.json apps/web/
RUN npm ci --workspace @agent-hub/shared --workspace @agent-hub/hub --workspace @agent-hub/web --include-workspace-root
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/hub apps/hub
COPY apps/web apps/web
RUN npm run build

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production HUB_PORT=8787 HUB_DB_PATH=/data/hub.db
COPY --from=build /app /app
VOLUME /data
EXPOSE 8787
HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:8787/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["npx", "tsx", "apps/hub/src/index.ts"]

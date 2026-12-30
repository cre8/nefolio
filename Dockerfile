# syntax=docker/dockerfile:1
# Two images from one build: `wallet` has the API and the web app, and `signer` the keys. See docs/docker.md

FROM node:24-bookworm-slim AS base
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable

FROM base AS source
COPY . .

FROM source AS web
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
  pnpm install --frozen-lockfile --filter @wallet/web...
# The settings show the commit, and errors are reported to the DSN if there is one
ARG COMMIT="" SENTRY_DSN=""
RUN COMMIT="$COMMIT" SENTRY_DSN="$SENTRY_DSN" pnpm build

FROM source AS server
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
  pnpm install --prod --frozen-lockfile --filter @wallet/api...

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=server /app/package.json ./
COPY --from=server /app/node_modules ./node_modules
COPY --from=server /app/packages/core ./packages/core
COPY --from=server /app/packages/monitoring ./packages/monitoring
COPY --from=server /app/apps/api ./apps/api
# The only place that is written to
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data

FROM runtime AS signer
ENV PORT=3001 DATABASE_URL=file:/data/signer.db
EXPOSE 3001
HEALTHCHECK --interval=30s --start-interval=1s --start-period=20s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "apps/api/src/signer-main.ts"]

FROM runtime AS wallet
ARG COMMIT=""
ENV PORT=3000 DATABASE_URL=file:/data/wallet.db COMMIT=$COMMIT
COPY --from=web /app/apps/web/dist ./apps/web/dist
EXPOSE 3000
HEALTHCHECK --interval=30s --start-interval=1s --start-period=20s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "apps/api/src/main.ts"]

# syntax=docker/dockerfile:1
ARG NODE_BUILD=node:24.24.0-trixie
ARG NODE_RUNTIME=node:24.24.0-trixie-slim
FROM ${NODE_BUILD} AS build
RUN apt-get update && apt-get install -y --no-install-recommends git openssl postgresql-17 \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /work/src /work/out && chown -R node:node /work
USER node
WORKDIR /work/src
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node runtime/official/package.json runtime/official/package-lock.json ./runtime/official/
COPY --chown=node:node scripts/dependency-audit.mjs ./scripts/
RUN node scripts/dependency-audit.mjs --summary \
    && npm ci --ignore-scripts --include=dev --include=optional --no-audit --no-fund \
    && npm ci --ignore-scripts --include=optional --no-audit --no-fund --prefix runtime/official
COPY --chown=node:node . .
ENV SISPACE_PG_BIN=/usr/lib/postgresql/17/bin
RUN --network=none node --test tests/pg-container.test.ts
RUN --network=none npm run check:integration \
    && node deployment/release.ts stage /work/out app \
    && cd /work/out/app && node scripts/check-postgres.ts --installed

FROM ${NODE_RUNTIME} AS runtime
ARG SOURCE_COMMIT=unknown
LABEL org.opencontainers.image.title="SiSpace Next" \
      org.opencontainers.image.revision="${SOURCE_COMMIT}"
WORKDIR /app
COPY --from=build --chown=0:0 /work/out/app/ ./
ENV NODE_ENV=production CREDENTIALS_DIRECTORY=/run/sispace
USER 1000:1000
EXPOSE 4317
CMD ["node", "deployment/enterprise.ts", "container"]

# 只为临时演示提供本机数据库工具。正式应用仍然只能使用部署时指定的专用库。
FROM runtime AS demo
USER root
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-common \
    && echo 'create_main_cluster = false' >> /etc/postgresql-common/createcluster.conf \
    && apt-get install -y --no-install-recommends postgresql-17 \
    && rm -rf /var/lib/apt/lists/*
ENV SISPACE_PG_BIN=/usr/lib/postgresql/17/bin SISPACE_CONTAINER=demo
USER 1000:1000
CMD ["node", "server.ts", "--demo"]

FROM runtime AS production

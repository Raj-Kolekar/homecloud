# Console image: Vite build, then static files + /api proxy on nginx (unprivileged, port 8080).
# Build from the repo root:  docker build -f apps/console/Dockerfile -t homecloud/console .
ARG NODE_IMAGE=node:26.14.0-alpine
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/hc-api/package.json apps/hc-api/
COPY apps/hc-agent/package.json apps/hc-agent/
COPY apps/hc-netd/package.json apps/hc-netd/
COPY apps/hc-cli/package.json apps/hc-cli/
COPY apps/hc-updater/package.json apps/hc-updater/
COPY apps/console/package.json apps/console/
RUN npm ci --workspace @homecloud/console --include-workspace-root --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages/shared ./packages/shared
COPY apps/console ./apps/console
RUN npm run build -w @homecloud/console

FROM nginxinc/nginx-unprivileged:1.29.8-alpine
# Phase 8.2: which commit this image is, and how many DB migrations it has (set by CI; the updater reads them)
ARG HC_REVISION=dev
ARG HC_MIGRATIONS=0
LABEL org.opencontainers.image.revision=$HC_REVISION hc.migrations=$HC_MIGRATIONS org.opencontainers.image.source=https://github.com/Raj-Kolekar/homecloud
COPY apps/console/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/console/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1

# hc-updater image (Phase 8.2, ADR-0009). Build from the repo root: docker build -f apps/hc-updater/Dockerfile .
# Node + the Docker CLI with compose. No npm packages. Compose runs it as your WSL user (HC_UID) in the docker group,
# so it can use the Docker socket without being root; no capabilities.
ARG NODE_IMAGE=node:26.14.0-alpine
FROM ${NODE_IMAGE}
RUN apk add --no-cache docker-cli docker-cli-compose
ARG HC_REVISION=dev
ARG HC_MIGRATIONS=0
LABEL org.opencontainers.image.revision=$HC_REVISION hc.migrations=$HC_MIGRATIONS org.opencontainers.image.source=https://github.com/Raj-Kolekar/homecloud
ENV NODE_ENV=production
WORKDIR /app
COPY apps/hc-updater/package.json ./
COPY apps/hc-updater/src ./src
# the state volume starts empty and root-owned: let the (non-root) updater write there
RUN mkdir -p /state && chmod 1777 /state
HEALTHCHECK --interval=30s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1
CMD ["node", "src/main.ts"]

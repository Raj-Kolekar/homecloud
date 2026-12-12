# hc-netd image (Phase 2). Build from the repo root: docker build -f apps/hc-netd/Dockerfile -t homecloud/hc-netd .
ARG NODE_IMAGE=node:26.14.0-alpine
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/hc-api/package.json apps/hc-api/
COPY apps/hc-agent/package.json apps/hc-agent/
COPY apps/hc-netd/package.json apps/hc-netd/
COPY apps/hc-cli/package.json apps/hc-cli/
COPY apps/hc-updater/package.json apps/hc-updater/
COPY apps/console/package.json apps/console/
RUN npm ci --omit=dev --workspace @homecloud/hc-netd --no-audit --no-fund

FROM ${NODE_IMAGE}
# Phase 8.2: which commit this image is, and how many DB migrations it has (set by CI; the updater reads them)
ARG HC_REVISION=dev
ARG HC_MIGRATIONS=0
LABEL org.opencontainers.image.revision=$HC_REVISION hc.migrations=$HC_MIGRATIONS org.opencontainers.image.source=https://github.com/Raj-Kolekar/homecloud
# iptables-nft talks to the same nf_tables rules as Ubuntu's iptables on the WSL host.
RUN apk add --no-cache iptables
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY packages/shared ./packages/shared
COPY apps/hc-netd/package.json ./apps/hc-netd/
COPY apps/hc-netd/src ./apps/hc-netd/src
WORKDIR /app/apps/hc-netd
CMD ["node", "src/main.ts"]

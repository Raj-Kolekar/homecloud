# hc-api image. Build from the repo root:  docker build -f apps/hc-api/Dockerfile -t homecloud/hc-api .
# Node runs the TypeScript sources directly (type stripping), so there is no build step.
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
RUN npm ci --omit=dev --workspace @homecloud/hc-api --no-audit --no-fund

FROM ${NODE_IMAGE}
ENV NODE_ENV=production DATA_DIR=/data PORT=3001 HOST=0.0.0.0
# Which commit this image is, and how many DB migrations it has (set by CI; the updater reads them)
ARG HC_REVISION=dev
ARG HC_COMMITTED=
ARG HC_MIGRATIONS=0
LABEL org.opencontainers.image.revision=$HC_REVISION hc.migrations=$HC_MIGRATIONS org.opencontainers.image.source=https://github.com/Raj-Kolekar/homecloud
ENV HC_REVISION=$HC_REVISION HC_COMMITTED=$HC_COMMITTED
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY packages/shared ./packages/shared
COPY apps/hc-api/package.json ./apps/hc-api/
COPY apps/hc-api/src ./apps/hc-api/src
# The AWS CloudFormation templates hc-api deploys (read at start; src/aws/routes.ts)
COPY aws/cfn ./aws/cfn
# What the Assistant knows (ADR-0010): the docs, indexed at start when they change
ENV KNOWLEDGE_DIR=/app/knowledge
COPY README.md CLAUDE.md ./knowledge/
COPY docs/adr ./knowledge/docs/adr
COPY docs/guide ./knowledge/docs/guide
COPY docs/runbooks/backup-and-recovery.md docs/runbooks/health-sweep.md ./knowledge/docs/runbooks/
COPY docs/02-tasks.md ./knowledge/docs/
COPY docs/v2/00-v2-plan.md docs/v2/02-phase-plans.md ./knowledge/docs/v2/
# /lb: the load balancer config hc-api writes for hc-lb (shared volume; owned by node so hc-api can write it)
RUN mkdir -p /data /lb && chown node:node /data /lb
USER node
WORKDIR /app/apps/hc-api
EXPOSE 3001
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:3001/healthz >/dev/null || exit 1
CMD ["node", "src/main.ts"]

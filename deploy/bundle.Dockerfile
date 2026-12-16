# ADR-0009: the deploy bundle. Not a runnable image: hc-updater copies /bundle out of it into
# ~/homecloud-deploy/<sha>/ and runs `docker compose` there. Built and published by CI only (CHANGES.txt comes from CI).
FROM busybox:1.37
ARG HC_REVISION=dev
ARG HC_MIGRATIONS=0
ARG HC_CREATED=
ARG HC_COMMITTED=
COPY stacks /bundle/stacks
COPY aws /bundle/aws
COPY scripts /bundle/scripts
COPY CHANGES.txt /bundle/CHANGES.txt
LABEL org.opencontainers.image.revision=$HC_REVISION hc.migrations=$HC_MIGRATIONS org.opencontainers.image.created=$HC_CREATED hc.committed=$HC_COMMITTED \
      org.opencontainers.image.source=https://github.com/Raj-Kolekar/homecloud
CMD ["true"]

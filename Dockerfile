# syntax=docker/dockerfile:1
# COPY --exclude below needs Dockerfile syntax 1.19 or later (docs.docker.com/reference/dockerfile).
# The meter image (x86 and ARM: docker buildx build --platform linux/amd64,linux/arm64 ...).
# Node 26 runs the TypeScript sources directly (type stripping): no build step.
#
# The dependencies (bcryptjs, undici) are plain JavaScript, so they are installed once on the
# build machine's own platform and copied into both images: the ARM image needs no emulator
# on an x86 builder (the final stage runs nothing).
#
# The base image is pinned by digest (a tag can be moved): the multi-platform index of
# node:26-alpine on 2026-12-05, which is 26.14.0-alpine3.25, as Docker Hub's tag API
# (hub.docker.com/v2/repositories/library/node/tags/26-alpine) and
# `docker buildx imagetools inspect node:26-alpine` both gave it. Update all three lines together.
FROM --platform=$BUILDPLATFORM node:26.14.0-alpine3.25@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS deps
WORKDIR /meter
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# The base image for the target platform, used only as files to copy from.
FROM node:26.14.0-alpine3.25@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS base

# The final image: the base image's files without the package managers (npm, npx, corepack,
# yarn), which the meter never uses (review M-22). COPY --exclude instead of RUN rm, so the
# final stage still runs nothing and needs no emulator.
FROM scratch
COPY --from=base \
  --exclude=usr/local/lib/node_modules \
  --exclude=usr/local/bin/npm --exclude=usr/local/bin/npx --exclude=usr/local/bin/corepack \
  --exclude=usr/local/bin/yarn --exclude=usr/local/bin/yarnpkg --exclude=opt \
  / /
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin NODE_ENV=production
WORKDIR /meter
# package.json for "type": "module"; the lock file stays in the deps stage.
COPY package.json ./
COPY --from=deps /meter/node_modules ./node_modules
COPY src ./src
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:${METER_PORT:-8787}/healthz >/dev/null || exit 1
CMD ["node", "src/main.ts"]

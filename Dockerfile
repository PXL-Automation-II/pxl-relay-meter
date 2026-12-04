# The meter image (x86 and ARM: docker buildx build --platform linux/amd64,linux/arm64 ...).
# Node 26 runs the TypeScript sources directly (type stripping): no build step.
#
# The dependencies (bcryptjs, undici) are plain JavaScript, so they are installed once on the
# build machine's own platform and copied into both images: the ARM image needs no emulator
# on an x86 builder (the final stage runs nothing).
FROM --platform=$BUILDPLATFORM node:26-alpine AS deps
WORKDIR /meter
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:26-alpine
ENV NODE_ENV=production
WORKDIR /meter
COPY package.json package-lock.json ./
COPY --from=deps /meter/node_modules ./node_modules
COPY src ./src
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:${METER_PORT:-8787}/healthz >/dev/null || exit 1
CMD ["node", "src/main.ts"]

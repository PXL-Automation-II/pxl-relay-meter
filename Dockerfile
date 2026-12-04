# The meter image (x86 and ARM: docker buildx build --platform linux/amd64,linux/arm64 ...).
# Node 26 runs the TypeScript sources directly (type stripping): no build step.
FROM node:26-alpine
ENV NODE_ENV=production
WORKDIR /meter
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY src ./src
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:${METER_PORT:-8787}/healthz >/dev/null || exit 1
CMD ["node", "src/main.ts"]

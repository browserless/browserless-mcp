FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS builder

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends git \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY scripts/ scripts/
COPY patches/ patches/
RUN npm ci

COPY tsconfig.json ./
COPY src/ src/
RUN npm run build && npm prune --production

FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e

LABEL org.opencontainers.image.source=https://github.com/browserless/browserless-mcp
LABEL org.opencontainers.image.description="Browserless MCP Server"

WORKDIR /app

ENV NODE_ENV=production
ENV TRANSPORT=httpStream
ENV PORT=8080

COPY --from=builder /app/build/src build/src/
COPY --from=builder /app/node_modules node_modules/
COPY --from=builder /app/package.json .
COPY --from=builder /app/scripts scripts/
COPY bin/ bin/

USER node

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD node -e "fetch('http://localhost:8080/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "build/src/index.js"]

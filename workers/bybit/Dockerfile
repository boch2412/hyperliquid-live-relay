# Official Docker Hub tag and OCI index verified 2026-12-05.
FROM node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb

WORKDIR /app
COPY --chown=node:node package.json ./
COPY --chown=node:node lib ./lib
COPY --chown=node:node scripts ./scripts

USER node
STOPSIGNAL SIGTERM
CMD ["node", "scripts/collect-bybit-spot.mjs"]

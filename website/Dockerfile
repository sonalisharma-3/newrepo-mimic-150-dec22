FROM node:22-slim

WORKDIR /app
COPY package.json package-lock.json ./
COPY server ./server
COPY packages ./packages
COPY migrations ./migrations
COPY scripts ./scripts
COPY staging ./staging
COPY web ./web

RUN npm ci --omit=dev --ignore-scripts

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8080
ENV SNAPSHOT_CACHE_DIR=/tmp/ahr-v4-snapshots
# /app/data is the read-only bundle mount; the payer reference cache must be writable.
ENV PAYER_REFERENCE_FILE=/tmp/payer-reference.sqlite

EXPOSE 8080
CMD ["node", "staging/server.mjs"]

# syntax=docker/dockerfile:1
# Zenalyst Mini MIS backend: Express API + reconciliation engine.
# The database is the PostgreSQL container (docker-compose.yml, "db" service), so this image holds only the Node app.

# ---- 1. install production dependencies (cached unless package*.json changes) ----
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# ---- 2. runtime image ----
FROM node:24-alpine
ENV NODE_ENV=production \
    PORT=4000 \
    DATA_DIR=data \
    OUTPUT_DIR=output
WORKDIR /app

# Latest npm (used for "npm run seed" etc. inside the container); also silences the update notice.
RUN npm install -g npm@latest --no-audit --no-fund && npm cache clean --force

COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY src ./src
COPY bin ./bin
COPY scripts ./scripts
COPY docs ./docs
COPY docker-entrypoint.sh ./docker-entrypoint.sh

# data/ (the confidential CSVs) is mounted at run time, never baked into the image.
RUN chmod +x docker-entrypoint.sh \
 && mkdir -p data output rules .rules-cache \
 && chown -R node:node /app

# Run as the unprivileged "node" user that ships with the image.
USER node
EXPOSE 4000

# Healthy = the API answers and can reach the database.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/api/health" >/dev/null || exit 1

ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["node", "src/api/server.js"]

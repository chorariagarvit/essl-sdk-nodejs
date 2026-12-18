# eSSL push (ADMS) receiver. STORAGE=files (default) | dynamodb | postgres
FROM node:lts-alpine

ENV NODE_ENV=production \
    PORT=8081

WORKDIR /app

# Dependencies first (cached layer): only the AWS SDK and pg, used when STORAGE=dynamodb / postgres
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# App code. data/ (punches, face templates, queue) is NEVER copied in: mount it as a volume (files backend only).
COPY --chown=node:node server.js api.js webhook.js devices-env.js dedupe.js device-time.js lib-cli.js add-user.js queue-cmd.js set-device.js access-config.js migrate.js backfill.js config.json ./
COPY --chown=node:node storage ./storage

# Writable state directory owned by the non-root user (0700: it holds biometric data when STORAGE=files)
RUN mkdir -p /app/data && chown node:node /app/data && chmod 700 /app/data
VOLUME ["/app/data"]

USER node
EXPOSE 8081
# Management API (off unless API_PORT and API_PASSWORD are set). Publish this port only inside a private network.
EXPOSE 8082

# The devices poll /iclock/getrequest every few seconds; /iclock/ping is a cheap liveness check.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/iclock/ping" | grep -q OK || exit 1

CMD ["node", "server.js"]

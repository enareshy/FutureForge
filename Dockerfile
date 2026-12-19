# syntax=docker/dockerfile:1.7
#
# Enterprise API and job worker image (the same image runs both; the worker overrides the command).
#
#   docker build -t futureforge/enterprise-api:0.1.0 .
#   API:    node server/index.js          (default)
#   Worker: node scripts/job-worker.js
#   SaaS control plane (not part of a cell): node control-plane/index.js
#
# One Node process serializes its synchronous database bridge, so scale by replicas, not threads
# (HELIX_WEB_CONCURRENCY stays 1 in the cluster profiles).

ARG NODE_IMAGE=node:22.22.0-bookworm-slim

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    PORT=3001
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY server ./server
COPY shared ./shared
COPY scripts ./scripts
COPY control-plane ./control-plane
COPY ops/loadtest ./ops/loadtest
# The default place for stored files (FILE_STORAGE_DIR in the Compose install). It must belong to "node" before the volume is first mounted: a new named
# volume takes the ownership of this directory, and a root-owned one would make every upload fail.
RUN mkdir -p /data/files && chown -R node:node /data
# Runs as the unprivileged "node" user (uid 1000).
USER node
EXPOSE 3001
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=5 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "server/index.js"]

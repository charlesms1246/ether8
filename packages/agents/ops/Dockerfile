# The probers, their payer funding and the order watcher, as one Cloud Run job (see run.sh).
# Build from a copy of packages/agents alone, with this file at its root: it needs src/, provider/src/,
# probes.json, run.sh and the lock file. The lock file is what pins the packages that run beside
# the mnemonic; it is not in the repository, so the copy takes it from a checkout.
FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src src/
COPY provider/src provider/src/
COPY probes.json run.sh ./
USER node
CMD ["bash", "run.sh"]

# The probers, their payer funding and the order watcher, as one Cloud Run job (see run.sh).
# Build from a copy of packages/agents alone, with this file at its root: it needs src/, provider/src/,
# probes.json, run.sh and the lock file. The lock file is what pins the packages that run beside
# the mnemonic; it is not in the repository (lock files stay local), so the build context has to come
# from a checkout that has one, and the build stops here, with this message, if it does not.
FROM node:24-slim
WORKDIR /app
# the star lets the copy pass without the lock, so that the check below is what stops the build
COPY package.json package-lock.json* ./
RUN test -f package-lock.json || { \
      echo "ops image: package-lock.json is missing from the build context." >&2; \
      echo "It is not committed. Build from a checkout where it exists (run npm install in packages/agents)," >&2; \
      echo "and copy it next to this Dockerfile; never from a clean clone, which would resolve packages afresh." >&2; \
      exit 1; \
    }
RUN npm ci --omit=dev --no-audit --no-fund
COPY src src/
COPY provider/src provider/src/
COPY probes.json run.sh ./
USER node
CMD ["bash", "run.sh"]

# The provider service, and the keeper job (`node src/keeper-cli.ts`). Node runs the TypeScript
# directly. It holds the provider's key at run time, so packages come from the lock file only. The lock
# file is not committed (lock files stay local): build from a checkout where `npm install` was run in
# packages/agents, never from a clean clone, which would resolve packages afresh.
FROM node:24-slim
WORKDIR /app
# the star lets the copy pass without the lock, so that the check below is what stops the build
COPY package.json package-lock.json* ./
RUN test -f package-lock.json || { \
      echo "provider image: package-lock.json is missing from the build context." >&2; \
      echo "It is not committed. Run npm install in packages/agents on a checkout that has the right packages, then build again." >&2; \
      exit 1; \
    }
RUN npm ci --omit=dev --no-audit --no-fund
COPY src/keeper.ts src/keeper-cli.ts src/sender.ts src/wallet.ts src/
COPY provider/src provider/src/
USER node
CMD ["node", "provider/src/main.ts"]

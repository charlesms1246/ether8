# The search gateway (EIP-3668) for Cloud Run. It needs the names and indexer packages and the index
# it serves, so build from packages/ after a complete crawl:  docker build -f gateway/Dockerfile .
# The crawl's entries.jsonl and root.json are baked into the image and served at /index/*; the
# gateway refuses to start on an incomplete or inconsistent index. A new commitment needs a new image.
# Runtime environment: RPC_URL, SEARCH_RESOLVER, GATEWAY_SIGNER_KEY (from a secret); Cloud Run sets
# PORT. The deploy commands are in src/main.ts.
# The image holds the signer key at run time, so packages come from the lock files only. They are not
# committed (lock files stay local): first run `npm install` in names/, then indexer/, then gateway/
# (each one's locked tree needs the one before it), and build from that checkout, never from a clean
# clone, which would resolve packages afresh.
FROM node:24-slim
WORKDIR /app
COPY names/package.json names/package-lock.json* names/dictionary.json names/
COPY names/src names/src/
COPY indexer/package.json indexer/package-lock.json* indexer/
COPY indexer/src indexer/src/
COPY gateway/package.json gateway/package-lock.json* gateway/
COPY gateway/src gateway/src/
COPY indexer/out/entries.jsonl indexer/out/root.json gateway/index/
# the stars let the copies pass without a lock, so that this check is what stops the build
RUN for d in names indexer gateway; do \
      test -f "$d/package-lock.json" || { \
        echo "gateway image: $d/package-lock.json is missing from the build context." >&2; \
        echo "It is not committed. Run npm install in $d on a checkout that has the right packages, then build again." >&2; \
        exit 1; \
      }; \
    done
RUN for d in names indexer gateway; do (cd "$d" && npm ci --omit=dev --no-audit --no-fund) || exit 1; done
WORKDIR /app/gateway
USER node
CMD ["node", "src/main.ts"]

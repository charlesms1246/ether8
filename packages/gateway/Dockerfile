# The search gateway (EIP-3668) for Cloud Run. It needs the names and indexer packages and the index
# it serves, so build from packages/ after a complete crawl:  docker build -f gateway/Dockerfile .
# The crawl's entries.jsonl and root.json are baked into the image and served at /index/*; the
# gateway refuses to start on an incomplete or inconsistent index. A new commitment needs a new image.
# Runtime environment: RPC_URL, SEARCH_RESOLVER, GATEWAY_SIGNER_KEY (from a secret); Cloud Run sets
# PORT. The deploy commands are in src/main.ts.
FROM node:24-slim
WORKDIR /app
COPY names/package.json names/dictionary.json names/
COPY names/src names/src/
COPY indexer/package.json indexer/
COPY indexer/src indexer/src/
COPY gateway/package.json gateway/
COPY gateway/src gateway/src/
COPY indexer/out/entries.jsonl indexer/out/root.json gateway/index/
RUN cd names && npm install --omit=dev --no-audit --no-fund \
  && cd ../indexer && npm install --omit=dev --no-audit --no-fund \
  && cd ../gateway && npm install --omit=dev --no-audit --no-fund
WORKDIR /app/gateway
USER node
CMD ["node", "src/main.ts"]

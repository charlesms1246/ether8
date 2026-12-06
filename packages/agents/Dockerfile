# The provider service, and the keeper job (`node src/keeper-cli.ts`). Node runs the TypeScript
# directly.
FROM node:24-slim
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src/keeper.ts src/keeper-cli.ts src/sender.ts src/wallet.ts src/
COPY provider/src provider/src/
USER node
CMD ["node", "provider/src/main.ts"]

# The provider service. Node runs the TypeScript directly.
FROM node:24-slim
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src/sender.ts src/
COPY provider/src provider/src/
USER node
CMD ["node", "provider/src/main.ts"]

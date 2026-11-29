# Team maker for the orderbook preview. Build from the repository root:
#   docker build -f maker/Dockerfile .
# It imports matcher/shared (no dependencies of its own), so only that folder
# of the matcher is copied.
FROM node:24-bookworm-slim
WORKDIR /app
RUN npm install -g pnpm@11.0.9

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY maker/package.json maker/
RUN pnpm install --frozen-lockfile --filter @writ-orderbook/maker

COPY matcher/shared matcher/shared
COPY maker maker

CMD ["node", "maker/src/maker.ts"]

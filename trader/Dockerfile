# Trader terminal for the orderbook preview. Build from the repository root:
#   docker build -f trader/Dockerfile .
# The NEXT_PUBLIC_* values are baked into the browser bundle at build time,
# so they must be available during the build (build arguments). None of them
# is a secret.
FROM node:24-bookworm-slim
WORKDIR /app
RUN npm install -g pnpm@11.0.9

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY trader/package.json trader/
RUN pnpm install --frozen-lockfile --filter @writ-orderbook/trader

COPY matcher/shared matcher/shared
COPY trader trader

ARG NEXT_PUBLIC_MATCHER_URL
ARG NEXT_PUBLIC_RPC_URL=https://sepolia-rpc.giwa.io
ARG NEXT_PUBLIC_CLEARING
ARG NEXT_PUBLIC_TOKEN
ARG NEXT_PUBLIC_TEAM_MAKER
ARG NEXT_PUBLIC_EXPLORER=https://sepolia-explorer.giwa.io
ARG NEXT_PUBLIC_LOCAL=0
ENV NEXT_PUBLIC_MATCHER_URL=$NEXT_PUBLIC_MATCHER_URL \
    NEXT_PUBLIC_RPC_URL=$NEXT_PUBLIC_RPC_URL \
    NEXT_PUBLIC_CLEARING=$NEXT_PUBLIC_CLEARING \
    NEXT_PUBLIC_TOKEN=$NEXT_PUBLIC_TOKEN \
    NEXT_PUBLIC_TEAM_MAKER=$NEXT_PUBLIC_TEAM_MAKER \
    NEXT_PUBLIC_EXPLORER=$NEXT_PUBLIC_EXPLORER \
    NEXT_PUBLIC_LOCAL=$NEXT_PUBLIC_LOCAL \
    NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter @writ-orderbook/trader build

EXPOSE 3100
CMD ["pnpm", "--filter", "@writ-orderbook/trader", "start"]

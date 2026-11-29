# Matcher for the orderbook preview. Build from the repository root:
#   docker build -f matcher/Dockerfile .
# Node 24 runs the TypeScript sources directly (type stripping); pnpm 11.0.9
# matches the lockfile. The root Dockerfile is the desk's and is not used.
#
# PREFLIGHT=1 runs the server preflight once and then waits 10 minutes, so its
# output can be read in the logs; without it the container runs the matcher.
FROM node:24-bookworm-slim
WORKDIR /app
RUN npm install -g pnpm@11.0.9

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY matcher/package.json matcher/
RUN pnpm install --frozen-lockfile --filter @writ-orderbook/matcher

COPY matcher matcher

# A container must listen on every interface so the proxy and the maker reach
# it; the dev/* test hooks still answer only on a local chain and only to a
# loopback peer.
ENV HOST=0.0.0.0
EXPOSE 8790
CMD ["sh", "-c", "if [ \"$PREFLIGHT\" = 1 ]; then node matcher/scripts/preflight.ts; sleep 600; else exec node matcher/src/main.ts; fi"]

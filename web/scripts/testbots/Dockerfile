# The internal test wallets' bot (docs/TESTBOTS.md), as its own container.
# Build context: the repository root. Dockerfile: web/scripts/testbots/Dockerfile.
FROM node:22-bookworm-slim

WORKDIR /bots
COPY web/scripts/testbots/package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY web/scripts/testbots/ ./

# The journal and the sessions live on a volume; the keys come from the environment.
RUN mkdir -p /data && chown node:node /data
ENV TESTBOTS_STATE=/data \
    TESTBOTS_STATUS_HOST=0.0.0.0 \
    TESTBOTS_STATUS_PORT=4100
VOLUME ["/data"]
EXPOSE 4100

USER node
CMD ["node", "bot.mjs", "run"]

# The bot has no dependencies, so there is nothing to install: copy the code and run it.
# Node 22 is the smallest version with a built-in WebSocket, which gateway mode needs.
FROM node:22-alpine

WORKDIR /app

ENV INTERVAL=300 \
    STATE=/data/state.json

COPY package.json ./
COPY src ./src
COPY bin ./bin
COPY config.json ./

RUN chmod +x bin/watch.sh \
  && mkdir -p /data \
  && chown -R node:node /app /data

USER node
VOLUME ["/data"]

# Gateway mode: the bot stays connected (idle presence) and checks feeds on INTERVAL.
CMD ["node", "src/gateway.js"]

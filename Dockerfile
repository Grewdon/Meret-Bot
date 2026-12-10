# One dependency, the SFW API client for the NSFW image check. The bot runs without it:
# the check then logs that it is off. Node 22 is the smallest version with a built-in
# WebSocket, which gateway mode needs.
FROM node:22-alpine

WORKDIR /app

ENV INTERVAL=300 \
    STATE=/data/state.json

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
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

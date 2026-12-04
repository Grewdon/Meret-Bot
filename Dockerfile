# The bot has no dependencies, so there is nothing to install: copy the code and run it.
FROM node:20-alpine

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

ENTRYPOINT ["./bin/watch.sh"]

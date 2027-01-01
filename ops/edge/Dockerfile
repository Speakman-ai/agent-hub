# The public edge of the production apps: Caddy with two plugins and two modules of its
# own, and the visit counter. One plugin limits requests per app, the other writes the DNS
# record of the wildcard certificate. `hubcredentials` keeps credentials of the Hub from
# apps. `visitstream` hands request lines to the counter (server/visit-counter), which
# runs in a container of its own from this image.
#
#   docker build -f ops/edge/Dockerfile -t agent-hub-edge .
#
# After a change here, run the generated configuration in the result:
# server/preview/production-edge-config.caddy.test.ts says how.
ARG CADDY_VERSION=2.11.9
FROM caddy:${CADDY_VERSION}-builder AS build
COPY ops/edge/hubcredentials /src/hubcredentials
COPY ops/edge/visitstream /src/visitstream
RUN cd /src/hubcredentials && go vet ./... && go test ./...
RUN cd /src/visitstream && go vet ./... && go test ./...
# Of the version in the image's own CADDY_VERSION.
RUN xcaddy build \
    --with github.com/mholt/caddy-ratelimit@v0.1.0 \
    --with github.com/caddy-dns/route53@v1.6.3 \
    --with agenthub.dev/edge/hubcredentials=/src/hubcredentials \
    --with agenthub.dev/edge/visitstream=/src/visitstream

FROM node:22-slim AS counter
WORKDIR /src/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --ignore-scripts --include=dev
COPY server/visit-counter ./visit-counter
RUN npx --no-install esbuild visit-counter/counter-main.ts \
    --bundle --platform=node --format=esm --target=node22 --outfile=/out/visit-counter.mjs

FROM caddy:${CADDY_VERSION}
RUN apk add --no-cache nodejs
COPY --from=build /usr/bin/caddy /usr/bin/caddy
COPY --from=counter /out/visit-counter.mjs /app/visit-counter.mjs
# The Hub sends an edge only what its image can do (`edge-sync.sh` tells it).
LABEL agent-hub.edge.features="visits"
# Its host lets anyone bind ports 80 and 443, so nothing here needs a capability.
RUN mkdir -p /run/edge && chown -R 1000:1000 /run/edge /data /config
USER 1000:1000
CMD ["caddy", "run", "--resume", "--config", "/etc/caddy/initial.json"]

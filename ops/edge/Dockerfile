# The public edge of the production apps: Caddy with two plugins and a module of its
# own. One plugin limits requests per app, the other writes the DNS record of the
# wildcard certificate. `hubcredentials` keeps credentials of the Hub from apps.
#
#   docker build -f ops/edge/Dockerfile -t agent-hub-edge ops/edge
#
# After a change here, run the generated configuration in the result:
# server/preview/production-edge-config.caddy.test.ts says how.
ARG CADDY_VERSION=2.11.9
FROM caddy:${CADDY_VERSION}-builder AS build
COPY hubcredentials /src/hubcredentials
RUN cd /src/hubcredentials && go vet ./... && go test ./...
# Of the version in the image's own CADDY_VERSION.
RUN xcaddy build \
    --with github.com/mholt/caddy-ratelimit@v0.1.0 \
    --with github.com/caddy-dns/route53@v1.6.3 \
    --with agenthub.dev/edge/hubcredentials=/src/hubcredentials

FROM caddy:${CADDY_VERSION}
COPY --from=build /usr/bin/caddy /usr/bin/caddy
# Its host lets anyone bind ports 80 and 443, so nothing here needs a capability.
RUN mkdir -p /run/edge && chown -R 1000:1000 /run/edge /data /config
USER 1000:1000
CMD ["caddy", "run", "--resume", "--config", "/etc/caddy/initial.json"]

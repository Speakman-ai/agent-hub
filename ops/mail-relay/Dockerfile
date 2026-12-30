# The mail relay of the production apps (server/mail-relay), bundled into one file.
#
#   docker build -f ops/mail-relay/Dockerfile -t agent-hub-mail-relay .
FROM node:22-slim AS build
WORKDIR /src/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --ignore-scripts --include=dev
COPY server/mail-relay ./mail-relay
RUN npx --no-install esbuild mail-relay/relay-main.ts \
    --bundle --platform=node --format=esm --target=node22 \
    --banner:js="import{createRequire as __cr}from'module';const require=__cr(import.meta.url);" \
    --outfile=/out/relay.mjs

FROM node:22-slim
COPY --from=build /out/relay.mjs /app/relay.mjs
USER 1000:1000
CMD ["node", "--disable-warning=ExperimentalWarning", "/app/relay.mjs"]

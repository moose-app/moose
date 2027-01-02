# The three programs of an investigation workspace (docs/design/036): one image, a container each. Build from the
# repository root:
#   docker build -f deploy/workspace/Dockerfile .
FROM node:24.24.0-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig*.json ./
COPY src ./src
COPY runner ./runner
RUN npm run build:runner && npm prune --omit=dev

FROM node:24.24.0-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /app
ENV NODE_ENV=production
# As in the main Dockerfile: no npm in the image, and Debian's fixes of the day (.github/debian-archive.sh).
ARG DEBIAN_ARCHIVE=unset
RUN echo "Debian archive: ${DEBIAN_ARCHIVE}" && apt-get update && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends ca-certificates git ripgrep && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /root/.npm
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist-runner ./dist-runner
USER 65532:65532
ENV HOME=/tmp
# workspace-sync | workspace | workspace-executor, then the config file.
ENTRYPOINT ["node", "/app/dist-runner/runner/main.js"]

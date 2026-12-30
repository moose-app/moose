# The review runner: the headless review engine's image with Moose's runner in it. Build from the repository root:
#   docker build -f deploy/review-runner/Dockerfile --build-arg ENGINE_IMAGE=<engine's `headless` target> .
ARG ENGINE_IMAGE

FROM node:24.24.0-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig*.json ./
COPY src ./src
COPY runner ./runner
RUN npm run build:runner && npm prune --omit=dev

FROM ${ENGINE_IMAGE}
USER root
# Debian's fixes, and no pip: the engine runs from its own venv, and pip's vendored copies fail the image scan.
# The engine is built without cache, so its new digest rebuilds this layer (debian-archive.sh follows bookworm only).
ARG DEBIAN_ARCHIVE=unset
RUN echo "Debian archive: ${DEBIAN_ARCHIVE}" && apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/* \
 && /usr/local/bin/python -m pip uninstall -y pip
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /app/package.json /opt/moose/
COPY --from=build /app/node_modules /opt/moose/node_modules
COPY --from=build /app/dist-runner /opt/moose/dist-runner
# Not root; git and the engine want a home they can write.
USER 65532:65532
ENV HOME=/tmp
ENTRYPOINT ["node", "/opt/moose/dist-runner/runner/main.js", "review", "/etc/moose-review/config.yaml"]

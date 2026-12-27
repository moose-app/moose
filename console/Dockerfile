FROM node:24.24.0-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig*.json ./
COPY server ./server
COPY web ./web
RUN npm run build

FROM node:24.24.0-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
# As the bot's image: Debian's security fixes, and no npm (its bundled dependencies fail the image scan).
ARG DEBIAN_ARCHIVE=unset
RUN echo "Debian archive: ${DEBIAN_ARCHIVE}" && apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/* \
 && npm ci --omit=dev \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /root/.npm
COPY --from=build /app/dist ./dist
USER node
EXPOSE 8080
CMD ["node", "dist/server/index.js"]

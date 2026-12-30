FROM node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src src
COPY test test
RUN node_modules/.bin/tsc -p tsconfig.json && npm prune --omit=dev --ignore-scripts

FROM node:26-slim AS server
ENV NODE_ENV=production
WORKDIR /app
# npm is not used at runtime. Without -f, the build fails if a new base image moves it.
RUN rm -r /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist/src dist/src
# The public halves of the passkeys, shared by the app and the unlock service through a volume.
RUN install -d -o node -g node -m 700 /var/lib/voip-unlock
ENV UNLOCK_PASSKEYS_FILE=/var/lib/voip-unlock/passkeys.json
USER node
EXPOSE 3000

# The unlock screen, with the two proxy labels that need a variable. In docker-compose.yml Coolify
# escapes each $ in a label unless a setting of the resource is off, and the variable stays unfilled.
FROM server AS unlock
ARG APP_HOST
ARG COOLIFY_RESOURCE_UUID
RUN : "${APP_HOST:?is blank: set it in Coolify, available during build}" \
      "${COOLIFY_RESOURCE_UUID:?is blank: Coolify gives it to the build}"; \
    case "$APP_HOST" in *[!A-Za-z0-9.-]*) echo "APP_HOST is '$APP_HOST': set only the host name in Coolify, without https://" >&2; exit 1;; esac
LABEL traefik.docker.network="$COOLIFY_RESOURCE_UUID" \
      traefik.http.routers.private-voip-unlock.rule="Host(`$APP_HOST`)"
CMD ["node", "dist/src/bin/unlock.js"]

# Last, so it's what a build without a target makes.
FROM server
CMD ["node", "dist/src/main.js"]

FROM node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src src
COPY test test
RUN node_modules/.bin/tsc -p tsconfig.json && npm prune --omit=dev --ignore-scripts

FROM node:26-slim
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
CMD ["node", "dist/src/main.js"]

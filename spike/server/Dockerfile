FROM node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src src
COPY test test
RUN npx tsc -p tsconfig.json && node --test 'dist/test/*.test.js' && npm prune --omit=dev

FROM node:26-slim
ENV NODE_ENV=production
WORKDIR /app
# npm is not used at runtime. Without -f, the build fails if a new base image moves it.
RUN rm -r /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 3000
CMD ["node", "dist/src/main.js"]

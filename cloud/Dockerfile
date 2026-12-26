# Built from the top of the repository, because the cloud shares one file with Bluvu Control:
#   docker build -f cloud/Dockerfile -t bluvu-cloud .
FROM node:22-alpine AS build
WORKDIR /src/cloud
COPY cloud/package.json cloud/package-lock.json ./
RUN npm ci
COPY src/cloud/protocol.ts /src/src/cloud/protocol.ts
COPY cloud/src ./src
RUN npm run build

FROM node:22-alpine
WORKDIR /app
COPY --from=build /src/cloud/dist/server.mjs ./
USER node
ENV NODE_ENV=production
EXPOSE 8080 8081
# Node itself gets the stop signal, so it can hand its venues over first.
CMD ["node", "--enable-source-maps", "server.mjs"]

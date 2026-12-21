# EdgeMind long-running Node server. Build from the repository root:
#   docker build -f deploy/docker/Dockerfile -t edgemind .
# Not at the repo root on purpose: pxxl.app's free plan treats a root Dockerfile as a (paid) Docker project.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY . .
RUN npm ci --include=dev && npm run build

FROM node:22-bookworm-slim
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY shared/package.json shared/
COPY web/package.json web/
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /app/build-out/node build-out/node
COPY --from=build /app/web/dist web/dist
USER node
EXPOSE 3000
CMD ["node", "build-out/node/server.mjs"]

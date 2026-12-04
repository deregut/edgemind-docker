# EdgeMind — Node / Docker 部署（Hugging Face Docker Space 等）
# 一個 Node 行程、一個連接埠（預設 7860）同時提供網頁（web/dist）與 /api。說明：docs/deploy-huggingface.md
#
#   docker build -t edgemind .
#   docker run -p 7860:7860 --env-file .env edgemind

# ---------- build ----------
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --no-audit --no-fund
COPY . .
# embed migrations → build web/dist → bundle server/src/node-main.ts into dist/node-main.mjs (self-contained)
RUN npm run build:node

# ---------- runtime ----------
FROM node:22-bookworm-slim

# Tools the model can use through local_exec (bash): python3 + pip, pandoc, ffmpeg, headless chromium, git, curl.
# tini reaps orphaned subprocesses (local_exec / stdio MCP children) as PID 1.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      tini ca-certificates curl git \
      python3 python3-pip python3-venv \
      pandoc ffmpeg \
      chromium fonts-noto-cjk fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/* \
 && pip3 install --no-cache-dir --break-system-packages uv

# Hugging Face Spaces run the container as uid 1000 (no root). The node image already has uid 1000 ("node"):
# replace it with "user" so HOME and file ownership match the Space conventions.
RUN userdel -r node && useradd -m -u 1000 user
USER user
ENV HOME=/home/user \
    PATH=/home/user/.local/bin:$PATH \
    NODE_ENV=production \
    PORT=7860 \
    EDGEMIND_EXEC_DIR=/home/user/.edgemind/exec \
    EDGEMIND_MCP_DIR=/home/user/.edgemind/mcp
WORKDIR /home/user/app

COPY --chown=user --from=build /app/dist ./dist
COPY --chown=user --from=build /app/web/dist ./web/dist
COPY --chown=user LICENSE ./

EXPOSE 7860
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/node-main.mjs"]

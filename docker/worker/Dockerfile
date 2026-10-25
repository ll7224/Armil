# Agent OS Worker 基础镜像：每次执行尝试一个容器，内置 Claude Code 与 Codex CLI。
# 构建：pnpm center:worker-image（等价于 docker build -t agent-os-worker:latest docker/worker）
FROM node:22-bookworm-slim

# curl：Agent 写代码、调试时常用；出站仍只能经依赖代理（读取 HTTPS_PROXY）并受项目白名单约束
RUN apt-get update \
  && apt-get install -y --no-install-recommends git python3 ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

# 版本固定在构建参数里，升级 CLI 时显式改这里并重建镜像
ARG CLAUDE_CODE_VERSION=latest
ARG CODEX_VERSION=latest
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
  && npm cache clean --force

# 越界申请命令：Agent 需要白名单外的网络或其他越界操作时调用
COPY --chmod=755 agent-os-escalate /usr/local/bin/agent-os-escalate

# 不在镜像里放任何凭证；模型请求一律走核心代理（环境变量在 docker run 时注入）
ENV DISABLE_AUTOUPDATER=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    GIT_TERMINAL_PROMPT=0

# node 镜像自带 uid 1000 的 node 用户；以非 root 身份运行 CLI
USER node
WORKDIR /home/node

# Agent OS Worker 基础镜像：每次执行尝试一个容器，内置 Claude Code、Codex 与 Gemini CLI。
# 构建：pnpm center:worker-image（scripts/worker-image.ts；Linux 上按执行者的 uid / gid 传 WORKER_UID / WORKER_GID）
FROM node:22-bookworm-slim

# curl：Agent 写代码、调试时常用；出站仍只能经依赖代理（读取 HTTPS_PROXY）并受项目白名单约束
RUN apt-get update \
  && apt-get install -y --no-install-recommends git python3 ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

# 版本固定在构建参数里，升级 CLI 时显式改这里并重建镜像
# Claude Code 与 Codex 有意不固定版本（2026-11-12 决定），随构建取 latest。代价：不同机器、不同时间构建的镜像版本不同，
# 而且 latest 的这一层会被构建缓存复用，重新构建不一定升级。排查 Worker 异常时先核对版本，见 docs/deployment.md「Worker 镜像里的 CLI 版本」。
ARG CLAUDE_CODE_VERSION=latest
ARG CODEX_VERSION=latest
# Gemini CLI 固定版本：gemini/settings.json 按该版本的内置模型别名固定主模型与小模型，升级时须重新核对别名（见 tests/docker-worker.test.mjs）
ARG GEMINI_CLI_VERSION=0.66.0
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" "@google/gemini-cli@${GEMINI_CLI_VERSION}" \
  && npm cache clean --force

# Gemini CLI 的系统级设置与管理员策略：必须由 root 所有且他人不可写（否则 Gemini CLI 会跳过），优先级高于仓库内的 .gemini 配置
COPY gemini/ /etc/gemini-cli/
RUN chmod 755 /etc/gemini-cli /etc/gemini-cli/policies \
  && chmod 644 /etc/gemini-cli/settings.json /etc/gemini-cli/policies/agent-os.toml

# Codex 的系统级执行策略：只放行 git add / commit / rm / mv 越过 Codex 沙箱（沙箱总把 .git 设成只读，不放行就提交不了），
# 其余命令照旧在沙箱里；由 root 所有、他人不可写，仓库与 Agent 都改不了
COPY codex/ /etc/codex/
RUN chmod 755 /etc/codex /etc/codex/rules && chmod 644 /etc/codex/rules/agent-os.rules

# 越界申请命令：Agent 需要白名单外的网络或其他越界操作时调用
COPY --chmod=755 agent-os-escalate /usr/local/bin/agent-os-escalate

# 运行中输入的转发进程（PC-07）：由它启动 CLI、按序号把核心写进控制目录的输入写进 CLI 的 stdin 并记回执
COPY --chmod=755 agent-os-relay /usr/local/bin/agent-os-relay

# 不在镜像里放任何凭证；模型请求一律走核心代理（环境变量在 docker run 时注入）
ENV DISABLE_AUTOUPDATER=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    GIT_TERMINAL_PROMPT=0

# node 镜像自带 uid 1000 的 node 用户；以非 root 身份运行 CLI。
# Linux 上挂载进来的 worktree 按宿主 uid 判断权限（Docker Desktop 不判断），核心用户不是 1000 时容器只能读、不能写；
# 构建时用 WORKER_UID / WORKER_GID 把 node 用户换成核心用户的 uid / gid（-o 允许与镜像里已有的 id 重复）
ARG WORKER_UID=1000
ARG WORKER_GID=1000
RUN if [ "$WORKER_UID" != "1000" ] || [ "$WORKER_GID" != "1000" ]; then \
      groupmod -o -g "$WORKER_GID" node \
      && usermod -o -u "$WORKER_UID" -g "$WORKER_GID" node \
      && chown -R node:node /home/node; \
    fi
USER node
WORKDIR /home/node

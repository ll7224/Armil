# 部署到常开服务器

把任务中心核心放到一台常开的主机上：关掉偃师、让个人电脑休眠，服务器上的任务照常推进；偃师和远端机器通过加密连接访问它。仍是单核心、SQLite，不需要多核心或 Kubernetes（PC-06，设计见 `docs/superpowers/specs/2026-11-04-personal-development-coordinator-design.md` 第 9 节）。

## 准备

- **主机**：Linux（例如 Ubuntu 22.04），Node 22+、pnpm、git、Docker；一个专用用户 `agent-os`，加入 `docker` 组。
- **持久磁盘**：配置里的 `dataDir`（数据库、日志、尝试记录、仓库镜像、worktree、恢复现场）必须在持久磁盘上，不能落在会随容器或实例销毁的临时层。备份目录（默认 `/var/backups/agent-os`）最好在另一块盘或同步到别处。
- **网络**：默认走私有网络（例如 Tailscale）或受控的 TLS 入口，不无认证地暴露服务。
  - 核心的 `listen.host` 不是本机地址时必须配 `listen.tls`；
  - 开 Worker 入口（`workerEntry`）同样必须配 TLS，`publicUrl` 填远端机器实际访问的地址；
  - 偃师连接时填 HTTPS 地址。偃师用 macOS 系统的证书校验，界面里没有单独的信任设置：用内部 CA 签发的证书时，要先把 CA 加进钥匙串并设为信任；更省事的是用私有网络自带的受信任证书（例如 Tailscale 的 HTTPS 证书）。
  - **反向代理**（主机上已有 nginx 时最省事）：核心与 Worker 入口都只监听 `127.0.0.1`，nginx 用 Let's Encrypt 证书终止 TLS，`/worker/` 转 Worker 入口、其余转管理 API（SSE 不能缓冲，隧道要转发 Upgrade）；`listen.publicUrl` 与 `workerEntry.publicUrl` 都写 `https://<域名>`。示例见 `deploy/nginx/agent-os.conf`。
- **Linux 上的模型代理与依赖代理**：网关容器经 `host.docker.internal:host-gateway` 访问宿主机，Linux 上这个地址是 docker0（通常 `172.17.0.1`），访问不到宿主机的 `127.0.0.1`。`modelProxy.host` 与 `egressProxy.host` 要写 docker0 的地址（公网访问不到它）。主机防火墙的 INPUT 链末尾有 `REJECT` 时（例如 Oracle 云的 Ubuntu 镜像），还要在它之前放行 docker0 上到这两个端口的连接，并写进持久规则（`/etc/iptables/rules.v4`）：
  ```bash
  sudo iptables -I INPUT 1 -i docker0 -s 172.17.0.0/16 -d 172.17.0.1/32 -p tcp -m multiport --dports 7421,7422 -m comment --comment agent-os-gateway -j ACCEPT
  ```
  验证：`docker run --rm --network <internalNetwork> --entrypoint curl agent-os-worker:latest -sv -o /dev/null -x http://agent-os-gateway:7422 https://registry.npmjs.org/ 2>&1 | grep '^< HTTP'` 应看到 `407 Proxy Authentication Required`（依赖代理只认执行尝试的临时令牌，这里没带令牌；能收到 407 说明容器 → 网关 → 宿主机代理已连通）。连不通时 curl 报连接失败或超时，`-w '%{http_code}'` 会显示 000，看不出差别，所以用 `-v`。
- **Docker BuildKit**：Worker 镜像的 Dockerfile 用了 `COPY --chmod`，需要 buildx 插件；Ubuntu 自带的 `docker.io` 不含它，要另装 `docker-buildx`（只是命令行插件，不重启守护进程）。
- **凭证**：模型 Key、GitHub App 私钥、飞书凭证只放在 `/opt/agent-os/.env`（0600，只有 `agent-os` 可读）；配置文件里只写环境变量名（D25：只用 API Key 或中转 Key，不用账号登录）。
- **Worker 镜像**：用运行核心的用户执行 `pnpm center:worker-image`。Linux 上容器按宿主 uid 判断 worktree 的写权限，脚本会把镜像里的 node 用户换成执行者的 uid / gid（以 root 执行会被拒绝）；用别的用户构建或直接 `docker build` 时，研发阶段会以「worktree 只读」申请越界。`pnpm acceptance:preflight` 在 Linux 上核对这一点。

保留的既有决定：D21（用量只统计、不限额）、D22（飞书入站的权限边界）、D24（远端机器隔离执行）、D25（Key 接入方式）。

## 安装

```bash
sudo mkdir -p /opt/agent-os && sudo chown agent-os: /opt/agent-os
sudo -u agent-os git clone <仓库地址> /opt/agent-os && cd /opt/agent-os
sudo -u agent-os pnpm install --frozen-lockfile
sudo -u agent-os pnpm center:worker-image
# 用 Codex Agent 且主机启用了 AppArmor 时（Ubuntu / Debian 默认启用），装 Codex 的专用规则，见下文「Linux 上的 Codex」：
sudo install -m 644 docker/worker/apparmor-codex /etc/apparmor.d/agent-os-codex && sudo apparmor_parser -r /etc/apparmor.d/agent-os-codex
# 写 config/task-center.json 与 .env（见上文），然后：
sudo cp deploy/systemd/agent-os-*.service deploy/systemd/agent-os-*.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now agent-os-core.service agent-os-backup.timer agent-os-health.timer
journalctl -u agent-os-core -f   # 首次启动会打印一次管理员令牌
```

单元文件里的路径（`/opt/agent-os`、`/var/lib/agent-os-worker`、`/var/backups/agent-os`）按实际部署修改。

- `agent-os-core.service`：核心；异常退出由 systemd 重启，核心按数据库恢复（单核心锁保证不会有第二个写入者）。
- `agent-os-backup.timer`：每天 03:30 `pnpm center:backup --root /var/backups/agent-os --keep 14`。
- `agent-os-health.timer`：每 5 分钟 `pnpm center:health`；核心健康有问题时退出码为 1（journal 里可见、可接入告警），不做自动修复。
- `agent-os-worker.service`：远端机器上的 Worker 守护进程（先 `pnpm worker join`）。与核心在同一台主机时换一套网络、网关名与端口，见 [远端机器](remote-workers.md)。

## 运维命令

- `pnpm center:health`：分开报告核心健康（接口、单核心锁心跳、数据库快速检查、磁盘、最近一次每日快照）、任务进展（执行中、过期未核对的认领）与待人工决定（门禁、越界请求、澄清、改变方案、关系安排、待人处理）。
- `pnpm center:backup [--out <新目录> | --root <目录> --keep <份数>] [--with-data]`：数据库 `VACUUM INTO` 一致副本 + 完整性检查，写 `manifest.json`；`--with-data` 把执行资料（不含数据库与旧快照）打包，迁移时先停核心再用。备份文件 0600。
- `pnpm center:migrate record | check-stopped | changes-since --at <时间>`：见下文。

### Codex 的执行策略（2026-11-15 起须重建镜像）

Codex 的沙箱总把 `.git` 设成只读，镜像里的 `/etc/codex/rules/agent-os.rules`（仓库里在 `docker/worker/codex/rules/`）放行 git 的暂存与提交。旧镜像没有这个文件时，Codex Worker 在开发阶段提交不了，阶段会以「没有任何提交」待人处理。拉取新代码后用 `pnpm center:worker-image` 重建镜像（远端机器也要重建）；核对：`docker run --rm --entrypoint cat agent-os-worker:latest /etc/codex/rules/agent-os.rules`。

### Linux 上的 Codex

Codex 在容器里用内置的 bwrap 搭沙箱：建 user namespace、挂载新的根目录。seccomp 由 `docker/worker/seccomp-codex.json` 放行。启用了 AppArmor 的 Linux（Ubuntu、Debian 等）上，容器默认套用 Docker 的 `docker-default` 规则，其中的 `deny mount,` 会让 bwrap 第一步就失败：`bwrap: Failed to make / slave: Permission denied`。显式的 deny 规则不写审计日志，所以 `journalctl -k` 里查不到拒绝记录（#170）。

核心和远端守护进程在宿主机 `docker info` 的安全选项里看到 `apparmor` 时，会给 Codex 容器加 `--security-opt apparmor=agent-os-codex`。这条专用规则就是 `docker-default` 原样，只把 `deny mount,` 换成 bwrap 用到的那几种挂载。Claude Code 与 Gemini CLI 的容器仍用默认规则。使用 Codex Agent 的主机（核心主机与远端机器）先装一次规则：

```bash
sudo install -m 644 docker/worker/apparmor-codex /etc/apparmor.d/agent-os-codex
sudo apparmor_parser -r /etc/apparmor.d/agent-os-codex
```

规则放在 `/etc/apparmor.d` 下，开机时由 apparmor 服务自动载入；仓库里的规则文件更新后，要重新执行这两条命令。规则没装时，Codex 阶段启动容器就会失败，错误里会写明缺的是这条规则。

核对：`pnpm acceptance:preflight` 在配置了 Codex Agent 时，会在断网容器里实际跑一次沙箱；也可以手动执行：

```bash
docker run --rm --network none --security-opt seccomp=docker/worker/seccomp-codex.json --security-opt apparmor=agent-os-codex \
  --workdir /tmp --entrypoint sh agent-os-worker:latest -c 'codex sandbox -c sandbox_mode="workspace-write" echo sandbox-ok'
```

Codex 或 bwrap 升级后沙箱又起不来时，先查 `journalctl -k | grep agent-os-codex` 里 `DENIED` 的挂载，再按需补规则。内核审计日志默认每 5 秒最多 10 条，排查时可以临时调高 `kernel.printk_ratelimit_burst`，查完改回原值。不要改用 `apparmor=unconfined`、`--privileged` 或给容器加 `SYS_ADMIN`。

### Worker 镜像里的 CLI 版本（排查用）

Worker 镜像里的 Claude Code 与 Codex 没有固定版本（Dockerfile 里是 `latest`，2026-11-12 决定暂不固定），只有 Gemini CLI 固定。所以：

- **不同机器、不同时间构建的镜像，CLI 版本可能不同**。例如 2026-11-11 时，本机是 Claude Code 2.1.314 / Codex 0.166.0，服务器是 2.1.318 / 0.167.0。本机测试通过，不代表服务器上一样。
- **重新构建不一定升级**：`latest` 这一层会被 Docker 构建缓存复用，镜像里是缓存建立那一刻的版本。要取当时的最新版，用 `pnpm center:worker-image --no-cache`。

Worker 出现「本机正常、别处异常」，或升级、重建镜像后突然出现的问题时（事件解析不对、权限参数行为变了、多出外联、接管协议不认等），先核对版本：

- 查看镜像里的版本与构建时间（核心主机与每台远端机器各查一次）：
  ```bash
  docker run --rm --entrypoint sh agent-os-worker:latest -c 'claude --version; codex --version; gemini --version'
  docker image inspect agent-os-worker:latest --format '{{.Created}}'
  ```
- 查看某次尝试实际用的版本：Claude Code 写在该尝试日志开头的 init 事件里（`"claude_code_version"`）；Codex 与 Gemini CLI 的日志不记版本，只能按镜像查。
- 怀疑是新版本引起的：用旧版本重建镜像对照，例如 `pnpm center:worker-image --build-arg CLAUDE_CODE_VERSION=2.1.314 --build-arg CODEX_VERSION=0.166.0`；需要的话再跑 `pnpm test` 的 Docker 测试与 `scripts/probes/pc07/run.sh` 对照。
- 确认是版本问题后，在 CLAUDE.md 错题本记下版本号与现象。若决定固定版本，改 Dockerfile 里的 `ARG` 默认值。

## 从现有核心迁移

1. **记录现状**（旧核心可以在运行）：`pnpm center:migrate record --out migrate-record.json`。记下运行版本与路径、数据库版本、活动任务与阶段、运行中的 Worker 容器、待决定事项、最新事件序号。
2. **停止旧核心写入**：停掉旧核心（服务管理器或 Ctrl+C），然后 `pnpm center:migrate check-stopped`；它确认锁的持有进程已退出，仍在运行时拒绝继续。还有运行中的 Worker 容器时会提示：新核心启动后按记录接回或核对；整机搬迁时请等它们结束。
3. **一致性备份**：`pnpm center:backup --out <新目录> --with-data`。
4. **在新主机恢复**：把备份的 `task-center.db` 放到新 `dataDir`，解开 `data.tar.gz`；同步 `.env` 与配置（`workspaceDir` 等本机路径要按新主机调整，或改用自动克隆）。
5. **启动并验证**：启动新核心（它会按需前向迁移数据库，迁移前自动备份），`pnpm center:health` 全部正常、`pnpm acceptance:audit` 没有错误、活动任务与记录一致后，再把偃师切到新地址。记下切换时间。
6. **旧核心保持停止**，不要两边同时写。

### 回退

数据库只能前向迁移，旧版本代码打不开新版本的数据库；切换后新产生的任务与决定也不能被旧数据库覆盖。

- **新版本代码有问题、数据没问题**：在新数据库上换回上一个能读它的版本（同一数据库版本或更新），不要还原旧数据库。
- **必须回到旧核心**：先在新核心上 `pnpm center:migrate changes-since --at <切换时间>`，列出切换后新增或变化的工作项、门禁与越界请求决定、澄清回答、追加的要求、任务关系、总协调消息与外部操作；再用迁移前的备份恢复旧核心，按清单人工补回（重新发布、重新决定）。已经发生在代码平台上的推送、PR、合并、发布不能撤回，按外部操作记录核对。

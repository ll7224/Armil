# 远端机器（跨机器 Worker）

设计决定见 `docs/superpowers/specs/2026-10-21-swarm-task-center-design.md` 的 D24。本文说明怎么把另一台机器接进来执行研发等 CLI 阶段。

## 它是怎么工作的

- 核心仍是唯一读写数据库、持有模型 Key 与代码平台凭证的进程。认领、挑 Agent、交付（推送、开 PR）都只在核心做。
- 远端机器运行 Worker 守护进程（`pnpm worker run`），**只向核心的 Worker 入口发 HTTPS**：领取指派、每 30 秒心跳并上传日志、上传结果。远端不开放任何对外端口，NAT 后的机器也能用。
- CLI 阶段（Claude Code / Codex / Gemini CLI）有空位时**优先派给远端机器**，其次本机；分类、评分与交付、CI、门禁等核心步骤只在本机执行。本机的 `concurrency.global` 只限制本机执行，远端按每台机器的最大并发。
- Worker 容器与本机完全相同：只接 `--internal` 内部网络，出站只能经远端的网关容器、Worker 入口的隧道回到核心的模型代理与依赖代理；环境里只有代理地址与本次尝试的临时令牌。核心按隧道来源核对令牌，令牌拿到别的机器上无效。
- 代码经 git bundle 往返：核心发出基准提交（远端已有的提交不重复发），远端在缓存镜像里建 worktree；结束后上传新提交，核心校验是从基准提交快进的历史，再照常做交付检查。
- 远端机器会拿到所执行项目的**源码与提交历史**，请只添加可信的机器，并按需限定可执行的项目。

## 1. 核心：开 Worker 入口

在 `config/task-center.json` 加上（执行器必须是 `docker`）：

```json
"workerEntry": {
  "host": "100.64.0.10",
  "port": 7443,
  "tls": { "certPath": "certs/core.pem", "keyPath": "certs/core-key.pem" },
  "publicUrl": "https://core.tailnet-name.ts.net:7443"
}
```

- 监听非本机地址时必须配 `tls`。推荐局域网或 Tailscale 等私有网络；经公网也安全（全程 TLS + 机器凭证），只是不作为推荐，核心也不做证书自动续期。
- `publicUrl` 是远端连核心用的地址，偃师据此生成加入命令；不填时按 `host` / `port` 推出。
- 也可以让入口保持 `127.0.0.1`，用 Tailscale serve 或反向代理在外面提供 TLS，此时 `publicUrl` 填对外地址。
- 修改后重启核心，日志里会出现「Worker 入口已启动」。

## 2. 偃师：添加机器

在「机器」页点「添加」，填写名称、最大并发与可执行的项目，生成加入码。加入码 **10 分钟内有效、只能用一次、只显示这一次**；页面给出完整的加入命令。

机器的名称、并发与项目范围存在核心数据库里，修改后立即生效，不需要重启核心。

## 3. 远端机器：加入并运行

远端机器需要：Node 22+、pnpm、git、Docker，以及本仓库（用于运行守护进程和构建镜像）。不需要模型 Key 或代码平台凭证。

```bash
pnpm install
pnpm center:worker-image                 # 构建 Worker 镜像 agent-os-worker:latest
pnpm worker join --core https://core.tailnet-name.ts.net:7443 --code aos_join_…
pnpm worker run
```

- `join` 把机器凭证保存在 `~/.agent-os-worker/machine.json`（仅当前用户可读），不打印；`--data-dir` 可换目录。
- 核心证书由内部 CA 签发时，`join` 加 `--ca <CA 文件>`，只追加信任，不跳过校验。
- `run` 先自检 Docker、Worker 镜像，并确保内部网络与网关容器 `agent-os-gateway` 就绪；自检不通过的机器在偃师显示原因，不参与指派。
- 守护进程在本机 `127.0.0.1:7421 / 7422` 监听给网关转发，端口可用 `--model-port` / `--egress-port` 改。**Linux 上**网关容器经 `host-gateway` 访问宿主机，需要 `--listen-host 172.17.0.1`（docker0 的地址）。
- 镜像名与网络名可用 `--image` / `--network` 改；核心按自己的 `worker.image` 下发镜像名，两边请保持一致。

## 失联、吊销与核心重启

- 超过租约时长（默认 90 秒）没有心跳，这次尝试立即作废：核心吊销临时令牌，之后该尝试的上传一律拒收；按中断的自动重试上限放回就绪，重新指派给任一有空位的机器（或本机），超过上限转待人处理。远端恢复连接后被告知作废，自行终止容器。
- 在偃师吊销机器：凭证立即失效、隧道断开，正在执行的尝试按上面的方式作废并重新指派。已吊销的机器不能恢复，需要时重新添加。
- 核心重启：远端尝试一律作废重跑（核心不接回远端容器）。
- 任务时间线会显示「派给远端机器」「远端机器交回结果」「作废（原因）」；`pnpm acceptance:audit` 的「远端执行」一节核对每次尝试只派给一台机器、结果只从被指派的机器收下、作废后不再收结果。

## 暂不支持

Windows 远端、远端不用 Docker 直接执行、多核心或核心高可用、远端机器上的账号登录（D25：不用于无人值守执行）。

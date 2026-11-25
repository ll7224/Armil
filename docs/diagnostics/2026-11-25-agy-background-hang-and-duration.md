# 驾驶舱 agy 后台任务假死 2 小时与用时持续增长排查（2026-11-25）

## 现场现象

工作项 `686a51e9-5284-450a-afb3-08a3cdbbc8b4`（agy 会话，17:10:29 启动）：

1. 17:30:41 执行构建与测试命令（后台任务 `task-156`），构建通过后进入 `tsx --test`，其中包含会拉起本机 `relay.cjs` 与监听 `127.0.0.1` 的集成测试（`tests/agy-cockpit.test.mjs`、`tests/codex-cockpit.test.mjs`、`tests/cockpit.test.mjs`）。
2. 17:31:42 agy 输出等待提示后结束本轮，等待后台任务完成唤醒；随后近 **2 小时（17:31 → 19:30）无任何输出**，直到人工发消息介入触发强停，才重新返回结果。
3. 驾驶舱界面同时出现两个视觉异常：
   - 第 1 轮折叠栏显示 `▶ 用时 141m 35s`（实际第 1 轮在 17:31:42 已落盘，约 21m 13s），且带红色左边框；
   - 折叠过程里 `pnpm build && pnpm --filter agent-...` 停留在 `未完成`。

## 实测证据与根因链

### 根因 1（导致 2 小时永久卡死的直接 Bug）：`LocalStageExecutor.run` 在 `relayIdentity` 核实失败时泄漏子进程

位置：`src/task-center/local-executor.ts`

```ts
const relayProcess = spawn(process.execPath, [relay, dir, '--local', '--', ...cliCommand],
  { cwd: worktree, env, detached: true, stdio: ['ignore', stdout, stderr] });
...
record.relayPid = relayProcess.pid;
record.relayIdentity = processStartedAt(relayProcess.pid!);
if (!record.relayIdentity) throw new Error('无法核实新 relay 的进程启动标识，已拒绝进入不可安全接回的会话');
writeJson(join(dir, 'local.json'), record);
relayProcess.unref();
```

- 在受限沙箱（如 macOS `sandbox-exec` 禁止 `ps`）下，`processStartedAt` 返回 `undefined`，抛错发生在 `writeJson(local.json)` 和 `relayProcess.unref()` **之前**，且**未终止已拉起的 `relayProcess` 进程组**。
- 后果：
  1. `relay.cjs` 及其拉起的测试夹具进程成为孤儿常驻；
  2. `local.json` 中没有 `relayPid`，测试清理钩子 `local.ensureStopped(stage)` 无法回收；
  3. 父进程未调用 `relayProcess.unref()`，Node `tsx --test` worker 事件循环永远不会退出——`task-156.log` 在跑完 `tests/agy-cockpit.test.mjs` 全部 14 条用例（第 42 行）后彻底挂死，永不输出汇总也不退出。

### 根因 2（放大卡死的运维/协议因素）：后台任务未设超时提醒，导致 agy 无限等待唤醒

- `run_command` 后台化时未设置 `NotificationTimeoutSeconds`，且在沙箱内执行了需要 `ps` / 本地端口监听的集成测试。
- agy 在 17:31:42 收到后台化回执后正常返回 `stopReason: "end_turn"` 等待后台任务完成唤醒；由于根因 1 导致任务永不退出，唤醒永远不会到来。
- 因为等待提示末尾未带 `状态：完成` / `状态：等你回答`，`AgyReplayParser` 将该轮判为 `waiting`（驾驶舱左侧红边）；且 `settleRoundConclusion` 在 `end_turn` 时不改写仍在运行的后台工具状态（为支持后台唤醒设计），该步骤保持 `running`（显示为「未完成」）。

### 根因 3（导致 `▶ 用时 141m 35s` 的展示 Bug）：agy 轮次缺 `durationMs`，前端对已结束轮次退回 `Date.now() - start`

位置：`desktop/src/ui/cockpit.ts`（`sessionRoundsHtml`）与 `src/task-center/local-executor.ts`

- Claude（`result.duration_ms`）和 Codex（`turn.durationMs`）均上报轮次耗时；**agy ACP 协议不返回 `durationMs`**。
- 此前 `sessionRoundsHtml` 无论轮次是否仍在运行，只要 `round.durationMs` 为空，就计算 `Date.now() - Date.parse(round.inputs[0].at)`。
- 当第 2 轮在 19:32:04 触发日志重绘时，第 1 轮已结束 2 小时，却按 `19:32:04 - 17:10:29` 重算为 `141m 35s`（后续每次重绘都会继续增长）。

### 次要观察（测试夹具）

- 多处集成测试使用 `await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))`，未监听 `error` 事件；在禁止绑定端口的环境下不会立刻 reject。

## 已修复

1. **`src/task-center/local-executor.ts`（进程泄漏修复）**：`processStartedAt(relayProcess.pid!)` 核实失败抛错前，先终止 `-relayProcess.pid` 进程组（回退 `relayProcess.kill('SIGTERM')`）并调用 `relayProcess.unref()`，避免孤儿进程与父进程事件循环永久挂死。
2. **`src/task-center/local-executor.ts`（agy 轮次耗时补全）**：已结束轮次缺少 `round.durationMs` 时，利用 `round-snapshots.json` 中落盘的 `snapshot.at` 与 `round.inputs[0].at` 差值补算 `durationMs`。
3. **`desktop/src/ui/cockpit.ts`（已结束轮次防倒计/狂飙）**：仅在 `running === true` 时使用 `Date.now() - start` 动态计时；已结束轮次若仍无 `durationMs`，仅显示「执行过程」，不再用当前时钟拼出虚假的跨小时耗时。

## 全仓库同类问题排查与一并修复

围绕「子进程泄漏 / 事件循环挂死 / 缺少 error 监听 / 超时仅 SIGTERM / 已结束项误用 `Date.now()`」对 `src/`、`desktop/src/`、`docker/`、`scripts/`、`tests/` 进行了全量审计：

### 已确认并修复（生产代码 4 处）

1. **`docker/worker/agent-os-relay`**：`cli` 启动失败（同步抛错 `EPERM`/`EINVAL` 或异步 `error` 事件 `ENOENT`/`EACCES`，`cli.pid` 为空）或孙进程占住 stdout 管道导致 `close` 迟迟不触发时，原代码会直接崩溃或卡死且不写 `state.json` 的 `exitedAt`/`error`。已将 `spawn()` 纳入 `try/catch` 并抽离 `finalizeExit()`：`!cli?.pid` 时立即落盘 `neverSpawned: true` + `exitedAt` + `error` 并退出 1；`SIGTERM` → 2s `SIGKILL` 后追加 1s 兜底强制落盘退出。
2. **`src/task-center/docker-executor.ts` 与 `src/task-center/worker-daemon.ts`**：`docker.followLogs()` 仅监听 `proc.once('close')`，缺少 `proc.once('error')`，若 `docker` 子进程拉起失败会触发未捕获异常或令 `await closed` 永久挂起。已补齐 `error` 监听、关闭 readline 接口并在 `follow`/`run` 中清晰抛错。
3. **`src/task-center/session-model.ts`（4 处探针）与 `src/task-center/session-skills.ts`（`runJsonLineSubprocess`）**：模型/技能 CLI 探针结束或超时时仅发 `SIGTERM`，既不升级 `SIGKILL`，也不销毁 `stdout`、不 `unref()`，且缺 `child.stdin.on('error')` 防 `EPIPE`。已统一补充 `EPIPE` 防护、销毁管道、`1.5s SIGKILL` 兜底及 `child.unref()` / `timer.unref()`。
4. **`src/cli/runner.ts`**：超时或取消时 `killCli(child)` 在 POSIX 下仅发 `SIGTERM`，若子进程忽略 `SIGTERM` 会永久阻塞。已补充 `child.stdin.on('error')` 及 5s 后升级 `SIGKILL` 的 `.unref()` 兜底定时器。

### 已核查无同类问题的模块

- **`Date.now()` 计时展示**：全量核查 `desktop/src/`（`lobby.ts`、`ui/cockpit.ts`、`ui/machines.ts`、`ui/setup.ts`、`ui/dom.ts`），除已修复的 `cockpit.ts:284` 外，其余仅用于活跃进行中/等待中条目或相对时间展示，无已结束条目继续狂飙问题。
- **后台定时器**：`scheduler.ts`（`watchdog`）、`remote-executor.ts`（`watch`）、`session-model.ts` / `session-skills.ts`（`watchTimer`/`periodicTimer`）均在 `finally`/`stop()` 正确清理或已 `.unref()`。
- **测试夹具备注**：部分集成测试中的 `new Promise(resolve => server.listen(0, '127.0.0.1', resolve))` 未附带 `error` 监听，仅在禁止绑定端口的受限沙箱环境下才会拖慢失败提示，生产路径（`worker-daemon.ts` 等）均已正确监听 `error`。

## 验证

- `pnpm build` 与 `pnpm --filter agent-os-desktop build` 通过；
- 补充 `agent-os-relay` 启动失败（`ENOENT`）回执与退出回归测试、`sessionRoundsHtml` 已结束轮次耗时回归测试，以及驾驶舱 / runner / model / skills 相关测试全部通过。

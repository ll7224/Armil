#!/usr/bin/env bash
# PC-07（#148）CLI 接管能力核实：在 Worker 镜像里，用假模型逐项验证三个 CLI 的
# 运行中输入、工具审批交给客户端、中断当前一轮、跨容器恢复会话。不联网、不调用真实模型。
# 用法：scripts/probes/pc07/run.sh [镜像]（缺省 agent-os-worker:latest）。CLI 升级后重跑，对照
# docs/superpowers/specs/2026-11-11-pc07-cli-takeover-verification.md 的结论。
set -euo pipefail
IMAGE="${1:-agent-os-worker:latest}"
HERE="$(cd "$(dirname "$0")" && pwd)"
SECCOMP="$(cd "$HERE/../../.." && pwd)/docker/worker/seccomp-codex.json"
# 启用 AppArmor 的 Linux 上，Codex 要用专用规则 agent-os-codex（#170，安装见 docs/deployment.md）
SECURITY=(--security-opt "seccomp=$SECCOMP")
if docker info --format '{{json .SecurityOptions}}' | grep -q 'name=apparmor'; then SECURITY+=(--security-opt apparmor=agent-os-codex); fi
WORK="$(mktemp -d /tmp/pc07-probe.XXXXXX)"
mkdir -p "$WORK/work" "$WORK/home" "$WORK/fresh"
chmod -R 777 "$WORK"
echo "镜像 ${IMAGE}；中间文件在 ${WORK}"
docker run --rm --entrypoint sh "$IMAGE" -c 'claude --version; codex --version; gemini --version'

# 每个实验一个新容器：断网、假模型在容器内 127.0.0.1:9001；HOME 可选持久目录（home）或全新目录（fresh）
probe() {
  local home="$1" script="$2"; shift 2
  docker run --rm --network none "${SECURITY[@]}" -v "$HERE":/probe:ro -v "$WORK/work":/work -v "$WORK/$home":/home/node \
    -e ANTHROPIC_BASE_URL=http://127.0.0.1:9001 -e ANTHROPIC_API_KEY=x -e CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 -e DISABLE_AUTOUPDATER=1 \
    -e OPENAI_API_KEY=x -e GEMINI_API_KEY=x -e GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:9001 -e AGENT_OS_GEMINI_MODEL=gemini-test -e AGENT_OS_GEMINI_SMALL_MODEL=gemini-test \
    "$@" --entrypoint sh "$IMAGE" -c "mkdir -p /work/repo && cd /work/repo && git init -q . 2>/dev/null; $script" 2>&1 | grep -v unrecognized_model || true
}
START='node /probe/fake-model.js & sleep 1;'

echo; echo "== E1 Claude Code：stream-json 运行中追加输入"
probe home "LOG=/work/e1.jsonl $START node /probe/e1-claude-stdin.js" | grep -E '追加|tool_use|assistant|result|exit'
echo; echo "== E2 Claude Code：跨容器恢复（--session-id / --resume）"
probe home "LOG=/work/e2a.jsonl $START claude -p 'CODEWORD-ALPHA' --session-id 5b1d7c1e-0b7a-4c55-9b0e-3a7f2f0c0a01 --model claude-test >/dev/null; echo 第一轮完成"
probe home "LOG=/work/e2b.jsonl $START mkdir -p /work/other && cd /work/other && claude -p 'codeword?' --resume 5b1d7c1e-0b7a-4c55-9b0e-3a7f2f0c0a01 --model claude-test"
probe fresh "$START claude -p 'codeword?' --resume 5b1d7c1e-0b7a-4c55-9b0e-3a7f2f0c0a01 --model claude-test"
echo; echo "== E3 Claude Code：工具审批交给宿主（initialize + --permission-prompt-tool stdio）"
probe home "LOG=/work/e3.jsonl $START INIT=1 PROMPT_ARGS='--permission-prompt-tool stdio' DECISION=deny node /probe/e3-claude-permission.js" -e 'TOOL_CMD=echo written > /work/repo/out.txt' | grep -E 'control_request|tool_result|result'
echo; echo "== E6 Claude Code：interrupt 后同一进程继续"
probe home "LOG=/work/e6.jsonl $START node /probe/e6-claude-interrupt.js" | grep -E 'interrupt|result|同一进程|exit'
echo; echo "== E4 Codex：app-server turn/steer、命令审批、thread/resume"
probe home "LOG=/work/e4.jsonl $START MODE=steer node /probe/e4-codex-app-server.js" | grep -E 'steer|userMessage|commandExecution|turn/completed'
probe home "LOG=/work/e4.jsonl $START MODE=approve DECISION=decline node /probe/e4-codex-app-server.js" -e 'TOOL_CMD=echo written > out.txt' | grep -E '服务端请求|回答|commandExecution.*(declined|completed)'
probe home "LOG=/work/e4r.jsonl $START MODE=resume THREAD=\$(cat /work/thread-steer) node /probe/e4-codex-app-server.js" | grep -E 'resumed|turn/completed|错误'
probe fresh "$START MODE=resume THREAD=\$(cat /work/thread-steer) node /probe/e4-codex-app-server.js" | grep -E 'resumed|错误' | head -1
echo; echo "== E5 Gemini CLI：ACP 运行中再发 prompt、未放行工具的审批、session/load"
probe home "LOG=/work/e5.jsonl $START MODE=steer node /probe/e5-gemini-acp.js" | grep -E '>>>|tool_call|session/prompt'
probe home "GEMINI_TOOL=web_fetch LOG=/work/e5p.jsonl $START MODE=permission DECISION=reject node /probe/e5-gemini-acp.js" | grep -E '客户端被请求|可选|回答|tool_call_update'
probe home "LOG=/work/e5l.jsonl $START MODE=load SESSION=\$(cat /work/session-steer) node /probe/e5-gemini-acp.js" | grep -E 'session/load|user_message_chunk' | head -4
probe fresh "$START MODE=load SESSION=\$(cat /work/session-steer) node /probe/e5-gemini-acp.js" | grep -E '错误' | head -1

echo; echo "== 模型请求核对（以 CLI 实际发出的请求为准）"
node - "$WORK/work" <<'JS'
const fs = require('fs'); const dir = process.argv[2];
const reqs = f => fs.existsSync(`${dir}/${f}`) ? fs.readFileSync(`${dir}/${f}`, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const has = (f, s) => reqs(f).some(r => JSON.stringify(r.body).includes(s));
const rows = [
  ['E1 Claude 运行中输入并入同一轮', has('e1.jsonl', 'STEER-2') && reqs('e1.jsonl').length === 2],
  ['E2 Claude 跨容器恢复带上一轮', has('e2b.jsonl', 'CODEWORD-ALPHA')],
  ['E4 Codex turn/steer 并入同一轮', reqs('e4.jsonl').some(r => JSON.stringify(r.body).includes('STEER-2') && JSON.stringify(r.body).includes('function_call_output'))],
  ['E4 Codex 跨容器恢复带上一轮', has('e4r.jsonl', 'CODEWORD-ALPHA')],
  ['E5 Gemini 再发 prompt 是打断后新开一轮', has('e5.jsonl', 'interrupted before it completed') && has('e5.jsonl', 'STEER-2')],
  ['E5 Gemini session/load 带上一轮', has('e5l.jsonl', 'CODEWORD-ALPHA')],
];
for (const [name, ok] of rows) console.log(`${ok ? '✅' : '❌'} ${name}`);
JS

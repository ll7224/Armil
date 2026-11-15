/**
 * 执行中的 Agent 在做什么（偃师大厅 L6 的第一步：旁观）。
 *
 * 把一次尝试的容器日志按引擎解析成按时间排列的步骤：Agent 说的话、读写了哪些文件、跑了什么命令、
 * 成功还是失败，以及最后的结论。与执行器用同一套解析器（docker-executor 的 parserFor），语义一致。
 *
 * 日志解析本身只读；运行中输入、接管与工具审批（PC-07，#148）经 http.ts 的阶段接口，不能接管时接口写明原因，
 * 不退回高权限的宿主机终端。设计见 docs/superpowers/specs/2026-11-12-lobby-design.md 第 8 节。
 */
import type { AgentEngine } from './config.js';
import { parserFor } from './docker-executor.js';
import { codexTurnSignal } from './codex-live.js';
import { TurnTracker } from './live-input.js';

/** 一步：说话、工具调用（含状态）、结论或错误，以及被接管的人打断的一轮（PC-07） */
export type ActivityStep =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; id: string; label: string; detail?: string; status: 'running' | 'ok' | 'failed' }
  | { kind: 'result'; text: string }
  | { kind: 'error'; text: string }
  | { kind: 'interrupted' };

/** 核心没有运行中输入通道时，接管不可用的原因（PC-07 只支持本机 Docker 执行的 Claude Code 与 Codex） */
export const TAKEOVER_UNAVAILABLE = '接管只支持本机 Docker 执行的 Claude Code 与 Codex，且需要核心打开运行中输入（worker.liveInput）；需要改变方向时给任务追加执行要求或交给总管';

/** 单条文字最多保留的字数：完整内容在原始日志里 */
const MAX_TEXT = 4000;

/**
 * Claude Code 的 stream-json 里 Agent 说的话（适配器只产出工具与结论事件，这里补上文字）。
 * 其他引擎的过程文字由各自的结论给出。
 */
function claudeText(line: string): string[] {
  try {
    const event = JSON.parse(line) as { type?: string; message?: { content?: Array<{ type?: string; text?: unknown }> } };
    if (event.type !== 'assistant' || !Array.isArray(event.message?.content)) return [];
    return event.message!.content!.flatMap(block => (block.type === 'text' && typeof block.text === 'string' && block.text.trim() ? [block.text.trim()] : []));
  } catch {
    return [];
  }
}

/**
 * 解析一次尝试的日志。
 * @param engine Agent 的引擎；direct / core 没有容器日志，按 Claude Code 解析也不会产生步骤
 */
export function parseActivity(engine: AgentEngine, text: string): ActivityStep[] {
  const parse = parserFor(engine);
  const steps: ActivityStep[] = [];
  const tools = new Map<string, Extract<ActivityStep, { kind: 'tool' }>>();
  // 被打断的一轮不是执行出错：按日志顺序认出来，记成「你打断了这一步」（Codex 直接标为 interrupted）
  const turns = engine === 'claude-code' ? new TurnTracker() : engine === 'codex' ? new TurnTracker(codexTurnSignal) : undefined;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    if (engine === 'claude-code') for (const said of claudeText(line)) steps.push({ kind: 'text', text: said.slice(0, MAX_TEXT) });
    if (turns?.line(line)?.interrupted) { steps.push({ kind: 'interrupted' }); continue; }
    for (const event of parse(line)) {
      if (event.type === 'tool_start') {
        const step: Extract<ActivityStep, { kind: 'tool' }> = { kind: 'tool', id: event.toolUseId, label: event.label, ...(event.detail ? { detail: event.detail } : {}), status: 'running' };
        tools.set(event.toolUseId, step);
        steps.push(step);
      } else if (event.type === 'tool_end') {
        const step = tools.get(event.toolUseId);
        if (step) step.status = event.failed ? 'failed' : 'ok';
      } else if (event.type === 'result') {
        if (event.answer.trim()) steps.push({ kind: 'result', text: event.answer.trim().slice(0, MAX_TEXT) });
      } else if (event.type === 'error') {
        steps.push({ kind: 'error', text: event.message.slice(0, MAX_TEXT) });
      }
    }
  }
  return steps;
}

/**
 * 激活会话 SSE 流的增量补丁（NX-02 复审修正）：轮内推送只带相对「这条流上一帧」变化的部分。
 *
 * 以前每次 session.patch 都整轮重发，工具输出是完整值：一条命令累积 2MB 输出时，流每秒 16 次、共约 35MB，
 * 核心与桌面端都要反复序列化 / 解析同一段输出。现在按步骤 id 比较：
 * - 元数据（名称、状态、参数等，不含 text / output）没变时只给 `same`；
 * - text / output 在流式输出时只会追加：变长且以上一帧为前缀时只给追加的部分（`textAppend` / `outputAppend`，带起点），
 *   没变给 `keepText` / `keepOutput`，其他变化给完整值。
 * 桌面端按 desktop/src/cockpit.ts 的 mergeStreamRound 还原；对不上（例如本地没有上一帧的内容）时整条流重连拿快照。
 * 纯函数，不读文件、不碰网络。
 */
import type { SessionRound, SessionStep } from './session.js';

/** 追加的一段：从 at（上一帧已有的长度）起接上 value */
export interface StreamAppend { at: number; value: string }

/** 一个步骤的增量：id 必有，其余按变化给出 */
export interface SessionStepPatch {
  id: string;
  /** 元数据（kind / name / input / status 等）与上一帧相同，沿用桌面端已有的 */
  same?: true;
  kind?: SessionStep['kind'];
  name?: string;
  input?: Record<string, unknown>;
  status?: SessionStep['status'];
  text?: string;
  textAppend?: StreamAppend;
  keepText?: true;
  output?: string;
  outputAppend?: StreamAppend;
  keepOutput?: true;
}

/** 一轮的增量：轮次本身的字段（输入、状态、结论等，都不大）照常给出，步骤按 SessionStepPatch */
export type SessionRoundPatch = Omit<SessionRound, 'steps'> & { steps: SessionStepPatch[] };

/** 这条流上一帧送出的这一轮：按步骤 id 记下元数据的序列化与 text / output 的原值（字符串不可变，只存引用） */
export interface StreamRoundBaseline {
  number: number;
  meta: string;
  steps: Map<string, { meta: string; text?: string; output?: string }>;
}

/** 步骤 input 对象（只读替换，不原地修改）的序列化缓存：避免 500+ 步骤长轮次每 50ms 反复 stringify 同一份参数 */
const stepInputJsonCache = new WeakMap<Record<string, unknown>, string>();

function cachedInputJson(input: Record<string, unknown> | undefined): string {
  if (!input) return '';
  const hit = stepInputJsonCache.get(input);
  if (hit !== undefined) return hit;
  const serialized = JSON.stringify(input);
  stepInputJsonCache.set(input, serialized);
  return serialized;
}

function stepMeta(step: SessionStep): string {
  return `${step.id}\0${step.kind}\0${step.name}\0${step.status ?? ''}\0${cachedInputJson(step.input)}`;
}

function roundMeta(round: SessionRound): string {
  const { steps: _steps, ...meta } = round;
  return JSON.stringify(meta);
}

/** 由一轮的完整内容得出基线（发快照或完整一轮之后调用） */
export function roundBaseline(round: SessionRound): StreamRoundBaseline {
  return {
    number: round.number,
    meta: roundMeta(round),
    steps: new Map(round.steps.map(step => [step.id, {
      meta: stepMeta(step),
      ...(step.text !== undefined ? { text: step.text } : {}),
      ...(step.output !== undefined ? { output: step.output } : {}),
    }])),
  };
}

/** 一个字符串字段相对上一帧的变化：没变 / 只追加 / 整段替换 / 清空 */
function fieldPatch(previous: string | undefined, next: string | undefined, name: 'text' | 'output'): Partial<SessionStepPatch> {
  const keep = name === 'text' ? 'keepText' : 'keepOutput';
  const append = name === 'text' ? 'textAppend' : 'outputAppend';
  if (next === undefined) return {};
  if (previous === next) return { [keep]: true };
  if (previous !== undefined && next.length > previous.length && next.startsWith(previous)) {
    return { [append]: { at: previous.length, value: next.slice(previous.length) } };
  }
  return { [name]: next };
}

/**
 * 算出这一轮相对上一帧的增量。
 * @param baseline 这条流上一帧送出的这一轮；轮次号不同或没有时按全新一轮处理（所有字段给完整值）
 * @returns patch 要发的增量；changed 为 false 表示与上一帧完全相同（不必发）；next 是发出后的新基线
 */
export function diffStreamRound(baseline: StreamRoundBaseline | undefined, round: SessionRound): { patch: SessionRoundPatch; changed: boolean; next: StreamRoundBaseline } {
  const next = roundBaseline(round);
  const base = baseline?.number === round.number ? baseline : undefined;
  let changed = !base || base.meta !== next.meta || base.steps.size !== round.steps.length;
  const ids = base ? [...base.steps.keys()] : [];
  const steps = round.steps.map((step, index): SessionStepPatch => {
    const previous = base?.steps.get(step.id);
    const current = next.steps.get(step.id)!;
    if (ids[index] !== step.id) changed = true;
    const sameMeta = previous?.meta === current.meta;
    const text = fieldPatch(previous?.text, step.text, 'text');
    const output = fieldPatch(previous?.output, step.output, 'output');
    if (!sameMeta || !text.keepText && step.text !== undefined || !output.keepOutput && step.output !== undefined) changed = true;
    // 上一帧有值、这一帧没有：给出完整元数据并明确不带该字段（桌面端不会沿用旧值）
    if ((previous?.text !== undefined && step.text === undefined) || (previous?.output !== undefined && step.output === undefined)) changed = true;
    const { text: _text, output: _output, ...meta } = step;
    return { ...(sameMeta ? { id: step.id, same: true as const } : meta), ...text, ...output };
  });
  const { steps: _steps, ...roundFields } = round;
  return { patch: { ...roundFields, steps }, changed, next };
}

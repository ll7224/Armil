/**
 * 交接说明的分层提纯（NX-05 方式 A）：本会话交接、带摘要新开会话与一键转交（CK-09）共用。
 *
 * 以前把最近若干轮的完整对话（最多 24k 字符）和整份 diff（最多 20k 字符）原样塞进首条输入，长会话交接容易撑满目标模型的上下文。
 * 现在按信息价值分层，总长度不超过 budget（开场说明除外，那几行由核心生成、很短）：
 * 1. 必留：开场说明、本轮要求、会话目标、最新结论，各有上限；角色设定等附加小节、文件清单、未送达输入也各有上限；
 * 2. 最近 2 轮给出用户输入与回复的较完整内容，更早的轮次每轮压成一条摘要（用户说了什么 → 得到什么结论）；
 * 3. 改动只给文件清单与增删行数；diff 不超过 120 行且不超过 3,000 字符时内嵌，否则给出逐文件按需查看的命令；
 * 4. 对话一节拿剩下的预算：先丢最早的轮次摘要，再收紧最近轮次的篇幅，最后整节截断并注明。
 * 纯函数：不读文件、不调 git，输入由调用方准备好，便于单测。
 */
import type { SessionInput, SessionRound } from './session.js';
import { sizeLabel, type AttachmentMeta } from './attachments.js';

/** 交接说明的总字符上限（约 5k～8k token），留足目标模型的工作空间 */
export const HANDOFF_BRIEFING_BUDGET = 16_000;
/** diff 不超过这么多行时内嵌，否则只给按需查看的命令 */
export const HANDOFF_PATCH_MAX_LINES = 120;
/** 详细展示的最近轮次数 */
const DETAILED_ROUNDS = 2;
/** 详细轮次里单条用户输入 / 回复的上限 */
const DETAILED_INPUT_CHARS = 3_000;
const DETAILED_REPLY_CHARS = 4_000;
/** 更早轮次摘要里用户输入 / 结论各取多少字 */
const DIGEST_INPUT_CHARS = 200;
const DIGEST_REPLY_CHARS = 400;
/** 会话目标、最新结论、每个附加小节（如角色设定）的上限 */
const GOAL_CHARS = 2_500;
const CONCLUSION_CHARS = 3_500;
const EXTRA_SECTION_CHARS = 1_200;
/** 文件清单最多占多少字符（超出的只报个数） */
const FILE_LIST_CHARS = 2_000;
/** 内嵌 diff 的字符上限：行数不多但单行很长（压缩过的文件）时也不内嵌 */
const PATCH_MAX_CHARS = 3_000;
/** 未送达输入：每条与合计的上限 */
const PENDING_ITEM_CHARS = 1_000;
const PENDING_TOTAL_CHARS = 2_000;

/** 一个改动文件：与快照的 diffFiles 同形 */
export interface BriefingFile { status: string; path: string; additions: number; deletions: number; binary?: boolean }

export interface BriefingInput {
  /** 开场的几段（标题、来源说明、本轮要求等），原样放在最前面 */
  intro: string[];
  goal: string;
  /** 目标一节的标题；缺省「会话目标」 */
  goalTitle?: string;
  /** 交给目标 Agent 的轮次（已按需要截取，例如只给它离开期间的） */
  rounds: readonly SessionRound[];
  pendingInputs: readonly SessionInput[];
  /** 每轮回复的说话人 */
  speaker: (round: SessionRound) => string;
  /** 随交接附上的附件 id；不在其中的附件标「未随转交附上」 */
  handedOffIds: ReadonlySet<string>;
  /** 对话一节的标题，如「最近对话记录」「你离开期间的对话」 */
  conversationTitle: string;
  /** 没有轮次时这一节的文字 */
  emptyConversation?: string;
  conclusion: string;
  conclusionTitle?: string;
  /** 额外的固定小节（如「源角色设定」），放在对话之前；正文超过上限时截断并注明 */
  extraSections?: Array<{ title: string; body: string }>;
  /** 改动；undefined 表示不是 Git 仓库或没有基线 */
  changes?: {
    /** 相对哪个提交，如「相对会话起点 abc123」 */
    label: string;
    files: readonly BriefingFile[];
    /** 完整 patch；太大读不出时为 undefined */
    patch?: string;
    /** 按文件查看改动的命令前缀，后面接 `-- <路径>`，如 `git diff <base>` */
    diffCommand: string;
  };
  /** 不是 Git 仓库时的说明 */
  noChangesNote?: string;
  budget?: number;
}

/** 用足够长的反引号围起一段文字，内容里的反引号不会提前结束代码块 */
export function markdownBlock(text: string, language = ''): string {
  let length = 3; for (const match of text.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
  const fence = '`'.repeat(length); return `${fence}${language}\n${text}\n${fence}`;
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n…（内容较长，已截断）`;
}

/** 摘要用：压成一行再截断 */
function oneLine(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`;
}

export function handoffStateLabel(state: SessionRound['state']): string {
  switch (state) {
    case 'review': return '声明完成，待验收';
    case 'question': return '等待用户回答';
    case 'interrupted': return '这一轮已中断';
    case 'accepted': return '已验收';
    case 'elsewhere': return '在别处继续';
    case 'running': return '运行中';
    default: return '轮次已结束，尚未声明完成';
  }
}

function attachmentsLine(attachments: readonly AttachmentMeta[] | undefined, handedOffIds: ReadonlySet<string>): string {
  if (!attachments?.length) return '';
  const items = attachments.map(att => `${att.name}（${att.mediaType}，${sizeLabel(att.size)}${handedOffIds.has(att.id) ? '' : '，未随转交附上'}）`);
  return `\n[附件：${items.join('、')}]`;
}

/** 一轮的回复：优先结论，没有时取这一轮的说明文字 */
function replyOf(round: SessionRound): string {
  return round.conclusion?.trim() || round.steps.filter(step => step.kind === 'text' && step.text?.trim()).map(step => step.text!.trim()).join('\n\n');
}

function roundHeading(round: SessionRound, speaker: string): string {
  const user = round.source === 'terminal' ? '你（终端）' : '你';
  return `### 第 ${round.number} 轮（${user} → ${speaker} · ${handoffStateLabel(round.state)}）`;
}

function inputBody(round: SessionRound, input: SessionInput, index: number, briefing: BriefingInput, limit: number, digest: boolean): string {
  const trimmed = input.text.trim();
  if (round.number === 1 && index === 0 && trimmed === briefing.goal.trim()) return `（同上方「${briefing.goalTitle ?? '会话目标'}」）`;
  if (!trimmed) return '（仅附件）';
  return digest ? oneLine(trimmed, limit) : clip(trimmed, limit);
}

/** 最近轮次：用户输入与回复的较完整内容 */
function detailedRound(round: SessionRound, input: BriefingInput, scale: number): string {
  const speaker = input.speaker(round);
  const user = round.source === 'terminal' ? '你（终端）' : '你';
  const inputs = round.inputs.map((item, index) =>
    `**${user}**：\n${inputBody(round, item, index, input, Math.round(DETAILED_INPUT_CHARS * scale), false)}${attachmentsLine(item.attachments, input.handedOffIds)}`);
  const reply = replyOf(round);
  return [roundHeading(round, speaker), ...inputs,
    `**${speaker}**（${handoffStateLabel(round.state)}）：\n${reply ? clip(reply, Math.round(DETAILED_REPLY_CHARS * scale)) : '（该轮没有文字回复）'}`].join('\n\n');
}

/** 更早轮次：一条摘要 */
function digestRound(round: SessionRound, input: BriefingInput): string {
  const speaker = input.speaker(round);
  const asked = round.inputs.map((item, index) => `${inputBody(round, item, index, input, DIGEST_INPUT_CHARS, true)}${attachmentsLine(item.attachments, input.handedOffIds)}`).join(' / ') || '（无输入）';
  const reply = replyOf(round);
  return `${roundHeading(round, speaker)}\n你：${asked}\n${speaker}：${reply ? oneLine(reply, DIGEST_REPLY_CHARS) : '（该轮没有文字回复）'}`;
}

/** 未送达的输入：总是保留（是还没处理的要求），每条与合计都有上限，超出的只报条数 */
function pendingBlock(input: BriefingInput): string {
  if (!input.pendingInputs.length) return '';
  const parts = ['### 未送达的用户输入（中断前队列）'];
  let used = 0;
  for (const [index, item] of input.pendingInputs.entries()) {
    const trimmed = item.text.trim();
    const text = `**你**（未送达）：\n${trimmed ? clip(trimmed, PENDING_ITEM_CHARS) : '（仅附件）'}${attachmentsLine(item.attachments, input.handedOffIds)}`;
    if (index > 0 && used + text.length > PENDING_TOTAL_CHARS) {
      parts.push(`…另有 ${input.pendingInputs.length - index} 条未送达的输入因长度限制省略`);
      break;
    }
    parts.push(text);
    used += text.length;
  }
  return parts.join('\n\n');
}

/** 整节超出预算时截断并注明（对话一节在外面才包代码块，截断不会弄坏栅栏） */
function fit(text: string, budget: number): string {
  const note = '\n…（对话记录因长度限制截断，细节以文件与 git 历史为准）';
  if (text.length <= budget) return text;
  return budget > note.length + 40 ? `${text.slice(0, budget - note.length)}${note}` : note.trim();
}

/**
 * 对话一节：最近轮次详细、更早轮次摘要，超出 budget 时先丢最早的摘要，再把最近轮次的篇幅减半。
 * @returns 这一节的正文（不含标题）
 */
function conversationSection(input: BriefingInput, budget: number): string {
  if (!input.rounds.length && !input.pendingInputs.length) return fit(input.emptyConversation ?? '（没有对话记录）', budget);
  const pending = pendingBlock(input);
  const detailedFrom = Math.max(0, input.rounds.length - DETAILED_ROUNDS);
  const scales = [1, 0.5, 0.25, 0.1];
  for (const scale of scales) {
    const detailed = input.rounds.slice(detailedFrom).map(round => detailedRound(round, input, scale));
    let used = [...detailed, pending].reduce((sum, text) => sum + text.length + 2, 0);
    if (used > budget && scale !== scales.at(-1)) continue;
    const digests: string[] = [];
    for (let i = detailedFrom - 1; i >= 0; i--) {
      const text = digestRound(input.rounds[i], input);
      if (used + text.length + 2 > budget) break;
      digests.unshift(text);
      used += text.length + 2;
    }
    const omitted = detailedFrom - digests.length;
    const rounds = [
      ...(omitted > 0 ? [`（较早第 ${input.rounds[0].number}～${input.rounds[omitted - 1].number} 轮对话因长度限制省略）`] : []),
      ...digests,
      ...detailed,
    ].join('\n\n');
    // 未送达的输入按时间放在最后，但不参与截断：它是还没处理的要求，篇幅再紧也要留着
    return [fit(rounds, Math.max(0, budget - (pending ? pending.length + 2 : 0))), pending].filter(Boolean).join('\n\n');
  }
  return '';
}

/** 改动一节：文件清单 + 小 diff 内嵌或按需查看的命令 */
function changesSections(changes: NonNullable<BriefingInput['changes']>): string[] {
  const { files } = changes;
  const listed: string[] = [];
  let used = 0;
  for (const [index, file] of files.entries()) {
    const line = `${file.status} ${JSON.stringify(file.path)} +${file.additions} −${file.deletions}${file.binary ? '（二进制）' : ''}`;
    if (used + line.length + 1 > FILE_LIST_CHARS) { listed.push(`…另有 ${files.length - index} 个文件，可运行 ${changes.diffCommand} --stat 查看`); break; }
    listed.push(line);
    used += line.length + 1;
  }
  const totals = files.reduce((sum, file) => ({ additions: sum.additions + file.additions, deletions: sum.deletions + file.deletions }), { additions: 0, deletions: 0 });
  const fileList = files.length ? `${files.length} 个文件，+${totals.additions} −${totals.deletions}\n${listed.join('\n')}` : '没有文件改动';
  const lines = changes.patch === undefined ? Infinity : changes.patch.split('\n').length;
  const embed = changes.patch !== undefined && lines <= HANDOFF_PATCH_MAX_LINES && changes.patch.length <= PATCH_MAX_CHARS;
  const patchSection = !files.length ? []
    : embed
      ? [`## 改动\n${markdownBlock(changes.patch || '没有文本差异', 'diff')}`]
      : [[
          `diff 过大，未内嵌（${Number.isFinite(lines) ? `共 ${lines} 行，` : ''}超过 ${HANDOFF_PATCH_MAX_LINES} 行或 ${PATCH_MAX_CHARS} 字符）。需要时按文件查看：`,
          markdownBlock([
            ...files.filter(file => !file.binary).slice(0, 8).map(file => `${changes.diffCommand} -- ${JSON.stringify(file.path)}`),
            `${changes.diffCommand} --stat`,
          ].join('\n'), 'sh'),
        ].join('\n')];
  return [`## 累计改动清单（${changes.label}）\n${markdownBlock(fileList)}`, ...patchSection];
}

/** 按方式 A 生成交接说明；总长度不超过 budget（缺省 HANDOFF_BRIEFING_BUDGET；开场几行由核心生成，不在截断之列） */
export function buildHandoffBriefing(input: BriefingInput): string {
  const budget = input.budget ?? HANDOFF_BRIEFING_BUDGET;
  const fixed = [
    ...input.intro,
    `## ${input.goalTitle ?? '会话目标'}\n${markdownBlock(clip(input.goal, GOAL_CHARS))}`,
    ...(input.extraSections ?? []).map(section => `## ${section.title}\n${markdownBlock(clip(section.body, EXTRA_SECTION_CHARS))}`),
  ];
  const tail = [
    `## ${input.conclusionTitle ?? '最新结论'}\n${markdownBlock(clip(input.conclusion, CONCLUSION_CHARS))}`,
    ...(input.changes ? changesSections(input.changes) : [input.noChangesNote ?? '（当前目录不是 Git 仓库或尚无提交基线，无代码 diff）']),
  ];
  const overhead = [...fixed, ...tail].reduce((sum, text) => sum + text.length + 2, 0) + input.conversationTitle.length + 32;
  const conversation = conversationSection(input, Math.max(0, budget - overhead));
  return [...fixed, `## ${input.conversationTitle}\n${markdownBlock(conversation, 'markdown')}`, ...tail].join('\n\n');
}

/**
 * 方式 B 的接口（预留）：用轻量模型把对话提炼成交接单。返回的文字替换方式 A 的对话一节，目标、结论与改动仍按方式 A 给出。
 * 超时、抛错或返回空文字时调用方回退方式 A，交接不受影响。
 */
export interface HandoffSummarizer {
  summarize(request: { goal: string; conversation: string; conclusion: string; files: readonly BriefingFile[] }, signal: AbortSignal): Promise<string>;
}

/**
 * 有方式 B 时先试它，限时内拿到非空文字就用，否则回退方式 A。
 * @returns 交接说明，以及实际用的方式
 */
export async function briefingWithSummarizer(
  input: BriefingInput,
  summarizer: HandoffSummarizer | undefined,
  timeoutMs: number,
): Promise<{ text: string; method: 'rules' | 'model'; error?: string }> {
  const rules = buildHandoffBriefing(input);
  if (!summarizer || !input.rounds.length) return { text: rules, method: 'rules' };
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const conversation = conversationSection(input, input.budget ?? HANDOFF_BRIEFING_BUDGET);
    const summary = await Promise.race([
      summarizer.summarize({ goal: input.goal, conversation, conclusion: input.conclusion, files: input.changes?.files ?? [] }, controller.signal),
      new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error(`交接摘要超过 ${timeoutMs}ms`)); }, timeoutMs); }),
    ]);
    if (!summary.trim()) return { text: rules, method: 'rules', error: '交接摘要为空' };
    const budget = input.budget ?? HANDOFF_BRIEFING_BUDGET;
    // 未送达的用户输入是还没处理的要求，不交给模型改写，原样跟在摘要后面
    const pending = pendingBlock(input);
    const text = buildHandoffBriefing({ ...input, rounds: [], pendingInputs: [], conversationTitle: `${input.conversationTitle}（摘要）`,
      emptyConversation: [clip(summary.trim(), Math.round(budget / 2)), ...(pending ? [pending] : [])].join('\n\n') });
    return { text, method: 'model' };
  } catch (error) {
    return { text: rules, method: 'rules', error: (error as Error).message };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

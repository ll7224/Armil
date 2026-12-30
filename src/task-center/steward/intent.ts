import type { ProjectConfig } from '../config.js';
import type { StewardMessage } from './contract.js';

type Draft = StewardMessage['draft'];
type Project = Pick<ProjectConfig, 'id' | 'name'>;

const invisibleChars = /[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u3164\uFFA0]/u;
const invisibleCharsGlobal = /[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u3164\uFFA0]/gu;
const stripInvisible = (s: string) => s.replace(invisibleCharsGlobal, '');
export const hasInvisibleFormatChars = (s: string) => invisibleChars.test(s);
const explicitDispatchPrefix = /^\s*(?:直接派发|派发)\s*[：:]\s*/;

function classify(text: string): Draft['parts'][number]['kind'] {
  if (/^(引用|示例|举例|假设|别人说|历史记录|协作回传|例如|代码|转述)|先聊|聊聊|讨论|探讨|要不要|你觉得|怎么看|是否|[？?]$/.test(text))
    return 'discussion';
  if (/拆分|拆解|设计方案|做设计|先设计|只设计|开始设计|给.{0,8}方案|出.{0,4}方案|不写代码|不实施|别实现|先不动|仅设计|只出设计|只给设计/.test(text))
    return 'design';
  return /修|改|做|增加|新增|加上|加一?个|实现|支持|添加|移除|去掉|删|清(?:理|除|掉)|保留|处理|交给|跟踪|接手|优化|调整|开始|完成|整理|替换|验证|更新|升级|换成|解决|给我看|生成|补充|补上|重构|重写|排查|检查|测试|跑一遍|开发|创建|重启|翻译|合并|部署|让.{1,40}返回|^(请|把)|\b(?:fix|add|update|remove|delete|refactor|implement|build|create|optimize)\b/i.test(text)
    ? 'draft' : 'discussion';
}

// Project labels are data, never regular expressions. Keep offsets so the original, not a paraphrase,
// is available per project. The entire source belongs only to the steward conversation.
function mentions(text: string, projects: readonly Project[]) {
  const hits: { start: number; end: number; ids: string[] }[] = [];
  const labels = new Map<string, Set<string>>();
  for (const p of projects) for (const label of [p.name, p.id]) {
    const key = label.trim().toLowerCase();
    if (key) labels.set(key, (labels.get(key) ?? new Set()).add(p.id));
  }
  const lower = text.toLowerCase();
  for (const [key, ids] of labels) {
    for (let at = lower.indexOf(key); at !== -1; at = lower.indexOf(key, at + key.length)) {
      const end = at + key.length;
      if ((/^[a-z0-9]/.test(key) && /[a-z0-9]/.test(lower[at - 1] ?? ''))
        || (/[a-z0-9]$/.test(key) && /[a-z0-9]/.test(lower[end] ?? ''))) continue;
      hits.push({ start: at, end, ids: [...ids] });
    }
  }
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const result: typeof hits = [];
  for (const hit of hits) if ((result.at(-1)?.end ?? 0) <= hit.start) result.push(hit);
  return result;
}

const hasText = /[^\s，。！？；,;.!?]/;
const parallel = /^(?:项目)?\s*(?:和|与|、|以及|及|跟|&)\s*$/;
const commonLead = /^(?:共同|两者|两项|两边|上面|上述|以上|以下|每个项目|各项目|各自|两个项目|所有项目|全部|均|一律|都|上午除非|不要打扰)/;
const ambiguousLimit = /^(?:只|仅)(?:改|动|修改|调整|限于)(?:这|那|该|当前)(?:一?个)?(?:页面|文件|项目|模块)$/;
const negativeLead = /^(?:请)?(?:不|别|禁止|严禁|勿|无需|避免)/;
const unclearProjects = '同句提及多个项目且归属关系不明确，请分开交代';
const unclearEngine = '检测到引擎要求但未能准确解析，请明确指定后重试';

// Blank references without moving offsets. A third-party report extends across commas until an
// explicit change of speaker or a sentence boundary. The original still counts for outbound scope.
function instructionText(text: string): string {
  const blank = (s: string) => ' '.repeat(s.length);
  const prose = text
    .replace(/^[ \t]*(?:>|\||[-*]\s*\[[xX]\]|#{1,6}\s+|\d+\.\s+).*$/gm, blank)
    .replace(/~~[\s\S]*?(?:~~|$)|\*\*[^*\n]+\*\*/g, blank)
    .replace(/```[\s\S]*?(?:```|$)|`[^`]*?(?:`|$)|“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)|‘[^’]*(?:’|$)|(?<![a-z0-9])'[^']*(?:'|$)/gi, blank)
    .replace(/[(（][^）)]*(?:[）)]|$)|【[^】]*(?:】|$)|《[^》]*(?:》|$)|\[[^\]]*(?:\]|$)|<([a-z][\w:-]*)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, blank);

  let reported = false;
  return prose.replace(/[^。！？!?；，,;\n]+|[。！？!?；;\n]/g, part => {
    if (/^[。！？!?；;\n]$/.test(part)) {
      reported = false;
      return part;
    }
    const explicitSelf = part.match(/^\s*我(?:们)?(?:再|想|先|顺便|补充|再补充)?说(?:一遍|一次|一下)?\s*[：:]/);
    if (explicitSelf) {
      reported = false;
      return blank(explicitSelf[0]) + part.slice(explicitSelf[0].length);
    }
    if (!reported) {
      const discourse = part.match(/^\s*(?:补充|再|先|简单|具体来?|总的来?|换句话)说(?:一遍|一次|一下)?\s*[：:]/);
      if (discourse) return blank(discourse[0]) + part.slice(discourse[0].length);
    }
    const lead = part.trimStart();
    const speaker = /^(?:别人|同事|客户)说(?!明|的(?!\s*[：:])|过|法)|^[^：:]{1,32}(?:说(?:了|道)?(?=\s|[：:,，]|$)|说的(?=\s*[：:])|表示|觉得|认为|让我|想让|要求(?=\s|[：:]|$)|提出|希望|建议(?=\s|[：:,，]|$)|交代|催)|^(?:他|她|对方|老板|老[\p{Script=Han}]|小[\p{Script=Han}]|大[\p{Script=Han}]|产品经理|领导|运营|甲方)(?:让|要|说|催|[：:])|^客户(?:让|要|[：:])|^(?:据[^：:]{1,20}|按.{1,20}的意思|听.{1,10}的(?:[，,]|$)|群里的意思是|群里有人|经理的原意|用户反馈|上次会议决定)/u;
    const document = /^(?:引用|举例|示例|假设|历史记录|历史消息|协作回传|例如|代码|转述|会议纪要|工单|需求单|昨日计划|日志|标题|周报|计划|待办|TODO)\s*[：:]|(?:邮件|README|更新日志|微信里).{0,6}(?:写着|提到)|(?:Issue\s*标题|任务标题|提交信息)\s*(?:[：:]|是|为)/i;
    if (speaker.test(lead) || document.test(lead)) reported = true;
    return reported ? blank(part) : part;
  });
}

const builtinEngines = new Map([
  ['codex', 'codex'], ['claude', 'claude-code'], ['claude-code', 'claude-code'], ['claude code', 'claude-code'],
  ['agy', 'agy'], ['antigravity', 'agy'], ['gemini', 'gemini-cli'], ['gemini-cli', 'gemini-cli'],
]);
type Preferences = { requested: Set<string>; excluded: Set<string>; unclear: boolean; featureMention: boolean };

const featureObjectAfterEngine = /^\s*(?:登录|报错|错误|图标|按钮|配置|页面|账号|账户|模型|接口|状态|提示|样式|日志|列表|弹窗|标题|文案|测试|连接|会话|卡片|切换|鉴权|超时|授权)/;
const actionBeforeFeatureEngine = /(?:修复|修好|解决|排查|增加|新增|加上|加一?个|添加|修改|更新|调整|优化|支持|去掉|移除|删除)\s*$/;

// Tokenize identifiers first: neither a tool name after 用 nor the "codex" in "my-codex" is an engine.
// Distinguish engine directives from product/UI feature names (“修复 Claude 登录报错” / “增加 Codex 图标”).
function extractEngines(clause: string, names: Map<string, string>, prefs: Preferences): string {
  let out = '', cursor = 0;
  for (const token of clause.matchAll(/\b(?:claude[ \t]+code(?![\w.-])|\w+(?:[.:-]+\w+)*)\b/gi)) {
    const engine = names.get(token[0].toLowerCase().replace(/\s+/g, ' '));
    if (!engine) continue;
    const left = clause.slice(cursor, token.index);
    cursor = token.index! + token[0].length;
    const right = clause.slice(cursor);
    const avoid = left.match(/(?:不(?:要|能|得|准|许)?|禁止|禁|别|勿|避免|排除)\s*(?:使用|采用|选用|用|交给|指派给|让|由|指定)?\s*$/);
    const deny = right.match(/^\s*(?:不行|不要|不用|别用|不能用|禁用|排除|免了)/);
    const use = left.match(/(?:使用|采用|选用|只用|仅用|用|交给|指派给|让|由|指定|只能|引擎\s*[：:])\s*$/);
    const lead = right.match(/^\s*(?:来(?:做|改|修|处理)吧?|负责|执行|处理|修复|修改|实现|调整|重构|开发)/);
    if (avoid || deny) {
      prefs.excluded.add(engine);
      if (right.slice(deny?.[0].length ?? 0).trim()) prefs.unclear = true;
      cursor += deny?.[0].length ?? 0;
      out += left.slice(0, avoid?.index ?? left.length) + ' ';
    } else if (use || lead) {
      prefs.requested.add(engine);
      if (lead && (!right.slice(lead[0].length).trim() || /负责|执行/.test(lead[0]))) cursor += lead[0].length;
      out += left.slice(0, use?.index ?? left.length) + ' ';
    } else if (actionBeforeFeatureEngine.test(left) && featureObjectAfterEngine.test(right)) {
      prefs.featureMention = true;
      out += left + token[0];
    } else {
      prefs.unclear = true;
      out += left + ' ';
    }
  }
  return out + clause.slice(cursor);
}

function withoutProjects(text: string, projects: readonly Project[]): string {
  let out = '', cursor = 0;
  for (const hit of mentions(text, projects)) {
    const before = text.slice(cursor, hit.start);
    if (!cursor || !parallel.test(before)) out += before.replace(/在\s*$/, '');
    cursor = hit.end;
  }
  const tail = text.slice(cursor);
  return (out + (cursor ? tail.replace(/^\s*(?:项目)?\s*[：:]?/, '') : tail)).replace(/\s+/g, '');
}

function scopeText(text: string): string {
  return text.replace(/^(?:上面|上述|以上|以下)?(?:两者|两项|两边|每个项目|各项目|各自|两个项目|所有项目|共同(?:约束|限制|要求)?)?(?:都|均|一律|全部)?[：:]?/, '');
}

// Caution markers ONLY prevent automatic direct dispatch (downgrading to 1-click manual button with hint).
// Option A: hard-blocks are reserved strictly for pure quotes/reports, unclear project attribution, engine conflicts, and non-drafts.
const cautionQuestion = /[？?]|(?:吗|么|呢)(?=$|[，,。！!])|是否|是不是|能否|可否|能不能|可不可以|要不要|该不该|怎么样|如何|怎么|行不行|多久|多少|何时|什么时候|几(?:天|小时|分钟|次)|为何|为什么|好不好|对不对|讨论|先聊|聊聊|商量|商议|评估|值得|合适不|谁来做|你看着办|咋样|啥时候|哪个方案|有没有|问下|问一下|(?:不|吧)$/;
const cautionDeferred = /若|倘若|如果|假如|要是|只有|除非(?![^，。]*别打扰)|万一|一旦|当.+时|.{1,16}时(?:别|不要|不能|不得|再|才)|以.+为条件|前提|的话|待(?:定|议|批准|审批|确认|通知|讨论)|再议|先问我|先征得|先跟我确认|先给我过目|动手前问我|开工前先找我|由我拍板|需(?:要)?我(?:先)?(?:同意|批准|确认)|经我(?:批准|同意|确认)|先得到.{1,8}签字|我签字|来定$|我同意才行|得.{1,8}(?:点头|同意|批准|签字)|需要排队|要先评审|须经审批|看(?:测试结果|情况|大家意见|意见|预算)|视情况|取决于|等(?:待)?(?:通知|批准|确认|我|到|产品|老板|小王|测试|.+完成|下|会儿)|先等|(?:等|批准|确认|同意|允许|点头|没问题).{0,80}(?:再|后|才能)|再说|有空|以后再|之后再|回头|下月|下个月(?!账单|报表)|下周|下礼拜|下季度|明年|年底|下个|月底前|过完年|春节后|元旦后|三号开始|.+天后|发布后进行|定在|后天|明天(?!日期|天气|日历)|周[一二三四五六日天](?!报表|账单|数据)|今晚|下午.{0,4}点|晚上.{0,4}点|凌晨|过几天|排到|不是现在|到时候|改天|缓办|晚点|稍后|稍等|等一下|等一等|一会儿|别急|不着急|不急|延后|推迟|暂(?:时|且|缓|不|停(?!按钮|状态|功能|图标|逻辑))|缓一缓|放着|放一边|搁一边|压着|搁置|擱置|暫緩|暫停|排期|写进待办|需求池|仅记录|先记|记个待办|备忘(?!录)|草稿$|还没(?:想好|定|立项)|可能吧|或许|不一定|未必|还在评估|尚未开始|还没开始/;
const cautionCancel = /毫无意义|毫无价值|浪费时间|没必要|没这个必要|没意义|没打算|没计划|没人在意|不值当|太贵|太复杂|成本太高|有风险|不够稳|优先级.{0,4}低|风险太[高大]|可以跳过|往后放|先缓缓|无需|不必|用不着|免谈|不是重点|不在计划内|被否决|被砍掉|被.{1,8}叫停|驳回|冻结|未获批准|没批|砍掉|废弃|廢棄|作废|撤回(?!消息|功能|按钮)|撤销(?!功能|按钮|操作)|撤了|改主意|打住|算[了啦]|免了|还是别|先不用|不需要|不用管|甭|休想|休要|莫(?:修|改|动|做)|不许|拒绝(?!审批|按钮|后|原因|理由)|否决|放弃|反对|不要$|别$|不做|不要做|不用做|不改了|千万别|谁都别碰|别插手|不归你管|做不到|改不动|修不好|只看不改|零改动|不(?:能|可|得|应|该|会|宜)(?:做|修|改|动|执行|开工|派发|实施)|不想(?:做|改|修|动)|不打算|不准备|不考虑|禁止(?:执行|开工|派发|修改|改动|操作)|别做|先停|停了吧|先别(?:动|做|改|修|管|弄)|別動|別做|停止(?!按钮|状态|功能|图标|逻辑)|终止|中止|停下|停手|停掉|叫停|住手|取消(?!订单|按钮|功能|逻辑|接口|操作|弹窗)|暂停(?!按钮|状态|功能|图标|逻辑)|(?:^|[，,：:])保持(?:现状|不动|原样|观望)|处理掉这个念头|^无$|(?:^|[：:])(?:不(?:要|用|许|必|准|能|得|做|修|改|执行|开工|派发|实施|需要)|禁止|严禁|别(?:动|改|做|修|执行|派发))|❌|🚫|⛔|⏸|⏹|🛑|\b(?:skip|skipped|cancel|cancelled|canceled|no|nope|later|tbd|done|hold|don'?t|postpone|postponed|defer|deferred|wip|ignore|ignored|abort|aborted)\b/i;
const cautionOwnership = /(?:我|本人)(?:自己)?来$|交给我|留给.{1,8}|归.{1,8}(?:组|团队|部门)|轮到我|由.{1,8}(?:负责|接手)|改由.{1,8}|交给(?:前端|后端|运维|测试|同事|小[\p{Script=Han}]|老[\p{Script=Han}])|是(?:同事|别人|客户|老板).{0,6}的|.{1,8}在做$|负责人处理|需求是|只是个?想法|是个?坏主意/u;
const cautionReference = /仅供|(?:只是|作为)?参考(?!线|系|点|值|坐标|图|文档|资料)|举例|例子|假设|例如|转述|据说|听说|示例|引用|原话|文档说|日志显示|更新日志写着|(?:的|出|给|写|设计)方案|只做设计|仅设计|只设计|先设计|只要设计/;
const cautionDeclarative = /^在(?:修|改|做|处理|排查|测试|开发|重构|调整|优化|更新)|花掉|耗时|卡在|效果不错|进展顺利|还剩|带来卡顿|测试全绿|跑不通|账号过期|连不上|卡住$|点不动$|打不开$|要等|不明显$|结果不对$|收不到$|不生效$|冲突严重|质量一般|比较绕|休假$|需要.{1,6}(?:天|周|小时|个人)|占用.{1,6}|很顺利|很难$|导致(?!的数据|的崩溃|的异常|的错误|的问题)|引入新问题|后出现(?!白屏|闪退|异常)|的提交在|的人是|的计划在|很[高慢好大少多](?!的问题)|太[贵多大少]|频率|覆盖率|空间有限|速度很?慢|能力不足|进度落后|团队.{0,6}人|做工精细|字段太多|显示错误(?!$)|完成率低|如下$|在附件$|在主分支$|在文档里$|已完成(?!任务|事项|列表|订单|工作|项)|曾经|之前|已经|刚刚|刚才|刚(?:上线|合|改|修|发|提)|昨天|上次|上周|前天|昨晚|早就|正在(?!运行的任务)|进行中(?!状态)|还在测|一直(?:报错|失败|崩溃)|从来没|完成度|(?:改|修|做)过|已(?:完成(?!任务|事项|列表|订单|工作|项)|删除(?!会话|记录)|修|改|做|实现|处理|解决|更新|上线|合|通过|结束|成功|失败|搞定|发布|提了)|(?:修|复|做|改|写|删|加|好|完|新|成|除|决|理|证|整|换|建|启|试|现)了(?!解)|(?:了[吧啊哈]?|中|完毕|完成|合并|成功|通过|失败|已上线|搞定|辛苦|的进展|的情况|的状态)$/;
const nounCompoundSubject = /^(?:更新(?:频率|内容|日志)|测试(?:覆盖率|环境|报告|结果|数据|用例|失败|全绿|账号)|优化(?:空间|效果)|处理(?:速度|能力|结果)|开发(?:进度|团队|环境)|做工|改动|保留字段|验证码|验证邮件|生成器|创建时间|写入速度|完成(?:率|度)|修改记录|替换规则|合并冲突|翻译质量|实现方式|支持团队|重启后|更新后)/;
const fixVerbLead = /^(?:请|帮我|麻烦|给我|给|立即|现在|直接|先|都|一起|分别|去|开始|继续|再|然后|并|并且|按要求|来)*(?:(?:把|将|对|为).{1,40}?)?(?:修复|修好|修正|修一下|解决|排查|优化)/;
const trailingObservation = /(?:崩溃|闪退|丢失|空白|错误|报错)$/;
const nonNounObjectMarker = /(?:^|[^\p{Script=Han}])(?:但是|不过|虽然|尽管|其实|可能|也许|大概|似乎|好像|应该|觉得|以为|认为|希望|想要|打算|计划|准备|考虑|决定|提议|先这样)(?:$|[^\p{Script=Han}]|.)/u;

// Strict whitelist of concrete delivery/scope limits. Never accept open-ended “保持.+” or “限制：.+” blindly.
function deliveryLimit(text: string): boolean {
  const c = scopeText(text).replace(/^(?:限制|约束|范围|验收标准)[：:]/, '');
  if (!c) return false;
  if (cautionQuestion.test(c) || cautionDeferred.test(c) || cautionReference.test(c) || cautionOwnership.test(c)) return false;
  return /^(?:请)?(?:不(?:要|能|得|准|许|可)?|别|禁止|严禁|勿)(?:再|自动|直接|擅自)?(?:提交|推送|部署|发布|合并|上线)(?:代码|分支|到主分支)?[：:]?$/.test(c)
    || /^(?:请)?(?:不(?:要|能|得|准|许|可)?|别|禁止|严禁|勿)(?:再|擅自)?(?:动|碰|改动?|修改|调整|更改|影响|清空|删除|写入|引入)(?:(?:其他|其它|别的|无关|范围外)(?:页面|模块|项目|代码|目录|文件|服务|配置|功能|组件|接口)|(?:公共|现有|原有|生产|新)?(?:数据库|数据|接口|配置|记录|表结构|依赖|API))$/i.test(c)
    || /^(?:(?:已答|答过)(?:的|的审批)?(?:不|不要|别)再问|(?:未答|没答)(?:的|的审批)?(?:不能丢|不得丢失|仍可操作))$/.test(c)
    || /^(?:保证|确保|保持|保留|需要?兼容)(?:现有|原有|旧)?(?:接口|数据|版本|兼容|行为|格式|样式|结构|布局|顺序|代码)(?:可用|兼容|不变)?$/.test(c)
    || /^(?:上午)?(?:除非真有急事)?(?:别|不要)打扰我$/.test(c);
}

// Strict imperative action: either 把/将 + concrete object + verb, or strong verb + non-empty object (prevent 修/改 backtracking).
const actionLead = '(?:请|帮我|麻烦|给我|给|立即|现在|直接|先|都|一起|分别|去|开始|继续|再|然后|并|并且|按要求|来)*';
const actionVerbs = '(?:修复|修好|修正|修一下|修改|修(?![复好正改])|改好|改成|改动|改一下|改进|改(?![好成动进])|做|增加|新增|加上|加一?个|实现|支持|添加|移除|去掉|删除|删掉|清掉|清理|清除|保留|处理|优化|调整|整理|替换|验证|更新|升级|换成|解决|给我看|生成|补充|补上|重构|重写|排查|检查|测试|跑一遍|开发|创建|重启|写|翻译|合并|让[a-z][\\w.-]*返回)';
const baAction = new RegExp(`^${actionLead}(?:把|将)(?!${actionVerbs}$)(.{1,40}?)${actionVerbs}(.*)$`, 'i');
const strictAction = new RegExp(`^${actionLead}(?:(?:对|为).{1,40}?|(?:使用|采用|用|通过|基于|借助)[a-z][\\w.+/#-]*)?${actionVerbs}(.+)$`, 'i');

type ClauseKind = 'action' | 'limit' | 'caution' | 'qualifier';

function isCautionText(raw: string): boolean {
  const c = stripInvisible(raw).replace(/\s+/g, '').replace(/[。！？；，,;.!?]+$/g, '');
  if (!c) return false;
  return cautionQuestion.test(c) || cautionDeferred.test(c) || cautionCancel.test(c) || cautionOwnership.test(c) || cautionReference.test(c);
}

// Inspect balanced quotes/backticks/parens so “等我确认后再做”, `取消`, (cancelled) are NEVER silently erased.
function inspectInlineAnnotations(raw: string): 'none' | 'benign' | 'caution' {
  const text = stripInvisible(raw);
  const pairs = [
    ...text.matchAll(/```([\s\S]*?)```|`([^`\n]+)`|“([^”]+)”|「([^」]+)」|『([^』]+)』|"([^"\n]+)"|‘([^’]+)’|(?<![a-z0-9])'([^'\n]+)'|\(([^)\n]+)\)|（([^）\n]+)）/gi),
  ];
  const stripped = text.replace(/```[\s\S]*?```|`[^`\n]+`|“[^”]+”|「[^」]+」|『[^』]+』|"[^"\n]+"|‘[^’]+’|(?<![a-z0-9])'[^'\n]+'|[(（][^）)\n]+[）)]/gi, '');
  if (/(?<![a-z0-9])'|[（(【《\[“「『"‘`]|<[a-z]|^\s*(?:\||#{1,6}\s|[-*]\s*\[[xX]\]|\d+\.\s)|~~|\*\*|❌|🚫|⛔|⏸|⏹|🛑/im.test(stripped)) {
    return 'caution';
  }
  if (/(?:\/|-)\s*(?:搁置|取消|暂缓|暂停|待定|算了|skip|cancel|cancelled|postponed|hold|later|tbd|done)\b/i.test(text)) {
    return 'caution';
  }
  if (!pairs.length) return 'none';
  for (const m of pairs) {
    const inner = (m.slice(1).find(Boolean) ?? '').trim();
    const after = text.slice(m.index! + m[0].length);
    const uiLabel = /^(?:按钮|图标|标签|菜单|开关|页面|字段|状态|文案|选项|提示|名称)/.test(after);
    if (!uiLabel && isCautionText(inner)) return 'caution';
  }
  return 'benign';
}

function readClause(raw: string, projects: readonly Project[], engines: Map<string, string>, prefs: Preferences): ClauseKind {
  const prose = extractEngines(raw, engines, prefs);
  const c = withoutProjects(prose, projects);
  if (!c) return 'qualifier';
  if (deliveryLimit(c)) return 'limit';
  if (cautionQuestion.test(c) || cautionDeferred.test(c) || cautionReference.test(c) || cautionOwnership.test(c) || cautionCancel.test(c)) {
    return 'caution';
  }
  if (ambiguousLimit.test(c)) return 'caution';
  if (/^(?:限制|约束|范围|验收标准)[：:]/.test(scopeText(c))) {
    const sc = scopeText(c);
    const body = sc.replace(/^(?:限制|约束|范围|验收标准)[：:]/, '');
    if (!body || isCautionText(body) || cautionDeclarative.test(body) || nonNounObjectMarker.test(body)) return 'caution';
    return /^(?:范围|验收标准)[：:]/.test(sc) && body.length <= 32 ? 'limit' : 'caution';
  }
  if (nounCompoundSubject.test(c) || cautionDeclarative.test(c)) return 'caution';
  if (trailingObservation.test(c) && !fixVerbLead.test(c)) return 'caution';
  const bm = c.match(baAction);
  if (bm) {
    const obj = bm[1].trim(), tail = bm[2].trim();
    if (!obj || nonNounObjectMarker.test(obj) || (tail && nonNounObjectMarker.test(tail))) return 'caution';
    return 'action';
  }
  const m = c.match(strictAction);
  if (m) {
    const obj = m[1].trim();
    if (!obj || nonNounObjectMarker.test(obj)) return 'caution';
    return 'action';
  }
  return 'caution';
}

function analyze(body: string, shared: string[], projects: readonly Project[], engines: Map<string, string>) {
  const prefs: Preferences = { requested: new Set(), excluded: new Set(), unclear: false, featureMention: false };
  let action = false, caution = false;
  function check(text: string, sharedLimit: boolean) {
    const input = text.replace(/的(?:列表|页面|布局)太(?:挤|密|宽|窄)了[，,]\s*(?=(?:先)?给我看)/g, '');
    if (/[?？]/.test(input)) caution = true;
    for (const part of input.split(/[。！!？?；，,;\n]+|\.(?=\s|$|\p{Script=Han})/u)) {
      if (!part.trim()) continue;
      const kind = readClause(part, projects, engines, prefs);
      if (kind === 'caution') caution = true;
      else if (kind === 'action') {
        if (sharedLimit) {
          if (!commonLead.test(part.trim())) caution = true;
        } else {
          action = true;
        }
      }
    }
  }
  check(body, false);
  for (const limit of shared) check(instructionText(limit), true);
  if (prefs.featureMention) caution = true;
  return { ...prefs, action, caution };
}

function dispatchIntent(body: string, draft: Draft, kind: Draft['parts'][number]['kind'], named: boolean,
  projects: readonly Project[], projectId: string, engines: Map<string, string>,
  extra: { explicitDirect: boolean; annotation: 'none' | 'benign' | 'caution'; hasInvisible: boolean; trailingEllipsis: boolean; ambiguousTail: boolean }) {
  const { requested, excluded, unclear, featureMention, action, caution } = analyze(body, draft.shared, projects, engines);
  const requestedEngine = [...requested][0];
  const meta = {
    ...(requestedEngine ? { requestedEngine } : {}),
    ...(excluded.size ? { excludedEngines: [...excluded] } : {}),
  };
  const hardBlock = (dispatchBlockReason: string) => ({
    ...meta, dispatchable: false, dispatchBlockReason, manualDispatch: false,
  });
  const manualOnly = (dispatchBlockReason: string) => ({
    ...meta, dispatchable: false, dispatchBlockReason, manualDispatch: true,
  });
  // Hard-block ONLY: engine conflict/unclear, non-draft discussion/design, and cross-project/unsafe unassigned quotes.
  if (unclear) return hardBlock(unclearEngine);
  if (requested.size > 1 || excluded.has(requestedEngine)) return hardBlock('引擎要求冲突，请重新指定');
  if (kind !== 'draft') return hardBlock('讨论和设计不派发');
  if (draft.unassigned?.length) {
    const foreign = mentions(draft.unassigned.join('。'), projects).some(h => h.ids.some(id => id !== projectId));
    if (foreign) return hardBlock('未分配内容涉及其他项目，请分开交代');
    const safe = draft.unassigned.every(note => deliveryLimit(note.replace(/^[^：:]{1,32}[：:]/, '').replace(/[\s。！？；，,;]+$/, '')));
    return safe ? manualOnly('含未分配内容。确认派发时会附上这些原话作为限制。')
      : hardBlock('含未分配的转述或引用，请重新明确交代');
  }
  // Option A: free text defaults to 1-click manual dispatch button with clear hint; NEVER auto-dispatches.
  if (!extra.explicitDirect) {
    if (extra.ambiguousTail) return manualOnly('多项目末尾的补充要求适用范围不明确，请确认后派发');
    if (!named) return manualOnly('没有明确指定项目，请确认后派发');
    if (extra.hasInvisible || extra.trailingEllipsis || extra.annotation === 'caution' || caution || !action) {
      return manualOnly('未自动派发 · 含疑似否定、暂缓、状态或补充说明，请确认原话后点「派发」');
    }
    if (featureMention) return manualOnly('未自动派发 · 正文提到引擎名称，请确认原话后点「派发」');
    if (extra.annotation === 'benign') return manualOnly('未自动派发 · 含引号或括号说明，请确认原话后点「派发」');
    return manualOnly('默认先整理草稿，确认原话后点「派发」开工');
  }
  // Explicit direct dispatch (prefix “派发：” or directDispatch checkbox): still downgrade to manual button on any caution.
  if (extra.hasInvisible) return manualOnly('含不可见字符，请确认后派发');
  if (extra.trailingEllipsis) return manualOnly('表达未写完，请确认后派发');
  if (extra.ambiguousTail) return manualOnly('多项目末尾的补充要求适用范围不明确，请确认后派发');
  if (extra.annotation === 'caution') return manualOnly('含引号取消、条件或说明符号，请确认后派发');
  if (featureMention) return manualOnly('正文提到引擎名称，请确认后派发');
  if (extra.annotation === 'benign') return manualOnly('含引号或括号说明，请确认后派发');
  if (caution || !action) return manualOnly('检测到疑似否定、暂缓、条件或状态说明，已转为手动确认');
  if (!named) return manualOnly('没有明确指定项目，请确认后派发');
  return { ...meta, dispatchable: true };
}

// A comma can separate two orders, but it cannot turn a reference or verb object into a second target.
function unclearSentence(text: string, start: number, hits: ReturnType<typeof mentions>,
  projects: readonly Project[], engines: Map<string, string>): boolean {
  if (new Set(hits.flatMap(h => h.ids)).size < 2 || hits.length < 2) return false;
  if (/保持一致|一样|等.+完成|以.+为准|迁移到|从.+复制/.test(text) || hits.slice(1).some((h, i) =>
    /(?:参照|参考|按照|依赖|像|影响|对照|比照|取决于)\s*$/.test(text.slice(hits[i].end - start, h.start - start)))) return true;
  const groups = hits.filter((h, i) => !i || !parallel.test(text.slice(hits[i - 1].end - start, h.start - start)));
  if (groups.length === 1) return false;
  for (let i = 1; i < groups.length; i++) {
    const between = text.slice(groups[i - 1].end - start, groups[i].start - start);
    const lastComma = Math.max(between.lastIndexOf('，'), between.lastIndexOf(','));
    if (lastComma < 0 || between.slice(lastComma + 1).trim().length > 0) return true;
  }
  return groups.some((h, i) => {
    const from = i ? h.start - start : 0;
    const to = groups[i + 1] ? groups[i + 1].start - start : text.length;
    let fragment = text.slice(from, to);
    const prefix = fragment.slice(0, h.start - start - from).trim();
    if (/[：:]$/.test(prefix) && (negativeLead.test(prefix) || commonLead.test(prefix))) fragment = fragment.slice(h.start - start - from);
    const check = analyze(fragment, [], projects, engines);
    const body = withoutProjects(fragment, projects).replace(/[。！!？?；，,;]+$/g, '');
    const hasOwnPredicate = check.action
      || deliveryLimit(body)
      || /\b(?:fix|add|update|remove|delete|refactor|implement|build|create|optimize)\b/i.test(fragment)
      || /先聊|聊聊|讨论|探讨|要不要|你觉得|怎么看|是否|拆分|拆解|设计方案|做设计|先设计|只设计|开始设计|仅设计|只出设计|只给设计|不写代码|不实施|别实现/.test(body);
    return !hasOwnPredicate || /(?:和|与|让|给|等|跟|在|由|对|并且?)\s*$/.test(fragment);
  });
}

export function interpret(rawText: string, projects: readonly Project[], readable: readonly string[], selected?: string,
  registeredEngines: readonly string[] = [], options: { directDispatch?: boolean; rawHasInvisible?: boolean } = {}) {
  const hasInvisible = Boolean(options.rawHasInvisible || hasInvisibleFormatChars(rawText));
  const fullClean = stripInvisible(rawText);
  const fullHits = mentions(fullClean, projects);
  const fullReferences = new Set(fullHits.flatMap(h => h.ids));
  const foreign = [...fullReferences].some(id => id !== selected);
  const visible = new Set([...fullReferences].filter(id => readable.includes(id)));
  if (selected) visible.add(selected);

  // Explicit direct-dispatch prefix only applies at the very start of rawText (never inside quotes or third-party speech).
  const prefixMatch = !hasInvisible ? rawText.match(explicitDispatchPrefix) : null;
  const text = prefixMatch ? fullClean.slice(prefixMatch[0].length) : fullClean;
  const explicitDirect = Boolean(options.directDispatch || prefixMatch);

  const engines = new Map(builtinEngines);
  for (const id of registeredEngines) if (!engines.has(id.toLowerCase())) engines.set(id.toLowerCase(), id);
  const hits = mentions(text, projects);
  // A quoted project still counts for outbound privacy, never for routing instructions.
  const masked = instructionText(text);
  const quote = !hasText.test(masked);
  const kind = quote ? 'discussion' : classify(masked.trim());
  const draft: Draft = { kind, parts: [], shared: [], inference: '' };
  const blocks = new Map<string, { source: string[]; masked: string[] }>();
  const unassigned: string[] = [];
  const targets = hits.filter(h => masked.slice(h.start, h.end).trim());
  const multiple = new Set(targets.flatMap(h => h.ids)).size > 1;
  const unclear = new Set<string>();
  const implicit = selected ?? (readable.length === 1 && kind !== 'discussion' ? readable[0] : undefined);
  let current: string[] = !targets.length && implicit ? [implicit] : [];
  let uncertain = false;
  let sharedClause = false;
  let ambiguousTail = false;

  function assign(from: number, to: number) {
    const source = text.slice(from, to);
    if (!source.trim()) return;
    if (!current.length) unassigned.push(source.trim());
    const instruction = masked.slice(from, to);
    for (const id of current) {
      visible.add(id);
      const bucket = blocks.get(id) ?? { source: [], masked: [] };
      bucket.source.push(source);
      bucket.masked.push(instruction);
      blocks.set(id, bucket);
    }
  }

  function routeClause(start: number, end: number, isSentenceStart: boolean, sentenceMultiple: boolean) {
    const source = text.slice(start, end);
    const instruction = masked.slice(start, end).trim();
    if (!hasText.test(instruction)) {
      if (!quote && hasText.test(source)) unassigned.push(source.trim());
      return;
    }
    const named = hits.filter(h => h.start >= start && h.start < end);
    const active = named.filter(h => masked.slice(h.start, h.end).trim());
    const quoted = named.filter(h => !masked.slice(h.start, h.end).trim());
    if (quoted.length) {
      const activeIds = new Set(active.flatMap(h => h.ids));
      if (!active.length || quoted.some(h => h.ids.some(id => !activeIds.has(id)))) {
        unassigned.push(source.trim());
        current = [];
        return;
      }
    }
    if (!active.length) {
      const tail = multiple && start >= targets.at(-1)!.end;
      const plain = instruction.replace(/[\s。！？；，,;.!?]+$/, '');
      const positivePreservation = /^(?:保留|保持|保证|确保|需要?兼容)/.test(plain);
      const clearGlobalLimit = tail && !positivePreservation && (negativeLead.test(plain) || /^(?:范围|验收标准|限制|约束)[：:]/.test(plain)
        || deliveryLimit(plain) || ambiguousLimit.test(plain));
      const uncertainMultiTail = tail && !commonLead.test(instruction) && !clearGlobalLimit
        && (isSentenceStart || (sentenceMultiple && (positivePreservation || /^(?:只能|只读|仅改|仅限)|保持不动$/.test(plain))));
      if ((targets.length && start < targets[0].start) || commonLead.test(instruction) || sharedClause || clearGlobalLimit || uncertainMultiTail ||
          (current.length > 1 && negativeLead.test(instruction))) {
        draft.shared.push(source.trim());
        if (uncertainMultiTail) ambiguousTail = true;
        sharedClause = /[，,]$/.test(source.trim());
      } else assign(start, end);
      return;
    }
    sharedClause = false;
    const prefix = masked.slice(start, active[0].start).trim();
    if (active[0] === targets[0] && /[：:]$/.test(prefix)
      && (commonLead.test(prefix) || /^(?:请\s*)?(?:不|别|禁止|严禁|勿|限制|约束|必须|只能|仅限)/.test(prefix))) {
      draft.shared.push(text.slice(start, active[0].start).trim());
      start = active[0].start;
    }
    for (let i = 0; i < active.length;) {
      const first = i;
      const group = new Set<string>();
      let ambiguous = false;
      do {
        const { ids } = active[i++];
        const id = ids.length === 1 ? ids[0] : selected && ids.includes(selected) ? selected : undefined;
        if (id && readable.includes(id)) group.add(id);
        else ambiguous = true;
      } while (i < active.length && parallel.test(text.slice(active[i - 1].end, active[i].start)));
      current = ambiguous ? [] : [...group];
      uncertain ||= ambiguous;
      assign(first ? active[first].start : start, active[i]?.start ?? end);
    }
  }

  for (const sentence of text.matchAll(/[^。！？!?；;\n]+[。！？!?；;\n]?/g)) {
    const from = sentence.index!, to = from + sentence[0].length;
    const active = targets.filter(h => h.start >= from && h.start < to);
    if (unclearSentence(masked.slice(from, to), from, active, projects, engines)) {
      unassigned.push(sentence[0].trim());
      for (const hit of active) for (const id of hit.ids) if (readable.includes(id)) {
        unclear.add(id);
        if (!blocks.has(id)) blocks.set(id, { source: [text.slice(hit.start, hit.end)], masked: [] });
      }
      current = [];
      sharedClause = false;
      continue;
    }
    const sentenceMultiple = new Set(active.flatMap(h => h.ids)).size > 1;
    let firstClause = true;
    for (const clause of sentence[0].matchAll(/[^，,]+[，,]?/g)) {
      const start = from + clause.index!;
      routeClause(start, start + clause[0].length, firstClause, sentenceMultiple);
      firstClause = false;
    }
  }
  if (unassigned.length) draft.unassigned = unassigned;
  const global = /^(?:先|只)(?:聊|讨论|做设计|设计)/.test(masked.trim());
  const annotation = inspectInlineAnnotations(prefixMatch ? rawText.slice(prefixMatch[0].length) : rawText);
  const trailingEllipsis = /(?:…|\.\.\.)\s*$/.test(text.trim());
  if (!quote) for (const [projectId, bucket] of blocks) {
    const source = bucket.source.join('').trim();
    const maskedSource = bucket.masked.join('').trim();
    const partKind = global || blocks.size === 1 || unclear.has(projectId) ? kind : classify(maskedSource);
    const named = selected === projectId || targets.some(t => t.ids.includes(projectId));
    const intent = dispatchIntent(maskedSource, draft, partKind, named, projects, projectId, engines,
      { explicitDirect, annotation, hasInvisible, trailingEllipsis, ambiguousTail });
    const reason = unclear.has(projectId) ? unclearProjects
      : selected && selected !== projectId ? '正文与所选项目不一致，请重新指定' : undefined;
    draft.parts.push({ projectId, source, kind: partKind, ...intent,
      ...(reason ? { dispatchable: false, manualDispatch: false, dispatchBlockReason: reason } : {}) });
  }
  // Structural hard-blocks (unclear projects, engine conflict/unclear, project mismatch, unsafe unassigned)
  // consistently block sibling parts in BOTH free-text and direct-dispatch modes.
  // Benign mixed discussion/design parts never turn a sibling draft into a dead-end.
  const structuralStop = draft.parts.some(p => p.kind === 'draft' && !p.dispatchable && !p.manualDispatch)
    || unclear.size > 0;
  if (structuralStop) {
    for (const part of draft.parts) {
      if (part.kind === 'draft' && (part.dispatchable || part.manualDispatch)) {
        part.dispatchable = false;
        part.manualDispatch = false;
        part.dispatchBlockReason = unclear.size ? '同一条消息还有归属不清的项目，请分开交代' : '同一条消息还有冲突或未明确的要求，请分开交代';
      }
    }
  } else if (draft.parts.some(p => !p.dispatchable)) {
    for (const part of draft.parts) {
      if (part.dispatchable) {
        part.dispatchable = false;
        part.manualDispatch = true;
        part.dispatchBlockReason = '同一条消息还有待确认或非执行项，请确认后派发';
      }
    }
  }
  if (new Set(draft.parts.map(p => p.kind)).size > 1) draft.kind = 'mixed';
  if (kind !== 'discussion' && (unclear.size || uncertain || (!draft.parts.length && kind === 'draft'))) draft.kind = 'clarification';
  draft.inference = quote ? '这段是引用资料，不当作你的要求。'
    : unclear.size ? unclearProjects
    : draft.kind === 'clarification' ? '这条要求对应哪个项目？'
    : draft.kind === 'mixed' ? draft.parts.map(part => {
      const name = projects.find(p => p.id === part.projectId)!.name;
      const summary = { discussion: '只讨论', design: '只做设计和拆分', draft: '记为交付草稿', clarification: '待补充' };
      return name + ' ' + summary[part.kind];
    }).join('；') + '。'
    : kind === 'design' ? '先定范围，再拆任务和验收点，不进入实现。'
    : kind === 'discussion' ? '先讨论，暂不形成执行约定。'
    : '已按项目整理交付要求。';
  return { draft, scope: [...visible], foreign };
}

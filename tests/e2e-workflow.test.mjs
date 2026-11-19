import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { loadAgentOsConfig } from '../src/core/bot-registry.ts';
import { TeamRegistry } from '../src/core/team-registry.ts';
import { SessionManager } from '../src/core/session-manager.ts';
import { JsonSessionStore } from '../src/core/session-store.ts';
import { parseCommand } from '../src/core/command-parser.ts';
import {
  ClarificationFlowStore,
  formatClarificationAnswers,
} from '../src/core/clarification.ts';
import { JsonProductSpecFlowStore } from '../src/core/product-spec-store.ts';
import { JsonApprovalFlowStore } from '../src/core/approval-store.ts';
import { formatApprovalDecision } from '../src/core/approval.ts';
import {
  CollaborationInbox,
  buildCollaborationPrompt,
} from '../src/core/collaboration.ts';
import { JsonScheduleStore } from '../src/core/schedule-store.ts';
import { JsonScheduleRunStore } from '../src/core/schedule-run-store.ts';
import {
  buildMarkdownCard,
  buildTaskCard,
  buildClarificationCard,
  buildProductSpecApprovalCard,
  buildApprovalCard,
  buildScheduleCreatedCard,
  buildScheduleListCard,
} from '../src/im/card.ts';
import { buildMentionPostContent, extractMessageText } from '../src/im/lark.ts';

test('1. 配置加载与团队技能完整性验证 (Team & Skill Integrity)', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'team-skills-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const path = resolve('config/bots.example.json');
  const example = JSON.parse(await readFile(path, 'utf8'));
  const env = {};
  for (const bot of example.bots) {
    env[bot.appIdEnv] = `fixture-${bot.id}`;
    env[bot.appSecretEnv] = 'fixture';
    for (const skill of bot.skills) {
      const dir = join(workspace, '.agents/skills', skill);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'SKILL.md'), `# ${skill}\n`);
    }
  }
  const config = await loadAgentOsConfig(path, env, workspace);
  assert.equal(config.teamLeaderId, 'ceo-assistant');
  assert.equal(config.bots.length, 3);

  const team = new TeamRegistry(config.teamLeaderId, config.bots);
  assert.equal(team.leaderBotId, 'ceo-assistant');

  // 验证所有 Bot 声明的技能均在对应工作区或用户目录存在
  const missingSkills = await team.findMissingSkills();
  assert.deepEqual(
    missingSkills,
    [],
    `存在缺失的技能: ${JSON.stringify(missingSkills)}`,
  );

  // 验证团队成员职责和协作提示词生成
  const prompt = team.contextFor('ceo-assistant');
  assert.ok(prompt.includes('你所在的 Agent 团队：'));
  assert.ok(prompt.includes('ceo-assistant（Team Leader）'));
  assert.ok(prompt.includes('product：'));
  assert.ok(prompt.includes('developer：'));
  assert.ok(prompt.includes('dispatch_task'));
});

test('2. 会话状态机与持久化完整性 (Session Lifecycle & Store)', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'agent-os-session-test-'));
  try {
    const storeFile = join(tempDir, 'sessions.json');
    const defaultWorkspaces = {
      'ceo-assistant': './workspace-template',
      product: './workspace-template',
      developer: './demo-server',
    };
    const store = new JsonSessionStore(storeFile, 'ceo-assistant', defaultWorkspaces);
    const manager = await SessionManager.open({ store });

    // 解析与创建会话
    const { session, isNew } = await manager.resolve(
      { chatId: 'chat-test-001', messageId: 'msg-001' },
      'claude',
      'ceo-assistant',
      tempDir,
    );
    assert.equal(isNew, true);
    assert.equal(session.chatId, 'chat-test-001');
    assert.equal(session.botId, 'ceo-assistant');
    assert.equal(session.status, 'creating');

    // 状态流转: creating -> active -> idle
    await manager.transition(session.id, 'active');
    assert.equal(manager.get(session.id)?.status, 'active');

    await manager.transition(session.id, 'idle');
    assert.equal(manager.get(session.id)?.status, 'idle');

    // 切换 CLI 会话 ID 与工作空间
    await manager.setCliSessionId(session.id, 'native-cli-sess-456');
    assert.equal(manager.get(session.id)?.cliSessionId, 'native-cli-sess-456');

    // 关闭会话
    await manager.transition(session.id, 'closed');
    assert.equal(manager.get(session.id)?.status, 'closed');

    // 从磁盘重新加载验证持久化
    const reloadedStore = new JsonSessionStore(storeFile, 'ceo-assistant', defaultWorkspaces);
    const reloadedManager = await SessionManager.open({ store: reloadedStore });
    const reloaded = reloadedManager.get(session.id);
    assert.ok(reloaded);
    assert.equal(reloaded.status, 'closed');
    assert.equal(reloaded.cliSessionId, 'native-cli-sess-456');
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('3. 命令解析与控制流验证 (Command Parser)', () => {
  assert.deepEqual(parseCommand('/status'), { name: 'status' });
  assert.deepEqual(parseCommand('/cd ./demo-server'), {
    name: 'cd',
    path: './demo-server',
  });
  assert.deepEqual(parseCommand('/close'), { name: 'close' });
  assert.deepEqual(parseCommand('/help'), { name: 'help' });
  assert.deepEqual(parseCommand('/compact'), {
    name: 'compact',
    instructions: undefined,
  });
  assert.deepEqual(parseCommand('/schedules'), { name: 'schedules' });
  assert.deepEqual(parseCommand('/schedule pause task-123'), {
    name: 'schedule',
    request: 'pause task-123',
  });
  assert.deepEqual(parseCommand('/schedule resume task-123'), {
    name: 'schedule',
    request: 'resume task-123',
  });
  assert.deepEqual(parseCommand('/schedule delete task-123'), {
    name: 'schedule',
    request: 'delete task-123',
  });
  assert.equal(parseCommand('普通聊天消息，不是指令'), undefined);
});

test('4. 飞书卡片 2.0 DSL 构建与展示验证 (Card Builders)', () => {
  // 任务进度卡片
  const taskCard = buildTaskCard({
    title: 'Claude Code 任务执行中',
    status: 'running',
    detail: '正在分析项目结构',
    abortSessionId: 'sess-123',
  });
  assert.equal(taskCard.schema, '2.0');
  assert.ok(taskCard.header?.title?.content.includes('Claude Code'));

  // 需求澄清卡片
  const clarifyCard = buildClarificationCard({
    flow: {
      token: 'token-clarify-1',
      taskId: 'task-1',
      botId: 'product',
      sessionId: 'sess-1',
      ownerOpenId: 'ou_123',
      originalMessageId: 'om_123',
      replyInThread: true,
      currentIndex: 0,
      answers: [],
      request: {
        title: '需求澄清：请确认功能边界',
        intro: '请回答以下问题',
        questions: [
          {
            id: 'scope',
            prompt: '请选择交付方式',
            options: [
              { id: 'lark', label: '飞书云文档 (推荐)' },
              { id: 'local', label: '本地 Markdown' },
            ],
            recommendedOptionId: 'lark',
          },
        ],
      },
    },
  });
  assert.equal(clarifyCard.schema, '2.0');
  assert.ok(JSON.stringify(clarifyCard).includes('需求澄清'));

  // 产品方案确认卡片
  const specCard = buildProductSpecApprovalCard({
    flowToken: 'token-spec-1',
    botRole: '产品经理',
    request: {
      title: '网络巡检分流报表',
      summary: '重构网络巡检真实数据采集探针',
      deliveryMode: 'lark-doc',
      documentUrl: 'https://feishu.cn/docx/sample',
    },
  });
  assert.equal(specCard.schema, '2.0');
  assert.ok(JSON.stringify(specCard).includes('网络巡检分流报表'));

  // 高危审批卡片
  const approvalCard = buildApprovalCard({
    token: 'token-appr-1',
    taskId: 'task-a1',
    botId: 'developer',
    sessionId: 'sess-appr',
    ownerOpenId: 'user-001',
    originalMessageId: 'msg-003',
    replyInThread: true,
    request: {
      operation: '重启生产数据库连接池',
      detail: '解决连接泄露问题',
      impact: '瞬时断开 1-2 秒',
      rollback: '自动回退至上一版本配置',
      timeoutSeconds: 300,
    },
    status: 'pending',
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  });
  assert.equal(approvalCard.schema, '2.0');
  assert.ok(JSON.stringify(approvalCard).includes('高危操作审批'));

  // 定时任务卡片
  const schedCard = buildScheduleCreatedCard({
    id: 'sched-1',
    prompt: '每日网络巡检',
    rule: { kind: 'cron', expression: '5 0 * * *', timezone: 'Asia/Shanghai' },
    targetBotId: 'ceo-assistant',
    nextRunAt: '2026-10-01T00:05:00.000Z',
  });
  assert.equal(schedCard.schema, '2.0');
  assert.ok(JSON.stringify(schedCard).includes('定时任务已创建'));
});

test('5. 需求澄清流完整闭环 (Clarification Flow Lifecycle)', () => {
  const store = new ClarificationFlowStore();
  const flow = store.create({
    sessionId: 'sess-clarify',
    botId: 'product',
    taskId: 'task-c1',
    ownerOpenId: 'user-001',
    originalMessageId: 'msg-001',
    replyInThread: true,
    request: {
      title: '优先级澄清',
      questions: [
        {
          id: 'priority',
          prompt: '功能优先级如何划分？',
          options: [
            { id: 'p0', label: 'P0 立即上线' },
            { id: 'p1', label: 'P1 下个迭代' },
          ],
          recommendedOptionId: 'p0',
        },
      ],
    },
  });

  assert.ok(flow.token);
  assert.equal(flow.currentIndex, 0);

  // 回答问题
  const result = store.answer(flow.token, 'priority', 'P0 立即上线', 'user');
  assert.ok(result);
  assert.equal(result.complete, true);
  assert.equal(result.flow.answers.length, 1);
  assert.equal(result.flow.answers[0].answer, 'P0 立即上线');

  // 格式化澄清答案为 Prompt
  const prompt = formatClarificationAnswers(result.flow);
  assert.ok(prompt.includes('功能优先级如何划分？'));
  assert.ok(prompt.includes('P0 立即上线'));
});

test('6. 产品方案确认流完整闭环 (Product Spec Flow Lifecycle)', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'agent-os-spec-test-'));
  try {
    const store = new JsonProductSpecFlowStore(join(tempDir, 'spec-flows.json'));
    const flow = store.create({
      sessionId: 'sess-spec',
      botId: 'product',
      taskId: 'task-s1',
      ownerOpenId: 'user-001',
      originalMessageId: 'msg-002',
      replyInThread: true,
      request: {
        title: '订单列表导出 Excel 功能',
        summary: '在订单中心增加异步导出按钮及下载中心',
        deliveryMode: 'local',
        specPath: '.scratch/export/spec.md',
        ticketsPath: '.scratch/export/issues',
      },
    });

    assert.ok(flow.token);
    assert.equal(flow.status, 'pending');

    // 审批通过方案
    const approved = store.approve(flow.token);
    assert.ok(approved);
    assert.equal(approved?.status, 'approved');
    assert.ok(approved?.approvedAt);

    // 重新加载验证持久化
    const reloadedStore = new JsonProductSpecFlowStore(join(tempDir, 'spec-flows.json'));
    const reloaded = reloadedStore.get(flow.token);
    assert.equal(reloaded?.status, 'approved');
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('7. 高危审批流完整闭环 (Approval Flow Lifecycle)', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'agent-os-approval-test-'));
  try {
    const store = new JsonApprovalFlowStore(join(tempDir, 'approval-flows.json'));
    const flow = store.create({
      sessionId: 'sess-appr',
      botId: 'developer',
      taskId: 'task-a1',
      ownerOpenId: 'user-001',
      originalMessageId: 'msg-003',
      replyInThread: true,
      request: {
        operation: '清空测试缓存',
        detail: '执行 redis FLUSHDB',
        impact: '短期缓存穿透',
        rollback: '无需回滚',
        timeoutSeconds: 120,
      },
      toolUseId: 'tool-call-001',
    });

    assert.ok(flow.token);
    assert.equal(flow.status, 'pending');

    // 审批决断: 通过
    const approved = store.resolve(flow.token, 'approved');
    assert.ok(approved);
    assert.equal(approved?.status, 'approved');

    const prompt = formatApprovalDecision(approved);
    assert.ok(prompt.includes('审批已通过'));
    assert.ok(prompt.includes('清空测试缓存'));

    // 重新加载验证持久化
    const reloadedStore = new JsonApprovalFlowStore(join(tempDir, 'approval-flows.json'));
    assert.equal(reloadedStore.get(flow.token)?.status, 'approved');
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('8. 多 Bot 协作消息协议与收发信箱 (Collaboration Protocol)', () => {
  const inbox = new CollaborationInbox();
  const message = {
    dispatchId: 'disp-001',
    taskId: 'task-collab-1',
    ownerOpenId: 'user-001',
    fromBotId: 'ceo-assistant',
    toBotId: 'product',
    reportToBotId: 'ceo-assistant',
    objective: '明确导出需求并拆解 Tickets',
    instruction: '与用户澄清导出字段范围并生成云文档',
    round: 1,
    maxRounds: 10,
    workspaceDir: './workspace-template',
  };

  inbox.register(message);

  // 验证收件箱匹配与消费
  const consumed = inbox.consume('disp-001', 'product');
  assert.ok(consumed);
  assert.equal(consumed?.dispatchId, 'disp-001');
  assert.equal(consumed?.fromBotId, 'ceo-assistant');

  // 再次消费应为空（已被消费）
  assert.equal(inbox.consume('disp-001', 'product'), undefined);

  // 协作 Prompt 生成验证
  const prompt = buildCollaborationPrompt(message);
  assert.ok(prompt.includes('明确导出需求并拆解 Tickets'));
  assert.ok(prompt.includes('ceo-assistant'));
  assert.ok(prompt.includes('交回 ceo-assistant'));

  // 富文本 @提及 与派发编号提取验证
  const marker = '任务编号：disp-001';
  const post = buildMentionPostContent({ openId: 'ou_target', name: 'ProductBot' }, marker);
  const text = extractMessageText('post', JSON.stringify(post));
  assert.ok(text.includes(marker));
});

test('9. 定时任务存储与管理 (Schedule Store)', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'agent-os-sched-test-'));
  try {
    const store = new JsonScheduleStore(join(tempDir, 'schedules.json'));
    const runStore = new JsonScheduleRunStore(join(tempDir, 'runs.json'));

    const created = store.create({
      creatorOpenId: 'user-001',
      chatId: 'chat-001',
      targetBotId: 'ceo-assistant',
      prompt: '执行日常巡检',
      rule: { kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Shanghai' },
      nextRunAt: '2026-10-01T01:00:00.000Z',
    });

    assert.ok(created.id);
    assert.equal(created.status, 'active');

    // 暂停任务
    const paused = store.update(created.id, { status: 'paused' });
    assert.equal(paused?.status, 'paused');

    // 恢复任务
    const resumed = store.update(created.id, { status: 'active' });
    assert.equal(resumed?.status, 'active');

    // 记录运行历史
    const run = runStore.create(created.id, new Date().toISOString());
    assert.ok(run);
    assert.equal(run?.status, 'running');

    runStore.markSucceeded(run.id, 'task-finished-1');
    const history = runStore.list(created.id);
    assert.equal(history.length, 1);
    assert.equal(history[0].id, run.id);
    assert.equal(history[0].status, 'succeeded');
    assert.equal(history[0].taskId, 'task-finished-1');
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('10. 真实网络巡检探针输出校验 (Real Network Probe Output)', {
  skip: process.env.AGENT_OS_TEST_LIVE_NETWORK !== '1' && '需要读取本机网络与代理的实际状态；仅在巡检机器上按需运行',
}, () => {
  const outputStr = execFileSync(
    'pnpm',
    ['tsx', 'scripts/fetch-network-data.ts'],
    { encoding: 'utf8', cwd: process.cwd() },
  );

  const json = JSON.parse(outputStr);
  assert.ok(json.metadata, '缺少 metadata');
  assert.ok(json.metadata.interpretationNote.includes('真实'));
  assert.ok(json.host, '缺少 host');
  assert.ok(json.host.primaryInterface, '缺少 primaryInterface');
  assert.ok(Array.isArray(json.interfaces), 'interfaces 必须为数组');
  assert.ok(json.interfaces.length > 0, 'interfaces 不能为空');
  assert.ok(json.summary, '缺少 summary');
  assert.ok(typeof json.summary.totalTrafficGb === 'number');
  assert.ok(json.summary.totalTrafficGb > 0, '总流量必须大于 0');
  assert.ok(Array.isArray(json.devices), 'devices 必须为数组');
  assert.ok(json.networkHealth, '缺少 networkHealth');
  assert.ok(typeof json.networkHealth.gatewayLatencyMs === 'number');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';

for (const root of ['src']) {
  test(`${root}: MCP schemas and calls preserve workflow validation`, async () => {
    const transport = new StdioClientTransport({command:process.execPath,args:['--import','tsx',fileURLToPath(new URL(`../${root}/mcp/app-tools-server.ts`,import.meta.url))]});
    const client=new Client({name:'workflow-regression',version:'1.0.0'});
    try {
      await client.connect(transport);
      const {tools}=await client.listTools();
      const schemas=Object.fromEntries(tools.map(t=>[t.name,t.inputSchema]));
      assert.ok(schemas.request_clarification.properties.questions);
      assert.ok(schemas.request_spec_approval.properties.deliveryMode);
      assert.ok(schemas.request_spec_approval.properties.documentUrl);
      assert.ok(schemas.dispatch_task.properties.targetBotId);
      const call=(name,args)=>client.callTool({name,arguments:args});
      assert.notEqual((await call('dispatch_task',{targetBotId:'product',objective:'probe',instruction:'probe only'})).isError,true);
      const q={id:'scope',prompt:'Scope?',options:[{id:'a',label:'A'},{id:'b',label:'B'}]};
      assert.notEqual((await call('request_clarification',{questions:[q]})).isError,true);
      assert.equal((await call('request_clarification',{questions:[q,q]})).isError,true);
      assert.equal((await call('request_clarification',{questions:[{...q,recommendedOptionId:'missing'}]})).isError,true);
      const base={title:'Probe',summary:'Protocol test'};
      assert.notEqual((await call('request_spec_approval',{...base,deliveryMode:'local',specPath:'.scratch/probe/spec.md',ticketsPath:'.scratch/probe/issues'})).isError,true);
      assert.notEqual((await call('request_spec_approval',{...base,deliveryMode:'lark-doc',documentUrl:'https://example.feishu.cn/docx/probe'})).isError,true);
      assert.equal((await call('request_spec_approval',{...base,deliveryMode:'local'})).isError,true);
      assert.equal((await call('request_spec_approval',{...base,deliveryMode:'lark-doc',documentUrl:'https://example.feishu.cn/docx/probe',specPath:'spec.md'})).isError,true);
    } finally {await client.close();}
  });
  test(`${root}: dispatch marker survives localized and flattened post content`,async()=>{
    const {buildMentionPostContent,extractMessageText}=await import(`../${root}/im/lark.ts`);
    const marker='任务编号：abcdef123456';
    const content=buildMentionPostContent({openId:'ou_probe',name:'Product'},marker);
    for(const payload of [content,content.zh_cn]) assert.ok(extractMessageText('post',JSON.stringify(payload)).includes(marker));
  });
  test(`${root}: rejected MCP result is a failed tool end`,async()=>{
    const {CodexAdapter}=await import(`../${root}/cli/codex-adapter.ts`);
    const events=new CodexAdapter().parseEvents(JSON.stringify({type:'item.completed',item:{id:'probe',type:'mcp_tool_call',server:'agent_os',tool:'dispatch_task',status:'completed',result:{isError:true,content:[]}}}));
    assert.equal(events.find(e=>e.type==='tool_end').failed,true);
  });
  test(`${root}: resolveAllowedTools filters tools by role and skills`, async () => {
    const { resolveAllowedTools } = await import(`../${root}/cli/app-tools.ts`);
    assert.deepEqual(resolveAllowedTools({ role: 'ceo-assistant', skills: [] }), ['dispatch_task', 'schedule_manage']);
    assert.deepEqual(resolveAllowedTools({ role: 'product', skills: [] }), ['request_clarification', 'request_spec_approval']);
    assert.deepEqual(resolveAllowedTools({ role: 'developer', skills: [] }), ['request_approval']);
    assert.deepEqual(resolveAllowedTools({ role: 'qa', skills: [] }), []);
    assert.deepEqual(resolveAllowedTools({ role: 'custom', skills: ['grill-me'] }), ['request_clarification']);
    assert.deepEqual(resolveAllowedTools(['request_approval']), ['request_approval']);
  });
  test(`${root}: MCP server honors AGENT_OS_ALLOWED_TOOLS filtering`, async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', fileURLToPath(new URL(`../${root}/mcp/app-tools-server.ts`, import.meta.url))],
      env: { ...process.env, AGENT_OS_ALLOWED_TOOLS: 'request_approval' },
    });
    const client = new Client({ name: 'mcp-filter-test', version: '1.0.0' });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const toolNames = tools.map((t) => t.name);
      assert.deepEqual(toolNames, ['request_approval']);
    } finally {
      await client.close();
    }
  });
  test(`${root}: buildCollaborationPrompt injects mandatory dispatch rule for leader`, async () => {
    const { buildCollaborationPrompt } = await import(`../${root}/core/collaboration.ts`);
    const leaderPrompt = buildCollaborationPrompt({
      dispatchId: 'd123',
      taskId: 't123',
      ownerOpenId: 'u123',
      fromBotId: 'product',
      toBotId: 'ceo-assistant',
      reportToBotId: 'ceo-assistant',
      objective: '产品方案已确认：测试方案',
      instruction: '请安排开发',
      round: 2,
      maxRounds: 16,
      workspaceDir: '.',
    });
    assert.ok(leaderPrompt.includes('必须使用 dispatch_task 派发给 developer 继续实施'));
    assert.ok(leaderPrompt.includes('严禁在代码未开发验收前直接给出终结回复'));

    const workerPrompt = buildCollaborationPrompt({
      dispatchId: 'd123',
      taskId: 't123',
      ownerOpenId: 'u123',
      fromBotId: 'ceo-assistant',
      toBotId: 'developer',
      reportToBotId: 'ceo-assistant',
      objective: '实现需求',
      instruction: '开始编码',
      round: 3,
      maxRounds: 16,
      workspaceDir: '.',
    });
    assert.ok(workerPrompt.includes('完成后，把结果交回 ceo-assistant 继续组织后续工作'));
  });
  test(`${root}: leaderDispatchPolicy mandates dispatch_task to developer on spec approval`, async () => {
    const { buildBotPrompt } = await import(`../${root}/core/bot-registry.ts`);
    const prompt = buildBotPrompt(
      { role: 'CEO 助理，负责组织团队', skills: [], systemPrompt: '组织团队' },
      '用户需求',
    );
    assert.ok(prompt.includes('收到产品经理（product）汇报「产品方案已确认」'));
    assert.ok(prompt.includes('必须立即调用 dispatch_task 工具将实现任务派发给 developer（开发工程师）'));
  });
  test(`${root}: findDispatchTaskRequest recognizes both raw and prefixed tool names`, async () => {
    const { findDispatchTaskRequest } = await import(`../${root}/core/collaboration.ts`);
    const req = { targetBotId: 'developer', objective: '实现功能', instruction: '按照 Ticket 实现' };
    assert.deepEqual(findDispatchTaskRequest([{ toolName: 'dispatch_task', input: req }]), req);
    assert.deepEqual(findDispatchTaskRequest([{ toolName: 'mcp__agent_os__dispatch_task', input: req }]), req);
    assert.deepEqual(findDispatchTaskRequest([{ toolName: 'custom__dispatch_task', input: req }]), req);
  });
  test(`${root}: ClaudeAdapter emits dispatch_task tool_call for raw and prefixed names`, async () => {
    const { ClaudeAdapter } = await import(`../${root}/cli/claude-adapter.ts`);
    const adapter = new ClaudeAdapter();
    const input = { targetBotId: 'developer', objective: '实现', instruction: '编码' };
    for (const name of ['dispatch_task', 'mcp__agent_os__dispatch_task', 'server__dispatch_task']) {
      const raw = JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'call_1', name, input }],
        },
      });
      const events = adapter.parseEvents(raw);
      const call = events.find((e) => e.type === 'tool_call');
      assert.ok(call, `should find tool_call for ${name}`);
      assert.equal(call.toolName, 'dispatch_task');
      assert.deepEqual(call.input, input);
    }
  });
}

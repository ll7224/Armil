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
}

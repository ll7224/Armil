// PC-07 核实用的假模型：同时提供 Anthropic Messages、OpenAI Responses、Gemini streamGenerateContent。
// 每个请求的路径与正文追加到 /work/requests.jsonl，供核对 CLI 实际发出的上下文。
// 规则：最后一条用户输入含 RUN-TOOL 且还没有工具结果时，要求执行一次 `sleep 6; echo slept`（给运行中输入留时间）；
// 同时含 WRITE-A / WRITE-B 时改为往当前目录写 approved-a.txt / denied-b.txt（takeover-e2e 用来触发白名单外的审批；
// Codex 设了 ESCALATE_DIR 时改写到那个目录并要求越过沙箱，takeover-codex-e2e 用）；
// GEMINI_TOOL_OVERRIDES / GEMINI_TOOL_ARGS 可为隔离探针按 marker 选工具并指定参数。
// 其余情况回复一句带请求序号的文本。DELAY_MS 让每个回复晚一些结束。
const http = require('http'); const fs = require('fs');
const LOG = process.env.LOG || '/work/requests.jsonl';
const DELAY = Number(process.env.DELAY_MS || 0);
const CMD = process.env.TOOL_CMD || 'sleep 6; echo slept';
const cmdFor = last => has(last, 'WRITE-A') ? 'echo a > approved-a.txt' : has(last, 'WRITE-B') ? 'echo b > denied-b.txt' : CMD;
let n = 0;
const text = body => JSON.stringify(body);
const has = (body, s) => text(body).includes(s);
http.createServer((q, r) => {
  let raw = ''; q.on('data', c => raw += c); q.on('end', () => {
    const id = ++n; let body = {}; try { body = JSON.parse(raw); } catch {}
    fs.appendFileSync(LOG, JSON.stringify({ id, method: q.method, url: q.url.split('?')[0], body }) + '\n');
    const path = q.url.split('?')[0];
    setTimeout(() => {
      if (path.endsWith('/count_tokens')) { r.writeHead(200, { 'content-type': 'application/json' }); return r.end('{"input_tokens":1}'); }
      if (path.includes('/v1/messages')) return anthropic(body, id, r);
      if (path.includes('/responses')) return responses(body, id, r);
      if (path.includes(':streamGenerateContent') || path.includes(':generateContent')) return gemini(body, id, r, path.includes('stream'));
      r.writeHead(404); r.end();
    }, DELAY);
  });
}).listen(9001, '127.0.0.1');

function anthropic(body, id, r) {
  const msgs = (body.messages || []).filter(m => m.role !== 'system'); const last = msgs[msgs.length - 1] || {};
  const lastHasToolResult = Array.isArray(last.content) && last.content.some(c => c.type === 'tool_result');
  const wantTool = !lastHasToolResult && has(last, 'RUN-TOOL') && (body.tools || []).some(t => t.name === 'Bash');
  const sse = (type, data) => r.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  r.writeHead(200, { 'content-type': 'text/event-stream' });
  sse('message_start', { message: { id: `msg_${id}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  if (wantTool) {
    sse('content_block_start', { index: 0, content_block: { type: 'tool_use', id: `toolu_${id}`, name: 'Bash', input: {} } });
    sse('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command: cmdFor(last), description: 'wait' }) } });
    sse('content_block_stop', { index: 0 });
    sse('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } });
  } else {
    sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: `ACK-${id}` } });
    sse('content_block_stop', { index: 0 });
    sse('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } });
  }
  sse('message_stop', {}); r.end();
}

function responses(body, id, r) {
  const input = body.input || []; const last = input[input.length - 1] || {};
  const wantTool = last.type !== 'function_call_output' && last.type !== 'custom_tool_call_output' && has(last, 'RUN-TOOL');
  const sse = (type, data) => r.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const usage = { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 };
  r.writeHead(200, { 'content-type': 'text/event-stream' });
  sse('response.created', { response: { id: `r${id}` } });
  const tool = (body.tools || []).find(t => ['shell', 'exec_command', 'shell_command'].includes(t.name));
  if (wantTool && tool) {
    // Codex：WRITE-A / WRITE-B 时往 ESCALATE_DIR（沙箱外）写文件并要求越过沙箱，审批策略 on-request 时会交给客户端
    const escalate = process.env.ESCALATE_DIR && (has(last, 'WRITE-A') || has(last, 'WRITE-B'));
    const cmd = escalate ? `echo x > ${process.env.ESCALATE_DIR}/${has(last, 'WRITE-A') ? 'approved-a' : 'denied-b'}.txt` : CMD;
    const args = tool.name === 'exec_command' ? { cmd, ...(escalate ? { sandbox_permissions: 'require_escalated', justification: 'write outside the workspace' } : {}) }
      : tool.name === 'shell_command' ? { command: cmd } : { command: ['bash', '-lc', cmd] };
    sse('response.output_item.done', { output_index: 0, item: { id: `fc${id}`, type: 'function_call', call_id: `call_${id}`, name: tool.name, arguments: JSON.stringify(args), status: 'completed' } });
  } else {
    sse('response.output_item.done', { output_index: 0, item: { id: `m${id}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: `ACK-${id}`, annotations: [] }] } });
  }
  sse('response.completed', { response: { id: `r${id}`, usage } }); r.end();
}

function gemini(body, id, r, stream) {
  const contents = body.contents || [];
  // agy adds this notice after the user input on the first prompt after load.
  // Opt in only for restore probes; the original request is still logged above.
  const isRestartNotice = content => content.role === 'user' && content.parts?.length && content.parts.every(part => typeof part.text === 'string'
    && part.text.startsWith('The following is a <SYSTEM_MESSAGE> not actually sent by the user.')
    && part.text.includes('[Notice] All your subagents and background tasks have been stopped due to server restart.'));
  const relevant = process.env.GEMINI_SKIP_RESTART_NOTICE === '1' ? contents.filter(content => !isRestartNotice(content)) : contents;
  const last = relevant[relevant.length - 1] || {};
  const lastIsToolResult = (last.parts || []).some(p => p.functionResponse);
  const overrides = JSON.parse(process.env.GEMINI_TOOL_OVERRIDES || '{}');
  const tool = Object.entries(overrides).find(([marker]) => has(last, marker))?.[1] || process.env.GEMINI_TOOL || 'run_shell_command';
  const wantTool = !lastIsToolResult && has(last, 'RUN-TOOL') && text(body.tools || []).includes(tool);
  const args = JSON.parse(process.env.GEMINI_TOOL_ARGS || '{}')[tool] ?? (tool === 'web_fetch' ? { prompt: 'summarize https://example.com' }
    : tool === 'run_command' ? { CommandLine: CMD, toolSummary: 'Run the probe command', WaitMsBeforeAsync: 0 }
      : { command: CMD });
  const parts = wantTool ? [{ functionCall: { name: tool, args } }] : [{ text: `ACK-${id}` }];
  const chunk = { candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
  if (stream) { r.writeHead(200, { 'content-type': 'text/event-stream' }); r.end(`data: ${JSON.stringify(chunk)}\r\n\r\n`); }
  else { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify(chunk)); }
}

/** PC-01 opt-in live acceptance: isolated database/network, existing configured model route,
 * real CLI Worker on a sandbox checkout. No intake, notification, delivery or approval. */
import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadTaskCenterConfig, modelEnvironment } from '../../src/task-center/config.js';
import { AgentRegistry } from '../../src/task-center/agents.js';
import { openDatabase } from '../../src/task-center/db.js';
import { TaskStore } from '../../src/task-center/store.js';
import { UsageLedger } from '../../src/task-center/usage-ledger.js';
import { ModelAccessRegistry, createModelProxyServer } from '../../src/task-center/model-proxy.js';
import { createEgressProxyServer } from '../../src/task-center/egress-proxy.js';
import { DockerCli } from '../../src/task-center/docker.js';
import { ensureGateway } from '../../src/task-center/gateway.js';
import { DockerStageExecutor } from '../../src/task-center/docker-executor.js';
import { GitWorkspaces } from '../../src/task-center/git-workspace.js';
import { dockerGitReader } from '../../src/task-center/worker-git.js';
import { RoutingExecutor } from '../../src/task-center/executor.js';
import { DirectStageExecutor } from '../../src/task-center/classifier.js';
import { ProductFlowExecutor } from '../../src/task-center/product.js';
import { TaskScheduler } from '../../src/task-center/scheduler.js';
import { CoordinationService } from '../../src/task-center/coordination.js';
import { parseFlags, sleep } from './shared.js';

const { flags } = parseFlags(process.argv.slice(2));
if (!flags.has('live') || !flags.has('project')) throw new Error('用法：node --import tsx scripts/acceptance/coordination.ts --live --project sandbox-a');
const config = await loadTaskCenterConfig(process.env.TASK_CENTER_CONFIG ?? 'config/task-center.json');
const modelEnv = modelEnvironment(config);
const original = config.projects.find(p => p.id === flags.get('project'));
if (!original || !original.id.startsWith('sandbox-')) throw new Error('仅接受已配置的 sandbox-* 验收项目');
const connection = config.connections.find(c => c.provider === 'anthropic' && c.enabled !== false && modelEnv[c.apiKeyEnv]
  && c.enabledModels?.some(m => m.includes('sonnet')));
if (!connection) throw new Error('未找到已配置、已启用的 Anthropic Sonnet 连接');
const model = connection.enabledModels!.find(m => m.includes('sonnet'))!;
const runId = `pc01-${Date.now()}`;
const dataDir = resolve('data/acceptance',runId);mkdirSync(dataDir,{recursive:true});
const worker={...config.worker,gatewayName:`${runId}-gateway`,internalNetwork:`${runId}-internal`};
const project={...original,repository:undefined,release:undefined,issues:undefined,models:{},maxConcurrency:1,
  execution:{...original.execution,silentTimeoutMs:120000,maxDurationMs:240000}};
const base={provider:connection.provider,model,connectionId:connection.id,skills:[],maxConcurrency:1,projects:[project.id]};
const agents=new AgentRegistry([
  {...base,id:'pc01-coordinator',role:'研发协调员',engine:'direct',capabilities:['coordinate']},
  {...base,id:'pc01-classifier',role:'分类员',engine:'direct',capabilities:['classify']},
  {...base,id:'pc01-tester',role:'测试员',engine:'claude-code',capabilities:['test','report'],
    prompt:'本次仅验收测试与报告。运行 npm test，报告真实结果。不得修改任何文件、提交、推送或联网安装依赖。不要为报告创建文件，直接输出报告。'},
], [project], [connection],modelEnv);
const {db}=openDatabase(join(dataDir,'task-center.db'));const store=new TaskStore(db);const ledger=new UsageLedger(db);const registry=new ModelAccessRegistry();
const docker=new DockerCli();
const problem=await docker.unavailableReason(worker.image);if(problem){db.close();throw new Error(problem);}
let scheduler:TaskScheduler|undefined;
const proxy=createModelProxyServer({config:{projects:[project],pricing:config.pricing},access:registry,ledger,env:modelEnv,
  onPause:(c,r)=>{if(c.stageId)scheduler?.pauseStage(c.stageId,r,{attempt:c.attempt});},onUpstreamLimit:(c,r)=>{if(c.stageId)scheduler?.noteUpstreamLimit(c.stageId,c.attempt,r);}});
const egress=createEgressProxyServer({store,access:registry,projects:[project],onPause:(c,r)=>{if(c.stageId)scheduler?.pauseStage(c.stageId,r);}});
const listen=(server:typeof proxy)=>new Promise<number>((yes,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',()=>yes((server.address() as {port:number}).port));});
let coordination:CoordinationService|undefined;
let passed=false;
try {
 const modelPort=await listen(proxy),egressPort=await listen(egress);
 const reason=await ensureGateway(docker,{worker,modelProxy:{...config.modelProxy,port:modelPort},egressProxy:{...config.egressProxy,port:egressPort}});
 if(reason)throw new Error(reason);
 const modelAccess={registry,anthropicBaseUrl:`http://127.0.0.1:${modelPort}/anthropic`,openaiBaseUrl:`http://127.0.0.1:${modelPort}/openai/v1`};
 const cli=new DockerStageExecutor({dataDir,worker,docker,workspaces:new GitWorkspaces(dataDir, undefined, dockerGitReader(docker, worker.image))});
 const executor=new ProductFlowExecutor(store,new RoutingExecutor({direct:new DirectStageExecutor(),cli,core:{}}));
 scheduler=new TaskScheduler(store,executor,[project],{owner:runId,agents,leaseMs:30000,pollIntervalMs:200,globalConcurrency:1,maxStageAttempts:1,modelAccess});
 coordination=new CoordinationService({db,store,agents,projects:[project],modelAccess});
 const c=coordination.create({title:'PC-01 真实模型只读测试验收',agentId:'pc01-coordinator',projectIds:[project.id]});
 coordination.start();scheduler.start();
 const message=coordination.post(c.id,{clientKey:randomUUID(),intent:'delegate',body:`请在 ${project.id} 项目执行一项独立测试任务：在当前仓库运行 npm test，核对所有测试是否通过，报告测试数量、失败详情和当前提交。只做测试和报告，不改代码、不提交、不推送、不发布、不安装依赖。目标与验收已明确，请直接创建这一项任务。`});
 console.log(JSON.stringify({runId,dataDir,model,project:project.id,conversationId:c.id,messageId:message.id}));
 const deadline=Date.now()+8*60000;let signature='';
 while(Date.now()<deadline){
  await sleep(1000);
  const view=coordination.history(c.id);const items=store.listWorkItems();
  const state={messages:view.messages.map(m=>({role:m.role,status:m.status,error:m.error})),tasks:items.map(w=>({id:w.id,status:w.status,template:w.template,stages:store.listStageTasks(w.id).map(s=>({key:s.stageKey,status:s.status,error:s.error,reason:s.attentionReason}))}))};
  const current=JSON.stringify(state);if(signature!==current){console.log(current);signature=current;}
  if(items.length>1)throw new Error('错误：产生多于一个工作项');
  if(view.messages.some(m=>m.status==='failed'))throw new Error('协调模型回复失败');
  const item=items[0];
  if(item?.template==='development'||item?.template==='product-analysis')throw new Error('错误：只读测试任务被分类到非测试路径');
  if(item?.status==='failed'||item?.status==='needs_attention')throw new Error('真实执行需要处理，见运行记录');
  if(item?.status==='completed'){
   await coordination.idle();const final=coordination.history(c.id);
   if(!final.messages.some(m=>m.role==='system'&&m.body.includes('已完成')))continue;
   const evidence={runId,model,project:project.id,conversation:final,stages:store.listStageTasks(item.id),usage:ledger.overview()};
   writeFileSync(join(dataDir,'result.json'),JSON.stringify(evidence,null,2));console.log(JSON.stringify({result:'PASS',evidence:join(dataDir,'result.json'),usage:evidence.usage}));passed=true;break;
  }
 }
 if(!passed)throw new Error('验收超时');
} finally {
 // Pause active attempts (not shutdown-detach) before disposing this isolated core.
 for(const run of scheduler?.running??[])scheduler?.pauseStage(run.stageId,'隔离验收结束');
 await coordination?.stop();await scheduler?.stop();
 const evidence={passed,workItems:store.listWorkItems().map(w=>({...w,stages:store.listStageTasks(w.id)})),usage:ledger.overview()};
 writeFileSync(join(dataDir,'summary.json'),JSON.stringify(evidence,null,2));
 proxy.closeAllConnections();proxy.close();egress.closeAllConnections();egress.close();
 await docker.remove(worker.gatewayName);await docker.exec(['network','rm',worker.internalNetwork]);db.close();
 console.log(`验收记录：${dataDir}`);
}

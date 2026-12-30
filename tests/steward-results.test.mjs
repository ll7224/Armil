import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AttemptInbox } from '../src/task-center/live-input.ts';
import { stageLogPath } from '../src/task-center/stage-logs.ts';
import { stewardFixture } from './helpers/steward.mjs';

function make20Items(overrides = {}) {
  return Array.from({ length: 20 }, (_, i) => {
    const idx = i + 1;
    const anchorId = `session-${String(idx).padStart(2, '0')}`;
    const ov = overrides[anchorId] ?? {};
    return {
      anchorId,
      title: ov.title ?? `会话条目 #${idx}`,
      subtitle: ov.subtitle ?? `示例会话摘要 ${idx}`,
      statusLabel: ov.statusLabel ?? (idx % 3 === 0 ? '待核验' : '进行中'),
      attributes: {
        lineHeight: '1.6',
        statusDot: '6px',
        ...(ov.attributes ?? {}),
      },
    };
  });
}

test('ST-09 成果发布、局部对比与相对上次保留版的意外回归、旧版/磁盘漂移 409、保留不扩权不代验与反馈只回单项目', async t => {
  const f = stewardFixture(t);
  await f.listen();
  const [sArmil, sRelay, sDesk] = f.trio();
  const deskDir = f.registry.getById('desk').workspaceDir;
  mkdirSync(join(deskDir, 'preview'), { recursive: true });
  writeFileSync(join(deskDir, 'preview', 'narrow.html'), '<!doctype html><html><body><script>alert(1)</script><p>Desk Narrow</p></body></html>');
  writeFileSync(join(deskDir, 'preview', 'shot.png'), Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));

  await f.request('/steward/settings', {
    version: 1, enabled: true, projectIds: f.ids, manageProjectIds: ['relay', 'desk'], acceptProjectIds: ['desk'],
  });
  const mDesk = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: sDesk.item.id, stageId: sDesk.stage.id,
    attempt: 1, original: '调整丙会话列表行距与状态点清晰度',
  })).body;
  const mRelay = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: sRelay.item.id, stageId: sRelay.stage.id,
    attempt: 1, original: '修复乙审批重复',
  })).body;

  // 1) 发布第 1 版 20 条样例（含静态 HTML、图片、缺失图片、本地回环预览）
  const v1Res = await f.post(`/steward/mandates/${mDesk.id}/results`, {
    kind: 'sample',
    title: '丙窄窗会话列表样例',
    summary: '先给 20 条会话的可滚动样例确认行距与状态点。',
    items: make20Items(),
    previewRefs: [
      { refId: 'html-1', kind: 'static_html', label: '窄窗静态样例', relPath: 'preview/narrow.html' },
      { refId: 'img-ok', kind: 'image', label: '样例截图', relPath: 'preview/shot.png' },
      { refId: 'img-miss', kind: 'image', label: '缺失的暗色截图', relPath: 'preview/missing.png' },
      { refId: 'srv-1', kind: 'local_url', label: '本机预览服务', url: 'http://127.0.0.1:4399/preview' },
    ],
  });
  assert.equal(v1Res.status, 201);
  const v1 = v1Res.body;
  assert.equal(v1.resultSeq, 1);
  assert.equal(v1.items.length, 20);
  assert.equal(v1.previewRefs.find(r => r.refId === 'img-miss').available, false);

  // 2) 受控预览引用校验：HTML 正常返回且带沙箱提示，缺失图片如实返回 available:false，绝不泄露本机绝对路径
  const refHtml = await f.request(`/steward/results/${v1.id}/preview-refs/html-1`);
  assert.equal(refHtml.status, 200);
  assert.equal(refHtml.body.available, true);
  assert.match(refHtml.body.sandboxNotice, /禁用脚本与外链/);
  assert.equal(JSON.stringify(refHtml.body).includes(deskDir), false);

  const refMiss = await f.request(`/steward/results/${v1.id}/preview-refs/img-miss`);
  assert.equal(refMiss.status, 200);
  assert.equal(refMiss.body.available, false);

  // 3) 对第 1 版执行「保留这版」：只锁定第 1 版，绝不扩权、绝不写入人工介入、绝不放行含主观项的代验
  await f.request(`/steward/mandates/${mDesk.id}/requirements`, {
    epoch: mDesk.epoch, revision: mDesk.revision,
    items: [{ label: '状态点视觉清晰自然', kind: 'subjective' }],
  });
  const keepReqId = randomUUID();
  const keepRes = await f.post(`/steward/results/${v1.id}/feedback`, {
    requestId: keepReqId, hostId: v1.hostId, epoch: mDesk.epoch, mandateRevision: mDesk.revision,
    expectedArtifactVersion: v1.artifactVersion, action: 'keep',
  });
  assert.equal(keepRes.status, 200);
  assert.equal(keepRes.body.ok, true);
  assert.equal(keepRes.body.acknowledged, true);
  assert.equal(keepRes.body.result.keptByFeedbackId, keepRes.body.record.id);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM interventions').get().n, 0);
  // 同 requestId 重放幂等且不重复播应答动画（acknowledged: false）
  const keepReplay = await f.post(`/steward/results/${v1.id}/feedback`, {
    requestId: keepReqId, hostId: v1.hostId, epoch: mDesk.epoch, mandateRevision: mDesk.revision,
    expectedArtifactVersion: v1.artifactVersion, action: 'keep',
  });
  assert.equal(keepReplay.status, 200);
  assert.equal(keepReplay.body.replayed, true);
  assert.equal(keepReplay.body.acknowledged, false);
  // 参数不一致的同 requestId -> 409
  const keepTamper = await f.post(`/steward/results/${v1.id}/feedback`, {
    requestId: keepReqId, hostId: v1.hostId, epoch: mDesk.epoch, mandateRevision: mDesk.revision,
    expectedArtifactVersion: v1.artifactVersion, action: 'revise', feedbackText: '篡改',
  });
  assert.equal(keepTamper.status, 409);
  // 保留样例绝不替代最终验收（含主观项仍被阻塞）
  const tryAccept = await f.post(`/steward/mandates/${mDesk.id}/accept`, {
    requestId: randomUUID(), epoch: mDesk.epoch, revision: mDesk.revision,
  });
  assert.equal(tryAccept.body.accepted, false);

  // 4) 对第 1 版提交「提修改意见」（只回到丙的会话，零输入给甲/乙，不消耗自动返工额度）
  const armilBefore = new AttemptInbox(sArmil.dir).entries().length;
  const relayBefore = new AttemptInbox(sRelay.dir).entries().length;
  const revRes = await f.post(`/steward/results/${v1.id}/feedback`, {
    requestId: randomUUID(), hostId: v1.hostId, epoch: mDesk.epoch, mandateRevision: mDesk.revision,
    expectedArtifactVersion: v1.artifactVersion, action: 'revise',
    anchorId: 'session-10', anchorLabel: '会话条目 #10', feedbackText: '行距保留，状态点再明显一点',
  });
  assert.equal(revRes.status, 200);
  assert.equal(revRes.body.ok, true);
  assert.equal(revRes.body.record.deliveryStatus, 'sent');
  assert.equal(new AttemptInbox(sArmil.dir).entries().length, armilBefore);
  assert.equal(new AttemptInbox(sRelay.dir).entries().length, relayBefore);
  const deskLast = new AttemptInbox(sDesk.dir).entries().at(-1);
  assert.match(deskLast.text, /行距保留，状态点再明显一点/);
  assert.match(deskLast.text, /会话条目 #10/);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM steward_reworks').get().n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM interventions').get().n, 0);

  // 反馈在途（sent）期间，rework/reconcile 不得误杀 result_feedback 槽位，且 acceptance 必须拦截
  const rwRec = await f.post('/steward/rework/reconcile', {});
  assert.equal(rwRec.status, 200);
  const accDuringFb = await f.request(`/steward/mandates/${mDesk.id}/acceptance`);
  assert.equal(accDuringFb.body.canAccept, false);

  // 模拟丙确认收到输入并完成第 2 轮产出第 2 版 -> 槽位自然释放，再发布第 2 版（仅改 statusDot）与第 3 版（意外改坏 lineHeight！）
  writeFileSync(join(sDesk.dir, 'receipts', 'ack.json'), JSON.stringify({ seq: revRes.body.record.inputSeq }));
  appendFileSync(stageLogPath(join(f.root, 'data'), sDesk.stage.id, 1), [
    { id: revRes.body.record.inputSeq, result: { turn: { id: 't2' } } },
    { method: 'turn/started', params: { turn: { id: 't2' } } },
    { method: 'item/completed', params: { turnId: 't2', item: { id: 'ans-t2', type: 'agentMessage', text: '已按意见调整状态点。\n状态：完成' } } },
    { method: 'turn/completed', params: { turn: { id: 't2', status: 'completed' } } },
  ].map(r => JSON.stringify(r) + '\n').join(''));
  f.local.notifySessionChange(sDesk.stage.id, { immediate: true });
  await f.post('/steward/results/reconcile', {});
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM steward_continuation_slots WHERE owner_kind = 'result_feedback'").get().n, 0);

  writeFileSync(join(deskDir, 'style.css'), '.dot { width: 8px; }');
  const v2 = (await f.post(`/steward/mandates/${mDesk.id}/results`, {
    kind: 'sample', title: '丙窄窗会话列表样例', summary: '第 2 版：增强状态点，保留行距。',
    baseResultId: v1.id, intendedTargets: ['statusDot'],
    items: make20Items({ 'session-10': { attributes: { lineHeight: '1.6', statusDot: '8px' } } }),
  })).body;
  assert.equal(v2.resultSeq, 2);
  assert.equal(v2.changes.length, 1);
  assert.equal(v2.regressions.length, 0);

  // 旧版 v1 绝不可确认或提交反馈（409）
  const staleV1 = await f.post(`/steward/results/${v1.id}/feedback`, {
    requestId: randomUUID(), hostId: v1.hostId, epoch: mDesk.epoch, mandateRevision: mDesk.revision,
    expectedArtifactVersion: v1.artifactVersion, action: 'revise', feedbackText: '用旧版提交',
  });
  assert.equal(staleV1.status, 409);

  // 第 3 版在调整 statusDot 时意外改动了 lineHeight（相对 v2 与上次保留版 v1 均构成范围外回归！）
  writeFileSync(join(deskDir, 'style.css'), '.dot { width: 10px; line-height: 1.3; }');
  const v3 = (await f.post(`/steward/mandates/${mDesk.id}/results`, {
    kind: 'sample', title: '丙窄窗会话列表样例', summary: '第 3 版：再次调大状态点。',
    baseResultId: v2.id, intendedTargets: ['statusDot'],
    items: make20Items({ 'session-10': { attributes: { lineHeight: '1.3', statusDot: '10px' } } }),
  })).body;
  assert.equal(v3.resultSeq, 3);
  assert.ok(v3.regressions.some(r => r.anchorId === 'session-10' && r.field === 'lineHeight'));
  assert.equal(v3.keptAgainstResultId, v1.id);

  // 磁盘文件修改但未登记 v4 -> 对 v3 的 keep / revise 必须 409（杜绝未登记漂移误确认）
  writeFileSync(join(deskDir, 'style.css'), '.dot { width: 12px; }');
  const driftKeep = await f.post(`/steward/results/${v3.id}/feedback`, {
    requestId: randomUUID(), hostId: v3.hostId, epoch: mDesk.epoch, mandateRevision: mDesk.revision,
    expectedArtifactVersion: v3.artifactVersion, action: 'keep',
  });
  assert.equal(driftKeep.status, 409);

  // 改回 v3 一致文件并验证受控预览 SHA 校验（改磁盘 HTML 后读 v1 的 html-1 必须标为不可用，绝不拿新文件冒充旧版）
  writeFileSync(join(deskDir, 'preview', 'narrow.html'), '<p>tampered</p>');
  const refTampered = await f.request(`/steward/results/${v1.id}/preview-refs/html-1`);
  assert.equal(refTampered.status, 200);
  assert.equal(refTampered.body.available, false);
  assert.match(refTampered.body.reason, /不一致/);

  // 跨托管项 baseResultId 拒绝（400）
  const crossBase = await f.post(`/steward/mandates/${mRelay.id}/results`, {
    kind: 'sample', title: '乙样例', summary: '', baseResultId: v1.id, items: make20Items().slice(0, 2),
  });
  assert.equal(crossBase.status, 400);
});

test('ST-09 安全边界、主输入框受控直投守门、撤权不复活与设备 403', async t => {
  const f = stewardFixture(t);
  await f.listen();
  const [, sRelay, sDesk] = f.trio();
  const deskDir = f.registry.getById('desk').workspaceDir;
  mkdirSync(join(deskDir, 'preview'), { recursive: true });
  writeFileSync(join(deskDir, '.env'), 'API_KEY=secret');
  symlinkSync(join(deskDir, '.env'), join(deskDir, 'preview', 'link.html'));

  await f.request('/steward/settings', {
    version: 1, enabled: true, projectIds: f.ids, manageProjectIds: ['relay', 'desk'],
  });
  const mDesk = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: sDesk.item.id, stageId: sDesk.stage.id,
    attempt: 1, original: '丙样例',
  })).body;

  // 1) 拒绝重复 anchorId、拒绝软链/凭据文件、拒绝 1420/核心端口与外部 URL
  const dupAnchor = await f.post(`/steward/mandates/${mDesk.id}/results`, {
    kind: 'sample', title: '重复锚点', summary: '',
    items: [{ anchorId: 'a1', title: '1' }, { anchorId: 'a1', title: '2' }],
  });
  assert.equal(dupAnchor.status, 400);

  const symRef = await f.post(`/steward/mandates/${mDesk.id}/results`, {
    kind: 'sample', title: '软链测试', summary: '', items: [{ anchorId: 'a1', title: '1' }],
    previewRefs: [{ refId: 'r1', kind: 'static_html', label: '软链', relPath: 'preview/link.html' }],
  });
  assert.equal(symRef.status, 403);

  const corePort = f.server.address().port;
  for (const badUrl of ['http://127.0.0.1:1420/', `http://127.0.0.1:${corePort}/api/v1/health`, 'https://evil.example.com/a', 'file:///etc/passwd']) {
    const bad = await f.post(`/steward/mandates/${mDesk.id}/results`, {
      kind: 'sample', title: '危险 URL', summary: '', items: [{ anchorId: 'a1', title: '1' }],
      previewRefs: [{ refId: 'u1', kind: 'local_url', label: '危险', url: badUrl }],
    });
    assert.ok(bad.status === 400 || bad.status === 403, `应拦截 ${badUrl}，实际 ${bad.status}`);
  }

  // 发布合法唯一样例
  const sample = (await f.post(`/steward/mandates/${mDesk.id}/results`, {
    kind: 'sample', title: '丙唯一样例', summary: '', items: make20Items().slice(0, 3),
  })).body;

  // 2) 主输入框受控直投守门：疑问、引用、条件、不可见字符、跨项目提及、askModel、错 hostId 全部拦截
  const baseDirect = {
    hostId: sample.hostId,
    expectedResultId: sample.id,
    expectedArtifactVersion: sample.artifactVersion,
    expectedMandateEpoch: mDesk.epoch,
    expectedMandateRevision: mDesk.revision,
  };
  for (const badText of [
    '状态点是不是太小了？先聊聊',
    '同事说：行距保留，状态点再明显一点',
    '小王说：状态点太小。这里行距保留',
    '「别改」，状态点再明显一点',
    '如果明天还挤再改状态点',
    '下周再改状态点',
    '状态点改大吗',
    '算了不改了',
    '先不要动行距',
    '状态点改大\u202E一点',
    '参考 Relay 的样式改一下状态点',
  ]) {
    const r = await f.post('/steward/results/direct-feedback', { ...baseDirect, requestId: randomUUID(), text: badText });
    assert.equal(r.status, 200);
    assert.equal(r.body.routed, false, `应拦截直投：${badText}`);
  }
  const askBlocked = await f.post('/steward/results/direct-feedback', {
    ...baseDirect, requestId: randomUUID(), text: '行距保留，状态点再明显一点', askModel: true,
  });
  assert.equal(askBlocked.body.routed, false);

  const wrongHost = await f.post('/steward/results/direct-feedback', {
    ...baseDirect, hostId: 'host-other', requestId: randomUUID(), text: '行距保留，状态点再明显一点',
  });
  assert.equal(wrongHost.status, 409);

  // 唯一指向当前样例的明确直接反馈 -> 成功直投丙
  const okDirect = await f.post('/steward/results/direct-feedback', {
    ...baseDirect, requestId: randomUUID(), text: '行距保留，状态点再明显一点', anchorId: 'session-01', anchorLabel: '会话条目 #1',
  });
  assert.equal(okDirect.status, 200);
  assert.equal(okDirect.body.routed, true);
  assert.equal(okDirect.body.feedback.record.deliveryStatus, 'sent');

  // 3) 设备令牌访问所有 /steward/results* 与 /preview-refs/* 返回 403，/health 不暴露 stewardResults
  const ch = (await f.post('/auth/pair/challenge', { scope: 'mobile_cockpit' })).body;
  const pairRes = await fetch(`http://127.0.0.1:${f.server.address().port}/api/v1/auth/pair`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: ch.code, deviceName: 'iPhone', platform: 'ios', scope: 'mobile_cockpit' }),
  });
  const devToken = (await pairRes.json()).token;
  assert.equal((await f.request('/steward/results', undefined, devToken)).status, 403);
  assert.equal((await f.post(`/steward/results/${sample.id}/feedback`, {}, devToken)).status, 403);
  assert.equal((await f.request(`/steward/results/${sample.id}/preview-refs/x`, undefined, devToken)).status, 403);
  assert.equal((await f.request('/health', undefined, devToken)).body.capabilities.stewardResults, undefined);

  // 4) 撤回 desk 托管权再重新授权 -> 旧成果与旧反馈不可见、不复活
  await f.request('/steward/settings', { version: 2, manageProjectIds: ['relay'] });
  assert.equal((await f.request('/steward/results')).body.items.length, 0);
  assert.equal((await f.request(`/steward/results/${sample.id}`)).status, 404);
  await f.request('/steward/settings', { version: 3, manageProjectIds: ['relay', 'desk'] });
  assert.equal((await f.request('/steward/results')).body.items.length, 0);
});

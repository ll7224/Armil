import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { protectStewardPush } from '../src/task-center/steward/dispatch.ts';
import { stewardFixture } from './helpers/steward.mjs';

async function readSseUntil(url, token, predicate, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const received = [];
  try {
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const dataLine = block.split('\n').find(l => l.startsWith('data: '));
        if (dataLine) {
          try {
            const parsed = JSON.parse(dataLine.slice(6));
            received.push(parsed);
            if (predicate(received)) {
              controller.abort();
              return received;
            }
          } catch { /* ignore non-json comment */ }
        }
      }
    }
  } catch (err) {
    if (!(err && err.name === 'AbortError')) throw err;
  } finally {
    clearTimeout(timer);
  }
  return received;
}

test('ST-17 跨端成果视图：三主体对象级范围、禁止越权管理与本地文件、SSE/深链/通知受限、跨端单次消费与防重放', async t => {
  const f = stewardFixture(t);
  const [sArmil, sRelay, sDesk] = f.trio();
  const base = await f.listen();

  // 启用管家并授予 relay & desk 读取 + 托管
  await f.request('/steward/settings', {
    version: 1,
    enabled: true,
    projectIds: ['armil', 'relay', 'desk'],
    manageProjectIds: ['relay', 'desk'],
  });

  // 绑定 relay 与 desk 托管项，并各发布一版成果（包含敏感本地路径与受控预览文件，验证跨端绝不泄露）
  const bindRelay = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: sRelay.item.id, stageId: sRelay.stage.id, attempt: 1, original: '修好重启审批去重',
  })).body;
  const bindDesk = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: sDesk.item.id, stageId: sDesk.stage.id, attempt: 1, original: '优化窄窗列表样例',
  })).body;

  const deskDir = f.registry.getById('desk').workspaceDir;
  writeFileSync(join(deskDir, 'sample.html'), '<!doctype html><html><body>SECRET_LOCAL_HTML</body></html>');

  const relayRes1 = (await f.post(`/steward/mandates/${encodeURIComponent(bindRelay.id)}/results`, {
    kind: 'deliverable',
    title: '乙审批去重成果',
    summary: '已修改 /Users/Apple/private/secret.ts 并修复重复弹窗，凭据 sk-1234567890abcdef 已隐藏',
    items: [{ anchorId: 'r1', title: '审批幂等项', statusLabel: '已修复' }],
  })).body;

  const deskRes1 = (await f.post(`/steward/mandates/${encodeURIComponent(bindDesk.id)}/results`, {
    kind: 'sample',
    title: '丙窄窗列表样例 v1',
    summary: '调整状态点与行距，源文件在 /Users/Apple/code/desk/list.css',
    items: [{ anchorId: 'd1', title: '会话列表第 1 项', statusLabel: '已调优' }],
    previewRefs: [{ refId: 'p1', kind: 'static_html', label: '窄窗预览', relPath: 'sample.html' }],
  })).body;

  // 配对两个独立设备：手机伴侣 (mobile_cockpit) 与远端桌面 (remote_desktop)
  const mobChallenge = f.tokens.createPairingChallenge({ scope: 'mobile_cockpit' });
  const mobile = f.tokens.redeemPairingChallenge({ code: mobChallenge.code, deviceName: 'My iPhone', platform: 'ios' });
  const remChallenge = f.tokens.createPairingChallenge({ scope: 'remote_desktop' });
  const remote = f.tokens.redeemPairingChallenge({ code: remChallenge.code, deviceName: 'MacBook Remote', platform: 'macos', scope: 'remote_desktop' });

  const reqAs = async (token, path, method = 'GET', body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };

  // 1) 未显式授权前：手机与远端桌面一律 403 fail-closed；health 不暴露 companionResults 也不暴露任何 steward*
  assert.equal((await reqAs(mobile.token, '/api/v1/companion/results')).status, 403);
  assert.equal((await reqAs(remote.token, '/api/v1/companion/results')).status, 403);
  const preHealthMob = (await reqAs(mobile.token, '/api/v1/health')).body;
  assert.equal(preHealthMob.capabilities.companionResults, undefined);
  assert.equal(preHealthMob.capabilities.steward, undefined);
  // 旧客户端基础能力无破坏
  assert.equal((await reqAs(mobile.token, '/api/v1/cockpit')).status, 200);

  // 2) 设备绝不能管理授权、历史学习、记忆、跨端授权或读取本地文件（手机 403 DESKTOP_ONLY / 远端桌面 403 HOST_ADMIN_ONLY）
  const forbiddenPaths = [
    ['GET', '/api/v1/steward/settings'],
    ['PATCH', '/api/v1/steward/settings'],
    ['GET', '/api/v1/steward/learning'],
    ['GET', '/api/v1/steward/memories'],
    ['GET', '/api/v1/steward/companion/grants'],
    ['PUT', '/api/v1/steward/companion/grants'],
    ['GET', `/api/v1/steward/results/${encodeURIComponent(deskRes1.id)}/preview-refs/p1`],
    ['GET', '/api/v1/steward/evidence-refs/ref-any'],
  ];
  for (const [m, p] of forbiddenPaths) {
    const rm = await reqAs(mobile.token, p, m, m === 'GET' ? undefined : {});
    assert.equal(rm.status, 403, `mobile should be 403 on ${m} ${p}`);
    assert.equal(rm.body.code, 'DESKTOP_ONLY');
    const rr = await reqAs(remote.token, p, m, m === 'GET' ? undefined : {});
    assert.equal(rr.status, 403, `remote_desktop should be 403 on ${m} ${p}`);
    assert.equal(rr.body.code, 'HOST_ADMIN_ONLY');
  }

  // 3) 本机管理员显式配置对象级范围：手机仅开放 desk，远端桌面开放 relay + desk
  const g1 = await f.request('/steward/companion/grants', {
    deviceId: mobile.deviceId,
    enabled: true,
    allowedProjectIds: ['desk'],
    allowDecisions: true,
  }, f.admin, 'PUT');
  assert.equal(g1.status, 200);
  const g2 = await f.request('/steward/companion/grants', {
    deviceId: remote.deviceId,
    enabled: true,
    allowedProjectIds: ['relay', 'desk'],
    allowDecisions: true,
  }, f.admin, 'PUT');
  assert.equal(g2.status, 200);

  // 授权后 health 仅暴露 companionResults，仍不暴露任何 steward 管理能力位
  const postHealthMob = (await reqAs(mobile.token, '/api/v1/health')).body;
  assert.equal(postHealthMob.capabilities.companionResults, true);
  assert.equal(postHealthMob.capabilities.steward, undefined);
  assert.equal(postHealthMob.capabilities.stewardLearning, undefined);
  assert.equal(postHealthMob.capabilities.stewardMemory, undefined);

  // 4) 对象级范围核验 + 脱敏校验（无本机路径、无原始 HTML / relPath）
  const mobList = await reqAs(mobile.token, '/api/v1/companion/results');
  assert.equal(mobList.status, 200);
  assert.equal(mobList.body.actorScope, 'mobile_cockpit');
  assert.deepEqual(mobList.body.items.map(i => i.projectId), ['desk']);
  const deskSummary = mobList.body.items[0];
  assert.equal(deskSummary.hasPreview, true);
  assert.doesNotMatch(JSON.stringify(deskSummary), /\/Users\/Apple|sample\.html|SECRET_LOCAL_HTML/);
  assert.match(deskSummary.summary, /\[本机路径已隐藏\]/);
  // 手机尝试直接按 ID 读取未授权的 relay 成果 -> 403
  assert.equal((await reqAs(mobile.token, `/api/v1/companion/results/${encodeURIComponent(relayRes1.id)}`)).status, 403);

  const remList = await reqAs(remote.token, '/api/v1/companion/results');
  assert.equal(remList.status, 200);
  assert.equal(remList.body.actorScope, 'remote_desktop');
  assert.equal(remList.body.items.length, 2);
  const relaySummary = remList.body.items.find(i => i.projectId === 'relay');
  assert.doesNotMatch(JSON.stringify(relaySummary), /\/Users\/Apple|sk-1234567890/);

  const adminList = await reqAs(f.admin, '/api/v1/companion/results');
  assert.equal(adminList.status, 200);
  assert.equal(adminList.body.actorScope, 'local_admin');
  assert.equal(adminList.body.items.length, 2);

  // 5) 深链受限核验：有效 ID 仅跳协议页且零正文泄露；非法 ID 返回 404
  const openOk = await fetch(`${base}/open/companion/result/${encodeURIComponent(deskRes1.id)}`);
  assert.equal(openOk.status, 200);
  assert.equal(openOk.headers.get('cache-control'), 'no-store');
  assert.match(openOk.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  const openHtml = await openOk.text();
  assert.match(openHtml, new RegExp(`agent-os://companion/result/${deskRes1.id}`));
  assert.doesNotMatch(openHtml, /丙窄窗列表样例|Users\/Apple|SECRET_LOCAL_HTML/);
  const openBad = await fetch(`${base}/open/companion/result/${encodeURIComponent('../etc/passwd')}`);
  assert.equal(openBad.status, 404);

  // 通知内容受限：托管会话推送剥离正文摘要
  const strippedPush = protectStewardPush(f.db, { id: sDesk.item.id }, {
    key: 'k1', workItemId: sDesk.item.id, kind: 'review', summary: '敏感正文不应外发',
  });
  assert.equal(strippedPush.summary, undefined);

  // 6) SSE 正向投影受限：手机仅收 desk 的脱敏 companion.result.updated，绝不收 relay 成果事件或 steward.* 事件
  const hostId = preHealthMob.hostId;
  const ssePromise = readSseUntil(
    `${base}/api/v1/events`,
    mobile.token,
    events => events.some(e => e.type === 'companion.result.updated' && e.payload?.projectId === 'desk'),
    4000,
  );
  // 等待连接建立后先发一条未授权项目 relay 的成果，再发一条授权项目 desk 的处理事件
  await new Promise(r => setTimeout(r, 150));
  const relayRes2 = (await f.post(`/steward/mandates/${encodeURIComponent(bindRelay.id)}/results`, {
    kind: 'deliverable', title: '乙第 2 版', summary: '未授权给手机的项目更新',
    items: [{ anchorId: 'r1', title: '审批幂等项', statusLabel: '已加固' }],
  })).body;
  assert.equal(relayRes2.resultSeq, 2);

  // 7) 跨端单次消费：手机先处理 desk v1「保留这版」
  const mobDecReqId = randomUUID();
  const mobDec = await reqAs(mobile.token, `/api/v1/companion/results/${encodeURIComponent(deskRes1.id)}/decide`, 'POST', {
    requestId: mobDecReqId,
    hostId,
    expectedResultSeq: deskRes1.resultSeq,
    expectedArtifactVersion: deskRes1.artifactVersion,
    expectedMandateEpoch: deskRes1.mandateEpoch,
    expectedMandateRevision: deskRes1.mandateRevision,
    action: 'keep',
  });
  assert.equal(mobDec.status, 200);
  assert.equal(mobDec.body.replayed, false);
  assert.equal(mobDec.body.decision.actorScope, 'mobile_cockpit');
  assert.equal(mobDec.body.result.actionable, false);

  // 验证 SSE 收到的事件：有 desk 脱敏事件，零 relay 事件，零 steward.* 事件
  const sseEvents = await ssePromise;
  assert.ok(sseEvents.some(e => e.type === 'companion.result.updated' && e.payload.projectId === 'desk' && e.payload.action === 'decided'));
  assert.equal(sseEvents.some(e => e.type === 'companion.result.updated' && e.payload.projectId === 'relay'), false);
  assert.equal(sseEvents.some(e => String(e.type).startsWith('steward.')), false);

  // 同主体同 requestId 幂等重放 -> 200 replayed:true
  const mobReplay = await reqAs(mobile.token, `/api/v1/companion/results/${encodeURIComponent(deskRes1.id)}/decide`, 'POST', {
    requestId: mobDecReqId,
    hostId,
    expectedResultSeq: deskRes1.resultSeq,
    expectedArtifactVersion: deskRes1.artifactVersion,
    expectedMandateEpoch: deskRes1.mandateEpoch,
    expectedMandateRevision: deskRes1.mandateRevision,
    action: 'keep',
  });
  assert.equal(mobReplay.status, 200);
  assert.equal(mobReplay.body.replayed, true);

  // 远端桌面与本机桌面再处理同一版本 -> 立即失效返回 409！
  const remConflict = await reqAs(remote.token, `/api/v1/companion/results/${encodeURIComponent(deskRes1.id)}/decide`, 'POST', {
    requestId: randomUUID(),
    hostId,
    expectedResultSeq: deskRes1.resultSeq,
    expectedArtifactVersion: deskRes1.artifactVersion,
    expectedMandateEpoch: deskRes1.mandateEpoch,
    expectedMandateRevision: deskRes1.mandateRevision,
    action: 'keep',
  });
  assert.equal(remConflict.status, 409);

  const localConflict = await f.post(`/steward/results/${encodeURIComponent(deskRes1.id)}/feedback`, {
    requestId: randomUUID(),
    hostId,
    epoch: deskRes1.mandateEpoch,
    mandateRevision: deskRes1.mandateRevision,
    expectedArtifactVersion: deskRes1.artifactVersion,
    action: 'keep',
  });
  assert.equal(localConflict.status, 409);

  // 8) 反向单次消费：本机桌面先处理 relay v2 -> 远端桌面立即失效（409）
  const localRelayKeep = await f.post(`/steward/results/${encodeURIComponent(relayRes2.id)}/feedback`, {
    requestId: randomUUID(),
    hostId,
    epoch: relayRes2.mandateEpoch,
    mandateRevision: relayRes2.mandateRevision,
    expectedArtifactVersion: relayRes2.artifactVersion,
    action: 'keep',
  });
  assert.equal(localRelayKeep.status, 200);
  const remAfterLocal = await reqAs(remote.token, `/api/v1/companion/results/${encodeURIComponent(relayRes2.id)}`);
  assert.equal(remAfterLocal.body.actionable, false);
  assert.equal(remAfterLocal.body.resolved.actorScope, 'local_admin');
  const remRelayConflict = await reqAs(remote.token, `/api/v1/companion/results/${encodeURIComponent(relayRes2.id)}/decide`, 'POST', {
    requestId: randomUUID(),
    hostId,
    expectedResultSeq: relayRes2.resultSeq,
    expectedArtifactVersion: relayRes2.artifactVersion,
    expectedMandateEpoch: relayRes2.mandateEpoch,
    expectedMandateRevision: relayRes2.mandateRevision,
    action: 'keep',
  });
  assert.equal(remRelayConflict.status, 409);

  // 9) 过期版本不可重放：relay v1 已被 v2 取代，重放 v1 必返 409
  const staleReplay = await reqAs(remote.token, `/api/v1/companion/results/${encodeURIComponent(relayRes1.id)}/decide`, 'POST', {
    requestId: randomUUID(),
    hostId,
    expectedResultSeq: relayRes1.resultSeq,
    expectedArtifactVersion: relayRes1.artifactVersion,
    expectedMandateEpoch: relayRes1.mandateEpoch,
    expectedMandateRevision: relayRes1.mandateRevision,
    action: 'keep',
  });
  assert.equal(staleReplay.status, 409);

  // 10) 吊销设备后授权同步清理、立即失活
  const revokeRes = await f.request(`/auth/devices/${encodeURIComponent(mobile.deviceId)}`, undefined, f.admin, 'DELETE');
  assert.equal(revokeRes.status, 200);
  assert.equal((await reqAs(mobile.token, '/api/v1/companion/results')).status, 401);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS c FROM steward_companion_grants WHERE device_id = ?').get(mobile.deviceId).c, 0);
});

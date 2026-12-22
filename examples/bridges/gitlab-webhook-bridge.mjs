#!/usr/bin/env node
/**
 * 零依赖 GitLab ↔ Armil 轻量外部桥接示例。
 *
 * 环境变量：
 * - ARMIL_CORE_URL       默认 http://127.0.0.1:7420
 * - ARMIL_ADMIN_TOKEN    Armil 管理员令牌
 * - ARMIL_WEBHOOK_SECRET 与 Armil 出站 Webhook 约定的 HMAC 密钥
 * - GITLAB_WEBHOOK_TOKEN GitLab Webhook Secret Token（X-Gitlab-Token）
 * - GITLAB_API_BASE      如 https://gitlab.example.com/api/v4
 * - GITLAB_TOKEN         具备 api 评论权限的 Token（仅用于回写 Issue 评论）
 * - BRIDGE_PORT          默认 8787
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const CORE_URL = (process.env.ARMIL_CORE_URL || 'http://127.0.0.1:7420').replace(/\/+$/, '');
const ADMIN_TOKEN = process.env.ARMIL_ADMIN_TOKEN || '';
const WEBHOOK_SECRET = process.env.ARMIL_WEBHOOK_SECRET || '';
const GITLAB_SECRET = process.env.GITLAB_WEBHOOK_TOKEN || '';
const GITLAB_API = (process.env.GITLAB_API_BASE || '').replace(/\/+$/, '');
const GITLAB_TOKEN = process.env.GITLAB_TOKEN || '';
const PORT = Number(process.env.BRIDGE_PORT || 8787);
const ALLOW_INSECURE = process.env.BRIDGE_ALLOW_INSECURE === '1';
const MAX_BODY_BYTES = 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function verifySignature(rawBody, headerSig) {
  if (!WEBHOOK_SECRET) return ALLOW_INSECURE;
  if (typeof headerSig !== 'string' || !headerSig.startsWith('sha256=')) return false;
  const expected = `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(rawBody, 'utf8').digest('hex')}`;
  return safeEqual(headerSig, expected);
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('payload too large');
  }
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) throw new PayloadTooLargeError();
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function commentGitLabIssue(projectId, issueIid, body) {
  if (!GITLAB_API || !GITLAB_TOKEN || !projectId || !issueIid) return;
  await fetch(`${GITLAB_API}/projects/${encodeURIComponent(String(projectId))}/issues/${encodeURIComponent(String(issueIid))}/notes`, {
    method: 'POST',
    headers: { 'private-token': GITLAB_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ body }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
}

createServer(async (req, res) => {
  try {
    const raw = await readBody(req);
    if (req.method === 'POST' && req.url === '/gitlab-webhook') {
      if (!GITLAB_SECRET) {
        if (!ALLOW_INSECURE) {
          res.writeHead(401).end('GITLAB_WEBHOOK_TOKEN required');
          return;
        }
      } else if (!safeEqual(String(req.headers['x-gitlab-token'] || ''), GITLAB_SECRET)) {
        res.writeHead(401).end('invalid token');
        return;
      }
      let payload;
      try {
        payload = JSON.parse(raw || '{}');
      } catch {
        res.writeHead(400).end('invalid json');
        return;
      }
      const kind = payload.object_kind;
      const repo = payload.project?.path_with_namespace;
      const projectNumericId = payload.project?.id;
      let title = '';
      let goal = '';
      let issueIid = '';
      let idemKey = '';
      if (kind === 'issue' && payload.object_attributes?.action === 'open') {
        issueIid = String(payload.object_attributes.iid);
        title = `[GitLab #${issueIid}] ${payload.object_attributes.title}`;
        goal = payload.object_attributes.description || title;
        idemKey = `gitlab:${repo}:issue:${issueIid}`;
      } else if (kind === 'note' && /@armil\b/i.test(payload.object_attributes?.note || '') && payload.issue) {
        issueIid = String(payload.issue.iid);
        title = `[GitLab #${issueIid}] ${payload.issue.title}`;
        goal = `${payload.issue.description || ''}\n\n最新指令：\n${payload.object_attributes.note}`.trim();
        idemKey = `gitlab:${repo}:note:${payload.object_attributes.id}`;
      } else {
        res.writeHead(200).end('ignored');
        return;
      }
      const resp = await fetch(`${CORE_URL}/api/v1/intake/queue`, {
        method: 'POST',
        headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          idempotencyKey: idemKey,
          title,
          goal,
          allowPendingRoute: true,
          source: {
            channel: 'gitlab',
            repo,
            externalId: issueIid,
            url: payload.object_attributes?.url || payload.issue?.url,
            requester: payload.user?.username,
            meta: { gitlabProjectId: projectNumericId, issueIid },
          },
        }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      res.writeHead(resp.status, { 'content-type': 'application/json' }).end(await resp.text());
      return;
    }

    if (req.method === 'POST' && req.url === '/armil-callback') {
      if (!verifySignature(raw, req.headers['x-armil-signature'])) {
        res.writeHead(401).end('invalid signature');
        return;
      }
      let evt;
      try {
        evt = JSON.parse(raw || '{}');
      } catch {
        res.writeHead(400).end('invalid json');
        return;
      }
      const meta = evt.data?.source?.meta || {};
      if (evt.event === 'session.needs_human') {
        const reasons = (evt.data.escalationReasons || []).map(r => `- ${r}`).join('\n');
        await commentGitLabIssue(meta.gitlabProjectId, meta.issueIid,
          `Armil 全流程方案触发风险门控，等待人工确认：\n${reasons}\n\n请在 Armil 桌面端或 iOS App 中审批（${evt.data.deepLink || ''}）。`);
      } else if (evt.event === 'session.delivered') {
        const branch = evt.data.deliveryReport?.branchName ? `\n本地已验证分支：\`${evt.data.deliveryReport.branchName}\`（${evt.data.deliveryReport.commitSha || ''}）` : '';
        await commentGitLabIssue(meta.gitlabProjectId, meta.issueIid,
          `Armil 已完成实现与独立验收：\n\n${evt.data.summary || ''}${branch}`);
      } else if (evt.event === 'session.failed') {
        await commentGitLabIssue(meta.gitlabProjectId, meta.issueIid,
          `Armil 无人值守执行中断，已转交人工查看：${evt.data.error || '未知错误'}`);
      }
      res.writeHead(200).end('ok');
      return;
    }

    res.writeHead(404).end('not found');
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      res.writeHead(413).end('payload too large');
      return;
    }
    console.error('[gitlab-bridge] request error:', error instanceof Error ? error.message : String(error));
    if (!res.headersSent) res.writeHead(500).end('internal error');
  }
}).listen(PORT, '127.0.0.1', () => {
  console.log(`[gitlab-bridge] listening on http://127.0.0.1:${PORT}`);
});

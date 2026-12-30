import type { IncomingMessage, ServerResponse } from 'node:http';
import type { StewardAcceptService } from './acceptance.js';
import type { StewardAttentionService } from './attention.js';
import type { StewardCapacityService } from './capacity.js';
import type { StewardCharterService } from './charters.js';
import type { StewardCompanionService } from './companion.js';
import type { StewardDecisionService } from './decisions.js';
import type { StewardDirectiveService } from './directives.js';
import type { StewardDispatchService } from './dispatch.js';
import type { StewardChecks } from './checks.js';
import type { StewardMandate } from './contract.js';
import type { StewardEvidenceService } from './evidence.js';
import type { StewardLearningService } from './learning.js';
import type { StewardMandates } from './mandates.js';
import type { StewardMemoryService } from './memory.js';
import type { StewardConversation } from './messages.js';
import type { StewardReader } from './overview.js';
import type { StewardResultService } from './results.js';
import type { StewardReworkService } from './rework.js';
import { StewardError } from './settings.js';

export interface StewardRouteDeps {
  steward?: StewardReader;
  conversation?: StewardConversation;
  dispatch?: StewardDispatchService;
  mandates?: StewardMandates;
  checks?: StewardChecks;
  evidence?: StewardEvidenceService;
  decisions?: StewardDecisionService;
  rework?: StewardReworkService;
  acceptance?: StewardAcceptService;
  memory?: StewardMemoryService;
  results?: StewardResultService;
  attention?: StewardAttentionService;
  learning?: StewardLearningService;
  directives?: StewardDirectiveService;
  capacity?: StewardCapacityService;
  charters?: StewardCharterService;
  companion?: StewardCompanionService;
  readJson: (req: IncomingMessage) => Promise<unknown>;
  send: (res: ServerResponse, status: number, body: unknown, options?: { noStore?: boolean; noCompress?: boolean }) => void;
  httpError: (status: number, message: string, extra?: { code?: string }) => Error;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new StewardError(400, '请求路径参数编码无效');
  }
}

function attachVerification(items: StewardMandate[], evidence?: StewardEvidenceService, rework?: StewardReworkService): StewardMandate[] {
  if (!items.length) return items;
  const ids = items.map(i => i.id);
  const summaries = evidence?.cachedSummaries(ids);
  const reworks = rework?.cachedSummaries(ids);
  return items.map(item => {
    const v = summaries?.get(item.id);
    const rw = reworks?.get(item.id);
    return { ...item, ...(v ? { verification: v } : {}), ...(rw ? { rework: rw } : {}) };
  });
}

export async function handleStewardRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
  url: URL,
  deps: StewardRouteDeps,
): Promise<void> {
  const { steward, conversation, mandates, checks, evidence, decisions, rework, acceptance, memory, results, attention, learning, directives, capacity, charters, companion, readJson, send, httpError } = deps;
  if (!steward) throw httpError(409, '当前核心不支持管家');
  const options = { noStore: true, noCompress: true };
  try {
    if (path === '/api/v1/steward/settings') {
      if (method === 'PATCH') return send(res, 200, steward.preferences.patch(await readJson(req)), options);
      if (method === 'GET') {
        steward.preferences.reconcile();
        return send(res, 200, steward.preferences.read(), options);
      }
    } else if (path === '/api/v1/steward/overview' && method === 'GET') {
      const overview = await steward.overview(url.searchParams.get('view') === 'badge');
      return send(res, 200, overview, options);
    }
    if (decisions && path === '/api/v1/steward/decisions' && method === 'GET') {
      return send(res, 200, await decisions.list(), options);
    }
    if (decisions && path === '/api/v1/steward/decisions/act' && method === 'POST') {
      return send(res, 200, await decisions.act(await readJson(req)), options);
    }
    if (decisions && path === '/api/v1/steward/decisions/answer-batch' && method === 'POST') {
      return send(res, 200, await decisions.answerBatch(await readJson(req)), options);
    }
    if (decisions && path === '/api/v1/steward/decisions/reconcile' && method === 'POST') {
      return send(res, 200, { delivered: await decisions.reconcileSettledQuestions() }, options);
    }
    if (rework && path === '/api/v1/steward/rework/reconcile' && method === 'POST') {
      return send(res, 200, rework.reconcileRuntime(), options);
    }
    if (rework && path === '/api/v1/steward/rework/follow-up' && method === 'POST') {
      return send(res, 200, await rework.followUpClosedWork(await readJson(req)), options);
    }
    if (acceptance && path === '/api/v1/steward/acceptances' && method === 'GET') {
      const limit = Number(url.searchParams.get('limit') ?? '50');
      return send(res, 200, acceptance.listAcceptances(Number.isFinite(limit) ? limit : 50), options);
    }
    if (acceptance && path === '/api/v1/steward/acceptance/reconcile' && method === 'POST') {
      return send(res, 200, acceptance.reconcileRuntime(), options);
    }
    if (memory && path === '/api/v1/steward/memories/preview' && method === 'POST') {
      return send(res, 200, memory.preview(await readJson(req)), options);
    }
    if (memory && path === '/api/v1/steward/memories') {
      if (method === 'GET') {
        const projectId = url.searchParams.get('projectId') ?? undefined;
        const scope = url.searchParams.get('scope') as 'project' | 'mandate' | 'personal' | null;
        const status = url.searchParams.get('status') as 'confirmed' | 'discussion' | 'example' | 'rejected' | null;
        return send(res, 200, memory.list({
          ...(projectId ? { projectId } : {}),
          ...(scope === 'project' || scope === 'mandate' || scope === 'personal' ? { scope } : {}),
          ...(status === 'confirmed' || status === 'discussion' || status === 'example' || status === 'rejected' ? { status } : {}),
        }), options);
      }
      if (method === 'POST') {
        const created = memory.create(await readJson(req));
        return send(res, created.created ? 201 : 200, created, options);
      }
    }
    const memMatch = path.match(/^\/api\/v1\/steward\/memories\/([^/]+)$/);
    if (memory && memMatch) {
      const id = safeDecode(memMatch[1]!);
      if (method === 'PATCH') return send(res, 200, memory.patch(id, await readJson(req)), options);
      if (method === 'DELETE') return send(res, 200, memory.remove(id), options);
    }
    if (attention && path === '/api/v1/steward/attention' && method === 'GET') {
      return send(res, 200, attention.getSnapshot(), options);
    }
    if (attention && path === '/api/v1/steward/attention/focus' && method === 'PATCH') {
      return send(res, 200, attention.patchFocus(await readJson(req)), options);
    }
    if (attention && path === '/api/v1/steward/attention/reconcile' && method === 'POST') {
      return send(res, 200, attention.reconcileFromRequest(await readJson(req)), options);
    }
    if (learning) {
      if (path === '/api/v1/steward/learning' && method === 'GET') {
        return send(res, 200, learning.getState({
          projectId: url.searchParams.get('projectId') ?? undefined,
          includeExcerpt: url.searchParams.get('includeRaw') === '1',
        }), options);
      }
      if (path === '/api/v1/steward/learning/config' && method === 'PATCH') {
        return send(res, 200, learning.patchConfig(await readJson(req)), options);
      }
      if (path === '/api/v1/steward/learning/scan' && method === 'POST') {
        return send(res, 200, learning.scanIncremental(await readJson(req)), options);
      }
      if (path === '/api/v1/steward/learning/ingest' && method === 'POST') {
        const resIngest = learning.ingest(await readJson(req));
        return send(res, resIngest.outcome === 'added' ? 201 : 200, resIngest, options);
      }
      if (path === '/api/v1/steward/learning/recall' && method === 'POST') {
        return send(res, 200, learning.recall(await readJson(req)), options);
      }
      if (path === '/api/v1/steward/learning/forget-source' && method === 'POST') {
        return send(res, 200, learning.forgetSource(await readJson(req)), options);
      }
      const learnItemMatch = path.match(/^\/api\/v1\/steward\/learning\/items\/([^/]+)$/);
      if (learnItemMatch) {
        const id = safeDecode(learnItemMatch[1]!);
        if (method === 'PATCH') return send(res, 200, learning.patchItem(id, await readJson(req)), options);
        if (method === 'DELETE') return send(res, 200, learning.forgetItem(id), options);
      }
    }
    if (directives) {
      if (path === '/api/v1/steward/directives') {
        if (method === 'GET') return send(res, 200, directives.list(url.searchParams.get('projectId') ?? undefined), options);
        if (method === 'POST') {
          const created = await directives.create(await readJson(req));
          return send(res, created.replayed ? 200 : 201, created, options);
        }
      }
      const dirApplyMatch = path.match(/^\/api\/v1\/steward\/directives\/([^/]+)\/apply$/);
      if (dirApplyMatch && method === 'POST') {
        return send(res, 200, await directives.apply(safeDecode(dirApplyMatch[1]!), await readJson(req)), options);
      }
      const dirMatch = path.match(/^\/api\/v1\/steward\/directives\/([^/]+)$/);
      if (dirMatch && method === 'PATCH') {
        return send(res, 200, await directives.patch(safeDecode(dirMatch[1]!), await readJson(req)), options);
      }
    }
    if (capacity) {
      if (path === '/api/v1/steward/capacity' && method === 'GET') {
        return send(res, 200, capacity.getState(), options);
      }
      if (path === '/api/v1/steward/capacity/policy' && method === 'PATCH') {
        return send(res, 200, capacity.patchPolicy(await readJson(req)), options);
      }
      if (path === '/api/v1/steward/capacity/enqueue' && method === 'POST') {
        const enq = capacity.enqueue(await readJson(req));
        return send(res, enq.deduplicated ? 200 : 201, enq, options);
      }
      if (path === '/api/v1/steward/capacity/release' && method === 'POST') {
        return send(res, 200, capacity.releaseAndPromote(await readJson(req)), options);
      }
      if (path === '/api/v1/steward/capacity/compare' && method === 'POST') {
        return send(res, 200, capacity.compareWithUnthrottled(await readJson(req)), options);
      }
    }
    if (charters) {
      if (path === '/api/v1/steward/charters') {
        if (method === 'GET') return send(res, 200, charters.list(url.searchParams.get('projectId') ?? undefined), options);
        if (method === 'POST') return send(res, 201, charters.create(await readJson(req)), options);
      }
      const charterEvtMatch = path.match(/^\/api\/v1\/steward\/charters\/([^/]+)\/events$/);
      if (charterEvtMatch && method === 'POST') {
        return send(res, 200, charters.evaluateEvent(safeDecode(charterEvtMatch[1]!), await readJson(req)), options);
      }
      const charterSugMatch = path.match(/^\/api\/v1\/steward\/charter-suggestions\/([^/]+)$/);
      if (charterSugMatch && method === 'PATCH') {
        return send(res, 200, charters.patchSuggestion(safeDecode(charterSugMatch[1]!), await readJson(req)), options);
      }
      const charterSingleMatch = path.match(/^\/api\/v1\/steward\/charters\/([^/]+)$/);
      if (charterSingleMatch) {
        const id = safeDecode(charterSingleMatch[1]!);
        if (method === 'GET') return send(res, 200, charters.get(id), options);
        if (method === 'PATCH') return send(res, 200, charters.patch(id, await readJson(req)), options);
      }
    }
    if (companion && path === '/api/v1/steward/companion/grants') {
      if (method === 'GET') return send(res, 200, companion.listGrants(), options);
      if (method === 'PUT') return send(res, 200, companion.upsertGrant(await readJson(req)), options);
    }
    if (results && path === '/api/v1/steward/results' && method === 'GET') {
      return send(res, 200, results.list(url.searchParams.get('mandateId') ?? undefined), options);
    }
    if (results && path === '/api/v1/steward/results/direct-feedback' && method === 'POST') {
      return send(res, 200, await results.directFeedback(await readJson(req)), options);
    }
    if (results && path === '/api/v1/steward/results/reconcile' && method === 'POST') {
      return send(res, 200, results.reconcileRuntime(), options);
    }
    const resultFeedbackMatch = path.match(/^\/api\/v1\/steward\/results\/([^/]+)\/feedback$/);
    if (results && resultFeedbackMatch && method === 'POST') {
      return send(res, 200, await results.submitFeedback(safeDecode(resultFeedbackMatch[1]!), await readJson(req)), options);
    }
    const resultPreviewMatch = path.match(/^\/api\/v1\/steward\/results\/([^/]+)\/preview-refs\/([^/]+)$/);
    if (results && resultPreviewMatch && method === 'GET') {
      res.setHeader('x-content-type-options', 'nosniff');
      return send(res, 200, results.readPreviewRef(safeDecode(resultPreviewMatch[1]!), safeDecode(resultPreviewMatch[2]!), req.socket?.localPort), options);
    }
    const resultSingleMatch = path.match(/^\/api\/v1\/steward\/results\/([^/]+)$/);
    if (results && resultSingleMatch && method === 'GET') {
      return send(res, 200, results.get(safeDecode(resultSingleMatch[1]!)), options);
    }
    if (deps.dispatch && path === '/api/v1/steward/dispatch-options' && method === 'GET')
      return send(res, 200, deps.dispatch.options(), options);
    if (deps.dispatch && path === '/api/v1/steward/dispatches') {
      if (method === 'GET') return send(res, 200, deps.dispatch.list(), options);
      if (method === 'POST') return send(res, 200, deps.dispatch.manual(await readJson(req)), options);
    }
    if (conversation && path === '/api/v1/steward/routes' && method === 'GET') {
      return send(res, 200, conversation.routes(), options);
    }
    if (conversation && path === '/api/v1/steward/messages') {
      if (method === 'GET') return send(res, 200, conversation.list(url.searchParams.get('before')), options);
      if (method === 'POST') return send(res, 200, await conversation.post(await readJson(req)), options);
    }
    if (checks && path === '/api/v1/steward/checks') {
      if (method === 'GET') return send(res, 200, checks.list(url.searchParams.get('projectId') ?? undefined), options);
      if (method === 'POST') return send(res, 201, checks.create(await readJson(req)), options);
    }
    const checkMatch = path.match(/^\/api\/v1\/steward\/checks\/([^/]+)$/);
    if (checks && checkMatch) {
      const id = safeDecode(checkMatch[1]!);
      if (method === 'GET') return send(res, 200, checks.get(id), options);
      if (method === 'PATCH') return send(res, 200, checks.patch(id, await readJson(req)), options);
      if (method === 'DELETE') return send(res, 200, checks.remove(id), options);
    }
    const refMatch = path.match(/^\/api\/v1\/steward\/evidence-refs\/([^/]+)$/);
    if (evidence && refMatch && method === 'GET') {
      return send(res, 200, evidence.readRef(safeDecode(refMatch[1]!)), options);
    }
    const mandate = path.match(/^\/api\/v1\/steward\/mandates(?:\/([^/]+)(?:\/(control|requirements|evidence|verify|settled-answers|rework|acceptance|accept|results))?)?$/);
    if (mandates && mandate) {
      const id = mandate[1] ? safeDecode(mandate[1]) : undefined;
      const sub = mandate[2];
      if (!id && method === 'GET') {
        const listed = mandates.list();
        return send(res, 200, { items: attachVerification(listed.items, evidence, rework) }, options);
      }
      if (!id && method === 'POST') {
        return send(res, 200, mandates.bind(await readJson(req)), options);
      }
      if (id && !sub && method === 'GET') {
        const [item] = attachVerification([mandates.get(id)], evidence, rework);
        return send(res, 200, item, options);
      }
      if (id && sub === 'control' && method === 'POST') {
        return send(res, 200, mandates.control(id, await readJson(req)), options);
      }
      if (id && sub === 'requirements' && checks) {
        if (method === 'GET') {
          const m = mandates.get(id);
          return send(res, 200, { items: checks.listRequirements(id, m.revision) }, options);
        }
        if (method === 'PUT') {
          return send(res, 200, checks.setRequirements(id, await readJson(req)), options);
        }
      }
      if (id && sub === 'evidence' && evidence && method === 'GET') {
        const fresh = url.searchParams.get('fresh') === '1';
        return send(res, 200, await evidence.getEvidence(id, { fresh }), options);
      }
      if (id && sub === 'verify' && evidence && method === 'POST') {
        const started = await evidence.startVerification(id, await readJson(req));
        return send(res, started.accepted ? 202 : 200, started.evidence, options);
      }
      if (id && sub === 'settled-answers' && decisions) {
        if (method === 'GET') return send(res, 200, { items: decisions.listSettledAnswers(id) }, options);
        if (method === 'PUT') return send(res, 200, { items: decisions.setSettledAnswers(id, await readJson(req)) }, options);
      }
      if (id && sub === 'rework' && rework) {
        if (method === 'GET') return send(res, 200, await rework.getView(id), options);
        if (method === 'POST') return send(res, 200, await rework.triggerRework(id, await readJson(req)), options);
      }
      if (id && sub === 'acceptance' && acceptance && method === 'GET') {
        return send(res, 200, await acceptance.getView(id), options);
      }
      if (id && sub === 'accept' && acceptance && method === 'POST') {
        return send(res, 200, await acceptance.acceptMandate(id, await readJson(req)), options);
      }
      if (id && sub === 'results' && results) {
        if (method === 'GET') return send(res, 200, results.list(id), options);
        if (method === 'POST') return send(res, 201, await results.publish(id, await readJson(req), req.socket?.localPort), options);
      }
    }
    throw httpError(405, '不支持此操作');
  } catch (error) {
    if (error instanceof StewardError) throw httpError(error.status, error.message);
    throw error;
  }
}

// apps/console/src/server.mjs · HTTP 壳（零依赖：node:http + node:sqlite）
// 用法：node apps/console/src/server.mjs --db <库文件> [--port 8787] [--ontology <export.json>]
// 前缀只有一套：/v1/*（旧 /api/* 已迁走，不并存）。
// 接口（契约正本：AGENTS.md「协议面」一节）：
//   GET  /v1/object/:ref        → get_object：state/version/holder/available_actions
//   POST /v1/handoff            → 交接（含退回：verdict=reject 时 to 只能是 prev）
//   POST /v1/sign               → 签收（只处理 accept）
//   POST /v1/reject             → 退回（人只持 approval_id，由内核解析对象）
//   GET  /v1/todo?org=<org>     → 待我处理（org 必须等于 token 的 org_id）
//   GET  /v1/stuck              → 卡住的对象
//   GET  /v1/running            → 待派发 + 活跃会话数
//   GET  /v1/orphans            → 认不出 bot 的会话
//   GET  /v1/ontology/meta      → 本体版本指纹（RP-28 P1：digest/digest_alg/object_ids/updated_at；t3 + object:read，只读）
//   POST /v1/board/announce · GET /v1/board/announce · POST /v1/board/notes · GET /v1/board/notes
//   POST /v1/board/tasks · GET /v1/board/tasks · POST /v1/board/tasks/:id/claim · POST /v1/board/tasks/:id/done
//                              → 协同板三表（RP-28 P2：t3 + board:read/board:write；STATION_COLLAB_ENABLED=1 控，off 403）
//   GET  /v1/collab/reconcile → 双账对拍（t3 + collab:read，只读）
//   GET  /                      → public/index.html（示例客户端）
//   GET  /healthz              → 存活探针（免鉴权）
// 鉴权：/v1/* 一律 Bearer token（HMAC，TTL 3600 秒）。X-Org-Id 不再被承认——
//   身份只从 token 取，跨域只按 token 那人的 role_grant 域集合判，不按域硬编码。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';

import { openDb, getObject, handoff, sign, rejectApproval, createObject } from '../../bridge/src/lib.mjs';
import { loadOntology } from '../../bridge/src/ontology.mjs';
import { verifyToken, grantedDomains, refreshScopedToken, revokeScopedToken } from '../../bridge/src/identity.mjs';
import { createFeishuRouter } from '../../channel-feishu/src/callback.mjs';
import { sendCard, resolveFeishuReceive, patchCardMessage } from '../../channel-feishu/src/card.mjs';
import { normalizePreviewReadout, formatPreviewReadoutLine } from '../../bridge/src/preview-readout.mjs';
import { todo, stuck, running, orphans, getApproval } from './queries.mjs';
import { precheck, adopt, deriveFacts, recordReason, defaultSkillPath } from '../../bridge/src/memory.mjs';
import { fuse, rrfWeight } from './memory-rrf.mjs';
import { handleContextMcpRoute, createContextPushLimiter } from './context-mcp.mjs';
import { signConsent } from '../../channel-dsh/station/context-collector/receiver.mjs';
import { handleCollabRoute } from './collab-http.mjs';
import { handleTaskRoute, isTaskWriteRoute, isTaskReadRoute } from './task-http.mjs';
import { handleEdgeRoute, isApprovalNotifyRoute, isHoldReadRoute } from './edge-http.mjs';
import { handleBoardRoute } from './board-http.mjs';
import { metaFromOntology } from './ontology-meta.mjs';
import { handleGateHoldDecision, createGateHold } from '../../bridge/src/gate-hold.mjs';
import { createHoldCardSender, createReplayHandoff } from '../../bridge/src/gate-hold-card.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEX = path.join(HERE, '..', 'public', 'index.html');

/**
 * memory-rank 并发上限（console 内 Semaphore(4)）。
 * 超限的请求排队等槽位；任何失败都退回 precheck 原序，不 500、不改响应形状。
 */
const RANK_CONCURRENCY = 4;
let rankActive = 0;
const rankWaiters = [];
function acquireRankSlot() {
  return new Promise((resolve) => {
    if (rankActive < RANK_CONCURRENCY) {
      rankActive += 1;
      resolve();
      return;
    }
    rankWaiters.push(resolve);
  });
}
function releaseRankSlot() {
  rankActive -= 1;
  const next = rankWaiters.shift();
  if (next) {
    rankActive += 1;
    next();
  }
}

/**
 * 错误码 → HTTP 状态 + 是否可重试。未列出的码按 400/不可重试处理（不吞成 500，错误码仍回传）。
 * 这张表与 `ontology/ERROR-CODES.md` 逐条对应，两处必须同改（`http-v1` 判据 7 守键集合互含 + status/retryable 同值）。
 */
const ERR = {
  INVALID_ARG: { status: 400, retryable: false },
  INVALID_JSON: { status: 400, retryable: false },
  BODY_TOO_LARGE: { status: 413, retryable: false },
  UNAUTHENTICATED: { status: 401, retryable: false },
  CONSENT_SIGN_KEY_MISSING: { status: 500, retryable: false },
  TOKEN_INVALID: { status: 401, retryable: false },
  TOKEN_EXPIRED: { status: 401, retryable: false },
  TOKEN_SECRET_NOT_SET: { status: 500, retryable: false },
  IDENTITY_NOT_MAPPED: { status: 401, retryable: false },
  PERMISSION_DENIED: { status: 403, retryable: false },
  DOMAIN_MISMATCH: { status: 403, retryable: false },
  CARD_MISMATCH: { status: 403, retryable: false },
  SELF_APPROVAL: { status: 403, retryable: false },
  ANCHOR_NOT_FOUND: { status: 404, retryable: false },
  OBJECT_EXISTS: { status: 409, retryable: false },
  DOWNSTREAM_NOT_FOUND: { status: 404, retryable: false },
  NOT_FOUND: { status: 404, retryable: false },
  STATE_CONFLICT: { status: 409, retryable: true },
  SPLIT_NOT_SUPPORTED: { status: 400, retryable: false },
  ONTOLOGY_NOT_SET: { status: 503, retryable: true },
  GATE_DENY: { status: 403, retryable: false },
  GATE_UNAVAILABLE: { status: 503, retryable: true },
  MEMORY_GATE_BLOCKED: { status: 403, retryable: false },
  FEISHU_KEY_NOT_SET: { status: 500, retryable: false },
  FEISHU_NOT_CONFIGURED: { status: 503, retryable: false },
  CHAT_NOT_ALLOWED: { status: 403, retryable: false },
  HOST_TOKEN_NOT_SET: { status: 503, retryable: false },
  HOST_TOKEN_INVALID: { status: 401, retryable: false },
  INTERNAL: { status: 500, retryable: false },
};

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

/** 统一错误出口：状态与 retryable 都从 ERR 表取，码本身原样回传 */
function fail(res, code, message, extra) {
  const e = ERR[code] ?? { status: 400, retryable: false };
  // extra 并进 error：结构化读数（如记忆三闸的 gates）只在 error 里活得下去，
  // 少这一行等于上层「回执带 gates」的承诺是空话。
  return json(res, e.status, { ok: false, error: { code, message, retryable: e.retryable, ...(extra ?? {}) } });
}

/** lib 的失败回执：状态取 ERR，body 原样（lib 已带 retryable） */
function failFromLib(res, r) {
  const e = ERR[r.error.code] ?? { status: 400, retryable: false };
  return json(res, e.status, r);
}

/** JSON 请求体读取失败出口（R5-S-3）：code 保留，文案固定；parse / 驱动异常文本不进回执，细节进服务端日志 */
function failJsonRead(res, e) {
  if (e.code === 'INVALID_JSON') return fail(res, 'INVALID_JSON', '请求体不是合法 JSON 对象');
  if (e.code === 'BODY_TOO_LARGE') return fail(res, 'BODY_TOO_LARGE', '请求体过大');
  console.error(e);
  return fail(res, e.code ?? 'INVALID_ARG', '请求体读取失败');
}

/** 读请求体 JSON；空体当 {}，坏 JSON 与超限都抛，由调用方转 400 / 413。
 *  超限不 destroy 请求：destroy 会连 socket 一起断，413 根本送不到调用方（实测 fetch 只见 UND_ERR_SOCKET）；
 *  改为停收丢 chunk，让调用方的 fail(res, 'BODY_TOO_LARGE') 真正写出去。 */
function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      if (over) return;
      size += c.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
        reject(Object.assign(new Error('请求体过大'), { code: 'BODY_TOO_LARGE' }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (over) return;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text === '') return resolve({});
      try {
        const v = JSON.parse(text);
        if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('须是 JSON 对象');
        resolve(v);
      } catch {
        // 固定文案对外：底层 JSON.parse 文本（如「Expected property name…position 1」）不进回执；细节随请求日志排障
        reject(Object.assign(new Error('请求体不是合法 JSON 对象'), { code: 'INVALID_JSON' }));
      }
    });
    req.on('error', reject);
  });
}

/** 鉴权：只认 Bearer。返回 { ok, claims, token, tokenKind } 或 { ok:false, code, message }（不改动 claims 结构） */
function authenticate(db, req) {
  const h = req.headers['authorization'];
  if (typeof h !== 'string' || h.trim() === '') {
    return { ok: false, code: 'UNAUTHENTICATED', message: '缺 Authorization: Bearer <token>（X-Org-Id 不再被承认）' };
  }
  if (!/^Bearer\s+/i.test(h)) return { ok: false, code: 'UNAUTHENTICATED', message: 'Authorization 须为 Bearer 方案' };
  const token = h.replace(/^Bearer\s+/i, '').trim();
  const r = verifyToken(db, token);
  // verifyToken 回的是 lib 同款失败形状 { ok:false, error:{...} }，这里归一成 { code, message }
  return r.ok
    ? { ...r, token, tokenKind: token.split('.')[0] }
    : { ok: false, code: r.error?.code ?? 'UNAUTHENTICATED', message: r.error?.message ?? '鉴权失败' };
}

/** 是否带 MCP 转发器来路头（值非空即认；Node 已把请求头名小写化） */
function isMcpForwardRequest(req) {
  const v = req.headers['x-sofagent-mcp-forward'];
  if (Array.isArray(v)) return v.some((x) => typeof x === 'string' && x.trim() !== '');
  return typeof v === 'string' && v.trim() !== '';
}

/** t3 scoped token 的路由 → 所需 scope 映射；未列出路由一律 null（白名单最小权限，默认拒绝） */
function t3RequiredScope(method, route) {
  if (method === 'GET' && route.startsWith('/v1/object/')) return 'object:read';
  if (method === 'POST' && route === '/v1/object') return 'object:create';
  if (method === 'POST' && route === '/v1/handoff') return 'handoff:write';
  if (method === 'POST' && route === '/v1/precheck') return 'precheck:read';
  if (method === 'GET' && route === '/v1/todo') return 'todo:read';
  if (method === 'POST' && route === '/v1/context/push') return 'context:write';
  if (method === 'GET' && route === '/v1/context/verified') return 'context:read';
  if (method === 'GET' && route === '/v1/collab/agents') return 'agent:read';
  if (method === 'GET' && route === '/v1/collab/orders') return 'collab:read';
  if (method === 'POST' && route === '/v1/collab/orders') return 'collab:write';
  if (method === 'POST' && route === '/v1/collab/decide') return 'collab:write';
  if (method === 'GET' && route === '/v1/collab/reconcile') return 'collab:read';
  // RP27-P1 桥读侧只读 GET 口（scope 取现有闭集；只读、无副作用）
  if (method === 'GET' && route === '/v1/identity/lookup') return 'object:read';
  if (method === 'GET' && route === '/v1/role-grant') return 'object:read';
  if (method === 'GET' && route.startsWith('/v1/org-node/')) return 'object:read';
  if (method === 'GET' && route.startsWith('/v1/task-link/')) return 'object:read';
  if (method === 'GET' && route.startsWith('/v1/approval/')) return 'todo:read';
  // RP27-P2 s1a 任务写口/读口：POST /v1/task、/v1/task/:id/transition、/v1/task/:id/result（t3 + task:write）；
  // GET /v1/task/:id 只读任务状态（t3 + task:read，RP27-P6 G-1：只读任务/工单视图用 task:read；桥 HTTP-on 读 s1a 状态用）
  if (method === 'POST' && isTaskWriteRoute(route)) return 'task:write';
  if (method === 'GET' && isTaskReadRoute(route)) return 'task:read';
  // RP27-P3 边界写口：POST /v1/subtask（collab:write）、/v1/seal/event（seal:write）、/v1/approval/:id/notify（handoff:write）；只收 t3
  if (method === 'POST' && route === '/v1/subtask') return 'collab:write';
  if (method === 'POST' && route === '/v1/seal/event') return 'seal:write';
  if (method === 'POST' && isApprovalNotifyRoute(route)) return 'handoff:write';
  // RP27-P5 F-1 挂起单状态读口：GET /v1/hold/:id（t3 + task:read，RP27-P6 G-1：只读任务/工单视图用 task:read，不再复用写向 scope；只读）
  if (method === 'GET' && isHoldReadRoute(route)) return 'task:read';
  // RP28-P1 本体版本指纹读口：GET /v1/ontology/meta（t3 + object:read；只读、全局、不分域；scope 取现有闭集不扩）
  if (method === 'GET' && route === '/v1/ontology/meta') return 'object:read';
  // RP28-P2 协同板口：GET announce/notes/tasks → board:read；POST announce/notes/tasks 与 :id/claim、:id/done → board:write（只收 t3）
  if (method === 'GET' && ['/v1/board/announce', '/v1/board/notes', '/v1/board/tasks'].includes(route)) return 'board:read';
  if (method === 'POST' && ['/v1/board/announce', '/v1/board/notes', '/v1/board/tasks'].includes(route)) return 'board:write';
  if (method === 'POST' && /^\/v1\/board\/tasks\/[^/]+\/(claim|done)$/.test(route)) return 'board:write';
  return null;
}

/** 对象 → 域；查不到给 null，由调用方转 404 */
function domainOfObject(db, ref) {
  const row = db.prepare('SELECT domain_id FROM object_state WHERE object_ref = ?').get(ref);
  return row?.domain_id ?? null;
}

/**
 * 首页 CSP（SOF-R2-08）：`default-src 'self'` 为底线——页面只许加载同源资源。
 * index.html 是单文件页（内联 <style> + 内联 <script>），而 'self' 不含内联，所以各段按 **SHA-256 哈希**精确放行：
 *   · 不用 'unsafe-inline'：那等于让任何注入的内联脚本都能跑，CSP 就白加了；
 *   · 哈希在启动时按真实 HTML 现算（与页面同源，改一字即换哈希），不手抄、不留第二份正本；
 *   · 不写 nonce：静态页没有逐请求渲染，nonce 要每次响应变、与 cache-control: no-store 的静态壳不合。
 * 哈希算的是标签体的原文（浏览器口径：<script> 与 </script> 之间、不含标签本身），base64 无填充。
 * 逐段累加（R1-08）：此前正则无 g 只哈希第一段，页面再加一段内联 script/style 就没有哈希放行（且悄悄少一段）。
 */
function cspForHtml(html) {
  const hashOf = (re) => {
    const tokens = [];
    for (const m of html.matchAll(re)) {
      tokens.push(`'sha256-${createHash('sha256').update(m[1], 'utf8').digest('base64')}'`);
    }
    return tokens.length ? tokens.join(' ') : null;
  };
  const script = hashOf(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi);
  const style = hashOf(/<style(?:\s[^>]*)?>([\s\S]*?)<\/style>/gi);
  const parts = ["default-src 'self'"];
  if (script) parts.push(`script-src 'self' ${script}`);
  if (style) parts.push(`style-src 'self' ${style}`);
  return parts.join('; ');
}

/**
 * 建服务。db 与 ontology 由调用方注入：
 *   · db 走 lib.openDb（只读查询 + 写的都在这条连接上，node:sqlite 同步，请求间不并发写）
 *   · ontology 为 null 时写接口与 get_object 回 503（本体未装，sign 无法判收口动作）
 *   · feishu 为 null 时不挂飞书面（现有调用方零行为变化）；给真值即挂 POST /feishu/callback 与 POST /feishu/host-event。
 *     凭证只从环境变量读（单一来源），feishu 选项只决定「挂不挂」，不另存一份密钥。
 */
export function createConsoleServer({ db, ontology, feishu = null, contextStore = null, s1aHome = null, s1aHomes = null }) {
  const html = fs.readFileSync(INDEX, 'utf8');
  const csp = cspForHtml(html);
  // RP28-P1：本体版本指纹在服务建立时按已装载 ontology 定死（不随磁盘后续变更漂移；回执只出 digest/alg/object_ids/updated_at，不出路径/令牌）
  const ontologyMeta = metaFromOntology(ontology);
  // 挂起单 deps 四键（gateDeps4）：sendHoldCard / patchHoldCard / replayHandoff / now，
  // 由 C5 在装配层一次性绑定当前 db 句柄与 ontology；createGateHold/decideGateHold/回调 handler 共用。
  // askHold 总开关：STATION_ASK_HOLD_ENABLED=1 才允许外部 handoff 走挂起人审；代码默认关。
  const askHoldEnabled = process.env.STATION_ASK_HOLD_ENABLED === '1';

  const gateDeps4 = {
    now: () => Date.now(),
    // 挂起发卡 / 人审重放闭包抽至 bridge/src/gate-hold-card.mjs（K-11，console 与桥共用一份）
    sendHoldCard: createHoldCardSender(db),
    patchHoldCard: async ({ message_id: messageId, card }) => patchCardMessage({ message_id: messageId, card }),
    // 人审通过后的内部可信重放：replayCtx 按 snap.bot_id 互斥构造（bot/org 绝不同放），
    // 只带内部 approvedHoldId，绝不接纳外部请求体的重放凭据。
    replayHandoff: createReplayHandoff(db, ontology),
  };
  const feishuRouter = feishu ? createFeishuRouter({ db, ontology, onGateHoldDecision: (ev) => handleGateHoldDecision(ev, gateDeps4) }) : null;
  // 每 server 实例独立的限流状态：推送按稳定身份（org_id + im_userid）计次数/日字节，refresh 防刷续期
  const contextPushLimiter = createContextPushLimiter();
  const refreshRateBuckets = new Map();
  // S3 第 3 轮裁定：无请求级幂等缓存/重放（idem* 缓存与全部重放语义已删，不缓存、不重放）；
  // request_id 仅可选追踪字段；重复请求由内核状态机 CAS 拒（409 STATE_CONFLICT）或安全同态。

  return http.createServer(async (req, res) => {
    try {
      // 请求行由对端决定：`new URL` 必须在 try 里——畸形请求行（如 `POST http://[::1 HTTP/1.1`）
      // 会抛 TypeError，抛在 try 外就是 uncaughtException，整个进程陪一张假请求一起退出。
      let url;
      try {
        url = new URL(req.url, 'http://console.local');
      } catch {
        return fail(res, 'INVALID_ARG', '请求行不合法');
      }
      const route = url.pathname;

      // 飞书面（回调 + 宿主转发）无 Bearer：必须在 /v1/* 鉴权块之前，且只吃这两个 POST 路径
      if (feishuRouter) {
        const handled = await feishuRouter(req, res);
        if (handled) return;
      }

      if (req.method === 'GET' && (route === '/' || route === '/index.html')) {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': Buffer.byteLength(html),
          'cache-control': 'no-store',
          // 首页三头（SOF-R2-08）：只许同源资源（内联两段按哈希放行，见 cspForHtml）· 不许被 iframe 套（防点击劫持）·
          // 不许浏览器猜 MIME（本服务只会发 text/html 与 application/json 两种）。
          'content-security-policy': csp,
          'x-frame-options': 'DENY',
          'x-content-type-options': 'nosniff',
        });
        return res.end(html);
      }

      // 存活探针：免鉴权、不触库、不附加业务信息；POST 等其余方法不落此分支，仍走下方 404
      if (req.method === 'GET' && route === '/healthz') return json(res, 200, { ok: true });

      // ── /v1/* 一律先过鉴权 ─────────────────────────────────────────
      if (route.startsWith('/v1/')) {
        const who = authenticate(db, req);
        if (!who.ok) return fail(res, who.code ?? 'UNAUTHENTICATED', who.message ?? '鉴权失败');
        const claims = who.claims;
        // bot 凭据（`t2`）：只用于 POST /v1/handoff。其余接口以 org 为单位（role_grant / 本人待签队列），
        // bot 既没有 role_grant 也没有「本人待签」——放它进去只会得到含糊的 403，不如明说。
        const botId = typeof claims.bot_id === 'string' ? claims.bot_id : null;
        if (botId && !(req.method === 'POST' && route === '/v1/handoff')) {
          return fail(res, 'PERMISSION_DENIED', 'bot 凭据只用于 POST /v1/handoff');
        }

        // t3 续期与本人自助撤销：不走业务 scope 映射，但只允许 t3 调用
        if (route === '/v1/token/refresh' || route === '/v1/token/revoke') {
          if (req.method !== 'POST') return fail(res, 'NOT_FOUND', `${req.method} ${route} 无此接口`);
          if (who.tokenKind !== 't3') return fail(res, 'PERMISSION_DENIED', '该路由只接受 t3 scoped token');
          let body;
          try {
            body = await readJson(req);
          } catch (e) {
            return failJsonRead(res, e);
          }
          if (route === '/v1/token/refresh') {
            const maxRefreshRaw = contextStore?.maxRefreshPerMinute ?? 20;
            const maxRefresh = Number.isInteger(maxRefreshRaw) && maxRefreshRaw > 0 ? maxRefreshRaw : 20;
            const nowMs = Date.now();
            if (refreshRateBuckets.size > 2000) {
              for (const [k, v] of refreshRateBuckets) {
                if (nowMs - v.windowStartMs >= 60_000) refreshRateBuckets.delete(k);
              }
            }
            const rKey = `${claims.org_id}\0${claims.im_userid}`;
            let bucket = refreshRateBuckets.get(rKey);
            if (!bucket || nowMs - bucket.windowStartMs >= 60_000) {
              bucket = { windowStartMs: nowMs, count: 0 };
              refreshRateBuckets.set(rKey, bucket);
            }
            if (bucket.count >= maxRefresh) {
              return fail(res, 'GATE_UNAVAILABLE', '令牌续期过于频繁，请稍后重试');
            }
            bucket.count += 1;
            const r = refreshScopedToken(db, who.token, body.scope !== undefined ? { scope: body.scope } : {});
            if (!r.ok) {
              bucket.count = Math.max(0, bucket.count - 1);
              return failFromLib(res, r);
            }
            return json(res, 200, { ok: true, token: r.token, claims: { exp: r.claims.exp, scope: r.claims.scope } });
          }
          // 本人只能撤自己当前这张 t3（body.jti 可省略或等于当前 jti）；撤指定 jti 走管理员 CLI / 库函数
          if (body.jti !== undefined && body.jti !== claims.jti) {
            return fail(res, 'PERMISSION_DENIED', '只能撤销本人当前 t3 token');
          }
          const rev = revokeScopedToken(db, claims.jti, 'self');
          if (!rev.ok) return failFromLib(res, rev);
          return json(res, 200, { ok: true });
        }

        // t3 白名单权限闸：不受 botId 分支影响，但只放行映射表内且 token 带对应 scope 的路由
        if (who.tokenKind === 't3') {
          const requiredScope = t3RequiredScope(req.method, route);
          if (!requiredScope || !Array.isArray(claims.scope) || !claims.scope.includes(requiredScope)) {
            return fail(res, 'PERMISSION_DENIED', 't3 token 无此路由的 scope 授权');
          }
        }

        // 协同接口只接受 t3：t1 老板 token / t2 bot 凭据一律 403（scope 白名单上方已过，这里按路径显式挡一次）
        if (route.startsWith('/v1/collab/') && who.tokenKind !== 't3') {
          return fail(res, 'PERMISSION_DENIED', '协同接口只接受 t3');
        }
        // RP28-P2 协同板口只接受 t3（与 /v1/collab/ 同闸；t1/t2 调板口 403）
        if (route.startsWith('/v1/board/') && who.tokenKind !== 't3') {
          return fail(res, 'PERMISSION_DENIED', '板接口只接受 t3');
        }

        // consent 签发：只认 t1（人签）；t2 被上方 bot 硬闸挡 403，t3 被 scope 白名单闸挡 403
        if (req.method === 'POST' && route === '/v1/context/consent') {
          if (who.tokenKind !== 't1') {
            return fail(res, 'PERMISSION_DENIED', 'consent 签发只接受 t1');
          }
          let consentBody;
          try {
            consentBody = await readJson(req);
          } catch (e) {
            return failJsonRead(res, e);
          }
          const { sessionId, dryRunDigest } = consentBody || {};
          const digestOk = typeof dryRunDigest === 'string' && /^[0-9a-f]{64}$/.test(dryRunDigest);
          if (typeof sessionId !== 'string' || !sessionId.trim() || !digestOk) {
            return fail(res, 'INVALID_ARG', 'sessionId 须非空字符串，dryRunDigest 须为 64 位小写 hex');
          }
          const key = contextStore?.ingestToken || process.env.CONTEXT_INGEST_TOKEN || '';
          if (!key) return fail(res, 'CONSENT_SIGN_KEY_MISSING', '缺少 CONTEXT_INGEST_TOKEN（fail-closed）');
          const expiresAt = new Date(Date.now() + 900000);
          const consentToken = signConsent({ sessionId, dryRunDigest, expiresAt, key });
          return json(res, 200, {
            ok: true, consentToken, sessionId, dryRunDigest, expiresAt: expiresAt.toISOString(),
          });
        }

        const myDomains = grantedDomains(db, claims.org_id);

        const ctxHandled = await handleContextMcpRoute({
          req, res, route, who, contextStore, pushLimiter: contextPushLimiter, url, readJson, json, fail, failJsonRead,
        });
        if (ctxHandled) return;

        const collabHandled = await handleCollabRoute({
          req, res, route, who, claims, db, url, readJson, json, fail, failJsonRead, gateDeps4,
        });
        if (collabHandled) return;

        // RP28-P2 协同板三表口：announce / notes / tasks + 原子认领（t3 + board:read/board:write；开关 STATION_COLLAB_ENABLED=1 控，off 403）
        if (await handleBoardRoute({
          req, res, route, who, claims, db, myDomains, url, readJson, json, fail, failJsonRead,
        })) return;

        // RP27-P2 s1a 任务写口/读口：POST /v1/task、/v1/task/:id/transition、/v1/task/:id/result（t3+task:write）与
        // GET /v1/task/:id（t3+task:read）；owner/tenant/actor 由 task-http.mjs 按 token claims 解析；不做请求级缓存/重放
        if (await handleTaskRoute({
          req, res, route, who, claims, myDomains, readJson, json, fail, failJsonRead, s1aHome, s1aHomes,
        })) return;

        // RP27-P3 边界写口：POST /v1/subtask、/v1/seal/event、/v1/approval/:id/notify（只收 t3；scope 见 t3RequiredScope；
        // 归属按 token claims + 对象/会话锚所在域；参数与伪造/越权校验在 edge-http.mjs）；RP27-P5 F-1 增只读 GET /v1/hold/:id
        if (await handleEdgeRoute({
          req, res, route, who, claims, myDomains, readJson, json, fail, failJsonRead, db, ontology, s1aHome, s1aHomes,
        })) return;

        // RP28-P1 本体版本一致：GET /v1/ontology/meta（t3 + object:read，只读、全局不分域）
        // 仅供远程桥核对「本地 ontology 文件 digest == 中心」；本体未装或指纹不可得 → 503 ONTOLOGY_NOT_SET（桥侧据此 fail-closed）
        if (req.method === 'GET' && route === '/v1/ontology/meta') {
          if (!ontology || !ontologyMeta || typeof ontologyMeta.digest !== 'string') {
            return fail(res, 'ONTOLOGY_NOT_SET', '启动时未给 --ontology，本体版本指纹不可得');
          }
          return json(res, 200, {
            ok: true,
            digest: ontologyMeta.digest,
            digest_alg: ontologyMeta.digest_alg,
            object_ids: ontologyMeta.object_ids,
            updated_at: ontologyMeta.updated_at,
          });
        }

        // get_object
        if (req.method === 'GET' && route.startsWith('/v1/object/')) {
          // 路径段解码包 try/catch（SOF-R2-06）：畸形百分号编码（如 /v1/object/%E0%A4%A）会抛 URIError，
          // 此前它冒到外层 catch 变成 500 INTERNAL——这是调用方笔误，按 400 INVALID_ARG 回，不透异常文本。
          let ref;
          try {
            ref = decodeURIComponent(route.slice('/v1/object/'.length));
          } catch {
            return fail(res, 'INVALID_ARG', 'object_ref 的百分号编码不合法');
          }
          if (!ref) return fail(res, 'INVALID_ARG', '缺 object_ref');
          // 跨域与不存在走同一出口（404 ANCHOR_NOT_FOUND，同 /v1/adopt 口径）：他域调用方不得凭 403/404 差异逐 ref 探测对象存在性
          const domainId = domainOfObject(db, ref);
          if (!domainId || !myDomains.has(domainId)) {
            return fail(res, 'ANCHOR_NOT_FOUND', `对象不存在：${ref}`);
          }
          const r = getObject(db, ontology, { org_id: claims.org_id, domain_id: domainId }, { object_ref: ref });
          if (r.ok) return json(res, 200, r);
          return failFromLib(res, r);
        }

        // 建对象（建即草稿）：建单免签，不发 approval、不写 handoff_record
        if (req.method === 'POST' && route === '/v1/object') {
          let body;
          try {
            body = await readJson(req);
          } catch (e) {
            return failJsonRead(res, e);
          }
          if (!ontology) return fail(res, 'ONTOLOGY_NOT_SET', '启动时未给 --ontology，建单无法判类型');
          const r = createObject(db, ontology, { org_id: claims.org_id, source: 'http' }, {
            object_ref: body.object_ref,
            domain_id: body.domain_id,
            object_type: body.object_type,
            summary: body.summary,
          });
          if (r.ok) return json(res, 200, r);
          return failFromLib(res, r);
        }

        // 交接
        if (req.method === 'POST' && route === '/v1/handoff') {
          let body;
          try {
            body = await readJson(req);
          } catch (e) {
            return failJsonRead(res, e);
          }
          // 深防兜底：MCP 转发头 / t3 / 带 scope claims 的受限通道一律禁退回审批（大小写与首尾空白不绕过）；
          // 不带转发头的人类直连与无 scope 的 t1/t2 原有 handoff 退回行为不变。只准 verdict=pass 走普通交接。
          const isRejectVerdict = typeof body.verdict === 'string' && body.verdict.trim().toLowerCase() === 'reject';
          const isRestrictedHandoff = isMcpForwardRequest(req) || who.tokenKind === 't3' || Array.isArray(claims.scope);
          if (isRejectVerdict && isRestrictedHandoff) {
            return fail(res, 'PERMISSION_DENIED', 'MCP/受限令牌通道禁止退回审批，请本人通过飞书审批卡退回');
          }
          if (!ontology) return fail(res, 'ONTOLOGY_NOT_SET', '启动时未给 --ontology，交接无法判动作');
          // 形态闸先于任何存在性 / 域查询（同 createObject 口径，R5-S-2）：非字符串 ref 直接 400
          // INVALID_ARG，不触 domainOfObject 查库、不落账；内核 lib.handoff 同闸保留为第二层守卫。
          if (typeof body.object_ref !== 'string' || body.object_ref.trim() === '') {
            return fail(res, 'INVALID_ARG', 'object_ref 须为非空字符串');
          }
          // 形态闸（附.6.2 P0-3）：task_id / summary / dsh_session_id 只认真值不判类型时，`123` 原样落账、
          // `[]` / `{}` 一路 bind 到 SQLite 参数才炸成 500 INTERNAL。调用方笔误一律 400 INVALID_ARG，不触库、不落账。
          // task_id 由调用方从 task_link.task_id 取出填进请求体（seed 库为 01JTASK847219）；仍须是非空字符串；summary 同（lib.handoff 的 !summary 只拒 falsy，数字能过）。
          if (typeof body.task_id !== 'string' || body.task_id.trim() === '') {
            return fail(res, 'INVALID_ARG', 'task_id 须为非空字符串（取自 task_link.task_id，须填进请求体）');
          }
          if (body.summary !== undefined && (typeof body.summary !== 'string' || body.summary.trim() === '')) {
            return fail(res, 'INVALID_ARG', 'summary 须为非空字符串');
          }
          // dsh_session_id 可选：缺省 / null 当未设；给了就得是字符串（空串 / 纯空白当未设，与 /v1/precheck 口径同）。
          if (body.dsh_session_id != null && typeof body.dsh_session_id !== 'string') {
            return fail(res, 'INVALID_ARG', 'dsh_session_id 须为字符串');
          }
          if (typeof body.dsh_session_id === 'string' && body.dsh_session_id.trim() === '') body.dsh_session_id = null;
          const domainId = domainOfObject(db, body.object_ref);
          // 跨域与不存在同码 404（同 GET object / adopt 口径）：bot 凭据域钉死，他域对象与不存在的对象都回 404，不泄露「存在但不是你的」
          const crossDomain = botId ? domainId !== claims.domain_id : !myDomains.has(domainId);
          if (!domainId || crossDomain) {
            return fail(res, 'ANCHOR_NOT_FOUND', `对象不存在：${body.object_ref}`);
          }
          // 会话锚可选透传：有锚 handoff 会写 task_link（卡 B），无锚照常成功。
          // bot 的身份只从 token claim 取（`ctx.bot_id`），不吃请求体——否则谁都能自称某只 bot。
          // RP27-P1：t3 调 /v1/handoff 时，若对象当前持有者是 bot 且 token 的 org 正是该 bot 的 owner_org_id，
          // 则以该 bot 身份执行（from_kind=bot，bot 归属按 owner org 计）；bot 只由 holder+bot_binding 推导，不采信请求自报。
          let t3BotId = null;
          if (!botId && who.tokenKind === 't3') {
            const curHolder = db.prepare('SELECT holder_kind, holder_ref FROM object_state WHERE object_ref = ?').get(body.object_ref);
            if (curHolder?.holder_kind === 'bot') {
              const owner = db.prepare('SELECT owner_org_id FROM bot_binding WHERE domain_id = ? AND bot_id = ?').get(domainId, curHolder.holder_ref);
              if (owner && owner.owner_org_id === claims.org_id) t3BotId = curHolder.holder_ref;
            }
          }
          const ctx = botId
            ? { bot_id: botId, domain_id: claims.domain_id, task_id: body.task_id, dsh_session_id: body.dsh_session_id ?? null }
            : t3BotId
              ? { bot_id: t3BotId, domain_id: domainId, task_id: body.task_id, dsh_session_id: body.dsh_session_id ?? null }
              : { org_id: claims.org_id, domain_id: domainId, task_id: body.task_id, dsh_session_id: body.dsh_session_id ?? null };
          // 挂起人审钩子只在 askHold 开关开启时挂到内部 ctx；approvedHoldId 是内部重放标记，
          // 外部 handoff 路径绝不挂（重放只走 gateDeps4.replayHandoff 内部闭包）。
          if (askHoldEnabled) {
            ctx.gateHold = (input) => createGateHold(db, input, gateDeps4);
            ctx.askHold = true;
          }
          const r = await handoff(db, ontology, ctx, body);
          if (r.ok) return json(res, 200, r);
          return failFromLib(res, r);
        }

        // 签收 / 退回：人手上只有 approval_id，域与对象由内核解析
        if (req.method === 'POST' && (route === '/v1/sign' || route === '/v1/reject')) {
          // 纵深防呆：MCP 转发通道一律禁直签/直退（即便误配老板 t1 也签不掉）；t3 scoped token 双保险拒签
          if (isMcpForwardRequest(req)) {
            return fail(res, 'PERMISSION_DENIED', 'MCP 转发通道禁止直签/直退审批，请由本人点击飞书审批卡');
          }
          if (who.tokenKind === 't3') {
            return fail(res, 'PERMISSION_DENIED', 'scoped token 禁止直签/直退审批');
          }
          let body;
          try {
            body = await readJson(req);
          } catch (e) {
            return failJsonRead(res, e);
          }
          // R7-R6-01：形状闸先于查库/域判定（与 handoff object_ref 闸同口径）——非字符串或空白串
          // 直接 400 INVALID_ARG，不触 getApproval 绑定、不落 500/403 混合出口。
          if (typeof body.approval_id !== 'string' || body.approval_id.trim() === '') {
            return fail(res, 'INVALID_ARG', 'approval_id 须为非空字符串');
          }
          // NUL 拒收：U+0000 过上方 trim 闸后直抵 getApproval 查库——lib 入口闸护不到 sign（不经 handoff）。
          if (/\u0000/.test(body.approval_id)) {
            return fail(res, 'INVALID_ARG', 'approval_id 含 NUL 字节（U+0000）');
          }
          // summary 可选（/v1/reject 用）：给了就得是非空字符串，否则数字 / 数组会 bind 到 SQLite 参数炸 500。
          if (body.summary !== undefined && (typeof body.summary !== 'string' || body.summary.trim() === '')) {
            return fail(res, 'INVALID_ARG', 'summary 须为非空字符串');
          }
          if (body.summary !== undefined && /\u0000/.test(body.summary)) {
            return fail(res, 'INVALID_ARG', 'summary 含 NUL 字节（U+0000）');
          }
          // 域判定先于存在性（R5-S-1）：approval_id 不透明，缺失件归属域不可考。记录跨域与记录缺失
          // 一律回 403 DOMAIN_MISMATCH——跨域调用方不得凭 403/404 配对枚举 approval_id；同域记录
          // 缺失的 404 出口保留在内核层（直调 / 锚定失败段），HTTP 审批路由不再向域外回 404 存在性信号。
          const ap = getApproval(db, body.approval_id);
          if (!ap || !myDomains.has(ap.domain_id)) {
            return fail(res, 'DOMAIN_MISMATCH', '签字请求不在本域');
          }
          if (!ontology) return fail(res, 'ONTOLOGY_NOT_SET', '启动时未给 --ontology，签收无法判收口动作');

          const ctx = { org_id: claims.org_id, domain_id: ap.domain_id, task_id: ap.target_id };
          const r =
            route === '/v1/reject'
              ? await rejectApproval(db, ontology, ctx, {
                  approval_id: body.approval_id,
                  reason_code: body.reason_code,
                  expected_version: body.version ?? body.expected_version,
                  summary: body.summary,
                })
              : await sign(db, ontology, ctx, {
                  approval_id: body.approval_id,
                  outcome: body.outcome,
                  reason_code: body.reason_code,
                  expected_version: body.version ?? body.expected_version,
                });
          if (!r.ok) return failFromLib(res, r);

          // ⑤#1 退回内记账：退回是流程事实，计数是记忆派生 —— 记忆写失败不得吞掉退回。
          // 口径：只在 /v1/reject 且内核返回 ok 之后调；失败已知（HTTP 仍 200），回执里写明理由。
          if (route !== '/v1/reject' || !body.reason_code) return json(res, 200, r);
          const counted = recordReason(db, {
            domain_id: ap.domain_id,
            reason_code: body.reason_code,
            approval_id: body.approval_id,
            ontology,
          });
          if (!counted.ok) {
            return json(res, 200, {
              ...r,
              reason_counted: false,
              reason_count_error: { code: counted.code, message: counted.message },
            });
          }
          return json(res, 200, {
            ...r,
            reason_counted: true,
            reason_hits: counted.hits,
            reason_candidate: counted.candidate,
          });
        }

        // 发卡：把「本人可签的待签单」变成一张飞书卡片（发卡入口判据见 apps/channel-feishu/test/card.mjs）。
        // 鉴权与 /v1/sign 同口径，但 sign() 的检查在它自己的内核里，这里发卡不经过 sign，所以要自己做：
        //   ① 域授权（DOMAIN_MISMATCH 403）② 现役 signer/admin（撤权或降级后不许发卡）③ 待签是本人。
        // 非本人的待签按 404 处理，不暴露「存在但不是你的」；域闸先于存在性（R5-S-1，同 /v1/sign）。
        if (req.method === 'POST' && route === '/v1/card') {
          let body;
          try {
            body = await readJson(req);
          } catch (e) {
            return failJsonRead(res, e);
          }
          // R7-R6-01：形状闸先于查库/域判定（同 /v1/sign 口径）——非字符串或空白串 → 400 INVALID_ARG
          if (typeof body.approval_id !== 'string' || body.approval_id.trim() === '') {
            return fail(res, 'INVALID_ARG', 'approval_id 须为非空字符串');
          }
          // NUL 拒收：与 /v1/sign · /v1/reject 同闸同文案——U+0000 过 trim 闸直抵 getApproval 查库。
          if (/\u0000/.test(body.approval_id)) {
            return fail(res, 'INVALID_ARG', 'approval_id 含 NUL 字节（U+0000）');
          }
          // 可选 receive_id（发群）：未传走旧路（按 identity 发个人）；
          // 传了（含 null/空串/非字符串）必须严格匹配 oc_ 开头的群 chat_id，不满足即 400 INVALID_ARG。
          const hasReceiveId = Object.prototype.hasOwnProperty.call(body, 'receive_id') && body.receive_id !== undefined;
          if (hasReceiveId) {
            if (typeof body.receive_id !== 'string' || !/^oc_[A-Za-z0-9_-]{1,125}$/.test(body.receive_id)) {
              return fail(res, 'INVALID_ARG', 'receive_id 须为 oc_ 开头的群聊 chat_id（≤128 字符）');
            }
          }
          const ap = getApproval(db, body.approval_id);
          if (!ap || !myDomains.has(ap.domain_id)) {
            return fail(res, 'DOMAIN_MISMATCH', '签字请求不在本域');
          }
          // 角色先于「是不是本人」：viewer 调任何单都应是 403（无签核授权），不能因为单不是他的而变成 404。
          const grant = db
            .prepare(
              "SELECT role FROM role_grant WHERE org_id = ? AND domain_id = ? AND role IN ('signer','admin') AND revoked_at IS NULL"
            )
            .get(claims.org_id, ap.domain_id);
          if (!grant) {
            // R7-R6-02：内部 org_id / domain_id 不进回执；细节进服务端日志，PERMISSION_DENIED code 保留
            console.error(`无签核授权: ${claims.org_id} / ${ap.domain_id}`);
            return fail(res, 'PERMISSION_DENIED', '该域无签核授权');
          }
          if (ap.signer_org_id !== claims.org_id) {
            // R8：内部 approval_id 不进回执；细节进服务端日志，ANCHOR_NOT_FOUND code 保留
            console.error(`签字请求不存在: ${body.approval_id}`);
            return fail(res, 'ANCHOR_NOT_FOUND', '签字请求不存在');
          }

          // 收件人：传了合法 oc_... 发指定群（chat_id，sendCard 内先探群再发号）；
          // 未传走旧路：取法与判定都在 resolveFeishuReceive 里（同 org 可能有 user_id / open_id 两行，
          // receive_id_type 必须跟着值的形态走，否则飞书拒收）。
          const recv = hasReceiveId
            ? { receive_id: body.receive_id, receive_id_type: 'chat_id' }
            : resolveFeishuReceive(db, ap.signer_org_id, ap.domain_id);
          if (!recv) {
            // R8：内部 org_id 不进回执；细节进服务端日志，ANCHOR_NOT_FOUND code 保留
            console.error(`identity 无 feishu 映射: ${claims.org_id}`);
            return fail(res, 'ANCHOR_NOT_FOUND', 'identity 无 feishu 映射');
          }

          const sent = await sendCard({
            db,
            ontology,
            approval: ap,
            receive_id: recv.receive_id,
            receive_id_type: recv.receive_id_type,
          });
          if (!sent.ok) {
            // 只把「没配凭证」与「目标群不许发」原样对外；其余发送失败 / 不可达归 INTERNAL，
            // 不为它们新增对外码——能用既有码就不加。
            const code =
              sent.code === 'FEISHU_NOT_CONFIGURED' || sent.code === 'CHAT_NOT_ALLOWED' ? sent.code : 'INTERNAL';
            return fail(res, code, sent.message ?? sent.code);
          }
          // 回执原样透传 sendCard 的全部字段（含「拒绝」按钮的 reject_nonce）：路由层不自己拼字段，
          // 否则 sendCard 新增回执字段会在这一层被静默吞掉（判据 8 的可观测点）。
          return json(res, 200, { ok: true, ...sent });
        }

        // precheck：bot 只提示（只读，不落账）。已采纳的判据会让这里多要字段——判据 2 的可观测点。
        // RP-13 H5b：传了 action_id 才接语义路（三键校验 → spawn memory-rank → 两路 RRF 重排）；
        // 不传 action_id 时 HTTP 响应零新键、逐字与改动前相同，no-action-id 只进 H6 日志。
        if (req.method === 'POST' && route === '/v1/precheck') {
          let body;
          try {
            body = await readJson(req);
          } catch (e) {
            return failJsonRead(res, e);
          }
          if (!body.object_ref) return fail(res, 'INVALID_ARG', '缺 object_ref');
          // 形态闸（同 /v1/handoff 口径）：非字符串或 trim 为空 → 400；正常字符串请求行为不变。
          if (typeof body.object_ref !== 'string' || body.object_ref.trim() === '') {
            return fail(res, 'INVALID_ARG', 'object_ref 须为非空字符串');
          }
          for (const k of ['action_id', 'dsh_session_id', 'reason_code']) {
            if (body[k] !== undefined && body[k] !== null && typeof body[k] !== 'string') {
              return fail(res, 'INVALID_ARG', `${k} 须为字符串`);
            }
          }
          const domainId = domainOfObject(db, body.object_ref);
          // 跨域与不存在同码 404（同 GET object / adopt 口径），不凭 403/404 差异探测存在性
          if (!domainId || !myDomains.has(domainId)) {
            return fail(res, 'ANCHOR_NOT_FOUND', `对象不存在：${body.object_ref}`);
          }

          const actionId =
            typeof body.action_id === 'string' && body.action_id.trim() !== '' ? body.action_id.trim() : null;
          // dsh_session_id：字符串且 trim 后非空才用；空串/纯空白不进 argv，回落 'none'。
          const sessionId =
            typeof body.dsh_session_id === 'string' && body.dsh_session_id.trim() !== ''
              ? body.dsh_session_id.trim()
              : 'none';
          const p = precheck(db, { domain_id: domainId, reason_code: body.reason_code ?? null });

          // H6 console 行（12 字段；200 路径每次一行，三键校验 400 不落）。
          const emitH6 = (h6) => console.error(JSON.stringify(h6));

          // 不带 action_id：响应零新键，required 原样（precheck 已按 sha12 去重口径）。
          if (!actionId) {
            emitH6({
              rank_id: null,
              required_before: p.ids.slice(0, 5),
              required_after: p.ids.slice(0, 5),
              spawn_ms: 0,
              dry_run: false,
              skip_reason: 'no-action-id',
              reason: null,
              deadline_hit: false,
              stale_ids: 0,
              n_semantic_only: 0,
              required_semantic_ids: [],
              n_all: p.all_ids.length,
            });
            return json(res, 200, {
              ok: true,
              object_ref: body.object_ref,
              domain_id: domainId,
              reason_code: p.reason_code,
              required: p.required,
              judgement_lines: p.judgement_lines,
              capacity: p.capacity,
            });
          }

          // 本体三键校验：action_id · object_type · state 必须命中 transitions；不命中 400（不落 H6）。
          const objRow = db
            .prepare('SELECT object_type, state FROM object_state WHERE object_ref = ?')
            .get(body.object_ref);
          let skipReason = null;
          if (!ontology) {
            skipReason = 'no-ontology';
          } else {
            const tripleOk = ontology.transitions.some(
              (t) => t.action_id === actionId && t.object_id === objRow.object_type && t.from === objRow.state
            );
            if (!tripleOk) return fail(res, 'INVALID_ARG', '动作不在本体 transitions 三键内');
          }

          // 三个 fail-closed env（空串 → 不 spawn）：BIN / HOME / TAU。τ 不写死代码，由部署 env 定。
          const bin = (process.env.SOFAGENT_S1A_BIN || '').trim();
          const home = (process.env.SOFAGENT_S1A_HOME || '').trim();
          const tau = (process.env.SOFAGENT_MEMORY_RANK_TAU || '').trim();
          if (!skipReason) {
            if (!bin) skipReason = 'no-bin';
            else if (!home) skipReason = 'no-home';
            else if (!tau) skipReason = 'no-tau';
          }

          const dryRun = process.env.SOFAGENT_MEMORY_RANK_DRY_RUN === '1';
          const rawTimeout = Number(process.env.SOFAGENT_MEMORY_RANK_TIMEOUT_MS);
          const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 2000;

          let spawn = {
            ok: false,
            rank_id: null,
            method: 'rule-only',
            n_semantic: 0,
            dry_run: false,
            reason: null,
            ids: [],
            deadline_hit: false,
            spawn_ms: 0,
          };

          if (!skipReason) {
            const taskKey = `${actionId} · ${objRow.object_type} · ${objRow.state}`;
            const argv = [
              bin,
              'memory-rank',
              '--bot',
              domainId,
              '--tenant',
              String(claims.org_id),
              '--skills-path',
              defaultSkillPath(),
              '--task-key',
              taskKey,
              '--tau',
              tau,
              '--session',
              sessionId,
              '--object-ref',
              body.object_ref,
            ];
            if (dryRun) argv.push('--dry-run');
            // 显式子进程 env 白名单（不继承父进程；不传 S1A_CRITERIA_DIR）。
            const childEnv = {};
            for (const k of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL']) {
              const v = process.env[k];
              if (v !== undefined && v !== '') childEnv[k] = v;
            }
            childEnv.S1A_HOME = home;
            childEnv.S1A_DECIDER_CMD_MEMORY = process.env.SOFAGENT_S1A_DECIDER_CMD_MEMORY || '';
            // 台账 s1a env 口径：仅此一个超时键可透传；其余 S1A_*/SOFAGENT_* 一律不透。
            const memoryTimeout = process.env.S1A_DECIDER_TIMEOUT_MEMORY_MS;
            if (memoryTimeout !== undefined && memoryTimeout !== '') {
              childEnv.S1A_DECIDER_TIMEOUT_MEMORY_MS = memoryTimeout;
            }

            await acquireRankSlot();
            const t0 = Date.now();
            try {
              const result = await new Promise((resolve) => {
                let stdout = '';
                let stderr = '';
                const child = execFile(
                  process.execPath,
                  argv,
                  { timeout: timeoutMs, env: childEnv, maxBuffer: 4 * 1024 * 1024 },
                  (err, so, se) => resolve({ err, stdout: so ?? '', stderr: se ?? '' })
                );
                setTimeout(() => child.kill('SIGKILL'), timeoutMs + 500).unref();
              });
              // stderr 逐行原样转写（execFile 不自动落盘）
              if (result.stderr) process.stderr.write(result.stderr);
              let deadlineHit = false;
              for (const se of result.stderr.split('\n')) {
                const t = se.trim();
                if (!t) continue;
                try {
                  const j = JSON.parse(t);
                  if (typeof j.deadline_hit === 'boolean') deadlineHit = j.deadline_hit;
                } catch {
                  /* 非 JSON 行已原样转写 */
                }
              }
              const outLines = result.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
              let rankBody = null;
              if (outLines.length) {
                try {
                  rankBody = JSON.parse(outLines.at(-1));
                } catch {
                  rankBody = null;
                }
              }
              const bodyOk = rankBody && Array.isArray(rankBody.ids);
              spawn = {
                ok: bodyOk && !result.err,
                rank_id: bodyOk ? rankBody.rank_id ?? null : null,
                method: bodyOk ? rankBody.method ?? 'rule-only' : 'rule-only',
                n_semantic: bodyOk ? Number(rankBody.n_semantic ?? rankBody.ids.length) : 0,
                dry_run: bodyOk && rankBody.dry_run === true,
                reason: bodyOk ? rankBody.reason ?? null : null,
                ids: bodyOk ? rankBody.ids : [],
                deadline_hit: deadlineHit,
                spawn_ms: Date.now() - t0,
              };
            } catch {
              // 拿不到 s1a stdout 的 reason 时置 null；spawn 失败事实由 skip_reason:null + spawn_ms/deadline_hit 体现。
              spawn.reason = null;
              spawn.spawn_ms = Date.now() - t0;
            } finally {
              releaseRankSlot();
            }
          }

          // 分支顺序：① dry_run===true → required 不动，假想序落 required_ranked[]；
          // ② method==="noul-rank" 且 ids 非空 → 重排；③ 其余 → 保原序 rule-only。
          const semIds = spawn.ok ? spawn.ids : [];
          const W = rrfWeight(p.reason_code);
          let fused;
          let requiredRanked = null;
          let method;
          if (spawn.dry_run === true) {
            fused = fuse({ ids_sem: semIds, all_ids: p.all_ids, ids_rule: p.ids, lines_by_id: p.lines_by_id, W });
            requiredRanked = fused.required;
            method = spawn.method;
          } else if (spawn.ok && spawn.method === 'noul-rank' && semIds.length > 0) {
            fused = fuse({ ids_sem: semIds, all_ids: p.all_ids, ids_rule: p.ids, lines_by_id: p.lines_by_id, W });
            method = 'noul-rank';
          } else {
            fused = fuse({ ids_sem: [], all_ids: p.all_ids, ids_rule: p.ids, lines_by_id: p.lines_by_id, W: 1 });
            method = 'rule-only';
          }

          // ① dry-run：required 不动（原 precheck 规则序），假想序只落 required_ranked[]。
          const required =
            spawn.dry_run === true
              ? p.required
              : fused.required.map((id) => p.lines_by_id[id] ?? null).filter((t) => t !== null);
          const requiredTop = (spawn.dry_run === true ? requiredRanked : fused.required).slice(0, 5);

          const resp = {
            ok: true,
            object_ref: body.object_ref,
            domain_id: domainId,
            reason_code: p.reason_code,
            required,
            judgement_lines: p.judgement_lines,
            capacity: p.capacity,
            rank_id: spawn.rank_id,
            method,
            skip_reason: skipReason,
            n_semantic: spawn.n_semantic,
            required_semantic: fused.required_semantic,
            required_semantic_ids: fused.required_semantic_ids,
            required_top: requiredTop,
            stale_ids: fused.stale_ids,
          };
          if (spawn.dry_run === true) resp.required_ranked = requiredRanked;

          emitH6({
            rank_id: spawn.rank_id,
            required_before: p.ids.slice(0, 5),
            required_after: (spawn.dry_run === true ? requiredRanked : fused.required).slice(0, 5),
            spawn_ms: spawn.spawn_ms,
            dry_run: spawn.dry_run === true,
            skip_reason: skipReason,
            reason: spawn.reason,
            deadline_hit: spawn.deadline_hit,
            stale_ids: fused.stale_ids.length,
            n_semantic_only: fused.required_semantic_ids.length,
            required_semantic_ids: fused.required_semantic_ids,
            n_all: p.all_ids.length,
          });
          return json(res, 200, resp);
        }

        // ⑤#2 核签人采纳：谁采纳由 role_grant 派生（L1 权限类）；threshold 只从环境变量读，
        // 缺省 null ⇒ 三闸 fail-closed ⇒ MEMORY_GATE_BLOCKED（生产阈值等真实 10 单，不填估计值）。
        if (req.method === 'POST' && route === '/v1/adopt') {
          let body;
          try {
            body = await readJson(req);
          } catch (e) {
            return failJsonRead(res, e);
          }
          // 形态闸（附.6.2 P0-3，同 /v1/sign 的 approval_id 口径）：非字符串或空白 → 400 INVALID_ARG，
          // 先于 adopt 的候选查询——此前 `123` / `[]` 只过真值判，落进 SQL 查询后回 404 并把畸形值原样打进日志。
          if (typeof body.candidate_id !== 'string' || body.candidate_id.trim() === '') {
            return fail(res, 'INVALID_ARG', 'candidate_id 须为非空字符串');
          }
          // 空串 / 纯空格一律当「未设」：Number('')=0 会让三闸按 0 阈值放行（零容忍，宁可 fail-closed）
          const rawThreshold = process.env.SOFAGENT_CONFLICT_THRESHOLD?.trim() || undefined;
          const threshold = rawThreshold === undefined ? null : Number(rawThreshold);
          const r = adopt(db, {
            org_id: claims.org_id,
            candidate_id: body.candidate_id,
            field: body.field ?? '补齐材料',
            conflictRateThreshold: threshold,
          });
          if (r.ok) return json(res, 200, r);
          // adopt 的失败是 { ok, code, message }（平铺），不是 lib 的 { error:{…} } —— 不能走 failFromLib
          if (r.code === 'GATE_UNAVAILABLE') {
            return fail(res, 'MEMORY_GATE_BLOCKED', r.message, { gates: r.gates });
          }
          return fail(res, r.code, r.message);
        }

        // ⑤#3 事实读出：只读、不落盘。domain_id 缺省时要求 token 只有一个域（多域须显式问）。
        if (req.method === 'GET' && route === '/v1/facts') {
          let domainId = url.searchParams.get('domain_id');
          if (!domainId) {
            const ds = [...myDomains];
            if (ds.length !== 1) return fail(res, 'INVALID_ARG', '多域 token 须显式给 domain_id');
            domainId = ds[0];
          } else if (!myDomains.has(domainId)) {
            // R6：固定文案对外，不回显 org_id / 所问 domain_id；跨域只读同 DOMAIN_MISMATCH 403
            return fail(res, 'DOMAIN_MISMATCH', '该域不在你的授权范围');
          }
          return json(res, 200, { ok: true, ...deriveFacts(db, { domain_id: domainId }) });
        }

        // 只读三块 + 待办：身份取 token，不取 query（query 只许等于本人，防冒名读队列）。
        // stuck / running / orphans 按 token 的 role_grant 域集合过滤（SOF-R2-01）：此前直接全库扫，单域 token 能读他域的件。
        // 空域集合 → queries 侧回空（fail-closed，不回落全库）。
        if (req.method === 'GET' && route === '/v1/todo') {
          const asked = url.searchParams.get('org');
          if (asked && asked !== claims.org_id) {
            // R8：内部 org_id 不进回执；细节进服务端日志，PERMISSION_DENIED code 保留
            console.error(`待签队列越权读取: token=${claims.org_id} asked=${asked}`);
            return fail(res, 'PERMISSION_DENIED', '只能读本人的待签队列');
          }
          const body = todo(db, claims.org_id);
          // 丙线预演行（0132）：行内可选只读预演读数，共享正本成行；无数据整行省略。
          // 读数源（RP-11 阶段 3）未就位，当前行不带 preview_readout，行默认省略。
          for (const row of body.sign ?? []) {
            const line = formatPreviewReadoutLine(normalizePreviewReadout(row.preview_readout ?? null));
            if (line) row.preview_line = line;
          }
          body.reject_reasons = ontology?.reject_reasons ?? [];
          return json(res, 200, body);
        }
        if (req.method === 'GET' && route === '/v1/stuck') return json(res, 200, { items: stuck(db, [...myDomains]) });
        if (req.method === 'GET' && route === '/v1/running') return json(res, 200, running(db, [...myDomains]));
        if (req.method === 'GET' && route === '/v1/orphans') return json(res, 200, { items: orphans(db, [...myDomains]) });

        // ── RP27-P1 只读查询口（供桥读侧 HTTP 化）：只读无副作用，按 token 的 role_grant 域集合过滤，跨域与缺失同回 404 ──
        if (req.method === 'GET' && route === '/v1/identity/lookup') {
          const source = url.searchParams.get('source');
          const userid = url.searchParams.get('userid');
          if (!source || !userid) return fail(res, 'INVALID_ARG', '缺 source 或 userid');
          const domain = url.searchParams.get('domain');
          if (domain) {
            const row = db.prepare('SELECT im_source, im_userid, org_id, domain_id, retired_at FROM identity WHERE im_source = ? AND im_userid = ? AND domain_id = ?').get(source, userid, domain);
            if (!row) return fail(res, 'ANCHOR_NOT_FOUND', 'identity 不存在');
            // 跨域精确行：不返回行内容，只回 external_domain 标记（+ 是否已退役）——让桥按基线「跨域精确行不得回落 manual」处理
            if (!myDomains.has(row.domain_id)) return fail(res, 'ANCHOR_NOT_FOUND', 'identity 不在本域', { external_domain: true, retired: Boolean(row.retired_at) });
            return json(res, 200, { ok: true, identity: row });
          }
          const rows = db.prepare('SELECT im_source, im_userid, org_id, domain_id, retired_at FROM identity WHERE im_source = ? AND im_userid = ?').all(source, userid);
          if (rows.length === 0) return fail(res, 'ANCHOR_NOT_FOUND', 'identity 不存在');
          // 同账号跨域多行：只按本 token 域集合过滤；过滤后恰 1 行回该行，否则不泄露（多行歧义 fail-closed）
          const inDomains = rows.filter((r) => myDomains.has(r.domain_id));
          if (inDomains.length === 1) return json(res, 200, { ok: true, identity: inDomains[0] });
          if (rows.length === 1) return fail(res, 'ANCHOR_NOT_FOUND', 'identity 不在本域', { external_domain: true, retired: Boolean(rows[0].retired_at) });
          return fail(res, 'ANCHOR_NOT_FOUND', 'identity 不存在');
        }
        if (req.method === 'GET' && route === '/v1/role-grant') {
          const org = url.searchParams.get('org');
          const domain = url.searchParams.get('domain');
          if (!org || !domain) return fail(res, 'INVALID_ARG', '缺 org 或 domain');
          // 只允许查 token 自身 org 的角色（防同域横向读他人授权）；跨 org 一律 403
          if (org !== claims.org_id) return fail(res, 'PERMISSION_DENIED', 'role-grant 只允许查询 token 自身 org');
          if (!myDomains.has(domain)) return fail(res, 'ANCHOR_NOT_FOUND', 'role_grant 不存在');
          const roles = db.prepare('SELECT role FROM role_grant WHERE org_id = ? AND domain_id = ? AND revoked_at IS NULL ORDER BY role').all(org, domain).map((r) => r.role);
          return json(res, 200, { ok: true, org_id: org, domain_id: domain, roles });
        }
        if (req.method === 'GET' && route.startsWith('/v1/org-node/')) {
          let orgId;
          try { orgId = decodeURIComponent(route.slice('/v1/org-node/'.length)); } catch { return fail(res, 'INVALID_ARG', 'org_id 的百分号编码不合法'); }
          if (!orgId) return fail(res, 'INVALID_ARG', '缺 org_id');
          const row = db.prepare('SELECT org_id, domain_id, kind, name, retired_at FROM org_node WHERE org_id = ?').get(orgId);
          if (!row || !myDomains.has(row.domain_id)) return fail(res, 'ANCHOR_NOT_FOUND', 'org_node 不存在');
          return json(res, 200, { ok: true, org_node: row });
        }
        if (req.method === 'GET' && route.startsWith('/v1/task-link/')) {
          let session;
          try { session = decodeURIComponent(route.slice('/v1/task-link/'.length)); } catch { return fail(res, 'INVALID_ARG', 'dsh_session_id 的百分号编码不合法'); }
          if (!session) return fail(res, 'INVALID_ARG', '缺 dsh_session_id');
          const row = db.prepare('SELECT dsh_session_id, domain_id, task_id FROM task_link WHERE dsh_session_id = ?').get(session);
          if (!row || !myDomains.has(row.domain_id)) return fail(res, 'ANCHOR_NOT_FOUND', 'task_link 不存在');
          return json(res, 200, { ok: true, task_link: row });
        }
        if (req.method === 'GET' && route.startsWith('/v1/approval/')) {
          let id;
          try { id = decodeURIComponent(route.slice('/v1/approval/'.length)); } catch { return fail(res, 'INVALID_ARG', 'approval_id 的百分号编码不合法'); }
          if (!id) return fail(res, 'INVALID_ARG', '缺 approval_id');
          let row = null;
          if (id === '-') {
            // `-` + ?target_id=<task_id>：查该 target 最新审批；`pending=1` 时只管未决（outcome IS NULL）；先按 token 域集合过滤再取最新一条
            const targetId = url.searchParams.get('target_id');
            if (!targetId) return fail(res, 'INVALID_ARG', '缺 target_id');
            const pendingOnly = url.searchParams.get('pending') === '1';
            const doms = [...myDomains];
            if (!doms.length) return fail(res, 'ANCHOR_NOT_FOUND', 'approval 不存在');
            const sql = `SELECT approval_id, domain_id, kind, target_kind, target_id, signer_org_id, outcome, version_before FROM approval WHERE target_id = ? AND domain_id IN (${doms.map(() => '?').join(',')})${pendingOnly ? ' AND outcome IS NULL' : ''} ORDER BY seq DESC LIMIT 1`;
            row = db.prepare(sql).get(targetId, ...doms) ?? null;
          } else {
            row = getApproval(db, id);
          }
          if (!row || !myDomains.has(row.domain_id)) return fail(res, 'ANCHOR_NOT_FOUND', 'approval 不存在');
          return json(res, 200, { ok: true, approval: row });
        }

        return fail(res, 'NOT_FOUND', `${req.method} ${route} 无此接口`);
      }

      // 旧前缀不再存在：迁到 /v1/* 后不并存两套
      if (route.startsWith('/api/')) {
        return fail(res, 'NOT_FOUND', `${route} 已迁到 /v1/*（旧前缀不再提供）`);
      }

      return fail(res, 'NOT_FOUND', `${req.method} ${route} 无此接口`);
    } catch (e) {
      // 兜底 INTERNAL 不透 e.message（SOF-R2-06）：底层异常文本可能带库路径 / SQL 片段 / 驱动码，
      // 对外只给固定文案；细节进服务端日志，排障看日志不看不回执。
      console.error(e);
      return fail(res, 'INTERNAL', '内部错误');
    }
  });
}

/** 参数：--port（默认 8787）· --db（必填）· --ontology（可选，写接口需要） */
function parseArgs(argv) {
  const out = { port: 8787, db: null, ontology: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--db') out.db = argv[++i];
    else if (a === '--ontology') out.ontology = argv[++i];
    else throw new Error(`未知参数：${a}`);
  }
  if (!Number.isInteger(out.port) || out.port <= 0 || out.port > 65535) throw new Error('--port 须为 1..65535 的整数');
  if (!out.db) throw new Error('缺 --db（库文件路径；本服务不建空库）');
  return out;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`用法：node apps/console/src/server.mjs --db <库文件> [--port 8787] [--ontology <export.json>]`);
    console.error(e.message);
    process.exit(2);
  }
  if (!fs.existsSync(opts.db)) {
    console.error(`库文件不存在：${opts.db}（先用切片夹具造库，见 apps/console/test/seed.mjs）`);
    process.exit(2);
  }

  const db = openDb(opts.db);
  let ontology = null;
  if (opts.ontology) {
    try {
      ontology = loadOntology(opts.ontology);
    } catch (e) {
      console.error(`本体装载失败：${e.code ?? ''} ${e.message}`);
      process.exit(2);
    }
  }
  const server = createConsoleServer({ db, ontology });
  server.listen(opts.port, '127.0.0.1', () => {
    const addr = server.address();
    console.log(
      `console 起于 http://127.0.0.1:${addr.port} · db=${opts.db}` +
        ` · ontology=${ontology ? ontology.source : '（未装：GET /v1/* 读接口仍可答查询，sign/handoff/object 回 503）'}`
    );
  });
  const bye = () => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}

// 直接跑本文件才起服务；被 import（自检）时只拿 createConsoleServer。
// macOS 的 /tmp 是符号链接（→ /private/tmp）：经 /tmp 词面路径调用时与 import.meta.url 的 realpath 不等值，
// 裸比会让服务静默不起却 rc=0。两侧都过 realpath 再比（不存在保留原值）。
function invokedAsSelf() {
  if (!process.argv[1]) return false;
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  };
  return real(path.resolve(process.argv[1])) === real(fileURLToPath(import.meta.url));
}
if (invokedAsSelf()) main();

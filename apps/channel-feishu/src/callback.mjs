// apps/channel-feishu/src/callback.mjs · 飞书回调处理 + 路由（卡片协议见 `apps/db/schema.sql` §12 · 身份口径见 `AGENTS.md` §7）
// 序：验签 → 取 operator.user_id → 查 identity（未映射即 401，不自动建号）→ 解析 → 查 nonce → 调内核。
// 纪律：
//   · 一律经 lib.mjs 的 sign / rejectApproval，不直接写库；
//   · 口令（文本）只**定位**待签，不签——签署一律走 handleCard 的 nonce 通道（`apps/db/schema.sql` §12）；
//   · nonce 先消费再落账，且内核失败即释放（失败不留已消费的卡，也不双花）。
// 卡片载荷：{ action, params, expected_version, display, nonce }。

import crypto from 'node:crypto';

import { verifyCallback } from './verify.mjs';
import { parseAccept } from './parse.mjs';
import { bindSession } from './session.mjs';
import { anchorOf } from '../../channel/src/kind.mjs';
import { sign, rejectApproval } from '../../bridge/src/lib.mjs';
import { issueToken, grantedDomains } from '../../bridge/src/identity.mjs';
import { recordReason } from '../../bridge/src/memory.mjs';

const MAX_BODY = 64 * 1024;

/** 「拒绝」按钮退回时的拒因码（协议常量）：须在本体 reject_reasons 闭集内，闭集闸在内核 handoff 内守 */
export const SIGNER_REJECTED = 'SIGNER_REJECTED';

/** 稳定序列化：键排序、递归（摘要必须与卡片构建侧同算法） */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.keys(value)
      .sort()
      .reduce((acc, k) => {
        acc[k] = canonical(value[k]);
        return acc;
      }, {});
  }
  return value;
}

/**
 * 卡片摘要（判据 4「改 params 后重签被拒」的比对锚点）。
 * 入参是**卡片载荷的判定部分**：{ action, params, expected_version }——action 与版本一并入摘要，
 * 只改 params 以外的字段同样会被拒（R1 N-3）。卡片构建侧（card.mjs）必须复用本函数，不得各写一份。
 * **params 只许两个键**：`{ object_ref, expected_version }`（口令路径与卡片路径同形，别加第三个）。
 */
export function digestParams(value) {
  const v = value ?? {};
  const payload = { action: v.action ?? null, params: v.params ?? null, expected_version: v.expected_version ?? null };
  return 'sha256:' + crypto.createHash('sha256').update(JSON.stringify(canonical(payload)), 'utf8').digest('hex');
}

const STATUS_OF = {
  INVALID_ARG: 400,
  ANCHOR_NOT_FOUND: 404,
  PERMISSION_DENIED: 403,
  DOMAIN_MISMATCH: 403,
  CARD_MISMATCH: 403,
  SELF_APPROVAL: 403,
  STATE_CONFLICT: 409,
  DOWNSTREAM_NOT_FOUND: 404,
  ONTOLOGY_NOT_SET: 503,
};

const body = (code, message, extra = {}) => ({ ok: false, code, message, ...extra });

/**
 * 飞书卡片回调标准 toast：card.action.trigger 点击路径的回执带 `toast` 字段，客户端在 HTTP 返回的那一刻就弹提示，
 * 不等卡面 PATCH（PATCH 要过 egress gate + 10s 超时，串在响应前最坏 20s+，人只看到「点了没反应」）。
 *   · 只在**点击路径**加（handleEvent 的卡片分支 / handleHostEvent）；文本口令路径没有 toast 概念，不加；
 *   · 只加字段不改状态码、不改 code / message（既有测试与调用方依赖原字段）；
 *   · content 一律人话：成功「已同意 / 已退回」，失败给能看懂的原因，不透内部 id。
 */
const TOAST_OF_CODE = {
  STATE_CONFLICT: { type: 'error', content: '这张卡已经处理过了' },
  ANCHOR_NOT_FOUND: { type: 'error', content: '卡片不存在或已失效' },
  DOMAIN_MISMATCH: { type: 'error', content: '这张卡不在你的授权范围' },
  CARD_MISMATCH: { type: 'error', content: '卡片与消息不符' },
  INVALID_ARG: { type: 'error', content: '卡片参数有误，请重新发卡' },
  GATE_UNAVAILABLE: { type: 'error', content: '人审挂起处理未装配' },
};

/** 给点击路径的回执补 toast：成功态按 action 给「已同意 / 已退回」，失败态按 code 给一句人话；内核拒绝用内核原话 */
function withToast(payload, { ok, action, code, message } = {}) {
  // 失败态优先级：显式 message（内核拒绝原话）> 按 code 的固定人话 > 回执 message
  const toast = ok
    ? { type: 'success', content: action === 'reject' ? '已退回' : '已同意' }
    : message
      ? { type: 'error', content: message }
      : (TOAST_OF_CODE[code] ?? { type: 'error', content: payload?.message || '这张卡没办成' });
  return { ...payload, toast };
}

/** 日志用的事件解析：只为取 type / nonce / action 三个字段，解析失败回 null（handleHostEvent 自己会再解析并回 400） */
function safeParseForLog(raw) {
  try {
    const j = JSON.parse(String(raw ?? ''));
    return j?.event ? j.event : j && typeof j === 'object' ? j : null;
  } catch {
    return null;
  }
}

/** host-event 请求日志的可记字段：nonce 只留前 8 位（够对账、不够重放），action 取 action.value.action，一律截短防日志注入 */
function hostEventLogFields(ev) {
  const nonce = typeof ev?.action?.value?.nonce === 'string' ? ev.action.value.nonce.slice(0, 8) : null;
  const action = typeof ev?.action?.value?.action === 'string' ? ev.action.value.action.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 32) : null;
  const type = typeof ev?.type === 'string' ? ev.type.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 64) : null;
  return { type, nonce, action };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      if (over) return; // 超限后继续收、继续丢：不 pause 不 destroy，让请求流自然排空，413 才写得出去
      size += c.length;
      if (size > MAX_BODY) {
        over = true;
        chunks.length = 0;
        reject(Object.assign(new Error('回调体过大'), { code: 'BODY_TOO_LARGE' }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (over) return;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

/**
 * 413 专送：超限体的请求流可能还没排空——此时就 writeHead + connection:close 关连接，对端还在写，
 * 关闭会触发 TCP RST，客户端只见 ECONNRESET / UND_ERR_SOCKET，413 根本送不到。
 * 口径对齐 console `readJson`：不 pause 不 destroy，把请求流丢干净后再写。
 *   · 已发过头就不重复发；
 *   · 请求流已排空（complete）或已断（destroyed）→ 直接写；
 *   · 未排空 → 等 'end' / 'close' 再写，最多等 1000ms（unref，不拖住进程退出）；
 *   · 响应带 connection: close：写完即关，不留半开的 keep-alive 连接给下一个请求。
 */
function sendTooLarge(res, req) {
  if (res.headersSent) return;
  const write = () => {
    if (res.headersSent || res.writableEnded) return;
    const text = JSON.stringify(body('BODY_TOO_LARGE', '回调体过大'));
    res.writeHead(413, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'cache-control': 'no-store',
      connection: 'close',
    });
    res.end(text);
  };
  if (req.complete || req.destroyed) return write();
  let timer = null;
  const done = () => {
    clearTimeout(timer);
    req.off('end', done);
    req.off('close', done);
    write();
  };
  timer = setTimeout(done, 1000);
  timer.unref?.();
  req.once('end', done);
  req.once('close', done);
}

function send(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

/**
 * identity 映射（飞书 user_id → org_id/domain_id）。
 * 卡片回调带 approval_id：先按 approval 所在域收窄，在域内解 identity（与 card.mjs resolveFeishuReceive 同源口径）；
 * 域内唯一 1 行才映射，0 行 / 多行 → null fail-closed（同账号跨域双绑不再被全局歧义吃掉）。
 * 纯消息回调（无 approval_id）或 approval 无域：维持全局口径，多行歧义 → null。
 */
function mappedIdentityFor(db, ev, imUserId) {
  const approvalId = ev?.action?.value?.approval_id;
  if (typeof approvalId === 'string' && approvalId !== '') {
    const ap = db.prepare('SELECT domain_id FROM approval WHERE approval_id = ?').get(approvalId);
    if (ap && typeof ap.domain_id === 'string' && ap.domain_id !== '') {
      const rows = db
        .prepare("SELECT org_id, domain_id FROM identity WHERE im_source = 'feishu' AND im_userid = ? AND domain_id = ? AND retired_at IS NULL")
        .all(imUserId, ap.domain_id);
      return rows.length === 1 ? rows[0] : null;
    }
  }
  const rows = db
    .prepare("SELECT org_id, domain_id FROM identity WHERE im_source = 'feishu' AND im_userid = ? AND retired_at IS NULL")
    .all(imUserId);
  return rows.length === 1 ? rows[0] : null;
}

/** 该对象当前未决的待签（按「产生这张待签的那一跳」锚定，与 sign 同口径） */
function pendingApprovalOf(db, objectRef) {
  return (
    db
      .prepare(
        `SELECT a.* FROM approval a
           JOIN handoff_record h
             ON h.task_id = a.target_id AND h.version_after = a.version_before AND h.to_kind = 'org'
          WHERE h.object_ref = ? AND a.kind = 'sign' AND a.outcome IS NULL
          ORDER BY a.seq DESC LIMIT 1`
      )
      .get(objectRef) ?? null
  );
}

/**
 * 会话锚归一：不合规一律当「无锚」（不绑、不造、不烧卡）。
 *   · 非 string → 无锚；
 *   · 含控制字符（\u0000-\u001f / \u007f-\u009f）→ 无锚（NUL 会截断下游、控制字符能伪装空白）；
 *   · 去掉**全部** Unicode 空白与格式字符（含 ZWSP \u200b、NBSP \u00a0、全角空格 \u3000）后为空 → 无锚；
 *   · 非 well-formed UTF-16（孤立代理 \ud83d 等）→ 无锚（落库会变 U+FFFD，两个锚撞成一个主键）；
 *   · 长度 > 256 → 无锚（dsh_session_id 是 TEXT 主键，不让事件方决定主键能多长）。
 */
function normalizeAnchor(raw) {
  if (typeof raw !== 'string') return null;
  if (raw.length > 256) return null;
  if (/[\u0000-\u001f\u007f-\u009f]/.test(raw)) return null;
  if (raw.replace(/[\s\p{Cf}]/gu, '') === '') return null;
  // 第五道：孤立代理（\ud83d 之类）落库会变 U+FFFD，两个不同的锚会撞成一个主键
  if (!raw.isWellFormed()) return null;
  return raw;
}

/** 回执里的 bind 摘要：失败必带 retryable:false 与 reason，别让调用方以为值得重试 */
function bindSummary(bind) {
  if (!bind) return null;
  if (bind.ok) return { ok: true, dsh_session_id: bind.dsh_session_id, created: bind.created };
  return {
    ok: false,
    code: bind.code,
    message: bind.message,
    reason: bind.message,
    retryable: false,
  };
}

/** 释放一次消费（仅当 consumed_at 仍是本次写入的那个时刻，防误放别人的） */
function releaseNonce(db, nonce, consumedAt) {
  db.prepare('UPDATE nonce SET consumed_at = NULL WHERE nonce = ? AND consumed_at = ?').run(nonce, consumedAt);
}

/**
 * 点了卡但没办成：把原卡改成「未通过」态，让人看见原因。
 * 纪律与成功侧同形——**不抛、不改 HTTP 回执**：没有 message_id 无从改起就不发；PATCH 自己失败也只当没改成，
 * 状态码与回执 code 原样返回（调用方拿到的是「这次为什么没成」，不是「改卡面为什么失败」）。
 * 只放内核 / 回调给出的 code 与 message 原文，不替人推断。
 * 不用于「已用过」出口——那张卡的 nonce 已消费、审批多半已决，该贴的是结果卡而不是「未通过」（见 handleCard）。
 */
function patchCardFailed(messageId, { ref, ver, code, message, title, retryable }) {
  if (!messageId || !code) return;
  void (async () => {
    try {
      const { toFeishuCardFailed, patchCardMessage } = await import('./card.mjs');
      await patchCardMessage({
        message_id: messageId,
        card: toFeishuCardFailed({ object_ref: ref ?? '', version: ver ?? null, code, message, title, retryable }),
      });
    } catch (e) {
      // 改不成就算了：失败回执必须原样送达，不能被卡面拖成 500；细节进日志供事后追溯
      console.error('[feishu] 改卡面（未通过）失败:', e?.code ?? e?.message ?? e);
    }
  })();
}

/**
 * 卡面能拿到的展示料。另多取一份：发卡时塞进 display 的标题 / 类型名 / 交件人 / 说明。
 *   · 编号与版本：nonce 行未知时只有卡面 display 可信（原口径不动）；
 *   · 标题等四项：**只认 display、不认卡外**——它们不入 digestParams（摘要只吃 action / params / expected_version），
 *     回传时可被改写；上屏前过 cleanCardText，最坏结果是显示一段被改过的文字，不影响签署判定。
 *     标题这一项卡上没有时，再由 titleOf 查库兜底（见下）；类型名 / 交件人 / 说明不查库——
 *     那三样发卡时就在 display 里，旧卡没有就是没有，不为它多查一次库。
 * 非字符串 / 洗完为空一律回空串，构造器按缺料回落。
 */
function displayOf(value) {
  const str = (v) => (typeof v === 'string' && v !== '' ? v : '');
  const ref = str(value?.params?.object_ref) || str(value?.display?.object_ref);
  const ver = Number.isInteger(value?.expected_version) ? value.expected_version : Number.isInteger(value?.display?.version) ? value.display.version : null;
  return {
    ref,
    ver,
    title: str(value?.display?.title),
    typeName: str(value?.display?.type_name),
    submitterName: str(value?.display?.submitter_name),
    note: str(value?.display?.note),
  };
}

/** 标题料来源（三级）：① 点击回传的 display（发卡时塞进按钮的）→ ② 库里单据的 title（display 没有这一项时兜）→ ③ 都没有回空串（构造器回落编号）。
 *  库查只读 object_state.title 一列，查不到不抛（单据可能已不在、db 不可用、或老库尚未跑 0004 迁移没有这列）。 */
async function titleOf(db, objectRef, shown) {
  if (shown?.title) return shown.title;
  if (typeof objectRef !== 'string' || objectRef === '' || typeof db?.prepare !== 'function') return '';
  const { cleanCardText } = await import('./card.mjs');
  let row;
  try {
    row = db.prepare('SELECT title FROM object_state WHERE object_ref = ?').get(objectRef);
  } catch {
    return '';
  }
  return cleanCardText(row?.title);
}

/**
 * 把一张卡改成结果态（已同意 / 已拒绝）。签署路径与「已用过的卡重放补写」共用，结果卡只此一处拼。
 * 落账在前、改卡面在后：调用它的时候签署必须已经成立，PATCH 失败绝不回滚、绝不让它变成非 200。
 * **fire-and-forget**：不 await、不进回执——PATCH 要先过 egress gate 再等飞书（超时 10s），串在 HTTP 响应之前
 * 最坏 20s+ 才回，人看到的就是「点了同意没反应」。即时反馈改由回执 toast 承担（见 withToast）；卡面 PATCH 在后台落。
 * 动态导入避免静态成环：card.mjs 已静态 import 本文件（取 digestParams / SIGNER_REJECTED），
 * callback 若再静态 import card 即成环；延迟到调用时解析，两件互不阻塞。
 * @returns {undefined} 不再回执 `card_update`（改卡面结果只进日志）
 */
function patchCardDone(messageId, { objectRef, version, outcome, by, title, operatorName }) {
  if (!messageId) return undefined;
  void (async () => {
    try {
      const { toFeishuCardDone, patchCardMessage } = await import('./card.mjs');
      const patched = await patchCardMessage({
        message_id: messageId,
        card: toFeishuCardDone({ object_ref: objectRef, version, outcome, by, title, operatorName }),
      });
      if (!patched.ok) console.error('[feishu] 改卡面（结果态）失败:', patched.code);
    } catch (e) {
      // 连导入/拼卡都炸了也不改签署结果：这里只记一笔，不抛
      console.error('[feishu] 改卡面（结果态）异常:', e?.code ?? e?.message ?? e);
    }
  })();
  return undefined;
}

/**
 * 「这张卡已经被人用掉」时该给什么卡面。两个出口共用这一份口径（`row.consumed_at` 与 CAS `changes=0`）：
 *   · 审批已决 ⇒ 上一次点击签成了。它那次改卡面若没改成，卡面就停在「待签」带按钮、点了只回 409——
 *     必须补写结果卡（写同一张卡，幂等），否则它永远是一张「点了没反应」的卡。
 *   · 审批未决 ⇒ 赢家尚在途，本击不动；若赢家那次改卡面被拒，卡面停在待签，待下一次点击由「已用过」出口按库里的结果补写（替它贴等于对一张未决的单写结果）。
 * 版式取卡面烧死的 expected_version（与首次签署贴的结果卡同一个数）；拼不出完整结果卡就不补写——
 * 宁可卡面停在原样，也不贴一张缺版本号的残卡（`toFeishuCardDone` 对缺参必抛，`patchCardDone` 只吞不抛）。
 * 库查（approval / object_state / org_node）完成后交后台 PATCH；**不阻塞响应**（本函数仍是 async，调用方 await 的只有同步库查 + 动态 import，
 * 真正的网络 PATCH 不在其中）。
 */
async function patchUsedCardIfDecided(db, { messageId, approvalId, shown, orgId }) {
  if (!messageId) return;
  const decided = db.prepare('SELECT outcome FROM approval WHERE approval_id = ?').get(approvalId)?.outcome ?? null;
  if (decided) {
    const { displayNameOf } = await import('./card.mjs');
    patchCardDone(messageId, {
      objectRef: shown.ref,
      version: shown.ver,
      outcome: decided,
      by: orgId,
      title: await titleOf(db, shown.ref, shown),
      operatorName: displayNameOf(db, 'org', orgId),
    });
  }
}

/** 交内核：不直接写库，全部经 lib.mjs（导出供测试直调缺失审批分支；HTTP 路径同入口） */
export async function runKernel(db, ontology, { orgId, domainId, approvalId, action, expectedVersion }) {
  const ap = db.prepare('SELECT * FROM approval WHERE approval_id = ?').get(approvalId);
  if (!ap) {
    // R7-R6-02：内部 approvalId 不进回执；细节进日志，ANCHOR_NOT_FOUND code 保留
    console.error(`签字请求不存在: ${approvalId}`);
    return { ok: false, error: { code: 'ANCHOR_NOT_FOUND', message: '签字请求不存在' } };
  }
  // 版本必须由卡片显式给出：兜底成「当前版本」等于替调用方猜「他看的是哪一版」（R1 N-2）
  if (!Number.isInteger(expectedVersion)) {
    return { ok: false, error: { code: 'INVALID_ARG', message: '缺 expected_version（不接受兜底当前版本）' } };
  }
  const ctx = { org_id: orgId, domain_id: domainId, task_id: ap.target_id };
  // 退回拒因：卡上不收集，按 nonce 行 action=reject 取固定码（本体闭集闸在 rejectApproval → handoff 内守）
  return action === 'reject'
    ? rejectApproval(db, ontology, ctx, { approval_id: ap.approval_id, reason_code: SIGNER_REJECTED, expected_version: expectedVersion })
    : sign(db, ontology, ctx, { approval_id: ap.approval_id, expected_version: expectedVersion });
}

/**
 * 卡片点击路径（唯一的签署入口）。
 * 四件锁：nonce 存在 · 未消费 · 未过期 · 摘要相符；消费在调内核之前，内核失败即释放。
 * 回执口径：点击路径（非 viaText）所有出口都带飞书 toast（见 withToast），状态码与 code / message 不变。
 * 卡面 PATCH 一律后台落（fire-and-forget），不串在 HTTP 响应之前。
 */
async function handleCard(db, ontology, orgId, myDomains, value, now, anchor = null, opts = {}) {
  // 被点那张卡的 message_id（D 的尾参，由 handleEvent 从 ev.context.open_message_id 传入）。
  // 非字符串 / 空串一律视同没有：不入库、不抛——与锚的归一口径一致。
  const messageId = typeof opts?.messageId === 'string' && opts.messageId ? opts.messageId : null;
  // 文本口令路径（R1-12）：文本事件没有「被点的那张卡」，也没有 message_id 可指——
  //   发卡已回填 message_id 的 nonce 由文本补「同意 <domain>/<ref> <nonce>」时若仍走点击绑定闸必 403（功能回归）。
  //   该路径跳过不匹配闸，且无消息可 PATCH → patchId 恒 null（卡面零改）；点击通道行为不变。
  const viaText = opts?.viaText === true;
  /** 点击路径出口统一包 toast；文本路径原样返回（文本无 toast 概念） */
  const out = (res, toastArg) => (viaText ? res : { status: res.status, payload: withToast(res.payload, toastArg) });

  // W-GATE 人审挂起回调：gate_pass / gate_deny 先走独立 handler，不映射成 sign/reject。
  // handler 由装配层注入（闭包持 db/ontology/发卡/重放）；未装配即 503 GATE_UNAVAILABLE，不吞成 sign。
  if (value?.action === 'gate_pass' || value?.action === 'gate_deny') {
    const handler = opts?.onGateHoldDecision;
    if (typeof handler !== 'function') {
      return out({ status: 503, payload: body('GATE_UNAVAILABLE', '人审挂起处理未装配') }, { code: 'GATE_UNAVAILABLE' });
    }
    const r = await handler({ db, ontology, org_id: orgId, myDomains, value, now, message_id: messageId });
    const code = r.code ?? 'INVALID_ARG';
    return out(
      {
        status: r.status ?? 500,
        payload:
          r.ok === true
            ? { ok: true, ...(r.extra ?? {}) }
            : body(code, r.message ?? '人审处理未通过', r.extra ?? {}),
      },
      r.ok === true ? { ok: true, action: value.action === 'gate_deny' ? 'reject' : 'sign' } : { code, message: r.message }
    );
  }

  const nonce = value.nonce ?? null;
  if (!nonce) return out({ status: 400, payload: body('INVALID_ARG', '缺 nonce（卡片编号）') }, { code: 'INVALID_ARG' });

  // 失败出口先改卡面再回（已过期 / 内核拒绝两处；均须过下面的域闸）：此前这几条路卡面纹丝不动，人只看到「点了没反应」。
  // 这两处的共同点：本次点击没消费掉 nonce（已过期），或消费了又释放（内核拒绝）——
  // 卡面不会被「另一次已成功的处理」改写。未知 nonce 无域可判，不改卡面（R1-03）。
  const shown = displayOf(value);

  const row = db.prepare('SELECT * FROM nonce WHERE nonce = ?').get(nonce);
  if (!row) {
    // 未知 nonce：库里没有行就没有域可判——不能凭卡面自带 display 就改任意 message_id 的卡面
    // （R1-03：跨域者可用未知 nonce + 任意 message_id 把别域卡贴成「未通过」）。故零 PATCH 直回 404。
    return out({ status: 404, payload: body('ANCHOR_NOT_FOUND', '未知 nonce') }, { code: 'ANCHOR_NOT_FOUND' });
  }
  // 域闸前置于一切改卡面/失效/摘要分支（R1-03）：row 已取出即拿到 domain_id，不在 myDomains 一律 403 且零 PATCH。
  // 三处 patch（已用过 / 已过期 / 内核拒绝）都在此闸之后；合法同域照旧。
  if (!myDomains.has(row.domain_id)) {
    return out({ status: 403, payload: body('DOMAIN_MISMATCH', '该域不在你的授权范围') }, { code: 'DOMAIN_MISMATCH' });
  }
  // 消息绑定（R1-09 · 迁移 0005）：发卡成功时 card.mjs 把飞书返回的 message_id 回填到 nonce 行；
  // 点击事件带来的 open_message_id 必须与之一致，否则 403 CARD_MISMATCH 且零 PATCH——
  // 关掉「持己域任意一枚 nonce（过期 / 已消费都行）+ 他域 message_id → PATCH 他域卡面」的路径。
  // 未回填（NULL，老库 / 老卡）：不做不匹配判定（老库形状与既有分支码不变），但下面一律零 PATCH（宁停原样）。
  const boundMessageId = typeof row.message_id === 'string' && row.message_id !== '' ? row.message_id : null;
  if (!viaText && boundMessageId && boundMessageId !== messageId) {
    return out({ status: 403, payload: body('CARD_MISMATCH', '卡片与消息不符') }, { code: 'CARD_MISMATCH' });
  }
  // 可改卡面的消息号：只有点击路径、回填过且与本次点击一致才给；NULL（未回填）/ 文本路径给 null → 所有 patch 出口自行跳过。
  const patchId = !viaText && boundMessageId ? messageId : null;
  // 已用过：仍 409（nonce 已消费，不重复签），卡面按库里的**事实**办——
  //   审批已决 ⇒ 上一次点击签成了，这张卡该是结果卡。上次 PATCH 若没改成（飞书抖一下），
  //     卡面就停在「待签」带按钮、点了只回 409——必须在这里补写，否则它永远是一张「点了没反应」的卡。
  //     补写的是结果卡而不是「未通过」：库说签成了，卡面就得说签成了（写的是同一张卡，幂等）。
  //   审批未决 ⇒ 并发抢占的输家（赢家尚在途），本击不动；其卡面若被拒则停在待签，待下一次点击由「已用过」出口补写。
  if (row.consumed_at) {
    await patchUsedCardIfDecided(db, { messageId: patchId, approvalId: row.approval_id, shown, orgId });
    return out({ status: 409, payload: body('STATE_CONFLICT', '该卡片已用过') }, { code: 'STATE_CONFLICT' });
  }
  if (row.expires_at && Date.parse(row.expires_at) <= now) {
    patchCardFailed(patchId, { ...shown, code: 'STATE_CONFLICT', message: '该卡片已过期' });
    return out({ status: 409, payload: body('STATE_CONFLICT', '该卡片已过期') }, { code: 'EXPIRED', message: '这张卡已过期' });
  }

  const action = value.action === 'reject' ? 'reject' : 'sign';
  if (row.action !== action) return out({ status: 400, payload: body('INVALID_ARG', 'action 与卡片不符') }, { code: 'INVALID_ARG' });

  // approval_id 显式 null 视同缺：以 nonce 行上的为准（N-6）
  const approvalId = value.approval_id ?? null;
  if (approvalId !== null && approvalId !== row.approval_id) {
    return out({ status: 400, payload: body('INVALID_ARG', 'nonce 与 approval 不匹配') }, { code: 'INVALID_ARG' });
  }
  if (digestParams(value) !== row.params_digest) {
    return out({ status: 400, payload: body('INVALID_ARG', 'params 与卡片摘要不符') }, { code: 'INVALID_ARG' });
  }

  // 先消费（原子；changes=0 即并发/重放），再落账；内核拒绝或抛错都释放
  const consumedAt = new Date(now).toISOString();
  const consumed = db
    .prepare('UPDATE nonce SET consumed_at = ? WHERE nonce = ? AND consumed_at IS NULL')
    .run(consumedAt, nonce);
  // 并发输家：另一个请求先抢到这枚 nonce（CAS 失败），本次不重复签，一律 409。
  // 卡面口径与上面「已用过」出口同一份：已决才补写结果卡、未决不动。
  // 出厂单进程下这一支到不了（读 nonce 行到 CAS 之间没有 await）；多进程共用同一库文件时才可能到。
  if (consumed.changes === 0) {
    await patchUsedCardIfDecided(db, { messageId: patchId, approvalId: row.approval_id, shown, orgId });
    return out({ status: 409, payload: body('STATE_CONFLICT', '该卡片已用过') }, { code: 'STATE_CONFLICT' });
  }

  // M1 遗留 #4 的闭环点：签成之前把会话锚绑到 task，sign 内的 sessionOfTask 才查得到 → seal_link 才落
  // 事件自带锚优先；缺则按 IM 三元组推导，推导不出才不造（不绑、不造 id）。
  // 绑定失败不阻断签署，结果只回执里带。
  let bind = null;
  let undoBind = null; // 签署没发生时，要把本次 bind 新建的行撤掉（不留 task_link / session_link 残留）
  if (anchor) {
    const apRow = db.prepare('SELECT target_id FROM approval WHERE approval_id = ?').get(row.approval_id);
    if (apRow) {
      const hadSession = Boolean(
        db.prepare('SELECT 1 AS x FROM session_link WHERE dsh_session_id = ?').get(anchor)
      );
      try {
        bind = bindSession(db, { dsh_session_id: anchor, domain_id: row.domain_id, task_id: apRow.target_id });
      } catch (e) {
        // 与 runKernel 的 catch 同形：卡必须回滚成「没用过」，否则重试永远是 409
        releaseNonce(db, nonce, consumedAt);
        throw e;
      }
      if (bind?.ok && bind.created) {
        undoBind = () => {
          db.prepare('DELETE FROM task_link WHERE dsh_session_id = ? AND task_id = ?').run(anchor, apRow.target_id);
          if (!hadSession) db.prepare('DELETE FROM session_link WHERE dsh_session_id = ?').run(anchor);
        };
      }
    }
  }

  let r;
  try {
    r = await runKernel(db, ontology, {
      orgId,
      domainId: row.domain_id,
      approvalId: row.approval_id,
      action,
      expectedVersion: value.expected_version,
    });
  } catch (e) {
    releaseNonce(db, nonce, consumedAt);
    throw e; // 外层统一 500 INTERNAL，进程不崩
  }

  if (!r.ok) {
    // 签署没发生 → 本次 bind 新建的行一并撤掉（绑定与签署同生共死）
    if (undoBind) undoBind();
    releaseNonce(db, nonce, consumedAt);
    // 内核拒绝也要让人看见：所有者真机踩到的就是这条——卡钉旧版本、对象已推进，点了只回 409，卡面不动。
    // 卡面 PATCH 后台落（先查标题再发，不拖响应）；toast 用内核原话（r.error.message），人一眼知道为什么没成。
    const failedTitle = await titleOf(db, shown.ref, shown);
    patchCardFailed(patchId, { ...shown, code: r.error.code, message: r.error.message, title: failedTitle, retryable: r.error.retryable });
    return out({ status: STATUS_OF[r.error.code] ?? 400, payload: body(r.error.code, r.error.message, { bind: bindSummary(bind) }) }, { code: r.error.code, message: r.error.message });
  }

  // 签署成功但 bind 失败：链证落在既有会话上，回执里必须说清「这条链不属于你带来的锚」
  const warning =
    bind && !bind.ok && r.seal?.session_id && r.seal.session_id !== anchor
      ? `链证归属既有会话 ${r.seal.session_id}`
      : null;

  // 退回内记账（与 apps/console/src/server.mjs 同口径且隔离异常）：
  // 退回是流程事实，计数是记忆派生 —— recordReason 返回 !ok 或抛错，均不得回滚已落账退回、不得跳过 patchCardDone、不得改 HTTP 200。
  // 抛错分支对外收敛为固定码与文案（不透出底层驱动码/表名）；时钟透传 handleCard 同源 now。
  let reasonExtra = {};
  if (action === 'reject') {
    let counted;
    try {
      counted = recordReason(db, {
        domain_id: row.domain_id,
        reason_code: SIGNER_REJECTED,
        approval_id: row.approval_id,
        ontology,
        now,
      });
    } catch {
      counted = { ok: false, code: 'MEMORY_WRITE_FAILED', message: '记忆记账失败' };
    }
    reasonExtra = counted?.ok
      ? { reason_counted: true, reason_hits: counted.hits, reason_candidate: counted.candidate }
      : {
          reason_counted: false,
          reason_count_error: {
            code: counted?.code ?? 'MEMORY_WRITE_FAILED',
            message: counted?.message ?? '记忆记账失败',
          },
        };
  }

  // 结果卡的操作人是上屏的名字（org_id 是机器号，人看不懂）：现查 org_node.name，查不到回落 org_id。
  // 改卡面后台落，不进回执（无 card_update 字段）：PATCH 的网络耗时不再拖住 HTTP 响应。
  const { displayNameOf } = await import('./card.mjs');
  const signedRef = value.params?.object_ref ?? '';
  patchCardDone(patchId, {
    objectRef: signedRef,
    version: value.expected_version,
    outcome: action === 'reject' ? 'reject' : 'accept',
    by: orgId,
    title: await titleOf(db, signedRef, shown),
    operatorName: displayNameOf(db, 'org', orgId),
  });

  return out(
    {
      status: 200,
      payload: {
        ok: true,
        result: r,
        bind: bindSummary(bind),
        ...reasonExtra,
        ...(warning ? { warning } : {}),
      },
    },
    { ok: true, action }
  );
}

/** 处理一条已验签的事件 */
async function handleEvent(db, ontology, event, now, opts = {}) {
  if (event?.type === 'url_verification') return { status: 200, payload: { challenge: event.challenge } };

  const ev = event?.event ?? {};
  // 身份串只从 operator.user_id 取（`AGENTS.md` §7「身份只从 token 取」段的映射口径）。
  // 字段名叫 user_id，但值是什么由网关决定：dsh 转发器塞进来的可能是 user_id，也可能是 open_id。
  // 主仓不解释它的形态，只按 identity 表判——表里存什么就认什么。只认这一个字段、不做回落：
  // 回落到别的字段等于让「字段里塞谁的字符串」决定签给谁（K-2）。两者都缺即拒。
  const imUserId = ev.operator?.user_id ?? null;
  if (!imUserId) return { status: 401, payload: body('IDENTITY_NOT_MAPPED', '事件里没有 operator.user_id（身份串由网关塞入）') };

  const mapped = mappedIdentityFor(db, ev, imUserId);
  if (!mapped) {
    // R7-R6-02：内部身份串 imUserId 不进回执；细节进日志，IDENTITY_NOT_MAPPED code 保留
    console.error(`identity 无映射: feishu:${imUserId}`);
    return { status: 401, payload: body('IDENTITY_NOT_MAPPED', 'identity 无映射') };
  }
  // 身份口径统一走 issueToken（它自己会再查一遍映射，且退役即拒）；带域签发：按 approval 所在域取本域身份行
  const issued = issueToken(db, { im_source: 'feishu', im_userid: imUserId, domain_id: mapped.domain_id });
  if (!issued.ok) return { status: 401, payload: body(issued.error.code, issued.error.message) };

  const myDomains = grantedDomains(db, mapped.org_id);

  // 会话锚：事件自带锚优先；缺则按 IM 三元组推导，推导不出才不造。
  // 非字符串 / 空串一律视同无锚：不入库、不抛、不烧卡。
  // 飞书原生事件 open_message_id 是 string、不带 root_id；话题级须 dsh 网关塞 context.root_id，否则落 message 级。
  const anchor =
    normalizeAnchor(ev.context?.dsh_session_id) ??
    anchorOf({
      channel: 'feishu',
      chat_id: ev.context?.open_chat_id,
      root_id: ev.context?.root_id,
      message_id: ev.context?.open_message_id,
    });

  if (ev.action?.value && typeof ev.action.value === 'object') {
    // opts.messageId：被点那张卡的原消息号，落账后用来把原卡改成结果态（不落库，仅供本次 PATCH）
    return handleCard(db, ontology, mapped.org_id, myDomains, ev.action.value, now, anchor, {
      messageId: ev.context?.open_message_id,
      onGateHoldDecision: opts?.onGateHoldDecision,
    });
  }

  // 文本口令：只定位，不签。带 nonce 才转 handleCard 走同一把锁。
  const text = ev.message?.text ?? ev.text ?? '';
  for (const domainId of myDomains) {
    const hit = parseAccept(text, domainId);
    if (!hit) continue;
    const ap = pendingApprovalOf(db, hit.object_ref);
    if (!ap) break;
    if (!hit.nonce) {
      // 回报待签摘要 + 明确要 nonce：让发起方能核对「签的是哪一版」，而不是一句口令直接落账
      return {
        status: 400,
        payload: body('INVALID_ARG', '口令只能定位待签；签署须带卡片编号（同意 <domain>/<ref> <nonce>）', {
          need: 'nonce',
          pending: {
            object_ref: hit.object_ref,
            domain_id: hit.domain_id,
            approval_id: ap.approval_id,
            expected_version: ap.version_before,
          },
        }),
      };
    }
    return handleCard(
      db,
      ontology,
      mapped.org_id,
      myDomains,
      {
        action: 'sign',
        approval_id: ap.approval_id,
        params: { object_ref: hit.object_ref, expected_version: ap.version_before },
        expected_version: ap.version_before,
        nonce: hit.nonce,
      },
      now,
      anchor,
      { viaText: true }
    );
  }
  return { status: 404, payload: body('ANCHOR_NOT_FOUND', '口令未能定位到本人待签的对象（须为「同意 <domain>/<ref>」）') };
}

/** 恒时比较：长度不等直接 false（长度本身不算秘密），等长走 timingSafeEqual 不留时序旁路 */
function sameSecret(a, b) {
  const x = Buffer.from(String(a ?? ''), 'utf8');
  const y = Buffer.from(String(b ?? ''), 'utf8');
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

/**
 * 宿主转发入口：信任边界是「dsh 服务器 + 共享密钥」，**不走飞书验签**。
 * 只在环境变量 SOFAGENT_HOST_TOKEN 设了时才活——未设即 503，不静默放行、不内置默认密钥。
 * `ev.context` 由 dsh 在转发前塞好（含 dsh_session_id / root_id）；本函数不补不造。
 * 每次调用现读 env：同进程改 env 即生效，测试与部署都不用重启。
 */
export async function handleHostEvent(db, ontology, rawBody, headers, now = Date.now(), opts = {}) {
  const want = process.env.SOFAGENT_HOST_TOKEN?.trim();
  if (!want) return { status: 503, payload: body('HOST_TOKEN_NOT_SET', '宿主转发未配密钥') };

  if (!sameSecret(headers?.['x-host-token'], want)) {
    return { status: 401, payload: body('HOST_TOKEN_INVALID', '宿主转发密钥不符') };
  }

  let parsed;
  try {
    parsed = JSON.parse(String(rawBody ?? ''));
  } catch {
    return { status: 400, payload: body('INVALID_JSON', '请求体不是合法 JSON') };
  }

  // body 与 /feishu/callback 同形（飞书 webhook 原文：{schema, header?, event:{...}}）——
  // handleEvent 自己解一层 outer.event，故这里必须把外壳一起递进去，不能只递 parsed.event。
  // dsh 若只转裸事件（无外壳），这里补一层；两种形态都吃得下。不补 context、不造锚。
  const envelope = parsed?.event ? parsed : { event: parsed };
  try {
    const out = await handleEvent(db, ontology, envelope, now, opts);
    return { status: out.status, payload: out.payload };
  } catch (e) {
    // 兜底 INTERNAL 不透 e.message（同 console 侧口径）：底层异常文本可能带库路径 / SQL 片段 / 驱动码，
    // 对外只给固定文案；细节进服务端日志，排障看日志不看不回执。
    console.error(e);
    return { status: 500, payload: body('INTERNAL', '内部错误') };
  }
}

/**
 * 飞书回调路由：命中 `POST /feishu/callback` 或 `POST /feishu/host-event` 返回 true（已处理），否则 false（落回原路由）。
 * 前者走飞书验签；后者是宿主转发入口，凭 `X-Host-Token` 认，密钥未设即 503（见 handleHostEvent）。
 * 未配凭证时 verifyCallback 会抛，路由回 500 FEISHU_KEY_NOT_SET——不静默放行，也不 mock 成功。
 * 任何未预期异常一律 500 INTERNAL：回调进程不因一张坏卡崩掉。
 */
export function createFeishuRouter({ db, ontology, onGateHoldDecision } = {}) {
  return async function feishuRouter(req, res, now = Date.now()) {
    let url;
    try {
      url = new URL(req.url, 'http://feishu.local');
    } catch {
      return false;
    }
    if (req.method !== 'POST') return false;
    const isHost = url.pathname === '/feishu/host-event';
    if (!isHost && url.pathname !== '/feishu/callback') return false;

    let raw;
    try {
      raw = await readBody(req);
    } catch (e) {
      if (e.code === 'BODY_TOO_LARGE') sendTooLarge(res, req);
      else {
        // 流错误：对外固定文案，不透 socket / 驱动异常文本；细节进服务端日志（同 500 INTERNAL 口径）
        console.error(e);
        send(res, 413, body(e.code ?? 'INVALID_ARG', '请求体读取失败'));
      }
      return true;
    }

    // 宿主转发：不走 verify.mjs——信任边界是 dsh 服务器 + 共享密钥，密钥未设时 handleHostEvent 回 503
    if (isHost) {
      // 请求日志（卡 C-A3）：console 此前对 host-event 零请求日志，飞书那头「点了同意没反应」事后无从追溯点击是否到达。
      // 处理完后一行 JSON：只记路由 / 事件类型 / nonce 前 8 位 / 动作 / 状态码 / 耗时；**不含** token、密钥、完整 value。
      const startedAt = Date.now();
      const parsedForLog = safeParseForLog(raw);
      const logFields = hostEventLogFields(parsedForLog);
      let out;
      try {
        out = await handleHostEvent(db, ontology, raw, req.headers, now, { onGateHoldDecision });
      } catch (e) {
        console.error(e);
        out = { status: 500, payload: body('INTERNAL', '内部错误') };
      }
      send(res, out.status, out.payload);
      console.log(JSON.stringify({ ts: new Date(startedAt).toISOString(), route: 'feishu/host-event', ...logFields, status: out.status, ms: Date.now() - startedAt }));
      return true;
    }

    let verified;
    try {
      verified = verifyCallback(raw, req.headers, now);
    } catch (e) {
      // 验签密钥未设：对外固定文案，不透底层异常文本；细节进服务端日志
      console.error(e);
      send(res, 500, body('FEISHU_KEY_NOT_SET', '验签密钥未设置'));
      return true;
    }
    if (!verified.ok) {
      send(res, 401, body(verified.code, verified.message));
      return true;
    }

    try {
      const out = await handleEvent(db, ontology, verified.event, now, { onGateHoldDecision });
      send(res, out.status, out.payload);
    } catch (e) {
      console.error(e);
      send(res, 500, body('INTERNAL', '内部错误'));
    }
    return true;
  };
}

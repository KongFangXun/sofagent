// apps/bridge/src/lib.mjs · 内核四件：openDb · getObject · handoff · sign
// 行为契约见 `templates/data-model.md` §4：
//   · 交接（含退回）走 handoff；仅「通过并收口」走 sign
//   · handoff(reject) 同事务多写一件：把该 task 的未决 approval 标 reject
//   · sign(accept) 同事务两件：approval.outcome + 推进 object_state
//   · CAS 先于业务校验（先比 version，再比动作/去向/权限）
//   · from_kind / from_ref 只从运行时 ctx 取，模型填的一律丢弃

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { validateEnvelope } from './gate-envelope.mjs';
import { normalizePreviewReadout } from './preview-readout.mjs';
import { consumeApprovedHoldInTx } from './gate-hold.mjs';
import { validateArtifacts } from './collab-contract.mjs';

import { ports } from './ports.mjs';
import { rolesOf } from './identity.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.join(HERE, '..', '..', 'db', 'schema.sql');

const now = () => new Date().toISOString();

function sha256(text) {
  return 'sha256:' + createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/**
 * 人退回：人手上只有 approval_id，没有 object_ref / action_id，所以由内核代解析。
 * Human rejection: the signer only holds an approval_id, so the kernel resolves the rest.
 *
 * 三件事与 handoff 同一事务：写 approval（由 handoff 的 reject 分支同事务标记）· 写 handoff_record · 推进 object_state。
 * 退回是「交回给上一环」，属交接；通过是「结束」，走 sign。
 */
export async function rejectApproval(db, ontology, ctx, { approval_id: approvalId, reason_code: reasonCode, expected_version: expectedVersion, summary }) {
  const ap = db.prepare('SELECT * FROM approval WHERE approval_id = ?').get(approvalId);
  if (!ap) {
    // R8：内部 approvalId 不进回执；细节进日志，ANCHOR_NOT_FOUND code 保留
    console.error(`签字请求不存在: ${approvalId}`);
    return fail('ANCHOR_NOT_FOUND', '签字请求不存在', false);
  }
  if (ap.outcome !== null) return fail('INVALID_ARG', '这一条已经决过了', false);
  if (ap.signer_org_id !== ctx.org_id) return fail('PERMISSION_DENIED', '不在你的待签队列', false);
  if (!reasonCode) return fail('INVALID_ARG', '退回须带 reason_code', false);
  // 形态与闭集先于动作查找：拒因不合法时连本体动作表都不该碰（且闭集闸不依赖动作解析）
  const badReason = reasonCodeProblem(ontology, reasonCode);
  if (badReason) return fail('INVALID_ARG', badReason, false);

  // 锚定「产生这张 approval 的那一跳」：同域 + 同 task + 该版本 + 交给 org 的那条（与 sign 锚查询同口径）。
  // 不能取「该 task 最新一跳」——同 task 多对象时会把退回落到另一个对象上；
  // 也不能不带域——两域同 task_id 时别域 seq 更高的 org 行会把退回锚到别域的件上。
  const row = db
    .prepare(
      `SELECT o.object_ref, o.state FROM object_state o
         JOIN handoff_record h ON h.object_ref = o.object_ref
        WHERE h.domain_id = ? AND h.task_id = ? AND h.version_after = ? AND h.to_kind = 'org' AND h.verdict = 'pass'
        ORDER BY h.seq DESC LIMIT 1`
    )
    .get(ap.domain_id, ap.target_id, ap.version_before);
  if (!row) return fail('ANCHOR_NOT_FOUND', '找不到这张待签对应的交接，无法定位对象', false);
  // 锚到的对象须在该待签的域内（与 sign 同口径）：跨域一律 DOMAIN_MISMATCH，不退别人的件。
  if (db.prepare('SELECT domain_id FROM object_state WHERE object_ref = ?').get(row.object_ref)?.domain_id !== ap.domain_id) {
    console.error(`退回锚定对象不在本域: ${row.object_ref} / ap=${ap.domain_id}`);
    return fail('DOMAIN_MISMATCH', '签字请求不在本域', false);
  }

  // 退回动作：当前状态可执行、非签字收口、且去向为空（靠 prev 解析的那种）
  const act = [...ontology.actions.values()].find(
    (a) =>
      a.from_states.includes(row.state) &&
      !a.sign &&
      (a.to?.bots?.length ?? 0) === 0 &&
      (a.to?.orgs?.length ?? 0) === 0
  );
  if (!act) return fail('INVALID_ARG', '该状态无退回动作', false);

  return handoff(db, ontology, { ...ctx, task_id: ap.target_id }, {
    object_ref: row.object_ref,
    action_id: act.action_id,
    to: 'prev',
    verdict: 'reject',
    reason_code: reasonCode,
    summary: summary || `签字人 ${ctx.org_id} 退回`,
    expected_version: expectedVersion,
  });
}

/**
 * 拒因值域闸：`reason_code` 须命中本体 `reject_reasons` 闭集。
 * 本体一条拒因都没声明 → 一律拒（fail-closed：没有闭集就等于任意串都能当拒因入账，
 * `reason_count` / `memory_candidate` 会被任意字符串污染——「拒因」是本体定义权，不是调用方填空题）。
 * 形态先于闭集：非字符串 / 空串 / 非大写字母数字下划线，连查表都不查（防把 SQL 片段与空白塞进 reason_code 列）。
 * @returns {string|null} 不可用时的拒因文案；null = 可用
 */
export function reasonCodeProblem(ontology, reasonCode) {
  if (typeof reasonCode !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(reasonCode)) {
    // R20：reason_code 原值不进回执，细节进日志；回执固定文案
    console.error(`reason_code 形态不符: ${JSON.stringify(reasonCode)}`);
    return 'reason_code 形态不符（须大写字母开头、仅大写字母数字下划线、≤64 字符）';
  }
  const allowed = Array.isArray(ontology?.reject_reasons) ? ontology.reject_reasons : [];
  if (allowed.length === 0) return '本体未声明 reject_reasons，拒因无闭集可判（fail-closed）';
  if (!allowed.some((r) => r?.code === reasonCode)) {
    console.error(`reason_code 不在本体拒因闭集内: ${JSON.stringify(reasonCode)}`);
    return 'reason_code 不在本体拒因闭集内';
  }
  return null;
}

function fail(code, message, retryable, extra = {}) {
  return { ok: false, error: { code, message, retryable, ...extra } };
}

/** 打开库；默认补建 schema（IF NOT EXISTS，故对已迁好的库是无操作） */
export function openDb(file = ':memory:', { applySchema = true, busyTimeoutMs = 5000 } = {}) {
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 600000) {
    throw new RangeError('busyTimeoutMs 须为 0..600000 的整数');
  }
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
    if (applySchema) {
      const sql = fs
        .readFileSync(SCHEMA_PATH, 'utf8')
        .split('\n')
        .filter((l) => !/^\s*PRAGMA\b/i.test(l))
        .join('\n');
      db.exec(sql);
    }
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

/**
 * 运行时身份：模型不可填。显式 ctx.actor 优先，否则由 bot_id / org_id 推。
 * 人（签字人退回）与 bot 走同一个入口，差别只在 kind。
 * ctx.actor 只认**自有属性**（Object.hasOwn）：`Object.create({kind:'org',ref:'u1'})` 这类原型链上的
 * kind/ref 不是调用方声明的身份，是原型污染——此前 `ctx.actor.kind` 沿原型链读到就采信，等于凭一个空对象冒名。
 */
function actorOf(ctx = {}) {
  if (
    Object.hasOwn(ctx, 'actor') &&
    ctx.actor &&
    Object.hasOwn(ctx.actor, 'kind') &&
    Object.hasOwn(ctx.actor, 'ref') &&
    ctx.actor.kind &&
    ctx.actor.ref
  ) {
    return { kind: ctx.actor.kind, ref: ctx.actor.ref };
  }
  if (ctx.bot_id) return { kind: 'bot', ref: ctx.bot_id };
  if (ctx.org_id) return { kind: 'org', ref: ctx.org_id };
  return null;
}

/**
 * 身份声明一致性守卫：ctx.actor 与 ctx.bot_id / ctx.org_id 同时存在时必须指向同一个身份。
 * handoff / createObject / sign 三处同款调用——此前只有 handoff 有，createObject 与 sign 对分裂上下文放行：
 * 调用方传 `{org_id:'u2', actor:{kind:'bot',ref:'b.x'}}`，建单落 holder=u2、签字按 u2 判待签，而 actor 声明的是 bot。
 * @returns {{ok:false,error:{code,message,retryable}}|null} 冲突时给 PERMISSION_DENIED；null = 一致
 */
function assertActorConsistent(ctx, actor) {
  if (!actor) return fail('PERMISSION_DENIED', '运行时未注入身份（ctx.bot_id / ctx.org_id）', false);
  if (actor.kind !== 'bot' && actor.kind !== 'org') {
    return fail('PERMISSION_DENIED', `未知身份类型：${actor.kind}`, false);
  }
  if (ctx.actor !== undefined && ctx.actor !== null) {
    if (ctx.actor.kind !== actor.kind || ctx.actor.ref !== actor.ref) {
      return fail('PERMISSION_DENIED', '身份声明冲突', false);
    }
    if (ctx.bot_id && (actor.kind !== 'bot' || actor.ref !== ctx.bot_id)) {
      return fail('PERMISSION_DENIED', '身份声明冲突', false);
    }
    if (ctx.org_id && (actor.kind !== 'org' || actor.ref !== ctx.org_id)) {
      return fail('PERMISSION_DENIED', '身份声明冲突', false);
    }
  }
  if (ctx.bot_id && ctx.org_id) {
    return fail('PERMISSION_DENIED', '身份声明冲突', false);
  }
  return null;
}

function readState(db, objectRef, domainId = null) {
  const cols = 'object_ref, domain_id, object_type, title, state, version, holder_kind, holder_ref, updated_at';
  if (domainId === null || domainId === undefined) {
    return db.prepare(`SELECT ${cols} FROM object_state WHERE object_ref = ?`).get(objectRef);
  }
  return db.prepare(`SELECT ${cols} FROM object_state WHERE object_ref = ? AND domain_id = ?`).get(objectRef, domainId);
}

/** 标题落库上限（按码位计）。与卡面显示上限同数（card.mjs CARD_TEXT_MAX），但口径不同：落库不加省略号 */
const TITLE_MAX = 120;

/**
 * 单据标题的落库清洗：trim · 剔控制字符 · NFKC 归一 · 超 120 码位截断；洗完为空回 null。
 *   · 与卡面显示层（card.mjs cleanCardText）**相反的一处**：这里做 NFKC——落库要归一，
 *     否则全角半角两种写法在库里是两个标题、查重对不上；卡面是最后一跳，不该改写人写的标点。
 *   · 截断按码位（`[…str]`）：emoji 是两个 UTF-16 单元，按单元切会留下孤立代理。
 *   · 不加省略号：库里的标题是数据，省略号是显示层的事。
 *   · 控制字符类与 memory.mjs fieldProblem 同套：标题里不许有换行（能伪造第二行）、不许有 NUL。
 * @returns {string|null}
 */
function cleanTitle(raw) {
  if (typeof raw !== 'string') return null;
  const chars = [...raw.normalize('NFKC').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim()];
  if (chars.length === 0) return null;
  return chars.length > TITLE_MAX ? chars.slice(0, TITLE_MAX).join('') : chars.join('');
}

/**
 * 自签自判定：这一跳的来源是不是「本人」。
 *   · from_kind='org'：from_ref 就是本人；
 *   · from_kind='bot'：bot 没有独立意志，它交的单等于它主人交的单 —— 查 bot_binding.owner_org_id。
 * 读与写必须同口径：getObject 用它决定 sign 动作是否该出现在 available_actions，sign 用它做 403 SELF_APPROVAL。
 */
function isSelfOrigin(db, h, domainId, orgId) {
  if (!h || !orgId) return false;
  if (h.from_kind === 'org') return h.from_ref === orgId;
  if (h.from_kind !== 'bot') return false;
  const b = db
    .prepare('SELECT owner_org_id FROM bot_binding WHERE domain_id = ? AND bot_id = ?')
    .get(domainId, h.from_ref);
  // 无主 bot（owner_org_id NULL）或查不到档案：来源不明，一律按「本人」处理（fail-closed）
  if (!b || b.owner_org_id === null || b.owner_org_id === undefined) return true;
  return b.owner_org_id === orgId;
}

/** 这件对象最近一跳是否出自本人（含本人名下的 bot） */
function selfHandedObject(db, objectRef, domainId, orgId) {
  if (!orgId) return false;
  const h = db
    .prepare('SELECT from_kind, from_ref FROM handoff_record WHERE object_ref = ? ORDER BY seq DESC LIMIT 1')
    .get(objectRef);
  return isSelfOrigin(db, h, domainId, orgId);
}

/**
 * task → 会话（M1.5：seal_link 的主键是 dsh_session_id，必须真解析，不许伪造）。
 * 按域解析：task_link 的 task_id 全库唯一，但「同 task_id 只许一个会话」是全局约束——别的域若持有同 task_id
 * 的绑定行（历史数据 / 多域同 task 迁入），不过滤域就会把它当成本域会话，A 域签字把链落到 B 域会话上
 * （seal_link 按 dsh_session_id 主键合区间，跨域即串账）。domainId 缺省时不按域过滤（与旧行为同），有域即必须同域。
 */
function sessionOfTask(db, taskId, domainId = null) {
  if (!taskId) return null;
  const r =
    domainId === null || domainId === undefined
      ? db.prepare('SELECT dsh_session_id FROM task_link WHERE task_id = ?').get(taskId)
      : db.prepare('SELECT dsh_session_id FROM task_link WHERE task_id = ? AND domain_id = ?').get(taskId, domainId);
  return r?.dsh_session_id ?? null;
}

/**
 * sign 后的 seal 落链（事务之外）：签字已成立，落链失败不回滚，只把链状态如实标出来。
 * seq 来自 seal 自己账本的末条记录（不是 object_state.version）。
 *
 * 签字要素（approval_id / object_ref / signer / outcome / version / evidence_digest）原样交给
 * `ports.ledger.seal`，由它组成 `record --event` 的事件体进链——链上末条据此可追溯到签的是哪张单。
 * evidence_digest 取 `approval.evidence_digest`：呈现给签字人的那张卡的内容摘要，与这张待签一对一
 * （`handoff_record.rule_digest` 是 sha256(action.when)，动作级常量，两张单同走一动作取值相同，不标识「哪一签」）。
 *
 * 链级缺口只在没会话时出现：`task_link` 零写入 → `no-session`（没会话可绑，连 seal 都不碰）。
 * 走 record 后干净工作树也落链（口径见 `changelog/v1/v1.0.0.md` §7），旧 `SEAL_NO_RECORD`「干净 diff 不落链」缺口已收。
 * The signing fields are passed through to `seal()` and become the `record --event` body; evidence_digest
 * is `approval.evidence_digest` (the digest of the content shown to the signer). The only remaining chain gap is no-session.
 */
async function sealAfterSign(db, { taskId, domainId, approvalId, objectRef, signer, outcome, version, evidenceDigest }) {
  // 会话按域解析：task_link.task_id 全库唯一，但同 task_id 只许绑一个会话；别的域若另有同 task_id 的
  // 绑定行（历史数据 / 多域同 task 迁入），不过滤域就会把本域签字的链区间写到别域会话上。
  const sessionId = sessionOfTask(db, taskId, domainId);
  // 没会话就不碰 seal：先短路，再调。此前先调 seal 再判 `!sessionId`，白跑一趟写动作再把结果扔掉——
  // 在 seal 自己的账本上留痕却什么都没落链。N6 契约不动：是否改为「无会话也落链」归所有者裁，裁前不跳过短路。
  // No session means seal is not touched at all: short-circuit first (N6 contract, unchanged).
  if (!sessionId) {
    return { written: false, reason: 'no-session', verified_chain: 'unverifiable', degraded: true, seal_chain: null };
  }
  // 子进程同步异常（E2BIG / ENOENT 等）不走 error 事件而是从启动处直接抛；端口内的 Promise 执行器中抛出
  // 会变成 rejected promise 穿透到这里。签字已 COMMIT，不得被落链失败打断——只兜带 `code` 的运行时错误，
  // 落 `sealed = null`，由下面 `!sealed?.ok` 分支统一按 `seal-unavailable` 降级。
  // A synchronous child-launch failure surfaces as a rejection here; the signature is already committed,
  // so only runtime errors carrying a `code` are swallowed and degraded.
  let sealed;
  try {
    sealed = await ports.ledger.seal({
      task_id: taskId,
      domain_id: domainId,
      approval_id: approvalId,
      object_ref: objectRef,
      signer,
      outcome,
      version,
      evidence_digest: evidenceDigest,
    });
  } catch (e) {
    // 只兜运行时错误（E2BIG / ENOENT 等带 code 的 Error）。TypeError 一律视为编程错误重抛——
    // Node 内部 ERR_INVALID_ARG_TYPE/VALUE 也带 code 且 instanceof TypeError，光看 code 会把它们吞掉
    if (e instanceof TypeError || typeof e?.code !== 'string') throw e;
    // 异常文本只进服务端日志（截 120 字），不进回执；回执按下方统一降级口径
    console.error(`seal 落链异常: ${e.code} ${String(e?.message ?? e).slice(0, 120)}`);
    sealed = null;
  }
  // 没落链就没有「链状态」可言：verified_chain 一律 unverifiable，seal 自己的链读数另放 seal_chain。
  // degraded 恒 true：没落链 = 必降级，不让调用方靠「verified_chain 猜」。
  if (!sealed?.ok) {
    return {
      written: false,
      reason: sealed?.reason ?? sealed?.code ?? 'seal-unavailable',
      verified_chain: 'unverifiable',
      degraded: true,
      seal_chain: sealed?.verified_chain ?? null,
    };
  }
  const chain = ['ok', 'tampered', 'unverifiable', 'insufficient'].includes(sealed.verified_chain)
    ? sealed.verified_chain
    : 'unverifiable';
  // degraded 落列：doctor 据 verified_chain × degraded 分流（unverifiable+0 是「有签名却不可核」的漂移，不是合法未测量）
  const degraded = sealed?.degraded ?? true;
  db.prepare(
    `INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(dsh_session_id) DO UPDATE SET
       seq_from = MIN(seal_link.seq_from, excluded.seq_from),
       seq_to   = MAX(seal_link.seq_to, excluded.seq_to),
       verified_chain = excluded.verified_chain,
       degraded = excluded.degraded,
       linked_at = excluded.linked_at`
  ).run(sessionId, domainId, sealed.seq_from, sealed.seq_to, chain, degraded ? 1 : 0, now());
  return {
    written: true,
    session_id: sessionId,
    seq_from: sealed.seq_from,
    seq_to: sealed.seq_to,
    verified_chain: chain,
    // 透传端口层的降级态：落了链但无签名背书时 verified_chain 已是 unverifiable，degraded 让调用方不必再从链读数反推
    degraded,
  };
}

function nextSeq(db, table) {
  return db.prepare(`SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM ${table}`).get().n;
}

function newId(prefix, seq) {
  return `${prefix}_${String(seq).padStart(6, '0')}_${randomBytes(4).toString('hex')}`;
}

/**
 * get_object · CAS 的「读」（契约见 `templates/data-model.md` §4）。
 * 返回 version（机器判）与 state（人看），并给出候选动作与合法去向——
 * 读给候选，写只认候选内的值。
 *
 * available_actions 是对**本调用方**可执行的候选（对象数组）：
 *   · required_role 只写 role_grant 值域里的 { domain_id, role }，不写业务角色名；
 *   · sign 动作只在「有 signer/admin 授权且不是自己交的单」时出现——
 *     否则读说可签、写回 403，判据 6 当场红。
 */
/**
 * 建对象（建即草稿）：落 object_state，state='draft' · version=1 · 持有人=建单人。
 * 建单免签——不发 approval、不写 handoff_record；后续该走 handoff / sign 照常校验。
 * 返回与 getObject 同构（{ ok, object_ref, … } 或 { ok:false, error:{code,message} }）。
 * 注：schema 无 created_by / source 列（本棒不加列），建单人落在 holder_ref，来源不入库。
 * `args.summary` 是单据标题：此前 POST /v1/object 收了它却没落库，卡面与待签列表
 * 才只剩机器编号。清洗口径见 cleanTitle；没给 / 洗完为空存 NULL。
 */
export function createObject(db, ontology, ctx = {}, args = {}) {
  const ref = args.object_ref;
  const domainId = args.domain_id ?? ctx?.domain_id;
  const objectType = args.object_type;
  if (typeof ref !== 'string' || ref.trim() === '') return fail('INVALID_ARG', 'object_ref 须为非空字符串', false);
  if (typeof domainId !== 'string' || domainId.trim() === '') return fail('INVALID_ARG', 'domain_id 须为非空字符串', false);
  if (typeof objectType !== 'string' || objectType.trim() === '') return fail('INVALID_ARG', 'object_type 须为非空字符串', false);

  const ontoSrc = ports.ontology.source(ontology);
  if (!ontoSrc.ok) return fail(ontoSrc.code, ontoSrc.reason, false);
  if (!ontoSrc.object_types.includes(objectType)) {
    // R20：object_type 原值不进回执，细节进日志；回执固定文案
    console.error(`object_type 不在本体值域: ${JSON.stringify(objectType)}`);
    return fail('INVALID_ARG', 'object_type 不在本体值域', false);
  }

  // 身份声明一致性守卫（与 handoff / sign 同款）：建单落 holder=ctx.org_id，若 ctx.actor 声明的是另一身份，
  // 建出的件归属就与声明分裂（`{org_id:'u2', actor:{kind:'bot',ref:'b.x'}}` 此前可建单）。
  // 只核一致性，不改「任何含 role_grant 的身份可建草稿单」的既有口径（授权仍在下面的 rolesOf 判）。
  const actorConflict = assertActorConsistent(ctx, actorOf(ctx));
  if (actorConflict) return actorConflict;

  const roles = rolesOf(db, ctx?.org_id, domainId);
  if (roles.size === 0) {
    // R8：内部 org_id / domain_id 不进回执；细节进日志，PERMISSION_DENIED code 保留
    console.error(`无 role_grant: ${ctx?.org_id} / ${domainId}`);
    return fail('PERMISSION_DENIED', '该域无授权角色', false);
  }

  // 归属判定（与 GET / handoff / precheck 统一 404 出口同口径）：object_ref 是全局 PK，
  // 他域同名占位存在时，跨域调用方与不存在件同回 404 ANCHOR_NOT_FOUND，不凭 409/200 差异探测存在性；
  // 409 OBJECT_EXISTS 仅留给同域重名。
  const existing = readState(db, ref);
  if (existing && existing.domain_id !== domainId) {
    return fail('ANCHOR_NOT_FOUND', `对象不存在：${ref}`, false);
  }
  if (existing && existing.domain_id === domainId) {
    return fail('OBJECT_EXISTS', `对象已存在：${ref}`, false);
  }

  try {
    db.prepare(
      `INSERT INTO object_state (object_ref, domain_id, object_type, title, state, version, holder_kind, holder_ref, updated_at)
       VALUES (?,?,?,?,'draft',1,'org',?,?)`
    ).run(ref, domainId, objectType, cleanTitle(args.summary), ctx.org_id, now());
  } catch (e) {
    if (/UNIQUE constraint failed/i.test(String(e?.message))) {
      return fail('OBJECT_EXISTS', `对象已存在：${ref}`, false);
    }
    throw e;
  }

  return getObject(db, ontology, { ...ctx, domain_id: domainId }, { object_ref: ref });
}

export function getObject(db, ontology, ctx, args = {}) {
  const ref = args.object_ref;
  if (!ref) return fail('INVALID_ARG', '缺 object_ref', false);

  const ontoSrc = ports.ontology.source(ontology);
  if (!ontoSrc.ok) return fail(ontoSrc.code, ontoSrc.reason, false);

  const row = readState(db, ref);
  if (!row) return fail('ANCHOR_NOT_FOUND', `对象不存在：${ref}`, false);
  if (ctx?.domain_id && row.domain_id !== ctx.domain_id) {
    // R10：内部 domain_id 不进回执；细节进日志，DOMAIN_MISMATCH code 保留
    console.error(`对象不在本域: ${row.domain_id} / ctx=${ctx.domain_id}`);
    return fail('DOMAIN_MISMATCH', '对象不在本域', false);
  }

  const actor = actorOf(ctx);
  const roles = rolesOf(db, ctx?.org_id, row.domain_id);
  const canSign = roles.has('signer') || roles.has('admin');
  const selfDone = selfHandedObject(db, row.object_ref, row.domain_id, ctx?.org_id);

  // 待签号随候选一起给：调用方拿得到 approval_id 才能对同一版本实调 sign。
  // 必须连 task 一起限定——同一个人手上可能压着两张同版本的单，只按版本取会串单（读说可签、实调签了别人）。
  const latestTask = () => {
    const h = db
      .prepare('SELECT task_id FROM handoff_record WHERE object_ref = ? ORDER BY seq DESC LIMIT 1')
      .get(row.object_ref);
    return h?.task_id ?? null;
  };
  const pendingApproval = () => {
    const taskId = latestTask();
    if (!ctx?.org_id || !taskId) return null;
    const ap = db
      .prepare(
        `SELECT approval_id FROM approval
          WHERE target_kind = 'task' AND kind = 'sign' AND outcome IS NULL
            AND signer_org_id = ? AND target_id = ? AND version_before = ?
          ORDER BY seq DESC LIMIT 1`
      )
      .get(ctx.org_id, taskId, row.version);
    return ap?.approval_id ?? null;
  };

  // 非 sign 候选与 handoff 持有者闸对齐：org 持有仅本人、bot 持有仅该 bot 或其 owner_org_id 主人；
  // 无主件只给 pickupPolicy 允许的分派类动作；org 仍需 signer/admin 授权（viewer 恒空）。
  const holderless = row.holder_kind === null;
  let isHolder = false;
  if (!holderless && actor) {
    if (row.holder_kind === 'org') {
      isHolder = actor.kind === 'org' && row.holder_ref === actor.ref;
    } else if (row.holder_kind === 'bot') {
      if (actor.kind === 'bot') {
        isHolder = row.holder_ref === actor.ref;
      } else if (actor.kind === 'org') {
        const holderBot = db
          .prepare('SELECT owner_org_id FROM bot_binding WHERE domain_id = ? AND bot_id = ?')
          .get(row.domain_id, row.holder_ref);
        isHolder = holderBot?.owner_org_id === actor.ref;
      }
    }
  }

  // sign 动作三关：有 signer/admin 授权 · 不是自己（含名下 bot）交的 · 确实有一张未决待签可签。
  // 少最后一关就会给出「读说可签、却拿不到 approval_id」的空候选（悬空件）。
  const candidates = ontology.actionsFrom(row.state).filter((a) => {
    if (!a.sign) {
      if (!actor) return false;
      if (actor.kind === 'org' && !canSign) return false;
      if (!isHolder && !(holderless && pickupPolicy(a).ok)) return false;
      return true;
    }
    return canSign && !selfDone && pendingApproval() !== null;
  });

  return {
    ok: true,
    object_ref: row.object_ref,
    domain_id: row.domain_id,
    object_type: row.object_type,
    // 单据标题：没标题是 null——键恒在，调用方不必判 undefined
    title: row.title ?? null,
    ontology: { source: ontoSrc.source, object_types: ontoSrc.object_types },
    state: row.state,
    version: row.version,
    holder: row.holder_ref ? { kind: row.holder_kind, ref: row.holder_ref } : null,
    holder_kind: row.holder_kind,
    holder_ref: row.holder_ref,
    updated_at: row.updated_at,
    available_actions: candidates.map((a) => ({
      action_id: a.action_id,
      to_state: a.to_state,
      sign: a.sign,
      required_role: { domain_id: row.domain_id, role: 'signer' },
      approval_id: a.sign ? pendingApproval() : null,
    })),
    allowed_handoffs: candidates.map((a) => ({
      action_id: a.action_id,
      to_state: a.to_state,
      to_bots: a.to_bots,
      to_orgs: a.to_orgs,
      sign: a.sign,
    })),
  };
}

/** 上一条交接的发起者：退回时它就是「上一环」，kind 一并取，故退回给人也对 */
function previousHandoff(db, objectRef) {
  return db
    .prepare(
      `SELECT from_kind, from_ref, to_kind, to_ref, seq FROM handoff_record
        WHERE object_ref = ? ORDER BY seq DESC LIMIT 1`
    )
    .get(objectRef);
}

/**
 * 无主件认领的结构判据（纯函数，S-A）：三合取项各自可观测——
 *   ① to_orgs 为空（不直达签字人）② to_bots 非空（有去处）③ 非签字（sign !== true）
 * 返回 `{ ok, failed }`：ok = 三项全真；failed = 第一项不成立的项名（探针删任一项，拒绝文案点名该项）。
 * 判序有意：to_orgs 先于 to_bots——无主件撞 submit（to_orgs 非空 · to_bots 为空）是最要紧的绕过形态，
 * 先判它才会点名「直达签字人」而不是笼统的「无去处」；to 全空的动作业态再去命中 to_bots。
 * 只读 action，不碰 db / ctx——任何调用方对同一 action 得同一答案。
 * @param {{to_bots?:string[], to_orgs?:string[], sign?:boolean}} action
 * @returns {{ok:boolean, failed:null|'to_orgs'|'to_bots'|'sign'}}
 */
export function pickupPolicy(action) {
  const bots = Array.isArray(action?.to_bots) ? action.to_bots : [];
  const orgs = Array.isArray(action?.to_orgs) ? action.to_orgs : [];
  if (orgs.length !== 0) return { ok: false, failed: 'to_orgs' };
  if (bots.length === 0) return { ok: false, failed: 'to_bots' };
  if (action?.sign !== false) return { ok: false, failed: 'sign' };
  return { ok: true, failed: null };
}

/** 项名 → 拒绝文案里的人话（每项一句，互不重叠：删任一项，文案就换成那一句） */
const PICKUP_WHY = Object.freeze({
  to_bots: '无去处（to_bots 为空）',
  to_orgs: '去向含 org（无主件不许直达签字人，须先 handoff 到 assigned）',
  sign: '是签字收口动作（无主件不许认领签字类动作）',
});

/**
 * 持有者闸拒绝文案（S-A）：件有主 → 固定一句（不透持有者 / 身份具体值，N-A 口径不变）；
 * 件无主但动作不是分派类 → 「件不在你手上（…）」点名 pickupPolicy 判失败的那一项。
 * 两种情形都以「件不在你手上」开头：调用方与既有判据按前缀读得到同一句，探针按括号读得到差异。
 */
function pickupDenialMessage({ holderless, pickup }) {
  if (!holderless) return '件不在你手上';
  const why = PICKUP_WHY[pickup.failed] ?? '动作不是分派类';
  return `件不在你手上（${why}）`;
}

/** 交付给人的卡片内容摘要：这是「我签的时候看到的就是这些」的那份内容的指纹 */
function evidenceDigest(card) {
  return sha256(JSON.stringify(card));
}

/**
 * handoff · 交接与退回的唯一入口（签名 v2；契约见 `templates/data-model.md` §4）。
 * 参数（模型填）：object_ref · action_id · to · verdict · expected_version · summary · reason_*
 * 注入（模型不可填）：from_kind / from_ref / domain_id / task_id
 */
export async function handoff(db, ontology, ctx = {}, args = {}) {
  // ① 参数：缺什么、类型不对，属调用方笔误，先拒
  const { object_ref: ref, action_id: actionId, verdict, summary } = args;
  const to = args.to;
  const reasonCode = args.reason_code ?? null;
  const expectedVersion = args.expected_version;

  if (typeof ref !== 'string' || ref.trim() === '') return fail('INVALID_ARG', 'object_ref 须为非空字符串', false);
  // 形态闸：action_id / to / summary 只认真值不判类型时，`{toString:"x"}` 一路走到
  // `${to}` 模板串才炸 500；直调（lib.handoff 不经 server）`task_id=123` 落账 "123.0"。入口一律 INVALID_ARG，不触库、不落账。
  if (typeof actionId !== 'string' || actionId.trim() === '') return fail('INVALID_ARG', 'action_id 须为非空字符串', false);
  // to 是数组时放行到下方既有 SPLIT_NOT_SUPPORTED 判定（多下游 ≠ 笔误，码语义不同）；这里只拦对象 / 数字等非字符串形态
  if (typeof to !== 'string' && !Array.isArray(to)) return fail('INVALID_ARG', 'to 须为非空字符串', false);
  if (typeof to === 'string' && to.trim() === '') return fail('INVALID_ARG', 'to 须为非空字符串', false);
  if (typeof summary !== 'string' || summary.trim() === '') return fail('INVALID_ARG', 'summary 须为非空字符串', false);
  // ctx.task_id 由 server 从 body.task_id 装入（调用方取自 task_link），直调时也须是非空字符串（server 层已闸，此处护 lib 直调）
  if (typeof ctx.task_id !== 'string' || ctx.task_id.trim() === '') return fail('INVALID_ARG', 'ctx.task_id 缺失或类型不对（应取自 task_link.task_id）', false);
  if (!ref || !actionId || to === undefined || to === null || !verdict || !summary) {
    return fail('INVALID_ARG', '缺必填项：object_ref · action_id · to · verdict · summary', false);
  }
  if (verdict !== 'pass' && verdict !== 'reject') return fail('INVALID_ARG', 'verdict 须为 pass|reject', false);
  if (Array.isArray(to)) return fail('SPLIT_NOT_SUPPORTED', '一次只能交给一个下游', false);
  // NUL 拒收：SQLite `length()` / `LIKE` 在 NUL 处截断，JS 读回 3 字符而 SQL 长度 1，对账按 task 查会漏。
  // 与 cleanTitle 控制字符口径同源但语义是拒收非清洗；换行在 summary 内是合法文本，只拦 U+0000。
  // 位置须在 SPLIT 判定之后：to 为数组时拼接隐式 toString，元素无 toPrimitive 即炸 500——先让 SPLIT 拒掉数组，此处 to 必为字符串。
  if (/\u0000/.test(ref + actionId + to + summary + (ctx.task_id ?? '') + (ctx.dsh_session_id ?? ''))) {
    return fail('INVALID_ARG', '字段含 NUL 字节（U+0000）', false);
  }
  if (verdict === 'reject' && !reasonCode) return fail('INVALID_ARG', 'reject 须带 reason_code', false);
  if (verdict === 'reject') {
    const bad = reasonCodeProblem(ontology, reasonCode);
    if (bad) return fail('INVALID_ARG', bad, false);
  }
  if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
    return fail('INVALID_ARG', 'expected_version 须为 >= 0 的整数，取自 get_object.version', false);
  }

  // artifacts（K-10）：可选产物清单。undefined / null / 空数组视为无产物；形状复用 collab-contract 契约，不新造校验。
  const artifactsArg = args.artifacts;
  let artifactsJson = null;
  if (artifactsArg !== undefined && artifactsArg !== null) {
    const artCheck = validateArtifacts(artifactsArg);
    if (!artCheck.ok) return fail('INVALID_ARG', artCheck.errors.join('; '), false);
    if (Array.isArray(artifactsArg) && artifactsArg.length > 0) {
      artifactsJson = JSON.stringify(artifactsArg);
    }
  }

  const actor = actorOf(ctx);
  // 身份声明一致性守卫（与 createObject / sign 同款）：ctx.actor 与 ctx.bot_id / ctx.org_id 须指向同一身份，
  // 禁止身份声明分裂旁路
  const actorConflict = assertActorConsistent(ctx, actor);
  if (actorConflict) return actorConflict;
  if (!ctx.domain_id) return fail('PERMISSION_DENIED', '运行时未注入 domain_id', false);

  // 身份校验统一以 actor 为准：ctx 是注入的，但不能只信注入 —— bot 可能已退役，而它的 session 还活着。
  // Identity check uses resolved actor uniformly: never trust ctx alone; a retired bot may still hold a live session.
  if (actor.kind === 'bot') {
    const b = db
      .prepare('SELECT status FROM bot_binding WHERE domain_id = ? AND bot_id = ?')
      .get(ctx.domain_id, actor.ref);
    if (!b) {
      // R10：内部 actor ref / domain_id 不进回执；细节进日志，PERMISSION_DENIED code 保留
      console.error(`bot 未在册: ${ctx.domain_id} / ${actor.ref}`);
      return fail('PERMISSION_DENIED', 'bot 未在册', false);
    }
    if (b.status !== 'active') {
      // R10：内部 actor ref / 状态号不进回执；细节进日志，PERMISSION_DENIED code 保留
      console.error(`bot 状态非 active: ${actor.ref} status=${b.status}`);
      return fail('PERMISSION_DENIED', 'bot 凭据已退役，不得发起交接', false);
    }
  }
  // 人发起交接要有该域的动作授权：viewer 只看不动（role_grant 值域只有 viewer/signer/admin）
  if (actor.kind === 'org') {
    const roles = rolesOf(db, actor.ref, ctx.domain_id);
    if (!roles.has('signer') && !roles.has('admin')) {
      // R8：内部 org ref / domain_id 不进回执；细节进日志，PERMISSION_DENIED code 保留
      console.error(`只读授权不得发起交接: ${actor.ref} / ${ctx.domain_id}`);
      return fail('PERMISSION_DENIED', '只有只读授权，不得发起交接', false);
    }
  }

  // ② 读当前态
  const cur = readState(db, ref);
  if (!cur) return fail('ANCHOR_NOT_FOUND', `对象不存在：${ref}`, false);
  if (cur.domain_id !== ctx.domain_id) {
    // R9：内部 domain_id 不进回执；细节进日志，PERMISSION_DENIED code 保留
    console.error(`对象不在本域: ${cur.domain_id} / ctx=${ctx.domain_id}`);
    return fail('PERMISSION_DENIED', '对象不在本域', false);
  }

  // ③ CAS 先比：版本过期是「可重试」的冲突，不能让它掉进 INVALID_ARG 被模型放弃
  if (cur.version !== expectedVersion) {
    return fail('STATE_CONFLICT', `版本过期：期望 ${expectedVersion}，当前 ${cur.version}`, true, {
      holder: cur.holder_ref,
      version: cur.version,
    });
  }

  // ④ 业务校验（全部排在 CAS 之后）
  const action = ontology.actions.get(actionId);
  if (!action) return fail('INVALID_ARG', `未定义的动作：${actionId}`, false);
  if (action.sign) {
    return fail('INVALID_ARG', `${actionId} 是签字收口动作，走 sign 而非 handoff`, false);
  }
  if (!action.from_states.includes(cur.state)) {
    return fail('PERMISSION_DENIED', `动作 ${actionId} 不允许在当前状态执行`, false);
  }

  // 持有者闸：动这件东西的人必须持有它，人与 bot 同一把闸（不再只管 bot 与退回）。
  //   · org 持有 → 只有本人；
  //   · bot 持有 → 只有该 bot 本身，或它的主人（owner_org_id）；
  //   · 无主件（新件入库）→ 只许「分派类」动作认领：去向是 bot、不去 org、非签字（见 canPickUp）。
  // 净收紧：此前第三支写成「org 持有 + 名下 bot 动」（holder_kind 与 actor.kind 对调），
  //   主人手里的件被名下 bot 推走、bot 手里的件主人反而推不动；按 AGENTS.md §7 口径改正。
  const holderless = cur.holder_kind === null;
  let isHolder = false;
  if (!holderless) {
    if (cur.holder_kind === 'org') {
      isHolder = actor.kind === 'org' && cur.holder_ref === actor.ref;
    } else if (cur.holder_kind === 'bot') {
      if (actor.kind === 'bot') {
        isHolder = cur.holder_ref === actor.ref;
      } else if (actor.kind === 'org') {
        // 主人按持有 bot 的 owner_org_id 判（按 domain_id + bot_id 查，不按动手的 ctx 查）
        const holderBot = db
          .prepare('SELECT owner_org_id FROM bot_binding WHERE domain_id = ? AND bot_id = ?')
          .get(cur.domain_id, cur.holder_ref);
        isHolder = holderBot?.owner_org_id === actor.ref;
      }
    }
  }
  // 无主件认领判据按**去向结构**判，不按 actions 数组的物理顺序：
  // 此前取 `[...ontology.actions.keys()][0]` 当「入口动作」，export.json 里 actions 换个顺序，无主 draft 件就能
  // 直接 submit 给签字人（绕过分派）。结构判据：去向非空且全是 bot、不去 org、非签字——即「把件派出去」的动作；
  // 去向是 org 的动作（submit）等于绕过分派直达签字人，不许从无主态直接认领。
  // 四项抽成纯函数 pickupPolicy 并在拒绝文案里点名失败项（S-A）：此前四项任一被删，http-v1 仍全绿——
  // 拒绝文案只有一句「件不在你手上」，分不清是哪一项拦的，红队删一项探针照样绿。现在每项各有可观测差异。
  const pickup = pickupPolicy(action);
  const canPickUp = holderless && pickup.ok;
  if (!isHolder && !canPickUp) {
    return fail('PERMISSION_DENIED', pickupDenialMessage({ holderless, pickup }), false);
  }

  let toKind = null;
  let toRef = null;
  // 直接指派到 org（区别于 reject 由上一环解析出的 org 去向）；D-3 域内属主校验在事务前跑
  let directOrg = false;
  if (verdict === 'reject') {
    // 退回不能指定具体人：只认 prev，由服务端解析，防「把件塞给谁」
    if (to !== 'prev') return fail('INVALID_ARG', 'verdict=reject 时 to 只能是 prev（服务端解析）', false);
    const prev = previousHandoff(db, ref);
    if (!prev) return fail('DOWNSTREAM_NOT_FOUND', '没有上一条交接，无法退回', false);
    toKind = prev.from_kind;
    toRef = prev.from_ref;
  } else if (to === 'prev') {
    return fail('INVALID_ARG', 'to=prev 只用于 reject', false);
  } else if (action.to_bots.includes(to)) {
    toKind = 'bot';
    toRef = to;
  } else if (action.to_orgs.includes(to)) {
    toKind = 'org';
    toRef = to;
    directOrg = true;
  } else {
    return fail('DOWNSTREAM_NOT_FOUND', `${to} 不在 ${actionId} 的合法去向内`, false);
  }

  // ④.5 门控（端口）：默认 stub 放行；切到 http 且不可达即 fail-closed 拒办。
  //      位置在业务校验之后、事务之前 —— 拒办不留半条账。
  //      check() 是异步的（远端门控必然走网络）；只有写路径等它，读接口不经过这里。
  // W-GATE 重放：ctx.approvedHoldId 是服务端内部重放闭包注入的标记（绝不从 args 读）。
  // 命中时先只读预检人审单：必须 approved 且快照四要素与本次交接一致；不一致即 STATE_CONFLICT。
  const approvedHoldId = typeof ctx.approvedHoldId === 'string' && ctx.approvedHoldId !== '' ? ctx.approvedHoldId : '';
  let skipGateForApprovedHold = false;
  if (approvedHoldId) {
    const holdRow = db
      .prepare('SELECT state, hold_snapshot_json FROM collab_gate_hold WHERE hold_id = ?')
      .get(approvedHoldId);
    if (!holdRow || holdRow.state !== 'approved') {
      return fail('STATE_CONFLICT', '人审单已处理或不存在', false);
    }
    let snap;
    try {
      snap = JSON.parse(holdRow.hold_snapshot_json);
    } catch {
      return fail('STATE_CONFLICT', '人审单快照不可解析', false);
    }
    if (
      snap.object_ref !== ref ||
      snap.action_id !== actionId ||
      snap.to_ref !== toRef ||
      snap.verdict !== verdict ||
      snap.to !== to ||
      snap.expected_version !== expectedVersion
    ) {
      return fail('STATE_CONFLICT', '人审单快照与本次交接不符', false);
    }
    skipGateForApprovedHold = true;
  }

  let gate = null;
  if (skipGateForApprovedHold) {
    // 重放路径跳过门控：人审已通过，不再二次触发 ask 挂起死循环；④.6 信封闸与 ⑤ 事务照常。
    gate = { allow: true };
  } else {
    gate = await ports.gate.check({
      action_id: actionId,
      object_ref: ref,
      domain_id: ctx.domain_id,
      actor_kind: actor.kind,
      actor_ref: actor.ref,
      state: cur.state,
      verdict,
      // D3 放行：s1a 的 --task 必填，故多传两个可选入参（不改判定）
      task_id: ctx.task_id,
      // 会话锚优先取本次 ctx：带锚 handoff 的 task_link 在本函数 ⑤ 才写，此刻查表必为 null，
      // 首跳会把锚丢给判定件（judgments.session_id='none'）。无锚时回落查表（再提签等后续跳）。
      dsh_session_id: ctx.dsh_session_id ?? sessionOfTask(db, ctx.task_id, ctx.domain_id),
      // 非自证门控判据读取交接文本上下文（外发前由 s1a buildActionState 脱敏）；缺这三项只剩状态词会全转 ask
      summary,
      reason_code: reasonCode,
      to: toRef,
    });
  }
  if (!gate.allow) {
    // W-GATE 挂起分支：仅当门控显式 ask、ctx.askHold === true 且注入了 ctx.gateHold 钩子才挂起发卡。
    // 凭据只从第 3 参 ctx 读；args（外部 body）同名字段一律被忽略。
    if (gate.gate_route === 'ask' && ctx.askHold === true && typeof ctx.gateHold === 'function') {
      const reqOrg =
        ctx.org_id ||
        (ctx.bot_id
          ? db
              .prepare('SELECT owner_org_id FROM bot_binding WHERE domain_id = ? AND bot_id = ?')
              .get(ctx.domain_id, ctx.bot_id)?.owner_org_id || `bot:${ctx.bot_id}`
          : null);
      if (!reqOrg) {
        return fail('PERMISSION_DENIED', '缺少调用方身份，不能挂起人审', false);
      }
      return await ctx.gateHold({
        object_ref: ref,
        action_id: actionId,
        to,
        to_ref: toRef,
        verdict,
        summary,
        reason_code: reasonCode,
        expected_version: expectedVersion,
        task_id: ctx.task_id,
        domain_id: ctx.domain_id,
        requester_org_id: reqOrg,
        bot_id: ctx.bot_id ?? null,
        gate: gate,
      });
    }
    return fail(gate.code ?? 'GATE_UNAVAILABLE', gate.reason ?? '门控未放行', gate.retryable !== false);
  }

  // ④.6 安全信封形状闸（D9 只读适配）：信封由 s1a 回流闸门生成；主仓只校验形状，
  //     不生成业务答案 / 结论。非法信封不进事务、不落账；缺省为 null（无信封件）。
  //     信封不新增 handoff_record 列，仅随回执作 nullable 响应字段返回（见下 receipt）。
  const envelopeArg = args.gate_envelope ?? null;
  if (envelopeArg !== null) {
    const envCheck = validateEnvelope(envelopeArg);
    if (!envCheck.ok) return fail('GATE_ENVELOPE_INVALID', envCheck.reason, false);
  }

  // 丙线预演读数（0132 已签）：可选只读响应字段；坏输入 fail-safe 视为无数据省略。
  // 不落表、不加列；不进 gate_trace；不参与判定 / 写面；不出权重 / 置信度细节。
  const previewReadout = normalizePreviewReadout(args.preview_readout ?? null);

  // ⑤ 落账：object_state 推进 + handoff_record (+ reject 时标 approval)，同一事务
  const ts = now();
  const versionAfter = expectedVersion + 1;
  db.exec('BEGIN IMMEDIATE');
  try {
    // W-GATE 重放：人审单消费与业务推进并入同一事务；后续任一步失败 ROLLBACK 会把
    // consumed 一并回滚回 approved，绝不出现「hold 已消费但业务没落账」或无法重试。
    if (skipGateForApprovedHold) {
      const cr = consumeApprovedHoldInTx(db, {
        hold_id: approvedHoldId,
        snapshot_check: { object_ref: ref, action_id: actionId, to_ref: toRef, expected_version: expectedVersion },
        nowMs: Date.now(),
      });
      if (!cr.ok) {
        db.exec('ROLLBACK');
        return fail(cr.code || 'STATE_CONFLICT', '人审单消费冲突或已消费', false);
      }
    }
    const upd = db
      .prepare(
        `UPDATE object_state SET state = ?, version = version + 1, holder_kind = ?, holder_ref = ?, updated_at = ?
          WHERE object_ref = ? AND version = ?`
      )
      .run(action.to_state, toKind, toRef, ts, ref, expectedVersion);
    if (upd.changes === 0) {
      db.exec('ROLLBACK');
      const fresh = readState(db, ref);
      return fail('STATE_CONFLICT', `版本过期：期望 ${expectedVersion}，当前 ${fresh?.version}`, true, {
        holder: fresh?.holder_ref ?? null,
        version: fresh?.version ?? null,
      });
    }

    const seq = nextSeq(db, 'handoff_record');
    const receiptId = newId('rc', seq);
    // 交付给人即刻到手 → 记 dispatched_at；交给 bot 待派发 → NULL（doctor 据 NULL 重发，红队 A2）
    // 落账走 ledger 端口：默认 local 就是这条 INSERT（同事务）；换成远端账本只改 ports.mjs
    ports.ledger.append(db, {
      receipt_id: receiptId,
      seq,
      domain_id: ctx.domain_id,
      task_id: ctx.task_id,
      object_ref: ref,
      from_kind: actor.kind,
      from_ref: actor.ref,
      to_kind: toKind,
      to_ref: toRef,
      verdict,
      reason_code: reasonCode,
      summary,
      rule_digest: ontology.digestOf(actionId),
      version_before: expectedVersion,
      version_after: versionAfter,
      state_before: cur.state,
      state_after: action.to_state,
      dispatched_at: toKind === 'org' ? ts : null,
      ts,
      artifacts_json: artifactsJson ?? null,
    });

    // 卡 B：会话锚在手才写 task_link（与 channel-feishu/src/session.mjs 同口径：
    // 主键 dsh_session_id、一会话一任务、换绑先收口旧会话）。无锚不写，handoff 照常成功。
    if (ctx.dsh_session_id) {
      const sess = db.prepare('SELECT domain_id, ended_at FROM session_link WHERE dsh_session_id = ?').get(ctx.dsh_session_id);
      const bound = db.prepare('SELECT task_id FROM task_link WHERE dsh_session_id = ?').get(ctx.dsh_session_id);
      if (bound && bound.task_id !== (ctx.task_id ?? '')) {
        db.exec('ROLLBACK');
        return fail('STATE_CONFLICT', `会话已绑任务 ${bound.task_id}，不能静默改绑`, false);
      }
      if (sess && (sess.ended_at || sess.domain_id !== ctx.domain_id)) {
        db.exec('ROLLBACK');
        if (sess.ended_at) return fail('STATE_CONFLICT', `会话已结束：${ctx.dsh_session_id}`, false);
        // R10：内部 domain_id 不进回执；细节进日志，STATE_CONFLICT code 保留
        console.error(`会话不在本域: ${sess.domain_id} / ctx=${ctx.domain_id}`);
        return fail('STATE_CONFLICT', '会话不在本域', false);
      }
      if (!bound) {
        // task_link 的外键指向 session_link：会话缺行就补（与 bindSession 同口径），
        // 否则带锚 handoff 会直接撞 FOREIGN KEY。
        db.prepare(
          `INSERT INTO session_link (dsh_session_id, domain_id, binding_id, cwd, profile, started_at)
           VALUES (?,?,NULL,?,?,?)
           ON CONFLICT(dsh_session_id) DO NOTHING`
        ).run(ctx.dsh_session_id, ctx.domain_id, 'http', 'sofagent', ts);
        const res = db.prepare(
          `INSERT INTO task_link (dsh_session_id, domain_id, task_id, linked_at)
           VALUES (?,?,?,?)
           ON CONFLICT(task_id) DO NOTHING`
        ).run(ctx.dsh_session_id, ctx.domain_id, ctx.task_id ?? '', ts);
        if (res.changes === 0) {
          // 该 task 已被别的会话占住（同会话同任务会在上面 bound 分支里直接跳过）
          const owner = db.prepare('SELECT dsh_session_id FROM task_link WHERE task_id = ?').get(ctx.task_id ?? '');
          if (!owner || owner.dsh_session_id !== ctx.dsh_session_id) {
            // 本段在事务内：ROLLBACK 会连带撤掉刚补的 session_link 行
            db.exec('ROLLBACK');
            return fail('STATE_CONFLICT', `task 已绑会话 ${owner?.dsh_session_id ?? '(无)'}`, false);
          }
        }
      }
    }


    // D-3（U-4 支 A）：to.orgs 是域内唯一 org id；跨域 / 不存在的 org 在本域不可达，
    // 与「不在合法去向」同形同文案（不泄露 org 在别域存在）。排在会话闸之后、起待签单之前：
    // 会话跨域冲突优先于去向不可达，不抢既有拒因；事务内拒绝走 ROLLBACK，不留半条账。
    if (directOrg) {
      const owned = db.prepare('SELECT 1 AS x FROM org_node WHERE org_id = ? AND domain_id = ?').get(toRef, cur.domain_id);
      if (!owned) {
        db.exec('ROLLBACK');
        return fail('DOWNSTREAM_NOT_FOUND', `${to} 不在 ${actionId} 的合法去向内`, false);
      }
    }

    if (verdict === 'reject') {
      // 退回即否定「这一版」的签字请求：按本域 + target + 版本精确定位，不按 task 批量标——
      // 同 task 下可能压着别的对象的待签，批量标会把没退的那张一起作废。
      // domain_id 必须带：两域同 task_id 时，B 域退回自己 v3 的件会把 A 域同版本待签一起标 reject。
      db.prepare(
        `UPDATE approval SET outcome = 'reject', reason_code = COALESCE(?, reason_code), decided_at = ?
          WHERE domain_id = ? AND target_kind = 'task' AND target_id = ? AND kind = 'sign'
            AND outcome IS NULL AND version_before = ?`
      ).run(reasonCode, ts, ctx.domain_id, ctx.task_id ?? '', expectedVersion);
    } else if (toKind === 'org') {
      // 转人 → 起一条待签；evidence_digest 记下呈现给签字人的内容
      const apSeq = nextSeq(db, 'approval');
      try {
        db.prepare(
          `INSERT INTO approval (approval_id, seq, domain_id, kind, target_kind, target_id, signer_org_id,
             requested_at, request_reason, evidence_digest, version_before)
           VALUES (?,?,?,'sign','task',?,?,?,?,?,?)`
        ).run(
          newId('ap', apSeq),
          apSeq,
          ctx.domain_id,
          ctx.task_id,
          toRef,
          ts,
          `${actor.kind}:${actor.ref} 交接：${summary}`,
          evidenceDigest({
            object_ref: ref,
            task_id: ctx.task_id,
            state_before: cur.state,
            version_before: expectedVersion,
            action_id: actionId,
            summary,
            from: { kind: actor.kind, ref: actor.ref },
          }),
          versionAfter
        );
      } catch (e) {
        // L4：同 task 同 version 二次建待签会撞 approval 唯一约束（target_kind,target_id,version_before,kind）
        // → 按 4xx 状态冲突收口（409），不抛 500；只收 UNIQUE 冲突，其余约束错误（CHECK/FK/触发器 RAISE 等）
        // 原样 rethrow。判定只认两种实测字段形态：node:sqlite 的 `errcode === 2067`，或
        // better-sqlite3 族的 `code === 'SQLITE_CONSTRAINT_UNIQUE'`；不用前缀族或消息子串兜底。
        // L4: a second pending approval for the same task+version hits the approval UNIQUE key → return
        // STATE_CONFLICT (409) instead of 500; only UNIQUE violations are converted (errcode 2067 or
        // code SQLITE_CONSTRAINT_UNIQUE), everything else rethrows.
        const isUnique = e?.errcode === 2067 || e?.code === 'SQLITE_CONSTRAINT_UNIQUE';
        if (!isUnique) throw e;
        db.exec('ROLLBACK');
        return fail('STATE_CONFLICT', '同版本待签已存在（同 task 同 version 不可重复建待签）', false);
      }
    }

    db.exec('COMMIT');
    return {
      ok: true,
      receipt_id: receiptId,
      task_id: ctx.task_id,
      version: versionAfter,
      next: toKind === 'org' ? { queue: 'pending_sign', assignee: toRef } : { queued_dispatch: toRef },
      // 判定件留痕（判据 3）：被调用次数与 provider 名随回执返回，不落表（不加列）
      gate_trace: gate.trace ?? null,
      // D9 安全信封：只读响应字段；不落表、不加列；null = 本次无信封件
      gate_envelope: envelopeArg,
      // 丙线预演读数：无数据整键省略；只读、不落表（不加列）、不进 gate_trace
      ...(previewReadout ? { preview_readout: previewReadout } : {}),
      // K-10 产物清单：仅非空数组随回执透传；缺省 / null / 空数组整键省略
      ...(Array.isArray(artifactsArg) && artifactsArg.length > 0 ? { artifacts: artifactsArg } : {}),
    };
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 已回滚 */
    }
    throw e;
  }
}

/**
 * sign · 只处理 accept。退回走 handoff(verdict=reject)——两个入口分工由语义决定。
 * 同事务两件：approval.outcome=accept + object_state 推进到收口状态。
 */
export async function sign(db, ontology, ctx = {}, args = {}) {
  const approvalId = args.approval_id;
  const expectedVersion = args.expected_version;
  if (!approvalId) return fail('INVALID_ARG', '缺 approval_id', false);
  if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
    return fail('INVALID_ARG', 'expected_version 须为 >= 0 的整数，取自 get_object.version', false);
  }
  if (args.outcome !== undefined && args.outcome !== 'accept') {
    return fail('INVALID_ARG', 'sign 只处理 accept；退回请走 handoff(verdict=reject)', false);
  }

  const ap = db.prepare('SELECT * FROM approval WHERE approval_id = ?').get(approvalId);
  if (!ap) {
    // R8：内部 approvalId 不进回执；细节进日志，ANCHOR_NOT_FOUND code 保留
    console.error(`签字请求不存在: ${approvalId}`);
    return fail('ANCHOR_NOT_FOUND', '签字请求不存在', false);
  }

  // 按「产生这张待签的那一跳」精确锚定对象：同域 + 同 task + 同版本 + 交给 org 的那一跳。
  // 旧写法取该 task 的最新一跳，同 task 下压着两个对象时会锚到别人的对象（签了别的单）。
  // 再旧一版只按 task + version + to_kind 锚，不认域：两域同 task_id 时，域 B 一条 seq 更高的 org 行
  // 就能把域 A 的待签锚到域 B 的对象上——签字人签的是自己的单，关的却是别人域里的件。
  // domain_id 必须来自 approval 行（ap.domain_id），不是调用方 ctx：ctx 已在上面与 ap 比过域。
  const link = db
    .prepare(
      `SELECT object_ref FROM handoff_record
        WHERE domain_id = ? AND task_id = ? AND version_after = ? AND to_kind = 'org' AND verdict = 'pass'
        ORDER BY seq DESC LIMIT 1`
    )
    .get(ap.domain_id, ap.target_id, ap.version_before);
  if (!link) {
    return fail('ANCHOR_NOT_FOUND', `找不到 task ${ap.target_id} 在 v${ap.version_before} 的那一跳交接，无法锚定对象`, false);
  }

  const cur = readState(db, link.object_ref);
  if (!cur) return fail('ANCHOR_NOT_FOUND', `对象不存在：${link.object_ref}`, false);
  // 锚到的对象必须就在这张待签的域里：handoff_record 已按域过滤，这里再核 object_state 的域——
  // 两处任一被改写（历史数据 / 迁入）都不许跨域签字放行。
  if (cur.domain_id !== ap.domain_id) {
    // R10：内部 domain_id 不进回执；细节进日志，DOMAIN_MISMATCH code 保留
    console.error(`签字锚定对象不在本域: ${cur.domain_id} / ap=${ap.domain_id}`);
    return fail('DOMAIN_MISMATCH', '签字请求不在本域', false);
  }

  // CAS 先比：版本过期要给可重试的 STATE_CONFLICT
  if (cur.version !== expectedVersion) {
    return fail('STATE_CONFLICT', `版本过期：期望 ${expectedVersion}，当前 ${cur.version}`, true, {
      holder: cur.holder_ref,
      version: cur.version,
    });
  }
  // 同一 txn 前再比一次「这张签字请求对应的版本」，拦「签的不是现在这一版」（红队 A7）
  if (ap.version_before !== cur.version) {
    return fail('STATE_CONFLICT', `签字版本过期：请求于 v${ap.version_before}，对象现 v${cur.version}`, true, {
      holder: cur.holder_ref,
      version: cur.version,
    });
  }

  // 业务校验
  if (ap.domain_id !== ctx.domain_id) {
    // R10：内部 domain_id 不进回执；细节进日志，DOMAIN_MISMATCH code 保留
    console.error(`签字请求不在本域: ${ap.domain_id} / ctx=${ctx.domain_id}`);
    return fail('DOMAIN_MISMATCH', '签字请求不在本域', false);
  }
  // 身份声明一致性守卫（与 handoff / createObject 同款）：签字按 ctx.org_id 判待签归属，
  // 若 ctx.actor 声明的是另一身份，等于以 A 的待签队列给 B 放行——分裂上下文一律拒
  const actorConflict = assertActorConsistent(ctx, actorOf(ctx));
  if (actorConflict) return actorConflict;
  if (!ctx.org_id || ap.signer_org_id !== ctx.org_id) {
    return fail('PERMISSION_DENIED', '不在本人的待签队列', false);
  }
  // 授权要现今仍在：待签是他的不等于他现在还能签（撤权/降级后旧待签不得继续生效）
  const signRoles = rolesOf(db, ctx.org_id, ap.domain_id);
  if (!signRoles.has('signer') && !signRoles.has('admin')) {
    return fail('PERMISSION_DENIED', '该域无签核授权', false);
  }
  if (ap.outcome !== null) {
    // R12：内部 outcome 枚举值不进回执；细节进日志，INVALID_ARG code 保留
    console.error(`审批已终结: ${ap.approval_id} outcome=${ap.outcome}`);
    return fail('INVALID_ARG', '该审批已终结', false);
  }

  const action = ontology.signActionFrom(cur.state);
  if (!action) return fail('INVALID_ARG', `状态 ${cur.state} 没有签字收口动作`, false);

  // 业务变更（所有者 2026-12-04 批·甲案）：禁自签自。
  // 判定只看账本、零 schema 变更：这张待签是由哪一跳产生的（同域 · 同 task · 同版本 · 交给 org 的那条）。
  // 与上面锚查询同口径按域过滤：不过滤域时，别域同 task 同版本 seq 更高的一跳会顶掉本域的真实来源，
  // 要么把别人的 bot 当成本单来源（误拒），要么让本域 bot 来源逃过自签自判定（误放）。
  // 查不到该行同样拒（fail-closed，`ontology/ERROR-CODES.md` 的 `SELF_APPROVAL` 行）——宁可让人重提，不放过一张来历不明的待签。
  const origin = db
    .prepare(
      `SELECT from_kind, from_ref FROM handoff_record
        WHERE domain_id = ? AND task_id = ? AND version_after = ? AND to_kind = 'org' AND verdict = 'pass'
        ORDER BY seq DESC LIMIT 1`
    )
    .get(ap.domain_id, ap.target_id, ap.version_before);
  if (!origin) {
    return fail('SELF_APPROVAL', `找不到 v${ap.version_before} 的交接来源，按 fail-closed 拒签`, false);
  }
  if (isSelfOrigin(db, origin, ap.domain_id, ctx.org_id)) {
    return fail('SELF_APPROVAL', '不得签自己（含自己名下 bot）提交的单', false);
  }

  const ts = now();
  db.exec('BEGIN IMMEDIATE');
  try {
    const upd = db
      .prepare(
        `UPDATE object_state SET state = ?, version = version + 1, holder_kind = NULL, holder_ref = NULL, updated_at = ?
          WHERE object_ref = ? AND version = ?`
      )
      .run(action.to_state, ts, cur.object_ref, expectedVersion);
    if (upd.changes === 0) {
      db.exec('ROLLBACK');
      const fresh = readState(db, cur.object_ref);
      return fail('STATE_CONFLICT', `版本过期：期望 ${expectedVersion}，当前 ${fresh?.version}`, true, {
        holder: fresh?.holder_ref ?? null,
        version: fresh?.version ?? null,
      });
    }

    const decided = db
      .prepare(
        `UPDATE approval SET outcome = 'accept', decided_at = ? WHERE approval_id = ? AND outcome IS NULL`
      )
      .run(ts, approvalId);
    if (decided.changes === 0) {
      db.exec('ROLLBACK');
      return fail('STATE_CONFLICT', '该签字请求已被并发处理', true, { holder: null });
    }

    db.exec('COMMIT');

    // M1.5：签字成立后再落链（seal 不可达时签字仍成立，但链只能标 unverifiable）
    // 签字要素一并传下去，seal 侧组成 record --event 事件体。
    // evidence_digest 取 ap.evidence_digest（签字时呈现给签字人的那张卡的内容摘要，与这张待签一对一）。
    const seal = await sealAfterSign(db, {
      taskId: ap.target_id,
      domainId: ap.domain_id,
      approvalId,
      objectRef: cur.object_ref,
      signer: ctx.org_id,
      outcome: 'accept',
      version: expectedVersion + 1,
      evidenceDigest: ap.evidence_digest,
    });

    return {
      ok: true,
      approval_id: approvalId,
      task_id: ap.target_id,
      object_ref: cur.object_ref,
      state: action.to_state,
      version: expectedVersion + 1,
      seal,
    };
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 已回滚 */
    }
    throw e;
  }
}

export { sha256 };

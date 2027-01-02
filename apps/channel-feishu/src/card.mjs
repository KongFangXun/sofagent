// apps/channel-feishu/src/card.mjs · 卡片构建与下发（卡片协议见 `apps/db/schema.sql` §12，nonce 表在 `apps/db/migrations/0002_nonce.sql`）
// 载荷：{ action, params, expected_version, display, nonce }
//   · params 只许两个键 { object_ref, expected_version }（与 callback.mjs 的口令路径同形）；
//   · 摘要复用 callback.mjs 的 digestParams（**不得各写一份**，判据 3/4 全靠它比对）；
//   · nonce 行由本文件写入（一次性编号的发行方在这里）。
// 没有凭证就拒（FEISHU_NOT_CONFIGURED），不静默降级成「假装发了」——mock 分支属禁入清单。

import crypto from 'node:crypto';

import { digestParams, SIGNER_REJECTED } from './callback.mjs';
import { postEgress } from '../../bridge/src/egress-gate.mjs';
import { normalizePreviewReadout, formatPreviewReadoutLine } from '../../bridge/src/preview-readout.mjs';

/** 默认基址（常量导出，便于测试断言默认值未被改） */
export const FEISHU_BASE = 'https://open.feishu.cn';
const TIMEOUT_MS = 10_000;

/** 合法 receive_id_type 闭集（与飞书 im/v1/messages 端点一致） */
const RECEIVE_ID_TYPES = ['user_id', 'open_id', 'union_id', 'chat_id'];

/**
 * 运行时基址：允许 `FEISHU_BASE` 覆盖（**只给测试用**，src 默认值仍是 FEISHU_BASE 常量）。
 * 只接受 http(s):// 开头：别的协议一律拒，免得把凭证往奇怪的地方送。
 * 生产态（`NODE_ENV !== 'test'` 且未设 `FEISHU_ALLOW_HTTP`）只收 https://——
 * 明文 http 会把 app secret 与用户消息裸奔到链路上，测试态才放行 http（本机 mock）。
 */
export function resolveBase() {
  const raw = (process.env.FEISHU_BASE ?? FEISHU_BASE).trim();
  const allowHttp = process.env.NODE_ENV === 'test' || process.env.FEISHU_ALLOW_HTTP === '1';
  const re = allowHttp ? /^https?:\/\//i : /^https:\/\//i;
  if (!re.test(raw)) {
    throw new Error(allowHttp
      ? `FEISHU_BASE 只接受 http(s):// 开头，实得 ${raw}`
      : `FEISHU_BASE 生产态只接受 https://（明文 http 须测试态或显式 FEISHU_ALLOW_HTTP=1），实得 ${raw}`);
  }
  return raw.replace(/\/+$/, '');
}

/** 一次性编号：`nc_` + 24 位 hex（CSPRNG） */
export function newNonce() {
  return `nc_${crypto.randomBytes(12).toString('hex')}`;
}

/**
 * Gate 出域定档：消息 / 群内容 fetch 前先过 Gate。
 * fail-closed：未配置 / 不可达 / 回执非法 / `block` ⇒ 不放行；`local` 为洁净放行档（放行本地原文说明，不取 gate.text），与下方代码分支一致。
 * 入参 `{target, payload, purpose}`；tenant 取部署注入变量，缺省 `t-default`。
 */
async function consultGate({ target, payload, purpose }, env = process.env) {
  return postEgress({
    tenant: String(env.SOFAGENT_TENANT_ID || 't-default').trim(),
    payload: String(payload == null ? '' : payload),
    target: String(target == null ? '' : target),
    purpose: String(purpose == null ? '' : purpose),
  }, env);
}

/** 把卡片内容压成 Gate 可读文本（标题 + 正文；不构造业务答案） */
function cardText(card) {
  const parts = [];
  const title = card?.header?.title?.content;
  if (title) parts.push(String(title));
  for (const el of card?.elements || []) {
    const c = el?.text?.content;
    if (c) parts.push(String(c));
  }
  return parts.join('\n');
}

/**
 * strip/summarize 覆写卡面展示文本：标题取 gate.text 首行，正文元素取余行；
 * 动作按钮 action/value/params 与卡片信封一律不动。返回不改原卡的副本；
 * gate.text 清洗后为空返回 null（fail-closed 收口）。
 */
function rewriteCardText(card, gateText) {
  const lines = String(gateText ?? '')
    .split('\n')
    .map((l) => cleanCardText(l))
    .filter((l) => l !== '');
  if (!lines.length) return null;
  const clone = structuredClone(card);
  if (clone?.header?.title && typeof clone.header.title.content === 'string') {
    clone.header.title.content = lines[0];
  }
  const rest = lines.slice(1).join('\n');
  let firstBody = true;
  clone.elements = (Array.isArray(clone.elements) ? clone.elements : [])
    .map((el) => {
      if (el?.text && typeof el.text.content === 'string') {
        if (firstBody) {
          firstBody = false;
          return { ...el, text: { ...el.text, content: rest } };
        }
        return null; // 余行只落一个正文元素，其余正文元素移除（按钮 actions 不动）
      }
      return el;
    })
    .filter((el) => el !== null);
  return clone;
}

/**
 * 拼卡片载荷。
 * 展示料（title / typeName / submitterName / note）可选：给了才往 display 里塞，缺料时 display 与旧信封一字不差。
 * display 不入 digestParams（摘要只吃 action / params / expected_version）——所以塞料不改验签口径；
 * 也不许往里放秘密：整包信封进按钮 value，点击时随卡回传，等于公开面。
 * @param {{object_ref:string, version:number, actions:Array, nonce:string, action?:string, title?:string, typeName?:string, submitterName?:string, note?:string}} args
 */
export function buildCard({ object_ref: objectRef, version, actions = [], nonce, action = 'sign', title, typeName, submitterName, note, previewReadout = null, gate = null } = {}) {
  if (!objectRef) throw new Error('buildCard 缺 object_ref');
  if (!Number.isInteger(version)) throw new Error('buildCard 缺 version（整数）');
  if (!nonce) throw new Error('buildCard 缺 nonce');
  const display = { object_ref: objectRef, version, actions };
  // 展示料清洗后非空才落键：空串键等于让下游再判一次「有没有料」
  const extra = { title, type_name: typeName, submitter_name: submitterName, note };
  for (const [k, v] of Object.entries(extra)) {
    const clean = cleanCardText(v);
    if (clean) display[k] = clean;
  }
  // 丙线预演读数（0132）：规范化后非空才落 display；坏输入 fail-safe 不落键（卡面省略该行）
  const previewClean = normalizePreviewReadout(previewReadout);
  if (previewClean) display.preview_readout = previewClean;
  return {
    action,
    params: { object_ref: objectRef, expected_version: version },
    expected_version: version,
    // W-GATE 挂起单信封：gate = { hold_id, consume_token }；按钮 value 回带这两枚标识。
    ...(gate ? { gate: true, hold_id: gate.hold_id, consume_token: gate.consume_token } : {}),
    display,
    nonce,
  };
}

/** 「拒绝」按钮退回时的拒因码 SIGNER_REJECTED 住在 callback.mjs（callback 侧按 nonce 行 action=reject 取用），此处只导入 */

// ── 卡面说人话：文本清洗 · lark_md 转义 · 人话码表 · 显示名 ──────────────
// 背景：所有者真机看到的卡面是 `待签：ticket#FIX06B（v3）`——机器编号直接怼给人。
// 三件工具都只动「怎么显示」，不碰信封五键与摘要口径（display 的料不入 digestParams）。

/** 上屏文本长度上限（按码位计） */
export const CARD_TEXT_MAX = 120;

/**
 * 卡面文本清洗：去换行与控制字符 · 两端空白裁掉 · 超 120 码位截断加「…」。
 * 控制字符类与 memory.mjs 的 fieldProblem 同一套（C0 · DEL · C1 · U+2028/2029）：
 * 换行能伪造出第二行「系统提示」，控制字符能伪装空白。
 * 截断按码位（`[…str]`）不按 UTF-16 单元——emoji 是两个单元，按单元切会留下孤立代理。
 * 非 string 一律回空串：卡面上不许出现「undefined」「null」这种字样。
 * **不做 NFKC**：那是单据标题落库时的归一口径（createObject）；卡面是显示层，
 * 归一会把人写的「（新单）」「，」「：」改写成半角——标题是人给别的人看的，不该在最后一跳被换标点。
 * @returns {string}
 */
export function cleanCardText(raw) {
  if (typeof raw !== 'string') return '';
  const chars = [...raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim()];
  return chars.length > CARD_TEXT_MAX ? chars.slice(0, CARD_TEXT_MAX).join('') + '…' : chars.join('');
}

/**
 * lark_md 转义：命中 markdown 语法的字符换成 HTML 实体，飞书渲染后显示原字符。
 * 只给 lark_md 正文用；header.title 是 plain_text、不渲染 markdown，塞实体会把 `&#42;` 原样显示出来。
 * 入参先过 cleanCardText（换行与控制字符一并剔除，长度一并受限）。
 */
const LARK_MD_ENTITIES = { '*': '&#42;', '_': '&#95;', '~': '&sim;', '[': '&#91;', ']': '&#93;', '<': '&#60;', '>': '&#62;' };
export function escapeLarkMd(raw) {
  return cleanCardText(raw).replace(/[*_~[\]<>]/g, (ch) => LARK_MD_ENTITIES[ch]);
}

/**
 * 错误码 → 人话。只收「点了卡之后能到卡面」的码（内核拒绝 / 回调四锁 / 门控）；
 * 码表正本在 `ontology/ERROR-CODES.md`，这里只是它的卡面译本——未收录的码回落码本身（不抛 · 不 undefined）。
 */
export const CODE_PLAIN = Object.freeze({
  STATE_CONFLICT: '这张卡对不上现在这一版（单据已被别人办过或改过），请重新发卡',
  ANCHOR_NOT_FOUND: '找不到对应的单据，可能已被撤回或编号有误',
  INVALID_ARG: '这张卡的内容不完整或不对，没法办理',
  PERMISSION_DENIED: '你没有办理这张卡的权限',
  DOMAIN_MISMATCH: '这张卡不属于你有权处理的范围',
  CARD_MISMATCH: '这张卡与它所在的消息对不上，不能在这里办理',
  SELF_APPROVAL: '自己交的单不能自己签',
  IDENTITY_NOT_MAPPED: '认不出你是谁，请先在系统里登记身份',
  ONTOLOGY_NOT_SET: '系统还没配置好流程规则，暂时办不了',
  // R22/N-1：GATE_UNAVAILABLE 按 retryable 分流——稳定故障不可重试用无重试暗示译本，瞬时故障保留「请稍后重试」
  GATE_UNAVAILABLE: '审批检查服务暂时连不上，请稍后重试',
  GATE_UNAVAILABLE_STABLE: '审批检查服务暂时连不上',
  GATE_DENY: '审批检查没有通过',
  DOWNSTREAM_NOT_FOUND: '找不到下一环的处理人',
  // R23/R22-2：INTERNAL 标不可重试，卡面译本去重试暗示
  INTERNAL: '系统出了点问题',
});

/** 取码的人话；未收录回落码本身。用 hasOwnProperty 判——`constructor` / `__proto__` 这类键名不得被当成已收录 */
export function codePlain(code, retryable) {
  if (typeof code !== 'string' || code === '') return '';
  // R23/R22-1：retryable 契约为布尔——仅显式 true 判瞬时可重试；false 与一切非布尔（null/'false'/0/undefined 等）按不可重试保守处理，不取重试暗示译本
  if (code === 'GATE_UNAVAILABLE' && retryable !== true) return CODE_PLAIN.GATE_UNAVAILABLE_STABLE;
  return Object.prototype.hasOwnProperty.call(CODE_PLAIN, code) ? CODE_PLAIN[code] : code;
}

/**
 * 人与 bot 的显示名。人取 `org_node.name`——退役也显示（名字是历史事实，签过就是他签的）；
 * 查不到回落 org_id，不抛。bot 没有名字列，不发明，原样显示 bot_id。
 * 只管显示：身份能不能办仍在 identity.mjs 判，两件事不混。
 * @param {object|null} db
 * @param {'org'|'bot'} kind
 * @param {string} ref
 * @returns {string}
 */
export function displayNameOf(db, kind, ref) {
  if (typeof ref !== 'string' || ref === '') return '';
  if (kind !== 'org' || typeof db?.prepare !== 'function') return ref;
  const row = db.prepare('SELECT name FROM org_node WHERE org_id = ?').get(ref);
  return typeof row?.name === 'string' && row.name !== '' ? row.name : ref;
}

/**
 * 单据标题（发卡时取料用）：读 `object_state.title`。该列由迁移 0004 建——老库没这列时 sqlite 抛，回空串不抛
 * （卡面回落编号，发卡不受影响）。只取一列、不替人改写；清洗交给 buildCard。
 * @returns {string}
 */
function titleOfObject(db, objectRef) {
  if (typeof objectRef !== 'string' || objectRef === '' || typeof db?.prepare !== 'function') return '';
  let row;
  try {
    row = db.prepare('SELECT title FROM object_state WHERE object_ref = ?').get(objectRef);
  } catch {
    // 老库无 title 列（0004 迁移未跑）：视同没标题
    return '';
  }
  return typeof row?.title === 'string' ? row.title : '';
}

/**
 * 单据类型的人话名：`object_state.object_type` 是 `tech-dev` 这种机器标识，直接上屏人看不懂；
 * 到本体 objects 里按 object_id 找 `name`（如「技术开发对象（新单）」）。找不到回落原标识，不发明名字。
 * 本体两种形态都认：运行时 loadOntology 给的 Map（`objects.get(id).name`），与 export.json 原始数组。
 * 本体未装 / 老库查询抛错一律回空串（缺料不塞键）。
 * @returns {string}
 */
function typeOfObject(db, ontology, objectRef) {
  if (typeof objectRef !== 'string' || objectRef === '' || typeof db?.prepare !== 'function') return '';
  let typeId;
  try {
    typeId = db.prepare('SELECT object_type AS t FROM object_state WHERE object_ref = ?').get(objectRef)?.t;
  } catch {
    return '';
  }
  if (typeof typeId !== 'string' || typeId === '') return '';
  return typeNameOf(ontology, typeId) ?? typeId;
}

/** 本体里该对象类型的人话名；本体未装 / 未登记回 undefined */
function typeNameOf(ontology, typeId) {
  const objs = ontology?.objects;
  const pick = (o) => (typeof o?.name === 'string' && o.name !== '' ? o.name : undefined);
  if (objs instanceof Map) return pick(objs.get(typeId));
  if (Array.isArray(objs)) return pick(objs.find((o) => o?.object_id === typeId));
  return undefined;
}

/**
 * 单据当前状态（发卡时取料用）：读 `object_state.state` 机器码原文。
 * 本体没有 state 显示名（`objects.get(id).states` 是纯字符串数组），卡面不自造码→人话表——上屏就是机器码。
 * 形制同 titleOfObject：老库无该列抛错回 null；无行回 null；db 未装回 null。
 * @returns {string|null}
 */
export function currentStateOf(db, objectRef) {
  if (typeof objectRef !== 'string' || objectRef === '' || typeof db?.prepare !== 'function') return null;
  try {
    const s = db.prepare('SELECT state FROM object_state WHERE object_ref = ?').get(objectRef)?.state;
    return typeof s === 'string' && s !== '' ? s : null;
  } catch {
    return null;
  }
}

/**
 * 签了之后进入哪个状态：`handoff_record.state_after`（产生待签那一跳后的态）→ 本体既有 API
 * `signActionFrom(stateAfter)?.to_state`。本体未装 / stateAfter 空 / 无签字动作一律回 null（卡面省略该子句）。
 * 不读 action_id（handoff_record 无此列）、不查 transitions。
 * @returns {string|null}
 */
export function nextStateOf(ontology, stateAfter) {
  if (typeof stateAfter !== 'string' || stateAfter === '' || typeof ontology?.signActionFrom !== 'function') return null;
  return ontology.signActionFrom(stateAfter)?.to_state ?? null;
}

/**
 * `approval.request_reason`（lib.mjs 写 `${actor.kind}:${actor.ref} 交接：${summary}`）去掉「xxx 交接：」前缀只留正文。
 * 无前缀原样返回（不丢字）；非字符串 / 空串回 ''。
 * @returns {string}
 */
export function splitRequestReason(s) {
  if (typeof s !== 'string') return '';
  const m = /^[\w.-]+:[\w.-]+ 交接：(.+)$/s.exec(s);
  return m ? m[1] : s;
}

/** 卡面小字行（note 组件）：次要信息放这里——编号 · 版本 · 错误码。卡 1.0 支持，卡 2.0 不支持（本仓用 1.0 壳） */
function noteLine(text) {
  return { tag: 'note', elements: [{ tag: 'plain_text', content: text }] };
}

/** 「编号 · 版本」小字行；两样都没有就不出这一行 */
function refNoteLine(objectRef, version, extra = '') {
  const ref = cleanCardText(objectRef);
  const ver = Number.isInteger(version) ? `v${version}` : '';
  const parts = [ref, ver, cleanCardText(extra)].filter(Boolean);
  return parts.length ? noteLine(parts.join(' · ')) : null;
}

/** 信封里的展示料：发卡时塞进 display 的四个键（见 buildCard），旧信封没有这些键即回落 */
function displayContextOf(card) {
  const d = card?.display;
  return {
    title: cleanCardText(d?.title),
    typeName: cleanCardText(d?.type_name),
    submitterName: cleanCardText(d?.submitter_name),
    note: cleanCardText(d?.note),
  };
}

/**
 * 内部信封 → 飞书消息卡（interactive）协议壳。
 * 信封本体不拆：整包塞进每个按钮的 value，点按钮回传时 handleCard 直接吃。
 * 展示层只放人看的字段（object_ref / version），nonce 不上屏。
 *
 * **按钮分发**：一枚按钮一个信封——「同意」塞签字信封（action=sign），「拒绝」塞退回信封
 * （action=reject · 自带独立 nonce）。此前两枚按钮都塞同一包 sign 信封，点「拒绝」回传的也是 sign，
 * 回调侧按 value.action 分流就把「拒绝」签成了 accept。
 * 两枚按钮各发一枚 nonce（nonce 表对 approval_id 无唯一约束），摘要锁与 nonce 行的 action 列各自独立守。
 * 退回信封缺席就不出「拒绝」按钮：出一枚点了必拒的按钮，比没有按钮更坏。
 * 文案口径：审批只有「同意 / 拒绝」两个词（所有者裁定）——「我认 / 不认」不是审批用语；卡面不得再出现。
 * 卡面说人话：标题位是「标题」（单据的 title），没标题回落编号；类型名、编号、版本挪小字行。
 * 内部术语不上屏：此前正文写「nonce 已绑定」，人看不懂，也不需要知道。
 * 卡面五段（RP-26 K-08，所有者 2026-12-31 06:18 指令：非开发者一眼读懂）：【这是什么】【为什么找你】【提交内容】【签了会怎样】，
 * 顺序定死；缺料的段整段省略，不在卡面编造无料源的文字。料走 opts（不入信封 display，信封五键与按钮 value 回传形不动）。
 * state 位写机器码原文（本体无 state 显示名，不自造码→人话表）。
 * @param {{action:string, params:object, expected_version:number, display:{object_ref:string, version:number, actions:Array, title?:string, type_name?:string, submitter_name?:string, note?:string}, nonce:string}} card
 * @param {{rejectCard?:object|null, requestReason?:string|null, signerRole?:string|null, currentState?:string|null, nextState?:string|null, fromKind?:string|null}} [opts] 退回信封 + 卡面五段展示料（sendCard 发号后传入）
 */
export function toFeishuCard(card, { rejectCard = null, requestReason = null, signerRole = null, currentState = null, nextState = null, fromKind = null } = {}) {
  const ref = card?.display?.object_ref ?? card?.params?.object_ref ?? '';
  const ver = card?.expected_version ?? card?.display?.version;
  const actions = Array.isArray(card?.display?.actions) && card.display.actions.length ? card.display.actions : [{ action: 'sign', label: '同意' }];
  const ctx = displayContextOf(card);
  // 丙线预演行（0132）：共享正本成行；无数据空串 → 整行省略，两面向口径一致
  const previewLine = formatPreviewReadoutLine(card?.display?.preview_readout ?? null);
  // 标题位只有一条规则：有标题用标题，没标题回落编号（编号是人查单据唯一一定能对上的东西）。
  // 类型名只在有标题时当前缀出现一次，不改变「标题位 = 标题或编号」——缺标题时类型名挪小字行，不拼「类型 · 编号」。
  // 先拼后截：前缀也占标题位，整条超过上限就整体截（不在标题被截短后再接类型名）。
  const heading = ctx.title ? cleanCardText(ctx.typeName ? `${ctx.typeName} · ${ctx.title}` : ctx.title) : cleanCardText(ref);
  // 五段正文。每段独立成行、经 cleanCardText + escapeLarkMd；段标题全角「【】」（卡 1.0 不支持 markdown 标题）。
  // state 位（current/next）是本体 states[] 内的机器码，只过 cleanCardText 不过 escapeLarkMd——卡面文本须含机器码原文，
  // 且受控词表不含 md 元字符（单个 `_` 不成对不触发斜体）。
  const lines = [];
  if (ctx.title) lines.push(`**${escapeLarkMd(ctx.title)}**`);
  // ① 这是什么：类型名 + 当前状态 + 下一态。本体未装（无 currentState）→ 只写类型名；state_after 空 → 不写「等你处理后进入」
  if (ctx.typeName || currentState) {
    const what = [ctx.typeName, currentState ? `当前状态「${cleanCardText(currentState)}」` : '', nextState ? `等你处理后进入「${cleanCardText(nextState)}」` : ''].filter(Boolean);
    if (what.length) lines.push(`【这是什么】${what.join('，')}。`);
  }
  // ② 为什么找你：request_reason 去前缀后的正文 + 角色（role_grant 无行回落「签字人」）。request_reason 空 → 整段省略
  // 角色码同 state 位：受控闭集（viewer/signer/admin），只过 cleanCardText 保留原文
  const reason = splitRequestReason(requestReason);
  if (reason) {
    const role = cleanCardText(signerRole);
    lines.push(`【为什么找你】${role ? `签字人（${role}）` : '签字人'} · ${escapeLarkMd(reason)}`);
  }
  // ③ 提交内容：bot 交出标「Bot 自述」（summary 是 Bot 自己写的，不是系统判定）；人交出写「<人名>：」
  const submitter = ctx.submitterName || (fromKind === 'bot' ? 'Bot' : '');
  if (submitter || ctx.note) {
    const body = fromKind === 'bot' ? `Bot 自述：${ctx.note}` : `${submitter ? `${escapeLarkMd(submitter)}：` : ''}${escapeLarkMd(ctx.note)}`;
    lines.push(`【提交内容】来自 ${body}`);
  }
  // ④ 签了会怎样：同意 → 下一态（signActionFrom 返 null → 只写拒绝分支）；拒绝 → 退回提交人
  const agree = nextState ? `同意 → ${cleanCardText(nextState)}，写入审计链；` : '';
  lines.push(`【签了会怎样】${agree}拒绝 → 退回 ${escapeLarkMd(submitter || '提交人')}，附原因码。`);
  if (previewLine) lines.push(escapeLarkMd(previewLine));
  // 缺标题时类型名没处放，挪小字行；有标题时它已在标题前缀里
  const small = refNoteLine(ref, ver, [!ctx.title ? ctx.typeName : '', '本卡只能用一次'].filter(Boolean).join(' · '));
  return {
    config: { wide_screen_mode: true },
    header: { template: 'blue', title: { tag: 'plain_text', content: `待你签：${heading}` } },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: lines.join('\n') } },
      {
        tag: 'action',
        actions: actions
          .filter((a) => a?.action !== 'reject' || rejectCard)
          .map((a) => ({
            tag: 'button',
            text: { tag: 'plain_text', content: a.label ?? a.action ?? '按钮' },
            type: a.action === 'reject' ? 'danger' : 'primary',
            value: a.action === 'reject' && rejectCard
              ? rejectCard
              : { ...card, action: a.action, ...(card.gate ? { hold_id: card.hold_id, consume_token: card.consume_token } : {}) },
          })),
      },
      ...(small ? [small] : []),
    ],
  };
}

/**
 * 写 nonce 行（发行方）。同一张卡只能发一次，故 nonce 由调用方生成后传来。
 * @returns {{ok:true, nonce:string, expires_at:string|null}|{ok:false, code:string, message:string}}
 */
export function issueNonceRow(db, { domain_id: domainId, approval_id: approvalId, card, now = Date.now(), ttlMs = null } = {}) {
  if (!domainId || !approvalId || !card?.nonce) {
    return { ok: false, code: 'INVALID_ARG', message: 'issueNonceRow 缺 domain_id / approval_id / card.nonce' };
  }
  const issuedAt = new Date(now).toISOString();
  const expiresAt = Number.isFinite(ttlMs) ? new Date(now + ttlMs).toISOString() : null;
  try {
    db.prepare(
      `INSERT INTO nonce (nonce, domain_id, approval_id, action, params_digest, issued_at, expires_at)
       VALUES (?,?,?,?,?,?,?)`
    ).run(card.nonce, domainId, approvalId, card.action ?? 'sign', digestParams(card), issuedAt, expiresAt);
  } catch (e) {
    // 按 errcode 分流，不一律当撞号（否则 FK 失败会被报成「可重试的 STATE_CONFLICT」，
    // 调用方换卡重试永远失败）。三种以外一律原样抛：那是调用方 bug，不该被吞成第三种码。
    if (e?.errcode === 1555) return { ok: false, code: 'STATE_CONFLICT', message: 'nonce 撞号' };
    if (e?.errcode === 787) {
      // R7-R6-02：内部 domainId / approvalId 不进回执；细节进日志，ANCHOR_NOT_FOUND code 保留
      console.error(`FK 787 域或审批不存在: ${domainId} / ${approvalId}`);
      return { ok: false, code: 'ANCHOR_NOT_FOUND', message: '域或审批不存在' };
    }
    throw e;
  }
  return { ok: true, nonce: card.nonce, expires_at: expiresAt };
}

/** 取 tenant_access_token（真接口；没有凭证直接拒，不 mock） */
/** 发送失败即销号：没到人手里的号不能活着（否则等于给攻击者留下可用的一次性编号） */
function failSend(db, nonce, code, message) {
  db.prepare('DELETE FROM nonce WHERE nonce = ? AND consumed_at IS NULL').run(nonce);
  return { ok: false, code, message };
}

async function tenantToken(appId, appSecret) {
  const res = await fetch(`${resolveBase()}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await res.json();
  if (body?.code !== 0 || !body?.tenant_access_token) {
    // R6：上游 code / msg 不进异常文案；原文 console.error 进日志，code 保留 FEISHU_TOKEN_FAILED
    console.error('取 tenant_access_token 上游返回 code≠0:', body?.code, body?.msg);
    throw Object.assign(new Error('取 tenant_access_token 失败'), { code: 'FEISHU_TOKEN_FAILED' });
  }
  return body.tenant_access_token;
}

/**
 * 单一 im/v1/messages 发送底层实现：`sendCard` 与 `sendFeishuCard` 共用（全仓唯一 im 发送 fetch 点）。
 * 取票失败 / 上游 code≠0 / 网络异常统一收口为受控失败回执，不抛；上游 code/msg 不进回执文案
 * （细节进服务端日志）。`FEISHU_SEND_FAILED` 为内部回执子码，不进顶层错误码表。
 * @returns {Promise<{ok:true, message_id:string}|{ok:false, code:string, message:string}>}
 */
async function sendMessage({ card, receiveId, receiveIdType, appId, appSecret }) {
  try {
    const token = await tenantToken(appId, appSecret);
    const res = await fetch(`${resolveBase()}/open-apis/im/v1/messages?receive_id_type=${receiveIdType}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ receive_id: receiveId, msg_type: 'interactive', content: JSON.stringify(card) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await res.json();
    if (body?.code !== 0 || !body?.data?.message_id) {
      // R6：上游 body.code / body.msg 不回给调用方；原文 console.error 进日志，错误 code 保留 FEISHU_SEND_FAILED
      console.error('发卡上游返回 code≠0:', body?.code, body?.msg);
      return { ok: false, code: 'FEISHU_SEND_FAILED', message: '发卡失败：飞书接口返回错误' };
    }
    return { ok: true, message_id: body.data.message_id };
  } catch (e) {
    // R5-S-3：发卡网络/驱动异常文本不进回执；code 保留（受控取票失败带 FEISHU_TOKEN_FAILED），
    // 文案固定，细节进服务端日志
    console.error(e);
    const sendCode = e.code ?? 'FEISHU_UNREACHABLE';
    const sendMessageText = e.code ? '飞书接口调用失败' : '飞书接口暂不可达';
    return { ok: false, code: sendCode, message: sendMessageText };
  }
}

/**
 * 校验 bot 是否在指定群内（GET /open-apis/im/v1/chats/{chat_id}）。
 * 仅 HTTP 2xx 且响应 JSON 中 code === 0 且 data.chat_mode === 'group' 放行
 * （p2p 私聊 chat_id 与 bot 不在的群一律拒）。
 * 一律不抛 500：参数非法 / 取票失败 / 非 2xx / 非 JSON / code≠0 / 非 group / 网络或超时异常均归 CHAT_NOT_ALLOWED。
 * @returns {Promise<{ok:true}|{ok:false, code:'CHAT_NOT_ALLOWED', message:string}>}
 */
export async function assertBotInChat(chatId, appId, appSecret) {
  if (
    typeof chatId !== 'string' ||
    chatId === '' ||
    chatId.length > 128 ||
    chatId === '.' ||
    chatId === '..' ||
    /\s|[\u0000-\u001f\u007f-\u009f]/.test(chatId)
  ) {
    return { ok: false, code: 'CHAT_NOT_ALLOWED', message: 'chat_id 非法' };
  }
  if (typeof appId !== 'string' || !appId.trim() || typeof appSecret !== 'string' || !appSecret.trim()) {
    return { ok: false, code: 'CHAT_NOT_ALLOWED', message: '缺飞书凭证，无法校验群归属' };
  }
  // Gate 定档（M2）：探群请求携群 id，不携业务正文；被拦 / 不可达同样不放行（fail-closed）。
  const gate = await consultGate({ target: chatId, payload: chatId, purpose: 'probe' });
  if (!gate.ok || gate.band === 'block') {
    return { ok: false, code: 'CHAT_NOT_ALLOWED', message: '探群失败：网络或服务暂不可用' };
  }
  try {
    const token = await tenantToken(appId, appSecret);
    const res = await fetch(`${resolveBase()}/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      // R6：非 catch 分支——上游 HTTP 状态/原文不进回执；细节进服务端日志，code 保留 CHAT_NOT_ALLOWED
      console.error('探群 HTTP 非 2xx:', res.status);
      return { ok: false, code: 'CHAT_NOT_ALLOWED', message: '探群失败：飞书接口返回错误' };
    }
    let body = null;
    try {
      body = await res.json();
    } catch {
      return { ok: false, code: 'CHAT_NOT_ALLOWED', message: '探群响应非 JSON' };
    }
    if (body?.code === 0 && body?.data?.chat_mode === 'group') {
      return { ok: true };
    }
    // R6：上游 body.code / body.msg 不回给调用方；原文 console.error 进日志，错误 code 保留
    console.error('探群上游返回 code≠0:', body?.code, body?.msg);
    return {
      ok: false,
      code: 'CHAT_NOT_ALLOWED',
      message: body?.code === 0 ? '目标会话不是群' : 'bot 不在目标群或群不可访问',
    };
  } catch (e) {
    // R5-S-3：探群网络/驱动异常文本不进回执；固定文案对外，细节进服务端日志（同 INTERNAL 口径）
    console.error(e);
    return { ok: false, code: 'CHAT_NOT_ALLOWED', message: '探群失败：网络或服务暂不可用' };
  }
}

/**
 * 结果态卡（同意 / 拒绝之后替换原卡）。
 * 与原卡同壳（config/header/elements），但**绝不带 action 模块**：留按钮等于让一张已消费的卡继续可点，
 * 点了也只会回 409——比没有按钮更坏。
 * 标题「已同意：<标题>」或「已拒绝：<标题>」（没标题回落编号）；正文写结果与操作人。
 * `by` 是 org_id（机器号，人看不懂），`operatorName` 才是上屏的名字——回调侧用 displayNameOf 现查后传入；
 * 没传 operatorName 时回落 by，再没有就不写「操作人」。
 * 编号与版本挪小字行。
 * @param {{object_ref:string, version:number, outcome:'accept'|'reject', by?:string, title?:string, operatorName?:string}} args
 */
export function toFeishuCardDone({ object_ref: objectRef, version, outcome, by, title, operatorName } = {}) {
  if (!objectRef) throw new Error('toFeishuCardDone 缺 object_ref');
  if (!Number.isInteger(version)) throw new Error('toFeishuCardDone 缺 version（整数）');
  const accepted = outcome !== 'reject';
  const verdict = accepted ? '已同意' : '已拒绝';
  const heading = cleanCardText(title) || objectRef;
  const operator = cleanCardText(operatorName) || cleanCardText(by);
  const small = refNoteLine(objectRef, version);
  return {
    config: { wide_screen_mode: true },
    header: {
      template: accepted ? 'green' : 'red',
      title: { tag: 'plain_text', content: `${verdict}：${heading}` },
    },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: `${verdict}${operator ? ` · 操作人 ${escapeLarkMd(operator)}` : ''}。` } },
      ...(small ? [small] : []),
    ],
  };
}

/**
 * 未通过卡（点了按钮但这次没办成：卡已用过 / 已过期 / 版本不对 / 无权等）。
 * 此前失败路径卡面纹丝不动：人点了「同意」，服务器回了 409，卡上什么都不显示——看起来就像「点了没反应」。
 * 仍然**不带 action 模块**：会走到这里的卡绝大多数已不可再用，留按钮只会让人再点一次再失败一次。
 * 卡面说人话：标题「这张卡办不了：<标题>」，正文先给一句人能懂的原因（错误码的人话译本），
 * 原始 message 照给（内核原话，不替人改写）；错误码挪小字行——排障要用，但不该是人读到的第一句。
 * 未收录的码回落码本身（不抛 · 不替人猜）。
 * @param {{object_ref:string, version:number|null, code:string, message?:string, title?:string, retryable?:boolean}} args
 */
export function toFeishuCardFailed({ object_ref: objectRef, version, code, message, title, retryable } = {}) {
  if (!objectRef) throw new Error('toFeishuCardFailed 缺 object_ref');
  if (!code) throw new Error('toFeishuCardFailed 缺 code');
  const heading = cleanCardText(title) || objectRef;
  const reason = cleanCardText(message);
  // 错误码挪小字行：排障要用，但不该是人读到的第一句
  const small = refNoteLine(objectRef, version, code);
  return {
    config: { wide_screen_mode: true },
    header: { template: 'grey', title: { tag: 'plain_text', content: `这张卡办不了：${heading}` } },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: `原因：${escapeLarkMd(codePlain(code, retryable))}${reason ? `\n${escapeLarkMd(reason)}` : ''}\n本卡不可再用；要继续办理请重新发卡。`,
        },
      },
      ...(small ? [small] : []),
    ],
  };
}

/**
 * 改一张已发出的卡片（PATCH /open-apis/im/v1/messages/{message_id}）。
 * 只对 `interactive` 卡有效、飞书限 14 天内；`content` 必须是 JSON **串**（嵌套对象会被拒）。
 * **一律不抛**：调用方（回调）已经落账成功，改卡面失败只该记进服务端日志，不该把签署拖成 500。
 * 回调侧现为 fire-and-forget（PATCH 在 HTTP 响应之后后台落），结果不进回执。
 * 无凭证按既有码 FEISHU_NOT_CONFIGURED 拒（与 sendCard 同口径：不 mock 改卡）。
 * @returns {Promise<{ok:true, message_id:string}|{ok:false, code:string, message:string}>}
 */
export async function patchCardMessage({ message_id: messageId, card } = {}) {
  const appId = (process.env.FEISHU_APP_ID || '').trim();
  const appSecret = (process.env.FEISHU_APP_SECRET || '').trim();
  if (!appId || !appSecret) {
    return { ok: false, code: 'FEISHU_NOT_CONFIGURED', message: '缺 FEISHU_APP_ID / FEISHU_APP_SECRET（不 mock 改卡）' };
  }
  if (typeof messageId !== 'string' || !messageId) {
    return { ok: false, code: 'INVALID_ARG', message: '缺 message_id' };
  }
  if (!card || typeof card !== 'object') {
    return { ok: false, code: 'INVALID_ARG', message: '缺 card' };
  }
  // Gate 定档（M2）：改卡面前先过闸；block/不可达（local 为洁净放行档） ⇒ 不 PATCH（fail-closed）。
  const gate = await consultGate({ target: messageId, payload: cardText(card), purpose: 'patch' });
  if (!gate.ok || gate.band === 'block') {
    return { ok: false, code: 'FEISHU_PATCH_FAILED', message: '改卡面失败：网络或服务暂不可用' };
  }
  try {
    const token = await tenantToken(appId, appSecret);
    const res = await fetch(`${resolveBase()}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ content: JSON.stringify(card) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    let body = {};
    try {
      body = await res.json();
    } catch {
      // 非 JSON（网关 5xx 之类）走下面的统一失败出口
    }
    if (body?.code !== 0) {
      // R6：上游 body.code / body.msg 不回给调用方；原文 console.error 进日志，错误 code 保留 FEISHU_PATCH_FAILED
      console.error('改卡面上游返回 code≠0:', body?.code, body?.msg);
      return { ok: false, code: 'FEISHU_PATCH_FAILED', message: '改卡面失败：飞书接口返回错误' };
    }
    return { ok: true, message_id: messageId };
  } catch (e) {
    // R5-S-3：改卡面网络/驱动异常文本不进回执；固定文案对外，细节进服务端日志
    console.error(e);
    return { ok: false, code: 'FEISHU_PATCH_FAILED', message: '改卡面失败：网络或服务暂不可用' };
  }
}

/**
 * 发卡片给人（飞书 im/v1/messages，receive_id_type=user_id）。
 * approval 取 queries.mjs `todo(db, orgId).sign[]` 的一行（含 approval_id / object_ref / version / task_id）。
 * receive_id 从 identity 表按 signer_org_id 反查（im_source='feishu'），**不写死接收人**。
 */
/**
 * 从 identity 表挑一个可用的飞书收件人。
 *
 * 同一个 org 可能同时有 user_id 形态（b6fafgac）与 open_id 形态（ou_…）两行，而 im/v1/messages
 * 的 receive_id_type 必须与值的形态一致——拿 ou_ 的值去 user_id 端点会被飞书拒收。
 * 所以取法要确定：非 ou_ 前缀优先，同形态再按 created_at；取到哪行就用哪种 receive_id_type。
 * 无 ORDER BY 的 `LIMIT 1` 取哪行不确定，不能用来发卡。
 *
 * @returns {{receive_id:string, receive_id_type:'user_id'|'open_id'}|null}
 */
export function resolveFeishuReceive(db, orgId, domainId) {
  const hasDomain = typeof domainId === 'string' && domainId.trim() !== '';
  const row = db
    .prepare(
      hasDomain
        ? `SELECT im_userid FROM identity
        WHERE org_id = ? AND domain_id = ? AND im_source = 'feishu' AND retired_at IS NULL
        ORDER BY CASE WHEN substr(im_userid, 1, 3) = 'ou_' THEN 1 ELSE 0 END, created_at
        LIMIT 1`
        : `SELECT im_userid FROM identity
        WHERE org_id = ? AND im_source = 'feishu' AND retired_at IS NULL
        ORDER BY CASE WHEN substr(im_userid, 1, 3) = 'ou_' THEN 1 ELSE 0 END, created_at
        LIMIT 1`
    )
    .get(...(hasDomain ? [orgId, domainId] : [orgId]));
  const id = row?.im_userid;
  if (!id) return null;
  // 判前缀用 substr / startsWith，不用 LIKE 'ou_%'：_ 是单字符通配，ouXuser 会被误判成 open_id
  return { receive_id: id, receive_id_type: id.startsWith('ou_') ? 'open_id' : 'user_id' };
}

/**
 * 通用飞书卡片发送器（D-03 裁定）：挂起卡与其他直发卡片共用同一出口。
 * 发送前必过 `consultGate`（fail-closed）：block / 不可达 / 脱敏文本为空一律 `EGRESS_BLOCKED` 不发；
 * `strip`/`summarize` 时以 `gate.text` 覆写卡面展示文本（标题首行、正文余行，按钮与信封不动）；
 * `local` 放行原文。卡面壳为飞书 interactive 协议（与 `toFeishuCard` 输出同形）。
 * @param {{receive_id:string, receive_id_type?:string, card:object}} args
 * @returns {Promise<{ok:true, message_id:string}|{ok:false, code:string, message:string}>}
 */
export async function sendFeishuCard({ receive_id: receiveId, receive_id_type: receiveIdType = 'user_id', card } = {}) {
  const appId = (process.env.FEISHU_APP_ID || '').trim();
  const appSecret = (process.env.FEISHU_APP_SECRET || '').trim();
  if (!appId || !appSecret) {
    return { ok: false, code: 'FEISHU_NOT_CONFIGURED', message: '缺 FEISHU_APP_ID / FEISHU_APP_SECRET（不 mock 发送）' };
  }
  if (typeof receiveId !== 'string' || receiveId.trim() === '') {
    return { ok: false, code: 'INVALID_ARG', message: 'receive_id 须为非空字符串' };
  }
  if (!RECEIVE_ID_TYPES.includes(receiveIdType)) {
    return { ok: false, code: 'INVALID_ARG', message: `receive_id_type 只收 ${RECEIVE_ID_TYPES.join(' / ')}：${receiveIdType}` };
  }
  if (!card || typeof card !== 'object') {
    return { ok: false, code: 'INVALID_ARG', message: 'card 须为对象' };
  }
  const gate = await consultGate({ target: receiveId, payload: cardText(card), purpose: 'send' });
  if (!gate.ok || gate.band === 'block') {
    return { ok: false, code: 'EGRESS_BLOCKED', message: '发卡失败：出域被闸门拦截或闸门暂不可用' };
  }
  let outgoing = card;
  if (gate.band === 'strip' || gate.band === 'summarize') {
    if (typeof gate.text !== 'string' || gate.text.trim() === '') {
      return { ok: false, code: 'EGRESS_BLOCKED', message: '发卡失败：闸门脱敏文本为空，出域被收口' };
    }
    const rewritten = rewriteCardText(card, gate.text);
    if (!rewritten) {
      return { ok: false, code: 'EGRESS_BLOCKED', message: '发卡失败：闸门脱敏文本为空，出域被收口' };
    }
    outgoing = rewritten;
  }
  const sent = await sendMessage({ card: outgoing, receiveId, receiveIdType, appId, appSecret });
  if (!sent.ok) return { ok: false, code: sent.code, message: sent.message };
  return { ok: true, message_id: sent.message_id };
}

export async function sendCard({
  db,
  ontology = null,
  approval,
  receive_id: receiveId,
  // 收件人的 id 形态必须跟着那一行走：identity 表同一个 org 可能同时存 user_id（b6fafgac）与
  // open_id（ou_…）两种形态，拿 ou_ 的值去 user_id 端点会被飞书拒收。默认 user_id 保持老调用方不变。
  receive_id_type: receiveIdType = 'user_id',
  previewReadout = null,
  now = Date.now(),
  ttlMs = null,
} = {}) {
  const appId = (process.env.FEISHU_APP_ID || '').trim();
  const appSecret = (process.env.FEISHU_APP_SECRET || '').trim();
  if (!appId || !appSecret) {
    return { ok: false, code: 'FEISHU_NOT_CONFIGURED', message: '缺 FEISHU_APP_ID / FEISHU_APP_SECRET（不 mock 发送）' };
  }
  if (!approval?.approval_id) return { ok: false, code: 'INVALID_ARG', message: '缺 approval' };
  if (!receiveId) return { ok: false, code: 'INVALID_ARG', message: '缺 receive_id' };
  if (!['user_id', 'open_id', 'union_id', 'chat_id'].includes(receiveIdType)) {
    return { ok: false, code: 'INVALID_ARG', message: `receive_id_type 只收 user_id / open_id / union_id / chat_id：${receiveIdType}` };
  }

  // approval 表只有 target_id（target_kind='task' 时即 task_id），没有 object_ref 列；
  // object_ref 住在 handoff_record 上，按 task_id 反查。调用方不该为此手拼 `target_id AS object_ref`
  // （那是把 task_id 当 object_ref 用），approval_id 是主键，自己查得到就自己查。
  // 同一条查询顺带取展示料（交接说明 · 交件人）。此前只在缺 object_ref / task_id 时才查；
  // 现在展示料也从这一跳来，所以有 db 就查（调用方自带 object_ref 时料仍取得到，不靠它手拼）。
  // 单据 title 那一列由 0004 迁移建，取料在下面的 titleOfObject 里单独查（老库没这列时回落，不抛）。
  let objectRef = approval.object_ref ?? null;
  let taskId = approval.task_id ?? null;
  let hop = null;
  // 卡面五段的料（K-08）：request_reason / signer_org_id 在 approval 行，state_after 在产生待签那一跳；只读不改
  let requestReason = null;
  let signerOrgId = null;
  let stateAfter = null;
  if (typeof db?.prepare === 'function') {
    const row = db
      .prepare(
        `SELECT h.object_ref AS object_ref, h.task_id AS task_id,
                h.summary AS summary, h.from_kind AS from_kind, h.from_ref AS from_ref,
                a.request_reason AS request_reason, a.signer_org_id AS signer_org_id, h.state_after AS state_after
           FROM approval a JOIN handoff_record h ON h.task_id = a.target_id
          WHERE a.approval_id = ?
          ORDER BY h.seq DESC LIMIT 1`
      )
      .get(approval.approval_id);
    objectRef = objectRef ?? row?.object_ref ?? null;
    taskId = taskId ?? row?.task_id ?? null;
    hop = row ?? null;
    requestReason = row?.request_reason ?? null;
    signerOrgId = row?.signer_org_id ?? null;
    stateAfter = row?.state_after ?? null;
  }
  if (!objectRef) {
    // R7-R6-02：内部 approval_id 不进回执；细节进日志，ANCHOR_NOT_FOUND code 保留
    console.error(`待签单查不到交接记录: ${approval.approval_id}`);
    return { ok: false, code: 'ANCHOR_NOT_FOUND', message: '待签单查不到对应交接记录' };
  }

  const version = Number.isInteger(approval.version) ? approval.version : approval.version_before;
  // 展示料：标题取单据（object_state.title；0004 迁移建列后才有，老库回空串）；类型名取本体 objects[].name；
  // 交件人与说明取产生这张待签的那一跳（handoff_record）。都没料时 buildCard 不塞键，卡面回落编号。
  // 交件人分两支：人交出（from_kind='org'）上屏 org_node.name——「来自 甲」才是人话，
  // 「来自 u1」是机器号；bot 没有 name 列，不发明，原样写 bot_id。只改「上屏怎么写」，
  // 不动点击回传那条（display 的 displayNameOf 读法）与身份判定（identity.mjs）。
  const shown = {
    title: titleOfObject(db, objectRef),
    typeName: typeOfObject(db, ontology, objectRef),
    submitterName: cleanCardText(hop?.from_kind === 'org' ? displayNameOf(db, 'org', hop.from_ref) : hop?.from_ref),
    note: hop?.summary,
  };
  // 卡面五段的料（K-08）：只走 toFeishuCard 的 opts，不塞 display——信封五键与按钮 value 回传形不动。
  // 角色读 role_grant（签字人可能兼多角色，取 signer 优先，再 admin，再 viewer）；无行回 null，卡面写「签字人」不写角色。
  // 当前状态读 object_state.state 机器码原文；下一态由 state_after 经本体 signActionFrom 推出。本体未装 → 两者为 null。
  let signerRole = null;
  if (signerOrgId && typeof db?.prepare === 'function') {
    try {
      const role = db.prepare('SELECT role FROM role_grant WHERE org_id = ? AND revoked_at IS NULL').all(signerOrgId).map((r) => r.role);
      signerRole = ['signer', 'admin', 'viewer'].find((r) => role.includes(r)) ?? null;
    } catch {
      signerRole = null;
    }
  }
  const face = {
    requestReason,
    signerRole,
    currentState: currentStateOf(db, objectRef),
    nextState: nextStateOf(ontology, stateAfter),
    fromKind: hop?.from_kind ?? null,
  };
  // Gate 定档（M2）：发卡前先过闸；block/不可达（local 为洁净放行档） ⇒ 不发号、不 PATCH、不上行（fail-closed）。
  // 放行且 Gate 带回脱敏 / 摘要文本时，以 Gate 文本覆盖卡面说明（原始业务正文不上行）。
  const gate = await consultGate({ target: receiveId, payload: `${shown.title || ''}\n${shown.note || ''}`, purpose: 'send' });
  if (!gate.ok || gate.band === 'block') {
    return { ok: false, code: 'EGRESS_BLOCKED', message: '发卡失败：出域被闸门拦截或闸门暂不可用' };
  }
  // 脱敏 / 摘要文本为空 ⇒ 不放行原始业务正文，按 block 收口（fail-closed，不回退原卡面正文）
  if ((gate.band === 'strip' || gate.band === 'summarize') && (typeof gate.text !== 'string' || gate.text.trim() === '')) {
    return { ok: false, code: 'EGRESS_BLOCKED', message: '发卡失败：闸门脱敏文本为空，出域被收口' };
  }
  // Gate 对 strip/summarize 返回完整脱敏载荷（首行标题+余行说明），仅覆盖说明段避免标题重复；local 保留原说明
  if ((gate.band === 'strip' || gate.band === 'summarize') && typeof gate.text === 'string') {
    const rest = gate.text.split('\n').slice(1).join('\n');
    shown.note = rest.trim() !== '' ? rest : gate.text;
  }
  const card = buildCard({
    object_ref: objectRef,
    version,
    actions: [{ action: 'sign', label: '同意' }, { action: 'reject', label: '拒绝' }],
    nonce: newNonce(),
    ...shown,
    previewReadout,
  });
  // 退回信封：独立 nonce · action=reject。拒因不在卡上带（params 仍只两键），由 callback 侧按 nonce 行
  // action=reject 取固定码 SIGNER_REJECTED——该码须在本体 reject_reasons 闭集内，否则不出「拒绝」按钮
  // （出了也是点了必拒：reason_code 过不了本体闭集闸）。要给业务拒因走 POST /v1/reject。
  // 「拒绝」那枚不带展示料：它只活在按钮 value 里、不上屏，带料等于白占卡片体积。
  const rejectDeclared = Array.isArray(ontology?.reject_reasons) && ontology.reject_reasons.some((r) => r?.code === SIGNER_REJECTED);
  const rejectCard = rejectDeclared
    ? buildCard({ object_ref: objectRef, version, action: 'reject', nonce: newNonce() })
    : null;

  // 发群前必须先过探群闸（先于发号）：只许发到 bot 自己在的 group 群；探群失败绝不写 nonce、绝不发消息。
  if (receiveIdType === 'chat_id') {
    const probe = await assertBotInChat(receiveId, appId, appSecret);
    if (!probe.ok) return probe;
  }

  // 先发行再发送：卡片里已有编号，发送失败也不会出现「卡到了但账上没号」
  const issued = issueNonceRow(db, {
    domain_id: approval.domain_id,
    approval_id: approval.approval_id,
    card,
    now,
    ttlMs,
  });
  if (!issued.ok) return issued;
  // 退回信封同批发号；任一失败即把已发的那枚销掉（不留「卡上有一枚按钮、账上没号」的半成品）
  let rejectIssued = null;
  if (rejectCard) {
    rejectIssued = issueNonceRow(db, { domain_id: approval.domain_id, approval_id: approval.approval_id, card: rejectCard, now, ttlMs });
    if (!rejectIssued.ok) {
      failSend(db, card.nonce, rejectIssued.code, rejectIssued.message);
      return rejectIssued;
    }
  }

  const feishuCard = toFeishuCard(card, { rejectCard, ...face });
  const sent = await sendMessage({ card: feishuCard, receiveId, receiveIdType, appId, appSecret });
  if (!sent.ok) {
    if (rejectCard) failSend(db, rejectCard.nonce, sent.code, sent.message);
    return failSend(db, card.nonce, sent.code, sent.message);
  }
  const messageId = sent.message_id;
  // 消息号回填（R1-09 · 迁移 0005）：发卡成功拿到 message_id 后写到本次发出的两枚 nonce 行
  // （同意与拒绝同属这一条消息，回填同一个 message_id）。handleCard 拿点击事件的 open_message_id 与它比对：
  // 对不上 403 零 PATCH，未回填（NULL）也零 PATCH（宁停原样）。回填失败不翻盘已发出的卡（卡已到人手里，回执照给）；
  // try 兜住老库未跑 0005（无 message_id 列）——那些行保持 NULL，随后一律零 PATCH（fail-closed）。
  try {
    const bindMessage = db.prepare('UPDATE nonce SET message_id = ? WHERE nonce = ?');
    bindMessage.run(messageId, card.nonce);
    if (rejectCard) bindMessage.run(messageId, rejectCard.nonce);
  } catch {
    // 老库缺 message_id 列 / db 不可写：卡已发出，不回滚、不改回执
  }
  return {
    ok: true,
    message_id: messageId,
    nonce: card.nonce,
    expires_at: issued.expires_at,
    ...(rejectCard ? { reject_nonce: rejectCard.nonce } : {}),
  };
}

// apps/bridge/src/ontology-map.mjs · 正本 ↔ 运行时映射（编译层住主仓，仓内不再手改 export.json）
// 背景：fdeing 导出产物只导出正本（中文态 · 无 actions[]），
// 而运行时 `ontology.mjs` 读的是英文态 + actions[]/transitions[]。两套状态机的落差在这一层补，
// 不改兄弟仓、也不手改 `ontology/export.json`（编译产物另议）。
//
// 两个方向：
//   toRuntime(fdExport)  正本产物 → 运行时读契约（buildOntology 能直接吃）
//   fromRuntime(runtime) 运行时 → 正本形状（优先用随包快照，纯逆映射对「流转中/已退回」有损，见下）
//
// 边的粒度（本轮回炉修正）：正本的「流转中」不分「待签在手 / 退回在手」，边只能在**运行时粒度**声明——
// 所以下面不再从正本粗态推边，而是直接写 RUNTIME_EDGES（每条都要能在 ontology/export.json 找到对应）。
//
// 有损说明（必须知道）：正本「已退回」与「流转中」都落到运行时 `assigned`——纯结构性逆映射
// 只能把 `assigned` 还原成一个正本态，另一条会丢。故 toRuntime 随包带 `canonical_snapshot`，
// fromRuntime 优先用它；不带快照时走逆映射并接受上述损失（测试里单列一条见证）。

// 循环引用说明：ontology.mjs 引本件（toRuntime），本件引它的 OntologyError。
// 只在函数体内用（调用时两模块都已求值），不在模块顶层用，故无 TDZ 问题。
import { OntologyError } from './ontology.mjs';

/** 本层的畸形输入闸：不抛裸 TypeError，一律 OntologyError('ONTOLOGY_INVALID')（与 buildOntology 同闭集） */
function need(cond, msg) {
  if (!cond) throw new OntologyError('ONTOLOGY_INVALID', `正本导出不合格：${msg}`);
}

/** 正本对象 → 运行时 object_id（按候选表：对象 = tech-dev；legacy 是历史件同一套态的别名） */
export const OBJECT_MAP = {
  对象: ['tech-dev', 'legacy'],
};

/** 正本状态 → 运行时状态（一对多：流转中 同时覆盖 assigned 与 pending_sign） */
export const STATE_MAP = {
  待处理: ['misrouted'],
  草稿: ['draft'],
  流转中: ['assigned', 'pending_sign'],
  已签收: ['closed'],
  已退回: ['assigned'],
};

/** 运行时状态 → 正本状态（逆表；assigned 有两个来源，取先声明者做「代表」） */
export const STATE_SOURCE = {
  misrouted: ['待处理'],
  draft: ['草稿'],
  assigned: ['流转中', '已退回'],
  pending_sign: ['流转中'],
  closed: ['已签收'],
};

/** 正本动作 → 运行时 action_id（四个动词一一对应） */
export const ACTION_MAP = {
  交接: 'submit',
  改道: 'reroute',
  签收: 'approve',
  退回: 'reject',
};

/**
 * 运行时边（**不**从正本粗态推）：正本「流转中」是粗粒度，运行时拆成 assigned / pending_sign，
 * 因此边必须在运行时粒度声明。`draft` 是本轮正本新增的「建即草稿」态，建单人可直接提交。
 * `canonical` 只用于生成 `when` 文案与逆查，不参与判定。
 */
export const RUNTIME_EDGES = [
  { action_id: 'reroute', from: ['misrouted', 'draft'], to: 'assigned', sign: false, canonical: '改道' },
  { action_id: 'submit', from: ['assigned', 'draft'], to: 'pending_sign', sign: false, canonical: '交接' },
  { action_id: 'reject', from: ['pending_sign'], to: 'assigned', sign: false, canonical: '退回' },
  { action_id: 'approve', from: ['pending_sign'], to: 'closed', sign: true, canonical: '签收' },
];

/**
 * 运行时附加列（**正本不携带**）：fdeing 导出产物没有 to / when / name /
 * criteria / reject_reasons 这些语义——它是正本骨架导出器。这些列是运行时需要、正本尚未声明的，
 * 先住在映射层；正本日后声明了再迁回导出器。值一律**照抄**现 `ontology/export.json`，
 * 尤其 when 必须逐字相同：`rule_digest = sha256(when)` 会进 handoff_record 与 seal 链，改一个字符老链就验不过。
 */
export const RUNTIME_ACTION_EXTRA = {
  reroute: { to: { bots: ['b.triage'], orgs: [] }, when: '工单 category_mismatch=True 时改派到三线' },
  submit: { to: { bots: [], orgs: ['u1', 'u2'] }, when: '处理完成且发票齐全时提交签字' },
  reject: { to: { bots: [], orgs: [] }, when: '判据不成立或缺件时退回上一环' },
  approve: { to: { bots: [], orgs: [] }, when: '签字人确认结论' },
};

/** 运行时对象名（照抄现 export.json；正本只有业务名，没有这两个运行时类型名） */
export const OBJECT_NAME = {
  'tech-dev': '技术开发对象（新单）',
  legacy: '存量对象（迁移前无类型）',
};

/** 判据三条（运行时用；照抄现 export.json） */
export const RUNTIME_CRITERIA = [
  { id: 'cas_version', when: 'expected_version 必须等于 object_state.version', else_code: 'STATE_CONFLICT' },
  { id: 'signer_grant', when: 'approval.signer_org_id 等于调用者，且该域 role_grant 有 signer 或 admin', else_code: 'PERMISSION_DENIED' },
  { id: 'reject_to_prev', when: 'verdict=reject 时 to 只能是 prev，由服务端解析上一环', else_code: 'INVALID_ARG' },
];

/** 退回原因四类（运行时用；照抄现 export.json）+ 签字人在卡上点「拒绝」的固定拒因 */
export const RUNTIME_REJECT_REASONS = [
  { code: 'MISSING_DOC', label: '材料不全' },
  { code: 'AMOUNT_MISMATCH', label: '金额对不上' },
  { code: 'WRONG_OWNER', label: '该找别人' },
  { code: 'NOT_MY_SCOPE', label: '不属我职责' },
  // 签字人在飞书卡上点「拒绝」的固定拒因：卡上不收集拒因，一按钮退回必须落一个本体声明的码
  { code: 'SIGNER_REJECTED', label: '签字人拒绝' },
];

/** 正本态的标准顺序（逆映射与往返比对都按它排，避免数组顺序抖动） */
export const CANONICAL_STATE_ORDER = ['待处理', '草稿', '流转中', '已签收', '已退回'];

const RUNTIME_STATE_ORDER = ['misrouted', 'draft', 'assigned', 'pending_sign', 'closed'];

/** 运行时状态的确定性排序（同一份输入永远出同一份产物，避免 diff 抖动） */
const orderStates = (set) => RUNTIME_STATE_ORDER.filter((s) => set.has(s));

/**
 * 正本产物 → 运行时读契约。
 * @param {object} fdExport fdeing 导出产物
 * @returns {object} 可被 `buildOntology` 直接消费的对象
 */
export function toRuntime(fdExport) {
  const canonicalObjects = Array.isArray(fdExport?.objects) ? fdExport.objects : [];

  // 运行时对象：只要正本对象在 OBJECT_MAP 里，就按它的正本态并集生成运行时态集合
  const objects = [];
  const seen = new Set();
  for (const [i, o] of canonicalObjects.entries()) {
    // 畸形闸（净收紧）：null / 非对象 / 原型属性（toString / constructor）一律 OntologyError，不抛裸 TypeError
    need(o !== null && typeof o === 'object', `$.objects[${i}] 须是对象`);
    const runtimeIds = Object.hasOwn(OBJECT_MAP, o.id) ? OBJECT_MAP[o.id] : undefined;
    if (!runtimeIds) continue;
    const states = new Set();
    for (const st of o.states ?? []) {
      for (const rt of Object.hasOwn(STATE_MAP, st) ? STATE_MAP[st] ?? [] : []) states.add(rt);
    }
    for (const id of runtimeIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      objects.push({ object_id: id, name: OBJECT_NAME[id] ?? o.name ?? o.id, states: orderStates(states) });
    }
  }
  // 空正本不塞假对象（此前硬塞一张 tech-dev 4 态表，让「正本一个对象都没有」在本层被掩盖成合法）：
  // 返回空表，交给 buildOntology 的「$.objects 须是非空数组」去报，不在这一层吞错。

  const actions = [];
  const transitions = [];
  // 主对象：对象表为空时没有主对象可挂，边循环整体跳过（与 objects: [] 一并交给 buildOntology 报）
  const primary = objects[0]?.object_id;
  for (const edge of RUNTIME_EDGES) {
    if (!primary) break;
    const fromStates = edge.from.slice();
    if (fromStates.length === 0) continue;
    // 动作只挂在主对象上（buildOntology 要求 action_id 唯一；legacy 是同一套态的别名，
    // 它只借 transitions 表达可达性，不重复声明动作）
    // 四条边都被 RUNTIME_ACTION_EXTRA 覆盖（无 whenOf 兜底：缺一条应当明着崩，而不是悄悄用合成文案）
    const extra = RUNTIME_ACTION_EXTRA[edge.action_id];
    if (!extra) throw new Error(`RUNTIME_ACTION_EXTRA 缺 ${edge.action_id}（附加列必须覆盖全部运行时边）`);
    actions.push({
      action_id: edge.action_id,
      object_id: primary,
      from_states: fromStates,
      to_state: edge.to,
      sign: edge.sign,
      // to / when 必须与现 export.json 逐字相同：when 进 rule_digest，to 决定 DOWNSTREAM_NOT_FOUND
      when: extra.when,
      to: { bots: [...extra.to.bots], orgs: [...extra.to.orgs] },
    });
    for (const o of objects) {
      for (const f of fromStates) transitions.push({ object_id: o.object_id, action_id: edge.action_id, from: f, to: edge.to });
    }
  }

  return {
    schema_version: fdExport?.schema_version ?? 1,
    generated_from: `正本导出（${fdExport?.meta?.root ?? 'ontology'}）+ ontology-map`,
    objects,
    actions,
    transitions,
    // 正本真带了就用正本的（非空数组才算带了），否则用附加列
    criteria: Array.isArray(fdExport?.criteria) && fdExport.criteria.length > 0 ? fdExport.criteria : RUNTIME_CRITERIA,
    reject_reasons:
      Array.isArray(fdExport?.reject_reasons) && fdExport.reject_reasons.length > 0
        ? fdExport.reject_reasons
        : RUNTIME_REJECT_REASONS,
    // 随包快照：让 fromRuntime 能无损还原（纯逆映射对 流转中/已退回 有损，见文件头）
    canonical_snapshot: fdExport ?? null,
  };
}

/**
 * 运行时产物 → 正本形状。
 * 有 `canonical_snapshot` 就用它（无损）；否则按逆表重建（assigned 只能还原成「流转中」）。
 */
export function fromRuntime(runtimeExport) {
  if (runtimeExport?.canonical_snapshot) return runtimeExport.canonical_snapshot;

  const runtimeObjects = runtimeExport?.objects ?? [];
  const objectsById = new Map();
  for (const [i, o] of runtimeObjects.entries()) {
    // 畸形闸（净收紧）：null / 非对象一律 OntologyError（此前 [null] 会在取 o.object_id 时抛裸 TypeError）
    need(o !== null && typeof o === 'object', `$.objects[${i}] 须是对象`);
    objectsById.set(o.object_id, o);
  }
  const reverseObjects = Object.entries(OBJECT_MAP);
  const outObjects = [];
  for (const [canonicalId, runtimeIds] of reverseObjects) {
    const states = [];
    for (const id of runtimeIds) {
      for (const rt of objectsById.get(id)?.states ?? []) {
        for (const source of STATE_SOURCE[rt] ?? registryFallback(rt)) {
          if (source && !states.includes(source)) states.push(source);
        }
      }
    }
    if (states.length === 0) continue;
    // 按正本标准序排：逆映射拿到的来源顺序取决于运行时态顺序，不排会与正本数组顺序不一致
    states.sort((a, b) => CANONICAL_STATE_ORDER.indexOf(a) - CANONICAL_STATE_ORDER.indexOf(b));
    outObjects.push({ id: canonicalId, name: canonicalId, states, actions: [canonicalActionFor(runtimeExport, runtimeIds)].filter(Boolean) });
  }
  return { objects: outObjects, criteria: runtimeExport?.criteria ?? {}, reject_reasons: runtimeExport?.reject_reasons ?? [] };
}

/** 未登记来源的运行时态：直接以自身为名保留，别静默丢掉（丢掉会让往返测试假通过） */
function registryFallback(rt) {
  return [rt];
}

/** 逆查某个运行时对象用到哪些正本动作（用于 fromRuntime 的 actions 列） */
function canonicalActionFor(runtimeExport, runtimeIds) {
  const actions = new Set();
  for (const a of runtimeExport?.actions ?? []) {
    if (!runtimeIds.includes(a.object_id)) continue;
    const canonical = Object.entries(ACTION_MAP).find(([, rt]) => rt === a.action_id)?.[0];
    if (canonical) actions.add(canonical);
  }
  return [...actions].length ? [...actions] : undefined;
}

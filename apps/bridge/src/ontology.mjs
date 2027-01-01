// apps/bridge/src/ontology.mjs · 读 fdeing 的 export.json（对象 · 动作 · 转移）
// 契约：export.json 是机读正本（导出契约见 templates/data-model.md §3）；md 不进本模块，解析失败一律报错，不静默降级。
// 理由：没有 ontology，get_object 就答不出 available_actions；返回空候选比报错更坏——
//       模型会把「空」读成「无路可走」，而真相是「本体没装上」。

import fs from 'node:fs';
import { createHash } from 'node:crypto';

import { toRuntime, RUNTIME_REJECT_REASONS } from './ontology-map.mjs';

export class OntologyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OntologyError';
    this.code = code;
  }
}

/** 与服务端 rule_digest 同口径：动作 `when` 全文的 sha256 */
export function sha256(text) {
  return 'sha256:' + createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function need(cond, path, msg) {
  if (!cond) throw new OntologyError('ONTOLOGY_INVALID', `export.json 不合格：${path} ${msg}`);
}

/**
 * 去向名单：缺省为空数组；出现则必须是「字符串数组」。
 * 不做 String() 洗白——`orgs: "u1"` 洗成 ["u1"] 等于把一个去向悄悄写进本体，
 * 而 to 决定 handoff 的 DOWNSTREAM_NOT_FOUND，洗白就是改判据。
 */
function asRefList(v, path) {
  if (v === undefined || v === null) return [];
  need(Array.isArray(v), path, '须是字符串数组（不收单值，不做 String 洗白）');
  for (const [i, x] of v.entries()) need(typeof x === 'string' && x.length > 0, `${path}[${i}]`, '须是非空字符串');
  return [...v];
}

/**
 * 归一化 export.json。
 * 接受两种动作容器：数组（导出默认）或 {id: action} 映射（手写夹具更省字）。
 * 去向接受 `{ bots: [...], orgs: [...] }` 或 `[{ kind, ref }]` 两种写法。
 */
export function buildOntology(raw, source = '<inline>') {
  need(raw && typeof raw === 'object', '$', '须是对象');
  need(Array.isArray(raw.objects) && raw.objects.length > 0, '$.objects', '须是非空数组');
  need(raw.actions !== undefined && raw.actions !== null, '$.actions', '缺失');
  need(Array.isArray(raw.transitions), '$.transitions', '须是数组');
  if (raw.relations !== undefined) need(Array.isArray(raw.relations), '$.relations', '须是数组');

  const objects = new Map();
  for (const [i, o] of raw.objects.entries()) {
    const id = o?.object_id ?? o?.id;
    need(typeof id === 'string' && id.length > 0, `$.objects[${i}].object_id`, '缺失');
    need(Array.isArray(o.states) && o.states.length > 0, `$.objects[${i}].states`, '须是非空数组');
    need(!objects.has(id), `$.objects[${i}].object_id`, `重复：${id}`);
    objects.set(id, { object_id: id, name: o.name ?? id, states: o.states.map(String) });
  }

  const relations = raw.relations !== undefined ? new Map() : null;
  if (relations) {
    const seenNames = new Set();
    for (const [i, r] of raw.relations.entries()) {
      const p = `$.relations[${i}]`;
      need(r !== null && typeof r === 'object' && !Array.isArray(r), p, '须是对象');
      need(typeof r.name === 'string' && r.name.length >= 1 && r.name.length <= 64, `${p}.name`, '须是 1..64 字符串');
      need(typeof r.from === 'string' && objects.has(r.from), `${p}.from`, `未知对象：${r.from}`);
      need(typeof r.to === 'string' && objects.has(r.to), `${p}.to`, `未知对象：${r.to}`);
      need(typeof r.meaning === 'string' && r.meaning.length >= 1 && r.meaning.length <= 200, `${p}.meaning`, '须是 1..200 字符串');
      need(typeof r.bidirectional === 'boolean', `${p}.bidirectional`, '须是布尔');
      need(typeof r.maintainer === 'string' && r.maintainer.length >= 1 && r.maintainer.length <= 64, `${p}.maintainer`, '须是 1..64 字符串');
      need(!seenNames.has(r.name), `${p}.name`, `重复：${r.name}`);
      need(!(r.from === r.to && r.bidirectional === true), p, '自环不得双向');
      seenNames.add(r.name);
      relations.set(r.name, { name: r.name, from: r.from, to: r.to, meaning: r.meaning, bidirectional: r.bidirectional, maintainer: r.maintainer });
    }
  }

  // 未指定 object_id 的动作：其状态须对**全部**对象都合法——取全部对象 states 的交集（净收紧）。
  // 此前 object_id=null 一律跳过状态归属校验，from_states:['ghost'] 也能过。
  const allStates = [...objects.values()].map((o) => o.states);
  const commonStates = allStates.length === 0 ? [] : allStates.reduce((acc, sts) => acc.filter((s) => sts.includes(s)), [...allStates[0]]);

  const rawActions = Array.isArray(raw.actions)
    ? raw.actions.map((a, i) => [a?.action_id ?? a?.id, a, `$.actions[${i}]`])
    : Object.entries(raw.actions).map(([k, a]) => [k, a, `$.actions.${k}`]);

  const actions = new Map();
  for (const [id, a, path] of rawActions) {
    need(a !== null && typeof a === 'object', path, '须是对象');
    need(typeof id === 'string' && id.length > 0, `${path}.action_id`, '缺失');
    need(!actions.has(id), `${path}.action_id`, `重复：${id}`);
    const objectId = a.object_id ?? a.object ?? null;
    need(objectId === null || objects.has(objectId), `${path}.object_id`, `未在 objects 中登记：${objectId}`);
    need(Array.isArray(a.from_states) && a.from_states.length > 0, `${path}.from_states`, '须是非空数组');
    need(typeof a.to_state === 'string' && a.to_state.length > 0, `${path}.to_state`, '缺失');
    need(typeof a.when === 'string' && a.when.length > 0, `${path}.when`, '缺失（rule_digest 取它，不可空）');

    // 状态归属（净收紧）：from_states 每项与 to_state 必须是挂靠对象（或全部对象交集）的成员，
    // 否则导出可声明一条「从不存在 / 不属于该对象的状态」出发的边，handoff 的 from_states 判据就形同虚设。
    const ownerStates = objectId === null ? commonStates : objects.get(objectId).states;
    const ownerLabel = objectId === null ? '全部对象交集' : `对象 ${objectId}`;
    need(ownerStates.length > 0, `${path}.object_id`, '缺省（null）时全部对象 states 交集为空，无状态可归属');
    for (const [i, s] of a.from_states.entries()) {
      need(ownerStates.includes(s), `${path}.from_states[${i}]`, `不在 ${ownerLabel} 的 states 内：${s}`);
    }
    need(ownerStates.includes(a.to_state), `${path}.to_state`, `不在 ${ownerLabel} 的 states 内：${a.to_state}`);

    // sign 只认真布尔：`=== true` 对 "true"/1/{} 静默归 false，签字收口动作就被洗成普通交接动作，
    // handoff() 的「签字动作走 sign」闸随之失效（持有人可直推收口态，待签悬空）。缺省等价 false（契约允许不写）。
    if (a.sign !== undefined) need(typeof a.sign === 'boolean', `${path}.sign`, `须是布尔，实得 ${typeof a.sign}：${JSON.stringify(a.sign)}`);
    const to = a.to ?? {};
    // to 两种写法：`{ bots, orgs }` 对象 或 `[{ kind, ref }]` 数组；别的形态一律拒，不猜
    need(!Array.isArray(to) || to.every((x) => x && typeof x === 'object' && (x.kind === 'bot' || x.kind === 'org') && typeof x.ref === 'string' && x.ref.length > 0),
      `${path}.to`, '数组写法每项须是 { kind: bot|org, ref: 非空字符串 }');
    need(typeof to === 'object' && to !== null, `${path}.to`, '须是对象或数组');
    const toBots = Array.isArray(to) ? to.filter((x) => x.kind === 'bot').map((x) => x.ref) : asRefList(to.bots, `${path}.to.bots`);
    const toOrgs = Array.isArray(to) ? to.filter((x) => x.kind === 'org').map((x) => x.ref) : asRefList(to.orgs, `${path}.to.orgs`);

    actions.set(id, {
      action_id: id,
      object_id: objectId,
      from_states: a.from_states.map(String),
      to_state: a.to_state,
      sign: a.sign === true,
      when: a.when,
      to_bots: toBots,
      to_orgs: toOrgs,
      rule_digest: sha256(a.when),
    });
  }

  need(actions.size > 0, '$.actions', '为空——没有动作就没有可交接的路');

  // 收口动作不得靠「漏写」洗成交接：推进到终态（没有任何动作从它出发）的动作必须 sign=true。
  // 单靠上一行的布尔闸挡不住「整条删掉 sign」——而漏写比写错更常见，终态结构判据与字段写法无关。
  {
    const origins = new Set([...actions.values()].flatMap((a) => a.from_states));
    for (const a of actions.values()) {
      need(origins.has(a.to_state) || a.sign === true, `$.actions.${a.action_id}.sign`,
        `动作推进到终态 ${a.to_state}（无出边）却不是签字动作：收口只能经 sign，漏写 sign 等于开裸写口`);
    }
  }

  // 转移表是动作的展开，两者必须自洽；不自洽说明导出与定义已经分叉
  const transitions = [];
  for (const [i, t] of raw.transitions.entries()) {
    need(t !== null && typeof t === 'object', `$.transitions[${i}]`, '须是对象');
    const act = actions.get(t.action_id);
    need(!!act, `$.transitions[${i}].action_id`, `动作未定义：${t.action_id}`);
    need(act.from_states.includes(t.from), `$.transitions[${i}].from`, `不在 ${t.action_id} 的 from_states 内`);
    need(act.to_state === t.to, `$.transitions[${i}].to`, `与 ${t.action_id}.to_state 不符`);
    transitions.push({ object_id: t.object_id ?? act.object_id, action_id: t.action_id, from: t.from, to: t.to });
  }

  const digestOf = (actionId) => {
    const a = actions.get(actionId);
    if (!a) throw new OntologyError('UNKNOWN_ACTION', `未知动作：${actionId}`);
    return a.rule_digest;
  };

  return {
    source,
    schema_version: raw.schema_version ?? 1,
    objects,
    actions,
    transitions,
    /**
     * 拒因候选：正本在本体，console 只读不改。
     * 缺字段或空数组都视同「本体没声明」，回落运行时五条——与 toRuntime 对正本产物的
     * 补法同口径。两条路径若各自为政，裸 loadOntology（`sofagent up` 缺省走的就是它）
     * 拿到的就是空闭集，拒因闸随即 fail-closed，卡上也出不了「拒绝」。
     */
    reject_reasons:
      Array.isArray(raw.reject_reasons) && raw.reject_reasons.length > 0 ? raw.reject_reasons : RUNTIME_REJECT_REASONS,
    ...(relations ? { relations } : {}),
    digestOf,
    /** 当前状态下允许的动作（get_object 的 available_actions） */
    actionsFrom(state) {
      return [...actions.values()].filter((a) => a.from_states.includes(state));
    },
    /** 与某对象相连的关系（双向边反查对端；单向边只出不进） */
    relationsFrom(objectId) {
      return [...(relations?.values() ?? [])].filter((r) => r.from === objectId || (r.bidirectional && r.to === objectId));
    },
    /** 签字收口用的动作：sign=true 且当前状态可执行 */
    signActionFrom(state) {
      return this.actionsFrom(state).find((a) => a.sign) ?? null;
    },
  };
}

/** 从文件读 export.json。文件缺失 / JSON 坏 / 结构不合格，三种都抛错，无一静默。 */
/**
 * 从**正本导出产物**（fdeing 导出器的输出）建本体：
 * 先经 `ontology-map.mjs` 搬到运行时读契约，再走原 `buildOntology`——原函数与调用方零改动。
 */
export function buildOntologyFromCanonical(raw, source = '<canonical>') {
  return buildOntology(toRuntime(raw), source);
}

export function loadOntology(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new OntologyError('ONTOLOGY_NOT_FOUND', `读不到 ontology：${file}（${e.code ?? e.message}）`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new OntologyError('ONTOLOGY_INVALID', `export.json 不是合法 JSON：${file}（${e.message}）`);
  }
  return buildOntology(raw, file);
}

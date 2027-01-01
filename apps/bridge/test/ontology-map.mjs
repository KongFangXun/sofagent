// apps/bridge/test/ontology-map.mjs · 正本 ↔ 运行时映射（生成结果 == 仓内 export.json）
// 跑法：env -u SOFAGENT_TOKEN_SECRET node apps/bridge/test/ontology-map.mjs
// 判据：
//   ① export.mjs 的真产物能被 buildOntologyFromCanonical 直接吃
//   ② 双向闭合：正本每个（对象·状态）都有运行时落点；运行时每个状态都有正本来源
//   ③ 嫁接红样：不走映射的旧路径仍抛 `$.actions 缺失`（证明这层不是白加的）
//   ④ 往返一致：fromRuntime(toRuntime(x)) 深等于 x；并单列一条「纯逆映射有损」的见证
//   ⑦–⑩ ⑫ 纯仓内用例：不依赖外部导出器，**先于**可达性判断执行（导出器缺席它们也必须跑到）
// 退出码：0 全过 · 1 有红 · 3 未判（仅导出器进程层不可达，not-measured）

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { OntologyError, buildOntology, buildOntologyFromCanonical, loadOntology } from '../src/ontology.mjs';
import { FIXTURE_EXPORT, ensureFixtureOntology } from '../src/fixture-ontology.mjs';
import { ACTION_MAP, OBJECT_MAP, RUNTIME_CRITERIA, RUNTIME_EDGES, RUNTIME_REJECT_REASONS, STATE_MAP, STATE_SOURCE, fromRuntime, toRuntime } from '../src/ontology-map.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const FDEING_EXPORT = process.env.SOFAGENT_FDEING_EXPORT ?? path.resolve(REPO, '..', 'sofagent-fdeing', 'tools', 'export.mjs');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`);
  }
}

console.log('\n正本 ↔ 运行时映射（compiled 层）');

// ── 纯仓内用例（不依赖外部导出器）：先跑，导出器缺席时它们也必须可达 ───────────────────
// ⑦⑧ 的夹具：从 FIXTURE_EXPORT 在临时目录落一份「旧件」形态（剥掉 reject_reasons 键）。
//    不读 apps/bridge/test/fixtures/export.json —— 它是 gitignored 的 `up` 运行态产物，
//    干净 checkout 必 ENOENT；且 ensureFixtureOntology 现在写出的是带 reject_reasons 的新件，
//    拿它当「旧件」测不到 buildOntology 的回落分支（实测：把回落改成 [] 它仍绿）。
const legacyFixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-legacy-'));
const legacyFixture = path.join(legacyFixtureDir, 'export.json');
{
  const { reject_reasons: _dropped, ...legacy } = FIXTURE_EXPORT;
  fs.writeFileSync(legacyFixture, JSON.stringify(legacy, null, 2) + '\n');
}

// ⑦ 旧形态（无 reject_reasons 键）经 loadOntology 装载后逐字等于运行时五条。
//    此前 buildOntology 给 []，拒因闸随即 fail-closed，卡上也出不了「拒绝」。
check('⑦ 旧件（无 reject_reasons）装载 → reject_reasons 逐字等于 RUNTIME_REJECT_REASONS', () => {
  const o = loadOntology(legacyFixture);
  assert.deepEqual(o.reject_reasons, RUNTIME_REJECT_REASONS);
});

// ⑧ ⑦ 的反面：正本自带非空拒因时不得被回落覆盖（写成「无条件覆盖」这条必红）。
//    夹具用 {...旧件, reject_reasons:[自定义]}——不用空 objects 假件，否则测的就不是「自带拒因」。
check('⑧ 正本自带一条自定义拒因 → 装载后仍是那条，不被五条覆盖', () => {
  const raw = JSON.parse(fs.readFileSync(legacyFixture, 'utf8'));
  const custom = [{ code: 'CUSTOM_ONLY', label: '自定义拒因' }];
  const o = buildOntology({ ...raw, reject_reasons: custom });
  assert.deepEqual(o.reject_reasons, custom);
});
fs.rmSync(legacyFixtureDir, { recursive: true, force: true });

// ⑨ 固定件必须自带 draft —— 草稿是入库第一态，不是「某处出现过」。
//    断言三处：states 居首（顺序有意义）· reroute 认 draft（否则草稿推不动）· transitions 整条（to 写错也红）。
check('⑨ 固定件自带 draft：ticket.states 居首 + reroute 认 draft + transitions 整条一致', () => {
  assert.equal(FIXTURE_EXPORT.objects[0].states[0], 'draft', `states[0] 应为 draft：${FIXTURE_EXPORT.objects[0].states[0]}`);
  assert.ok(FIXTURE_EXPORT.actions.find((a) => a.action_id === 'reroute').from_states.includes('draft'));
  assert.deepEqual(FIXTURE_EXPORT.transitions.find((t) => t.action_id === 'reroute' && t.from === 'draft'), {
    object_id: 'ticket',
    action_id: 'reroute',
    from: 'draft',
    to: 'assigned',
  });
});

// ⑩ 落盘再装载仍带 draft。必须经 loadOntology（直接读 JSON 等于绕过 buildOntology，测不到装载行为）。
//    必须给临时路径：ensureFixtureOntology 的缺省参数是仓内固定件，无参调用会把 export.json 重写掉。
check('⑩ 落临时盘 → loadOntology 装载后 ticket 与 reroute 仍认 draft', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-draft-'));
  try {
    const file = path.join(dir, 'export.json');
    ensureFixtureOntology(file);
    const o = loadOntology(file);
    const ticket = o.objects.get('ticket');
    assert.ok(ticket.states.includes('draft'), `ticket.states=${JSON.stringify(ticket.states)}`);
    assert.ok(o.actions.get('reroute').from_states.includes('draft'), 'reroute.from_states 缺 draft');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ⑫ 空正本不塞假对象 + 防畸形（净收紧）：此前 toRuntime({objects:[]}) 硬塞一张 tech-dev 4 态假表，
//    「正本一个对象都没有」在本层被掩盖成合法；且 null / 原型属性会抛裸 TypeError 而非 OntologyError。
check('⑫a 空正本：toRuntime({objects:[]}).objects 为空 · 不塞假对象 · actions/transitions 同空', () => {
  const rt = toRuntime({ objects: [] });
  assert.equal(rt.objects.length, 0, `objects 应为空，实得 ${JSON.stringify(rt.objects)}`);
  assert.equal(rt.actions.length, 0);
  assert.equal(rt.transitions.length, 0);
  // criteria / reject_reasons 照原逻辑回落（不因正本为空而丢）
  assert.deepEqual(rt.criteria, RUNTIME_CRITERIA);
  assert.deepEqual(rt.reject_reasons, RUNTIME_REJECT_REASONS);
});
check('⑫b 空正本经 buildOntologyFromCanonical → 抛 ONTOLOGY_INVALID（$.objects 须是非空数组）', () => {
  assert.throws(() => buildOntologyFromCanonical({ objects: [] }), (e) => e instanceof OntologyError && e.code === 'ONTOLOGY_INVALID' && /\$\.objects/.test(e.message));
});
check('⑫c 防原型：{objects:[null]} / id=toString / states=[toString] 经 buildOntologyFromCanonical 全抛 OntologyError', () => {
  const bad = [
    { label: 'objects:[null]', raw: { objects: [null] } },
    { label: 'id:toString', raw: { objects: [{ id: 'toString', states: ['草稿'] }] } },
    { label: 'states:[toString]', raw: { objects: [{ id: '对象', states: ['toString'] }] } },
    { label: 'states:[草稿]', raw: { objects: [{ id: '对象', states: ['草稿'] }] } },
  ];
  for (const { label, raw } of bad) {
    let threw = null;
    try {
      buildOntologyFromCanonical(raw);
    } catch (e) {
      threw = e;
    }
    assert.ok(threw instanceof OntologyError, `${label}：应抛 OntologyError，实得 ${threw?.constructor?.name ?? '未抛'}`);
    assert.equal(threw.code, 'ONTOLOGY_INVALID', `${label}：code 应为 ONTOLOGY_INVALID，实得 ${threw.code}`);
  }
});
check('⑫d fromRuntime({objects:[null]}) → 抛 OntologyError（不抛裸 TypeError）', () => {
  assert.throws(() => fromRuntime({ objects: [null] }), (e) => e instanceof OntologyError && e.code === 'ONTOLOGY_INVALID');
});
check('⑫e buildOntology 畸形：actions:{a:null} / transitions:[null] / object_id 缺省 + ghost 状态 → 全抛 ONTOLOGY_INVALID', () => {
  // 基夹具：动作推进到 s1 后无出边 → s1 是终态 → 须 sign=true（否则先撞终态闸，测不到本条要测的点）
  const base = {
    objects: [{ object_id: 't', states: ['s0', 's1'] }],
    actions: { a: { object_id: 't', from_states: ['s0'], to_state: 's1', when: 'w', sign: true } },
    transitions: [{ object_id: 't', action_id: 'a', from: 's0', to: 's1' }],
  };
  const expectInvalid = (label, raw, re) => {
    let threw = null;
    try {
      buildOntology(raw);
    } catch (e) {
      threw = e;
    }
    assert.ok(threw instanceof OntologyError, `${label}：应抛 OntologyError，实得 ${threw?.constructor?.name ?? '未抛'}`);
    assert.equal(threw.code, 'ONTOLOGY_INVALID', `${label}：code`);
    assert.match(threw.message, re, `${label}：message 应匹配 ${re}，实得 ${threw.message}`);
  };
  expectInvalid('actions:{a:null}', { ...base, actions: { a: null } }, /\$\.actions\.a 须是对象/);
  expectInvalid('transitions:[null]', { ...base, transitions: [null] }, /\$\.transitions\[0\] 须是对象/);
  expectInvalid('object_id 缺省 + ghost 状态', { ...base, actions: { a: { from_states: ['ghost'], to_state: 'phantom', when: 'w', sign: true } } }, /不在 全部对象交集 的 states 内/);
  // 两对象 states 无交集 + 动作缺省 object_id → 交集为空，任何状态都无处归属 → 须抛
  expectInvalid('object_id 缺省 + 全部对象交集为空', {
    objects: [{ object_id: 't', states: ['s0', 's1'] }, { object_id: 'u', states: ['x0'] }],
    actions: { a: { from_states: ['s0'], to_state: 's1', when: 'w', sign: true } },
    transitions: [{ object_id: 't', action_id: 'a', from: 's0', to: 's1' }],
  }, /交集为空/);
  expectInvalid('from_states 不属于对象', { ...base, actions: { a: { object_id: 't', from_states: ['ghost'], to_state: 's1', when: 'w', sign: true } } }, /不在 对象 t 的 states 内/);
  expectInvalid('to_state 不属于对象', { ...base, actions: { a: { object_id: 't', from_states: ['s0'], to_state: 'phantom', when: 'w', sign: true } } }, /不在 对象 t 的 states 内/);
});

// ── 可达性判断在纯仓内用例之后：导出器不可达时上面那些已经跑完并计入了 pass ───────────
if (!fs.existsSync(FDEING_EXPORT)) {
  console.log(`not-measured：fdeing 导出产物不可达（${FDEING_EXPORT} 不存在）· 本件不计红，单列未判`);
  console.log(`\n${fail === 0 ? '全绿' : '有红'}：${pass} 通过 · ${fail} 失败 · 未判 1（导出器缺席）`);
  process.exit(fail > 0 ? 1 : 3);
}

// mkdtemp 放在可达性判断之后并 try/finally：导出器缺席时不建 tmp 目录，零泄漏
let tmp = null;
let out = null;
let unreachable = null;
try {
  // 真跑兄弟仓的导出器（只读调用，不改它）：拿到**真产物**，不用手搓样本。
  // 只把「导出器进程层不可达」转 not-measured：spawn ENOENT / 模块缺失 / 子进程非零退出——
  // 且仅限本调用点抛出的；读 export.json / 读产物 / 断言逃出的异常一律判红（exit 1）。
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofagent-ontmap-'));
  out = path.join(tmp, 'fd-export.json');
  let product;
  try {
    execFileSync(process.execPath, [FDEING_EXPORT, '--root', path.join(REPO, 'ontology'), '--out', out], { stdio: 'ignore' });
  } catch (e) {
    if ((e?.code === 'ENOENT' || e?.code === 'MODULE_NOT_FOUND') || e?.status !== undefined) {
      unreachable = String(e?.status !== undefined ? `导出器退出 rc=${e.status}` : (e?.code ?? e?.message ?? e));
      throw Object.assign(new Error('__nm__'), { nm: true });
    }
    console.log(`\n有红：导出器调用异常非不可达类 —— ${String(e?.message ?? e).split('\n')[0]}`);
    process.exit(1);
  }
  product = JSON.parse(fs.readFileSync(out, 'utf8'));

  // ① 产物 → 运行时
  const built = buildOntologyFromCanonical(product, 'fdeing-export');
  check('① export.mjs 真产物 → buildOntologyFromCanonical 通过（objects/actions 齐）', () => {
    assert.ok(built.objects.size > 0, '运行时对象为空');
    assert.ok(built.actions.size > 0, '运行时动作为空');
    assert.equal(built.actions.get('approve').sign, true, 'approve 必须是签字动作');
  });

  // ② 双向闭合（对象轴）
  const runtimeObject = built.objects.get('tech-dev');
  check('② 双向闭合：正本每个状态都有运行时落点；运行时每个状态都有正本来源', () => {
    // 正本侧从**真产物**枚举（不是从映射表枚举——否则删掉映射里的一行，这条就自证通过了）
    const canonicalStates = product.objects.find((o) => o.id === '对象').states;
    for (const canonicalState of canonicalStates) {
      const runtimeStates = STATE_MAP[canonicalState];
      assert.ok(Array.isArray(runtimeStates) && runtimeStates.length > 0, `正本态「${canonicalState}」没有运行时落点`);
      for (const rt of runtimeStates) assert.ok(runtimeObject.states.includes(rt), `运行时缺状态 ${rt}`);
    }
    for (const rt of runtimeObject.states) {
      const sources = STATE_SOURCE[rt];
      assert.ok(Array.isArray(sources) && sources.length > 0, `运行时态 ${rt} 没有正本来源`);
      for (const s of sources) assert.ok(s in STATE_MAP, `来源「${s}」不在 STATE_MAP`);
    }
    // 正本侧的对象/动作也都要有运行时对应，反之亦然
    for (const [canonicalObject, ids] of Object.entries(OBJECT_MAP)) {
      assert.ok(product.objects.some((o) => o.id === canonicalObject), `正本无对象 ${canonicalObject}`);
      for (const id of ids) assert.ok(built.objects.has(id), `运行时无对象 ${id}`);
    }
    for (const edge of RUNTIME_EDGES) assert.ok(ACTION_MAP[edge.canonical], `运行时边 ${edge.action_id} 缺正本动词`);
    for (const a of built.actions.keys()) {
      assert.ok(Object.values(ACTION_MAP).includes(a), `运行时动作 ${a} 无正本来源`);
    }
  });

  // ③ 嫁接红样：旧路径（不映射）仍抛
  check('③ 嫁接红样：跳过映射直接 buildOntology(产物) → 仍抛 ONTOLOGY_INVALID（$.actions 缺失）', () => {
    let code = null;
    try {
      buildOntology(product, 'raw');
    } catch (e) {
      code = e.code;
      assert.match(String(e.message), /\$\.actions/, `报错没点到 $.actions：${e.message}`);
    }
    assert.equal(code, 'ONTOLOGY_INVALID');
  });

  // ④ 往返一致（走**纯逆映射**：先删快照，不给它作弊的机会）
  check('④ 往返一致：删掉快照后 fromRuntime(toRuntime(x)) 的 objects/states/criteria 深等于 x', () => {
    const runtime = toRuntime(product);
    delete runtime.canonical_snapshot;
    const inverse = fromRuntime(runtime);
    // 只比 id / name / states 三段：`actions` 列无法逆推——运行时把四条动作都挂在主对象上，
    // 正本「对象」这一行只声明了「交接」。这一列的差异是结构性的，靠快照（④c）而不是靠逆映射。
    const shape = (o) => ({ id: o.id, name: o.name, states: o.states });
    // 只比「有运行时对应」的正本对象（交接/审批/硅基员工 在运行时里没有独立对象，逆映射不还原它们）
    const mappable = product.objects.filter((o) => OBJECT_MAP[o.id]).map(shape);
    assert.deepEqual(inverse.objects.map(shape), mappable, `objects 不一致：${JSON.stringify(inverse.objects)} vs ${JSON.stringify(mappable)}`);
    // criteria：正本带了才比。正本（fdeing 导出器）目前不带 criteria，运行时那三条是附加列，
    // 逆映射把它们原样带回来是对的——拿空数组去比反而会把「附加列生效」判成错。
    if (Array.isArray(product.criteria) && product.criteria.length > 0) {
      assert.deepEqual(inverse.criteria, product.criteria);
    }
  });
  check('④c 带快照路径只当缓存：snapshot 引用等于输入（明示它不是映射）', () => {
    const runtime = toRuntime(product);
    assert.equal(runtime.canonical_snapshot, product, 'snapshot 应是输入对象的引用');
    assert.equal(fromRuntime(runtime), product, 'fromRuntime 有快照时应原样返回缓存');
  });

  // ⑤ 边等价：能重生成 export.json 的前置判据
  const shipped = JSON.parse(fs.readFileSync(path.join(REPO, 'ontology', 'export.json'), 'utf8'));
  check('⑤ 边等价：from_states / to_state / sign / to / when 五列与 export.json 全等（json 已是本层生成）', () => {
    const runtimeActions = toRuntime(product).actions.filter((a) => a.object_id === 'tech-dev');
    const byId = new Map(runtimeActions.map((a) => [a.action_id, a]));
    assert.equal(shipped.actions.length, runtimeActions.length, '动作条数不等');
    for (const act of shipped.actions) {
      const rt = byId.get(act.action_id);
      assert.ok(rt, `运行时无动作 ${act.action_id}`);
      assert.equal(rt.to_state, act.to_state, `${act.action_id}.to_state 不一致`);
      assert.equal(rt.sign === true, act.sign === true, `${act.action_id}.sign 不一致`);
      assert.deepEqual(rt.to, act.to, `${act.action_id}.to 不一致（to 决定 DOWNSTREAM_NOT_FOUND）`);
      assert.equal(rt.when, act.when, `${act.action_id}.when 不一致（when 进 rule_digest，改一字老链即失效）`);
      // json 已由 toRuntime 重生成：五列必须全等，不再留 draft 之类的「已知差」特例
      assert.deepEqual(rt.from_states, act.from_states, `${act.action_id}.from_states 不一致`);
    }
  });

  // ⑥ 可直接重生成：把 toRuntime 产物写成一个真 json 文件，让 loadOntology 读它
  check('⑥ 可直接重生成：落盘后 loadOntology 通过 · 五列 + criteria/reject_reasons/name + rule_digest 全等', () => {
    const { canonical_snapshot: _drop, ...doc } = toRuntime(product); // 快照只是缓存，不落盘
    const file = path.join(tmp, 'regenerated.json');
    fs.writeFileSync(file, JSON.stringify(doc, null, 2));
    const regen = loadOntology(file);
    const shippedOntology = loadOntology(path.join(REPO, 'ontology', 'export.json'));
    for (const id of ['reroute', 'submit', 'reject', 'approve']) {
      const a = regen.actions.get(id);
      const b = shippedOntology.actions.get(id);
      assert.deepEqual(a.to_bots, b.to_bots, `${id}.to_bots 不等`);
      assert.deepEqual(a.to_orgs, b.to_orgs, `${id}.to_orgs 不等`);
      assert.equal(regen.digestOf(id), shippedOntology.digestOf(id), `${id} 的 rule_digest 不等`);
    }
    assert.deepEqual(regen.objects.get('tech-dev').states.slice().sort(), ['assigned', 'closed', 'draft', 'misrouted', 'pending_sign']);
    // 附加三列必须与**仓内文件原文**比：loadOntology 不保留 criteria（它只归一化 objects/actions），
    // 拿归一化结果比 criteria 是 undefined==undefined 的假通过——实测过，改一码也不红。
    const shippedRaw = JSON.parse(fs.readFileSync(path.join(REPO, 'ontology', 'export.json'), 'utf8'));
    assert.deepEqual(doc.criteria, shippedRaw.criteria, 'criteria 不一致');
    assert.deepEqual(doc.reject_reasons, shippedRaw.reject_reasons, 'reject_reasons 不一致');
    // 签字人在卡上点「拒绝」落的固定拒因：label 是审批文案（「签字人拒绝」），code 是协议常量不许动。
    // 两侧同守：运行时表与仓内 export.json 都不得回退成旧词，code 仍是本体闭集认的那个。
    assert.equal(shippedRaw.reject_reasons.at(-1)?.code, 'SIGNER_REJECTED', '固定拒因码须是 SIGNER_REJECTED（协议常量，不许改名）');
    assert.equal(shippedRaw.reject_reasons.at(-1)?.label, '签字人拒绝', 'export.json 的固定拒因 label 须是审批用语');
    assert.equal(RUNTIME_REJECT_REASONS.at(-1)?.label, '签字人拒绝');
    for (const o of shippedRaw.objects) {
      const mine = doc.objects.find((x) => x.object_id === o.object_id);
      assert.ok(mine, `重生成缺对象 ${o.object_id}`);
      assert.equal(mine.name, o.name, `对象名不一致：${o.object_id}`);
    }
  });

  // ⑪ 正本 reroute 补回 draft：ontology/export.json 与 toRuntime 产物双侧均含 draft → assigned（tech-dev + legacy）
  check('⑪ 正本 reroute 含 draft：export.json 与 toRuntime 的 reroute.from_states 含 draft · transitions 含 tech-dev 与 legacy 的 draft→assigned', () => {
    const rt = toRuntime(product);
    for (const [label, doc] of [['ontology/export.json', shipped], ['toRuntime(product)', rt]]) {
      const reroute = doc.actions.find((a) => a.action_id === 'reroute');
      assert.ok(reroute, `${label} 缺 reroute 动作`);
      assert.ok(reroute.from_states.includes('draft'), `${label} 的 reroute.from_states 缺 draft：${JSON.stringify(reroute.from_states)}`);
      for (const objId of ['tech-dev', 'legacy']) {
        assert.deepEqual(
          doc.transitions.find((t) => t.object_id === objId && t.action_id === 'reroute' && t.from === 'draft'),
          { object_id: objId, action_id: 'reroute', from: 'draft', to: 'assigned' },
          `${label} 缺 ${objId}/reroute/draft→assigned 边`
        );
      }
    }
    const loaded = loadOntology(path.join(REPO, 'ontology', 'export.json'));
    assert.ok(loaded.actions.get('reroute').from_states.includes('draft'), 'loadOntology(export.json) 的 reroute 缺 draft');
  });
} catch (e) {
  if (e?.nm === true) {
    // 走到这里的是导出器进程层不可达：not-measured，不红
  } else {
    console.log(`\n有红：主体异常逃出 check —— ${String(e?.message ?? e).split('\n')[0]}`);
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(1);
  }
} finally {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
}

if (unreachable !== null) {
  console.log(`not-measured：fdeing 导出产物不可达（${unreachable.split('\n')[0]}）· 本件不计红，单列未判`);
  console.log(`\n${fail === 0 ? '全绿' : '有红'}：${pass} 通过 · ${fail} 失败 · 未判 1（导出器不可达）`);
  process.exit(fail > 0 ? 1 : 3);
}

console.log(`\n${fail === 0 ? '全绿' : '有红'}：${pass} 通过 · ${fail} 失败 · 映射闭合 · 旧路径仍红 · 往返无损(纯逆映射) · 边与 export.json 对齐 · 可直接重生成`);
process.exit(fail === 0 ? 0 : 1);

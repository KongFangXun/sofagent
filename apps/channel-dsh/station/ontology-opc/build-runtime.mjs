#!/usr/bin/env node
/**
 * build-runtime.mjs · 由 `.ontology/` 正本表确定性生成主仓运行时 `export.json`（及官方 `canonical-export.json`）
 *
 * 用法：
 *   node build-runtime.mjs                       # 写本目录 export.json 与 canonical-export.json
 *   node build-runtime.mjs --out <p> [--canonical-out <p>]   # 写到指定路径
 *   node build-runtime.mjs --check [--out <p>]    # 只比对不写盘，不一致退出码 1
 *
 * 纪律：官方 `sofagent-fdeing/tools/export.mjs` 经 execFileSync 数组参数调用（shell:false），
 * `--state-dir` 与临时 `--out` 均放 mktemp 临时目录（不落本体根内），跑完精确删除该临时目录。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ONTOLOGY_ROOT = path.join(HERE, '.ontology');
export const DEFAULT_NOW = '2026-12-30T00:00:00Z';
export const FIVE_STATES = ['misrouted', 'draft', 'assigned', 'pending_sign', 'closed'];

export const RUNTIME_OBJECT_NAMES = [
  ['tech-dev', '技术开发对象（存量兼容）'],
  ['dev-task', '研发迭代任务'],
  ['release-batch', '版本发布批次'],
  ['rule-change', '判据与规则变更提案'],
];

// 4 个兼容动作：`when` 与现生产逐字一致保持 rule_digest 稳定；reject 收窄 pending_sign 与现生产一致
export const RUNTIME_ACTIONS = [
  {
    action_id: 'reroute',
    from_states: ['misrouted', 'draft'],
    to_state: 'assigned',
    sign: false,
    when: '工单 category_mismatch=True 时改派到三线',
    to: { bots: ['b.triage'], orgs: [] },
  },
  {
    action_id: 'submit',
    from_states: ['assigned', 'draft'],
    to_state: 'pending_sign',
    sign: false,
    when: '处理完成且发票齐全时提交签字',
    to: { bots: [], orgs: ['u1', 'u2'] },
  },
  {
    action_id: 'reject',
    from_states: ['pending_sign'],
    to_state: 'assigned',
    sign: false,
    when: '判据不成立或缺件时退回上一环',
    to: { bots: [], orgs: [] },
  },
  {
    action_id: 'approve',
    from_states: ['pending_sign'],
    to_state: 'closed',
    sign: true,
    when: '签字人确认结论',
    to: { bots: [], orgs: [] },
  },
];

export const RUNTIME_CRITERIA = [
  { id: 'cas_version', when: 'expected_version 必须等于 object_state.version', else_code: 'STATE_CONFLICT' },
  { id: 'signer_grant', when: 'approval.signer_org_id 等于调用者，且该域 role_grant 有 signer 或 admin', else_code: 'PERMISSION_DENIED' },
  { id: 'reject_to_prev', when: 'verdict=reject 时 to 只能是 prev，由服务端解析上一环', else_code: 'INVALID_ARG' },
];

export const RUNTIME_REJECT_REASONS = [
  { code: 'TESTS_FAIL', label: '测试未通过' },
  { code: 'REVIEW_FAIL', label: '代码审查未通过' },
  { code: 'DOC_DRIFT', label: '文档与实现漂移' },
  { code: 'SCOPE_OUT', label: '超出任务范围' },
  { code: 'WIRING_UNREG', label: '接线未注册或未挂载' },
  { code: 'ONTO_CONFLICT', label: '本体或规则冲突' },
  { code: 'NEED_PROOF', label: '缺少可复核证据' },
  { code: 'SIGNER_REJECTED', label: '签字人拒绝（通用/未细分）' },
];

export const RUNTIME_RELATIONS = [
  { name: '归属批次', from: 'dev-task', to: 'release-batch', meaning: '研发迭代任务归入发版批次统一验门禁', bidirectional: true, maintainer: '发布负责人角色' },
  { name: '判据约束', from: 'rule-change', to: 'dev-task', meaning: '判据提案签收生效后约束研发送审口径', bidirectional: true, maintainer: '域所有者' },
  { name: '类型兼容', from: 'tech-dev', to: 'dev-task', meaning: '存量 tech-dev 沿用 dev-task 同一组状态与门禁', bidirectional: false, maintainer: '域所有者' },
];

export function defaultExportBin(envLike = process.env) {
  const fromHere = path.resolve(HERE, '../../../../../sofagent-fdeing/tools/export.mjs');
  const candidates = [
    envLike.STATION_FDEING_EXPORT_BIN, envLike.FDEING_EXPORT_BIN, fromHere,
    '/opt/station-mirror/sofagent-fdeing/tools/export.mjs', '/opt/sofagent-fdeing/tools/export.mjs',
  ].filter(Boolean);
  for (const p of candidates) if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  throw new Error(`找不到官方 export.mjs（候选：${candidates.join(', ')}）`);
}

/** 纯映射：官方正本导出 JSON → 主仓运行时契约 JSON（无时间戳、无临时路径，逐字节可复现） */
export function buildRuntimeFromCanonical(canonical) {
  if (!canonical || !Array.isArray(canonical.objects)) throw new Error('官方导出缺少 objects 数组');
  const byId = new Map(canonical.objects.map((o) => [o.id ?? o.object_id, o]));
  const objects = RUNTIME_OBJECT_NAMES.map(([object_id, name]) => {
    const src = byId.get(object_id);
    if (!src) throw new Error(`官方导出缺对象 ${object_id}（正本表与运行时映射不一致）`);
    const states = Array.isArray(src.states) ? src.states : [];
    if (JSON.stringify(states) !== JSON.stringify(FIVE_STATES)) {
      throw new Error(`对象 ${object_id} 状态集非预期五态：${JSON.stringify(states)}`);
    }
    return { object_id, name, states: [...FIVE_STATES] };
  });

  const actions = RUNTIME_ACTIONS.map((a) => ({
    action_id: a.action_id,
    from_states: [...a.from_states],
    to_state: a.to_state,
    sign: a.sign,
    when: a.when,
    to: { bots: [...a.to.bots], orgs: [...a.to.orgs] },
  }));

  const transitions = [];
  for (const a of actions) {
    for (const o of objects) {
      for (const from of a.from_states) {
        transitions.push({ object_id: o.object_id, action_id: a.action_id, from, to: a.to_state });
      }
    }
  }

  const digest = canonical?.meta?.source_digest || '';
  return {
    schema_version: 1,
    generated_from: `官方 export.mjs 正本导出（source_digest=${digest}）+ OPC 运行时映射（build-runtime.mjs）`,
    objects,
    actions,
    transitions,
    criteria: RUNTIME_CRITERIA.map((c) => ({ ...c })),
    reject_reasons: RUNTIME_REJECT_REASONS.map((r) => ({ ...r })),
    relations: RUNTIME_RELATIONS.map((r) => ({ ...r })),
  };
}

/** 调官方 export.mjs 到 mktemp 沙箱并生成运行时文本与正本导出文本，结束精确删沙箱 */
export function generateExports(opts = {}) {
  const envLike = opts.envLike || process.env;
  const ontologyRoot = path.resolve(opts.root || DEFAULT_ONTOLOGY_ROOT);
  const exportBin = opts.exportBin || defaultExportBin(envLike);
  const now = opts.now || DEFAULT_NOW;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-runtime-build-'));
  try {
    const tmpState = path.join(tmp, 'state');
    const tmpCanonical = path.join(tmp, 'canonical.json');
    execFileSync(process.execPath, [exportBin, '--root', ontologyRoot, '--state-dir', tmpState, '--out', tmpCanonical, '--now', now], {
      cwd: tmp, shell: false, encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
    });
    const canonicalText = fs.readFileSync(tmpCanonical, 'utf8');
    const canonical = JSON.parse(canonicalText);
    const runtime = buildRuntimeFromCanonical(canonical);
    const runtimeText = JSON.stringify(runtime, null, 2) + '\n';
    return { runtime, canonical, runtimeText, canonicalText };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const out = { check: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--check') { out.check = true; continue; }
    if (!['--out', '--canonical-out', '--root', '--export-bin', '--now'].includes(k)) throw new Error(`未知参数：${k}`);
    const v = argv[++i];
    if (!v || v.startsWith('--')) throw new Error(`${k} 缺值`);
    if (k === '--out') out.out = v;
    else if (k === '--canonical-out') out.canonicalOut = v;
    else if (k === '--root') out.root = v;
    else if (k === '--export-bin') out.exportBin = v;
    else if (k === '--now') out.now = v;
  }
  return out;
}

export function main(argv = process.argv.slice(2)) {
  const cli = parseCliArgs(argv);
  const explicitPaths = Boolean(cli.out || cli.canonicalOut);
  const outPath = cli.out ? path.resolve(cli.out) : path.join(HERE, 'export.json');
  // 仅传 --out 时不动仓内 canonical-export.json；不传任何路径时两个默认产物都更新
  const canonicalPath = cli.canonicalOut
    ? path.resolve(cli.canonicalOut)
    : (!explicitPaths ? path.join(HERE, 'canonical-export.json') : null);

  const gen = generateExports({ root: cli.root, exportBin: cli.exportBin, now: cli.now });
  const targets = [{ label: 'export.json', file: outPath, text: gen.runtimeText }];
  if (canonicalPath) targets.push({ label: 'canonical-export.json', file: canonicalPath, text: gen.canonicalText });

  if (cli.check) {
    let mismatch = 0;
    for (const t of targets) {
      const cur = fs.existsSync(t.file) ? fs.readFileSync(t.file, 'utf8') : null;
      if (cur !== t.text) {
        mismatch++;
        console.error(`DRIFT ${t.label}: ${t.file} 与正本生成结果不一致`);
      }
    }
    if (mismatch) return 1;
    console.log('OK export.json 与 canonical-export.json 与正本生成一致');
    return 0;
  }
  for (const t of targets) {
    fs.mkdirSync(path.dirname(t.file), { recursive: true });
    fs.writeFileSync(t.file, t.text);
    console.log(`wrote ${t.file}`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exitCode = main();
  } catch (e) {
    console.error(`build-runtime 失败：${e?.message || e}`);
    process.exitCode = 2;
  }
}

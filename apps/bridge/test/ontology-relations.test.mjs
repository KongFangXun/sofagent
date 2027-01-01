// apps/bridge/test/ontology-relations.test.mjs · K-12 本体 relations loader（buildOntology 可选 relations[] + relationsFrom）
// 覆盖（RELEASE-PLAN §3.11 测试必含 ①–⑩）：缺省键形 / 合法 3 条 / 双向反查与单向不反查 / 五类校验红 / 两入口回读 / 产物对齐。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildOntology, loadOntology } from '../src/ontology.mjs';
import { FIXTURE_EXPORT } from '../src/fixture-ontology.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const OPC_EXPORT = path.join(REPO, 'apps/channel-dsh/station/ontology-opc/export.json');
const ROOT_ONTOLOGY = path.join(REPO, 'ontology', 'export.json');

const STATES = [...FIXTURE_EXPORT.objects[0].states];

/** 合法基础本体：在固定夹具上补 4 个 OPC 对象，供 relations 引用 */
function baseRaw() {
  const raw = structuredClone(FIXTURE_EXPORT);
  raw.objects.push(
    { object_id: 'dev-task', name: '研发迭代任务', states: STATES },
    { object_id: 'release-batch', name: '版本发布批次', states: STATES },
    { object_id: 'rule-change', name: '判据变更提案', states: STATES },
    { object_id: 'tech-dev', name: '技术开发对象', states: STATES },
  );
  return raw;
}

const RELATIONS = [
  { name: '归属批次', from: 'dev-task', to: 'release-batch', meaning: '研发迭代任务归入发版批次统一验门禁', bidirectional: true, maintainer: '发布负责人角色' },
  { name: '判据约束', from: 'rule-change', to: 'dev-task', meaning: '判据提案签收生效后约束研发送审口径', bidirectional: true, maintainer: '域所有者' },
  { name: '类型兼容', from: 'tech-dev', to: 'dev-task', meaning: '存量 tech-dev 沿用 dev-task 同一组状态与门禁', bidirectional: false, maintainer: '域所有者' },
];

/** 跑 buildOntology 并捕获抛错；断言应抛 ONTOLOGY_INVALID，返回该错误对象 */
function expectInvalid(raw) {
  let err;
  try {
    buildOntology(raw);
  } catch (e) {
    err = e;
  }
  assert.ok(err, '应抛 ONTOLOGY_INVALID');
  assert.equal(err.code, 'ONTOLOGY_INVALID');
  return err;
}

/** 非函数键（数据键）：与正本冻结样本比对口径一致——方法键剥离后逐字相等 */
function dataKeys(ont) {
  return Object.keys(ont).filter((k) => typeof ont[k] !== 'function');
}

test('① 缺省无 relations 键：数据键与基线逐字相等，relationsFrom 返 []，无 relations 自有键', () => {
  const ont = buildOntology(FIXTURE_EXPORT);
  assert.deepEqual(dataKeys(ont), ['source', 'schema_version', 'objects', 'actions', 'transitions', 'reject_reasons']);
  assert.equal('relations' in ont, false);
  assert.deepEqual(ont.relationsFrom('dev-task'), []);
});

test('② 合法 3 条：relations.size === 3，归属批次双向', () => {
  const raw = baseRaw();
  raw.relations = RELATIONS;
  const ont = buildOntology(raw);
  assert.equal(ont.relations.size, 3);
  assert.equal(ont.relations.get('归属批次').bidirectional, true);
});

test('③a relationsFrom(release-batch) 恰 1 条「归属批次」（双向反向可查）', () => {
  const raw = baseRaw();
  raw.relations = RELATIONS;
  const ont = buildOntology(raw);
  assert.deepEqual(ont.relationsFrom('release-batch').map((r) => r.name), ['归属批次']);
});

test('③b relationsFrom(dev-task) 恰 2 条「归属批次」「判据约束」', () => {
  const raw = baseRaw();
  raw.relations = RELATIONS;
  const ont = buildOntology(raw);
  assert.deepEqual(ont.relationsFrom('dev-task').map((r) => r.name).sort(), ['判据约束', '归属批次']);
});

test('③c relationsFrom(tech-dev) 恰 1 条「类型兼容」（tech-dev→dev-task 单向，作为 to 不反查）', () => {
  const raw = baseRaw();
  raw.relations = RELATIONS;
  const ont = buildOntology(raw);
  assert.deepEqual(ont.relationsFrom('tech-dev').map((r) => r.name), ['类型兼容']);
  assert.deepEqual(ont.relationsFrom('dev-task').filter((r) => r.name === '类型兼容'), []);
});

test('④ relations 非数组 → ONTOLOGY_INVALID 且 message 含 $.relations', () => {
  const raw = baseRaw();
  raw.relations = 'nope';
  const e = expectInvalid(raw);
  assert.match(e.message, /\$\.relations/);
});

test('⑤ 元素缺 maintainer → message 含 $.relations[0].maintainer', () => {
  const raw = baseRaw();
  raw.relations = [{ ...RELATIONS[0], maintainer: undefined }];
  const e = expectInvalid(raw);
  assert.match(e.message, /\$\.relations\[0\]\.maintainer/);
});

test('⑥ name 重复 → message 含「重复」', () => {
  const raw = baseRaw();
  raw.relations = [RELATIONS[0], { ...RELATIONS[1], name: RELATIONS[0].name }];
  const e = expectInvalid(raw);
  assert.match(e.message, /重复/);
});

test('⑦ from 未知对象 → message 含「未知对象：ghost」', () => {
  const raw = baseRaw();
  raw.relations = [{ ...RELATIONS[0], from: 'ghost' }];
  const e = expectInvalid(raw);
  assert.match(e.message, /未知对象：ghost/);
});

test('⑦b to 未知对象 → message 含「未知对象：ghost」', () => {
  const raw = baseRaw();
  raw.relations = [{ ...RELATIONS[0], to: 'ghost' }];
  const e = expectInvalid(raw);
  assert.match(e.message, /未知对象：ghost/);
});

test('⑧ from === to 且 bidirectional=true → message 含「自环不得双向」', () => {
  const raw = baseRaw();
  raw.relations = [{ name: '自环', from: 'dev-task', to: 'dev-task', meaning: '自环双向无意义', bidirectional: true, maintainer: '域所有者' }];
  const e = expectInvalid(raw);
  assert.match(e.message, /自环不得双向/);
});

test('⑧b from === to 且 bidirectional=false 放行（单向自环不拒）', () => {
  const raw = baseRaw();
  raw.relations = [{ name: '自环单向', from: 'dev-task', to: 'dev-task', meaning: '自环单向登记', bidirectional: false, maintainer: '域所有者' }];
  const ont = buildOntology(raw);
  assert.equal(ont.relations.size, 1);
});

test('⑨ loadOntology(OPC export.json) relations.size === 3；仓根 ontology/export.json 无 relations 键', () => {
  const opc = loadOntology(OPC_EXPORT);
  assert.equal(opc.relations.size, 3);
  const root = loadOntology(ROOT_ONTOLOGY);
  assert.equal('relations' in root, false);
});

test('⑩ OPC export.json.relations 长度 3，三行与关系表逐字对齐', () => {
  const j = JSON.parse(fs.readFileSync(OPC_EXPORT, 'utf8'));
  assert.equal(j.relations.length, 3);
  assert.deepEqual(j.relations, RELATIONS);
});

test('⑪ meaning 越界（>200 字）→ message 含 $.relations[0].meaning', () => {
  const raw = baseRaw();
  raw.relations = [{ ...RELATIONS[0], meaning: '字'.repeat(201) }];
  const e = expectInvalid(raw);
  assert.match(e.message, /\$\.relations\[0\]\.meaning/);
});

test('⑫ 元素非对象（数组）→ message 含 $.relations[0]', () => {
  const raw = baseRaw();
  raw.relations = [['不是对象']];
  const e = expectInvalid(raw);
  assert.match(e.message, /\$\.relations\[0\]/);
});

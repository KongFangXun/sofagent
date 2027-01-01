// apps/console/test/seed.mjs · 为 Console 造一个可起服务的库：R3 同一条链，走到第 N 跳为止
// 用法：node apps/console/test/seed.mjs --db /tmp/s1a-demo/console.db [--upto 2]
// 数据来源与 apps/bridge/test/slice.mjs 同一套种子（同域 · 同两个 bot · 同一个人 · 同一对象），
// 差别只有一处：这里落盘（slice 用 :memory:），并把 export.json 写在同一目录供 --ontology 用。
// 断言只照 templates/data-model.md §4 写：跑到第 N 跳停，状态/版本/持有者/账目当场核。

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

import { openDb, handoff } from '../../bridge/src/lib.mjs';
import { buildOntology } from '../../bridge/src/ontology.mjs';
import { FIXTURE_EXPORT as EXPORT } from '../../bridge/src/fixture-ontology.mjs';

// 本体与 `sofagent up` 的仓内固定件同源（fixture-ontology.mjs），此处只换落点：
// 本脚本写在库同目录，供 --ontology 指过去；内容与 apps/bridge/test/fixtures/export.json 逐字相同。

const REF = 'ticket#847219';
const TASK = '01JTASK847219';
const DOMAIN = 'd1';
const T0 = '2026-11-29T00:00:00Z';

function parseArgs(argv) {
  const out = { db: null, upto: 2 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--db') out.db = argv[++i];
    else if (a === '--upto') out.upto = Number(argv[++i]);
    else throw new Error(`未知参数：${a}`);
  }
  if (!out.db) throw new Error('缺 --db');
  if (!Number.isInteger(out.upto) || out.upto < 0 || out.upto > 5) throw new Error('--upto 须为 0..5');
  return out;
}

const opts = parseArgs(process.argv.slice(2));
const dbAbs = path.resolve(opts.db);
fs.mkdirSync(path.dirname(dbAbs), { recursive: true });
for (const f of [dbAbs, dbAbs + '-wal', dbAbs + '-shm']) if (fs.existsSync(f)) fs.rmSync(f);

const ontoFile = path.join(path.dirname(dbAbs), 'export.json');
fs.writeFileSync(ontoFile, JSON.stringify(EXPORT, null, 2));
const ontology = buildOntology(EXPORT, ontoFile);

const db = openDb(dbAbs);
db.exec(`
  INSERT INTO domain VALUES ('${DOMAIN}','售后','o1','${T0}');
  INSERT INTO org_node VALUES ('o1','${DOMAIN}','dept','售后部',NULL,'manual','${T0}',NULL);
  INSERT INTO org_node VALUES ('u1','${DOMAIN}','user','李强','o1','manual','${T0}',NULL);
  INSERT INTO role_grant VALUES ('u1','${DOMAIN}','signer','${T0}','admin',NULL);
  INSERT INTO bot_binding VALUES ('bd1','${DOMAIN}','b.intake','o1','active',NULL,'${T0}');
  INSERT INTO bot_binding VALUES ('bd2','${DOMAIN}','b.triage','o1','active',NULL,'${T0}');
  INSERT INTO session_link VALUES ('s1','${DOMAIN}','bd1','/work/d1','sofagent','${T0}',NULL,NULL);
  INSERT INTO task_link VALUES ('s1','${DOMAIN}','${TASK}','${T0}');
  INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
    VALUES ('${REF}','${DOMAIN}','ticket','misrouted',0,NULL,NULL,'${T0}');
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at)
    VALUES ('manual','u1','${DOMAIN}','u1','${T0}',NULL);
`);

const ctxIntake = { bot_id: 'b.intake', domain_id: DOMAIN, task_id: TASK };
const ctxTriage = { bot_id: 'b.triage', domain_id: DOMAIN, task_id: TASK };
const ctxU1 = { org_id: 'u1', domain_id: DOMAIN, task_id: TASK };

const q = (sql, ...p) => db.prepare(sql).get(...p);
const state = () => q('SELECT state, version, holder_kind, holder_ref FROM object_state WHERE object_ref = ?', REF);
const line = (step, s) => {
  const aps = q("SELECT COUNT(*) AS n FROM approval WHERE target_kind='task' AND target_id=?", TASK).n;
  const hs = q('SELECT COUNT(*) AS n FROM handoff_record WHERE object_ref = ?', REF).n;
  console.log(
    `步 ${step} · ${s.state} · v${s.version} · holder=${s.holder_kind ?? '-'}:${s.holder_ref ?? '-'}` +
      ` · handoff=${hs} · approval=${aps}`
  );
};

// 五跳链的前两跳就是「u1 手上有一张待签」的状态；--upto 大于 2 时继续走完
const steps = [
  [1, async () => await handoff(db, ontology, ctxIntake, {
    object_ref: REF, action_id: 'reroute', to: 'b.triage', verdict: 'pass', expected_version: 0,
    summary: '工单 category 与受理线不符，改派三线',
  })],
  [2, async () => await handoff(db, ontology, ctxTriage, {
    object_ref: REF, action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 1,
    summary: '已定责，提交签字',
  })],
  [3, async () => await handoff(db, ontology, ctxU1, {
    object_ref: REF, action_id: 'reject', to: 'prev', verdict: 'reject', expected_version: 2,
    reason_code: 'MISSING_DOC', summary: '缺发票，退回三线补件',
  })],
  [4, async () => await handoff(db, ontology, ctxTriage, {
    object_ref: REF, action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 3,
    summary: '补齐发票，重新提交签字',
  })],
];

console.log(`库：${dbAbs} · ontology：${ontoFile}`);
line(0, state());
for (const [n, run] of steps) {
  if (n > opts.upto) break;
  const r = await run();
  assert.equal(r.ok, true, `步 ${n} 失败：${JSON.stringify(r)}`);
  assert.equal(r.version, n, `步 ${n} 后 version 应为 ${n}`);
  line(n, state());
}

const s = state();
if (opts.upto === 2) {
  assert.equal(s.state, 'pending_sign', '步 2 后应为 pending_sign');
  assert.equal(s.version, 2);
  assert.equal(s.holder_kind, 'org');
  assert.equal(s.holder_ref, 'u1', '步 2 后件在 u1 手上');
  const ap = q("SELECT * FROM approval WHERE target_id = ? AND outcome IS NULL", TASK);
  assert.ok(ap, '步 2 后应恰有 1 条未决待签');
  console.log(`未决待签：${ap.approval_id} · signer=${ap.signer_org_id} · version_before=${ap.version_before}`);
}
const und = q('SELECT COUNT(*) AS n FROM handoff_record WHERE dispatched_at IS NULL').n;
console.log(`dispatched_at IS NULL：${und} 条 · 活跃会话：${q('SELECT COUNT(*) AS n FROM session_link WHERE ended_at IS NULL').n}`);
db.close();
console.log('库已落盘（服务端读同一份）');

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || 'reject-assets-unit-secret-0123456789abcdef';
delete process.env.SOFAGENT_SEAL_BIN;

const { openDb } = await import('../../bridge/src/lib.mjs');
const { ports } = await import('../../bridge/src/ports.mjs');
const { loadOntology } = await import('../../bridge/src/ontology.mjs');
const { verifyToken } = await import('../../bridge/src/identity.mjs');
ports.gate.check = async () => ({ allow: true, code: 'UNIT_GATE_OK' });

const {
  computeStats, formatStatsText, labelApproval, buildProposal, runPropose, runReject,
  parseEnvText, main, OPC_REASON_CODES,
} = await import('../station/reject-assets.mjs');

const ontologyFile = fileURLToPath(new URL('../station/ontology-opc/export.json', import.meta.url));
const ontology = loadOntology(ontologyFile);
const T0 = '2026-12-29T00:00:00.000Z';
const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

function insertByObj(db, table, obj) {
  const keys = Object.keys(obj);
  return db.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...keys.map((k) => obj[k]));
}

async function makeFixtureDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reject-assets-test-'));
  tmpDirs.push(dir);
  const dbPath = path.join(dir, 'console.db');
  const labelsDb = path.join(dir, 'labels.db');
  const db = openDb(dbPath);
  db.exec(`
    INSERT INTO domain VALUES ('d1','测试域','o1','${T0}');
    INSERT INTO org_node VALUES ('o1','d1','dept','部',NULL,'manual','${T0}',NULL);
    INSERT INTO org_node VALUES ('u1','d1','user','u1','o1','manual','${T0}',NULL);
    INSERT INTO org_node VALUES ('u2','d1','user','u2','o1','manual','${T0}',NULL);
    INSERT INTO org_node VALUES ('u3','d1','user','viewer','o1','manual','${T0}',NULL);
    INSERT INTO role_grant VALUES ('u1','d1','signer','${T0}','admin',NULL),('u2','d1','signer','${T0}','admin',NULL),('u3','d1','viewer','${T0}','admin',NULL);
    INSERT INTO bot_binding VALUES ('bb1','d1','b.triage','o1','active',NULL,'${T0}');
    INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES
      ('feishu','ou_u1','d1','u1','${T0}',NULL),('manual','u1','d1','u1','${T0}',NULL),
      ('feishu','ou_u2','d1','u2','${T0}',NULL),('feishu','ou_ret','d1','u3','${T0}',NULL);
  `);
  // 用官方接口造一条真实对象/交接/待签作为克隆模板
  const { createObject, handoff } = await import('../../bridge/src/lib.mjs');
  const co = createObject(db, ontology, { org_id: 'u1', domain_id: 'd1' }, { object_ref: 'ref-template', domain_id: 'd1', object_type: 'dev-task', summary: '模板' });
  assert.equal(co.ok, true, JSON.stringify(co));
  assert.equal((await handoff(db, ontology, { org_id: 'u1', domain_id: 'd1', task_id: 'task-tpl' }, { object_ref: 'ref-template', action_id: 'reroute', to: 'b.triage', verdict: 'pass', expected_version: 1, summary: '改派' })).ok, true);
  assert.equal((await handoff(db, ontology, { bot_id: 'b.triage', domain_id: 'd1', task_id: 'task-tpl' }, { object_ref: 'ref-template', action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 2, summary: '送审' })).ok, true);

  const tplObj = db.prepare('SELECT * FROM object_state WHERE object_ref=?').get('ref-template');
  const tplHo = db.prepare("SELECT * FROM handoff_record WHERE task_id='task-tpl' AND to_kind='org'").get();
  const tplAp = db.prepare('SELECT * FROM approval WHERE target_id=?').get('task-tpl');
  db.exec("DELETE FROM approval; DELETE FROM handoff_record; DELETE FROM task_link; DELETE FROM session_link; DELETE FROM object_state;");
  // 清完业务行后按干净 task 批量造场景数据
  let seq = 0;
  const now = Date.now();
  const isoAgo = (ms) => new Date(now - ms).toISOString();

  const addCase = ({ taskId, ref, objectType, aps }) => {
    const versions = aps.map((a, i) => a.version ?? (3 + (i + 1) * 2));
    const objVer = versions.at(-1);
    const obj = { ...tplObj, object_ref: ref, object_type: objectType, state: aps.some((a) => a.outcome === null) ? 'pending_sign' : 'assigned', version: objVer, updated_at: isoAgo(3600e3) };
    insertByObj(db, 'object_state', obj);
    for (const v of versions) {
      const ho = { ...tplHo, receipt_id: `rc_${taskId}_${v}`, seq: ++seq, task_id: taskId, object_ref: ref, version_before: v - 1, version_after: v, ts: isoAgo(3600e3), summary: '送审模板' };
      insertByObj(db, 'handoff_record', ho);
    }
    aps.forEach((a, i) => {
      const apSeq = ++seq;
      insertByObj(db, 'approval', {
        ...tplAp,
        approval_id: a.id || `ap_${apSeq}`,
        seq: apSeq,
        target_id: taskId,
        version_before: versions[i],
        requested_at: a.requested_at || isoAgo(7200e3),
        decided_at: a.outcome === null ? null : (a.decided_at || isoAgo(3600e3)),
        outcome: a.outcome,
        reason_code: a.reason_code ?? null,
        reason_text: a.reason_text ?? null,
      });
    });
  };

  // task-d1：1 reject(TESTS_FAIL) + 1 accept → 非一次过
  addCase({ taskId: 'task-d1', ref: 'ref-d1', objectType: 'dev-task', aps: [
    { id: 'ap_d1_rej', outcome: 'reject', reason_code: 'TESTS_FAIL', reason_text: '单测红', decided_at: isoAgo(5 * 3600e3) },
    { id: 'ap_d1_acc', outcome: 'accept', decided_at: isoAgo(4 * 3600e3) },
  ] });
  // task-d2：干净 accept → 一次过
  addCase({ taskId: 'task-d2', ref: 'ref-d2', objectType: 'dev-task', aps: [{ id: 'ap_d2_acc', outcome: 'accept' }] });
  // task-r1：TESTS_FAIL + SIGNER_REJECTED 后 accept → 一次过 0、返工 2
  addCase({ taskId: 'task-r1', ref: 'ref-r1', objectType: 'release-batch', aps: [
    { id: 'ap_r1_t', outcome: 'reject', reason_code: 'TESTS_FAIL', decided_at: isoAgo(8 * 3600e3) },
    { id: 'ap_r1_s', outcome: 'reject', reason_code: 'SIGNER_REJECTED', decided_at: isoAgo(7 * 3600e3) },
    { id: 'ap_r1_a', outcome: 'accept', decided_at: isoAgo(6 * 3600e3) },
  ] });
  // 一张待签 pending + 一张 60 天前历史 REVIEW_FAIL
  addCase({ taskId: 'task-pend', ref: 'ref-pend', objectType: 'rule-change', aps: [{ id: 'ap_pending', outcome: null }] });
  addCase({ taskId: 'task-old', ref: 'ref-old', objectType: 'dev-task', aps: [
    { id: 'ap_old', outcome: 'reject', reason_code: 'REVIEW_FAIL', requested_at: isoAgo(60 * 86400e3), decided_at: isoAgo(60 * 86400e3) },
  ] });

  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();

  const envFile = path.join(dir, 'env');
  fs.writeFileSync(envFile, `export SOFAGENT_TOKEN_SECRET="unit-env-secret-abcdef0123456789"\nMALICIOUS=$(touch ${dir}/pwned)\nPLAIN=abc\n`, { mode: 0o600 });
  return { dir, dbPath, labelsDb, envFile };
}

const sha256File = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

test('parseEnvText 纯文本解析：引号、export、命令替换字面不执行', () => {
  const r = parseEnvText('A="hello"\nexport B=world\n# 注释\nC=$(echo bad)\nBAD LINE\n');
  assert.deepEqual(r, { A: 'hello', B: 'world', C: '$(echo bad)' });
});

test('stats 只读聚合正确：原表与补标两口径分离、SIGNER_REJECTED 单列通用标注、一次通过率与返工口径正确且 sha 不变', async () => {
  const e = await makeFixtureDb();
  const beforeSha = sha256File(e.dbPath);
  const s = computeStats({ consoleDb: e.dbPath, labelsDb: e.labelsDb, days: 30 });
  assert.equal(s.ok, true, JSON.stringify(s));
  assert.equal(s.total, 7); // 30 天窗口内 6 已决 + 1 待签；60 天前的 REVIEW_FAIL 不在窗口
  assert.equal(s.accept, 3);
  assert.equal(s.reject, 3);
  assert.equal(s.pending, 1);
  assert.deepEqual(s.nativeReasons.map((x) => [x.code, x.count]), [['TESTS_FAIL', 2], ['SIGNER_REJECTED', 1]]);
  assert.equal(s.nativeReasons[1].tag, '通用/未细分');
  assert.deepEqual(s.labeledReasons, []); // labels.db 尚不存在
  assert.equal(fs.existsSync(e.labelsDb), false, 'stats 绝不创建 labels.db');
  assert.deepEqual(s.byObjectType['dev-task'], { denominator_tasks: 2, numerator_first_pass_tasks: 1, first_pass_rate: 0.5, avg_rework_count: 0.5 });
  assert.deepEqual(s.byObjectType['release-batch'], { denominator_tasks: 1, numerator_first_pass_tasks: 0, first_pass_rate: 0, avg_rework_count: 2 });
  assert.equal(s.overall.numerator_first_pass_tasks, 1);
  assert.equal(s.overall.denominator_tasks, 3);
  assert.equal(sha256File(e.dbPath), beforeSha, 'stats 后主仓库文件 sha 不变');

  const allS = computeStats({ consoleDb: e.dbPath, labelsDb: e.labelsDb, all: true });
  assert.equal(allS.reject, 4);
  assert.ok(allS.nativeReasons.some((r) => r.code === 'REVIEW_FAIL' && r.count === 1));

  // 人工补标只写 labels.db，不改主表原值；stats 两口径分开（label 前只读校验 approval_id 存在与八码闭集）
  const l = labelApproval({ consoleDb: e.dbPath, approvalId: 'ap_r1_s', code: 'DOC_DRIFT', note: '实际是文档没同步', labelsDb: e.labelsDb });
  assert.equal(l.ok, true);
  const s2 = computeStats({ consoleDb: e.dbPath, labelsDb: e.labelsDb, days: 30 });
  assert.deepEqual(s2.nativeReasons, s.nativeReasons, '补标不冒充也不改变原表 reason_code 统计');
  assert.deepEqual(s2.labeledReasons, [{ code: 'DOC_DRIFT', count: 1 }]);
  const mainRow = new DatabaseSync(e.dbPath, { readOnly: true }).prepare('SELECT reason_code FROM approval WHERE approval_id=?').get('ap_r1_s');
  assert.equal(mainRow.reason_code, 'SIGNER_REJECTED');
  assert.match(formatStatsText(s2), /人工补标分布/);

  // 非法 reason_code 被 label 拦截且不建库
  const bad = labelApproval({ approvalId: 'ap_r1_s', code: 'bad-code', note: 'x', labelsDb: path.join(e.dir, 'never.db') });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'INVALID_REASON_CODE');
  assert.equal(fs.existsSync(path.join(e.dir, 'never.db')), false);
});

test('propose：默认零写库只出提案；--create-draft 经 createObject 建 rule-change draft 且防撞车、不 submit 不发卡', async () => {
  const e = await makeFixtureDb();
  const beforeSha = sha256File(e.dbPath);
  const r0 = runPropose({ consoleDb: e.dbPath, labelsDb: e.labelsDb, ontology: ontologyFile, days: 30 });
  assert.equal(r0.ok, true);
  assert.equal(r0.found, true);
  assert.equal(r0.code, 'TESTS_FAIL');
  assert.equal(r0.created, false);
  assert.match(r0.draftText, /rule-change/);
  assert.match(r0.draftText, /老板审批/);
  assert.equal(sha256File(e.dbPath), beforeSha, '默认 propose 零数据库写入');

  const r1 = runPropose({ consoleDb: e.dbPath, labelsDb: e.labelsDb, ontology: ontologyFile, days: 30, createDraft: true });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(r1.created, true);
  assert.equal(r1.object_type, 'rule-change');
  assert.equal(r1.state, 'draft');
  assert.equal(r1.object_ref, 'rule-change:reject-gate:TESTS_FAIL');

  const db = new DatabaseSync(e.dbPath, { readOnly: true });
  const row = db.prepare('SELECT object_type, state FROM object_state WHERE object_ref=?').get(r1.object_ref);
  assert.deepEqual({ ...row }, { object_type: 'rule-change', state: 'draft' });
  assert.equal(db.prepare('SELECT count(*) AS n FROM approval').get().n, 8, '建草稿绝不新增 approval');
  db.close();

  const r2 = runPropose({ consoleDb: e.dbPath, labelsDb: e.labelsDb, ontology: ontologyFile, days: 30, createDraft: true });
  assert.equal(r2.ok, true);
  assert.equal(r2.created, false);
  assert.equal(r2.existed, true);
  assert.match(r2.message, /已存在同名草稿（未新建）/);

  // CLI 重跑已存在草稿：stdout 明示「已存在同名草稿（未新建）」且 created=false
  let cliOut = '';
  const ow2 = process.stdout.write;
  process.stdout.write = (s) => { cliOut += s; return true; };
  let cliRc;
  try { cliRc = await main(['propose', '--console-db', e.dbPath, '--ontology', ontologyFile, '--create-draft']); } finally { process.stdout.write = ow2; }
  assert.equal(cliRc, 0);
  assert.match(cliOut, /已存在同名草稿（未新建）/);
  assert.ok(cliOut.includes('"created":false') && cliOut.includes('"existed":true'));

  // 旧本体缺 rule-change 类型时官方 createObject 拦截，绝不回落 tech-dev 脏写
  const oldExp = JSON.parse(fs.readFileSync(ontologyFile, 'utf8'));
  oldExp.objects = oldExp.objects.filter((o) => o.object_id !== 'rule-change');
  const oldOntoFile = path.join(e.dir, 'old-export.json');
  fs.writeFileSync(oldOntoFile, JSON.stringify(oldExp));
  const eFresh = await makeFixtureDb(); // 用无同名草稿的新库确保走到 createObject
  const rOld = runPropose({ consoleDb: eFresh.dbPath, ontology: oldOntoFile, days: 30, createDraft: true });
  assert.equal(rOld.ok, false, JSON.stringify(rOld));
  assert.equal(rOld.created, false);
  const chkOld = new DatabaseSync(eFresh.dbPath, { readOnly: true });
  assert.equal(chkOld.prepare("SELECT count(*) AS n FROM object_state WHERE object_ref LIKE 'rule-change:%'").get().n, 0, '旧本体拦截后零脏写');
  chkOld.close();

  const noData = buildProposal({ nativeReasons: [{ code: 'SIGNER_REJECTED', count: 5 }], range: { days: 30 }, reject: 5 });
  assert.equal(noData.found, false);
  assert.match(noData.text, /暂无足够退回数据提炼判据/);
});

test('reject：非法码本地拦截零请求；合法码用 signer 本人 token 调官方 URL 且不泄漏 token/secret；闭集拒绝与身份反例退出非零', async () => {
  const e = await makeFixtureDb();
  let calls = [];
  const okFetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ ok: true, state_after: 'assigned', next: { queued_dispatch: 'b.triage' }, receipt_id: 'rc_test' }) };
  };

  // 非法码：fetch 一次都不调（含形态合法但不在八码闭集）
  const bad = await runReject({ consoleDb: e.dbPath, envFile: e.envFile, approvalId: 'ap_pending', code: 'tests_fail', fetchImpl: okFetch });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'INVALID_REASON_CODE');
  const badClosed = await runReject({ consoleDb: e.dbPath, envFile: e.envFile, approvalId: 'ap_pending', code: 'NOT_A_REAL_CODE', fetchImpl: okFetch, logger: () => {} });
  assert.equal(badClosed.code, 'INVALID_REASON_CODE');
  assert.equal(calls.length, 0);

  // R1-21-6 非回环 / 带凭据 / https 目标 URL 一律 INVALID_URL 且 fetch 0 次调用
  for (const badUrl of [
    'http://203.0.113.9:8787',
    'http://evil.example.com:8787',
    'http://user:pass@127.0.0.1:18787',
    'https://127.0.0.1:18787',
  ]) {
    const r = await runReject({ consoleDb: e.dbPath, envFile: e.envFile, approvalId: 'ap_pending', code: 'TESTS_FAIL', url: badUrl, fetchImpl: okFetch, logger: () => {} });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'INVALID_URL', badUrl);
  }
  const envUrlBad = await runReject({ consoleDb: e.dbPath, envFile: e.envFile, approvalId: 'ap_pending', code: 'TESTS_FAIL', envLike: { STATION_CONSOLE_URL: 'http://198.51.100.7:8787' }, fetchImpl: okFetch, logger: () => {} });
  assert.equal(envUrlBad.code, 'INVALID_URL');
  assert.equal(calls.length, 0);
  let warnMsg = '';
  const goodLocal = await runReject({ consoleDb: e.dbPath, envFile: e.envFile, approvalId: 'ap_pending', code: 'TESTS_FAIL', url: 'http://localhost:18787', fetchImpl: okFetch, logger: (m) => { warnMsg = m; } });
  assert.equal(goodLocal.ok, true, JSON.stringify(goodLocal));
  assert.match(warnMsg, /将以待签人 u1 本人身份退回 approval ap_pending 并落账归属本人/);
  calls.length = 0;

  // 主签 u1 的待签正常走通
  const good = await runReject({ consoleDb: e.dbPath, envFile: e.envFile, approvalId: 'ap_pending', code: 'TESTS_FAIL', text: '缺测试证据', url: 'http://127.0.0.1:18787', fetchImpl: okFetch });
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(good.signer_org_id, 'u1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:18787/v1/reject');
  const sentToken = calls[0].init.headers.authorization.replace(/^Bearer /, '');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.reason_code, 'TESTS_FAIL');
  assert.equal(body.summary, '缺测试证据');
  assert.equal(body.version, 5);
  // 用独立只读连接验签：token 确属 signer_org_id = u1
  const prevSec = process.env.SOFAGENT_TOKEN_SECRET;
  process.env.SOFAGENT_TOKEN_SECRET = 'unit-env-secret-abcdef0123456789';
  const vdb = new DatabaseSync(e.dbPath, { readOnly: true });
  const vr = verifyToken(vdb, sentToken);
  vdb.close();
  process.env.SOFAGENT_TOKEN_SECRET = prevSec;
  assert.equal(vr.ok, true, JSON.stringify(vr));
  assert.equal(vr.claims.org_id, 'u1');
  const raw = fs.readFileSync(e.envFile, 'utf8');
  assert.ok(!JSON.stringify(good).includes(sentToken), '回执不含 token');
  assert.ok(!JSON.stringify(good).includes('unit-env-secret-abcdef0123456789'));

  // 通过 main 捕获 stdout/stderr：输出绝不泄漏 token 或 secret
  let outBuf = '', errBuf = '';
  const ow = process.stdout.write, ew = process.stderr.write;
  process.stdout.write = (s) => { outBuf += s; return true; };
  process.stderr.write = (s) => { errBuf += s; return true; };
  let rcOk, rcClosedSet, rcBad;
  try {
    rcOk = await main(['reject', '--console-db', e.dbPath, '--env-file', e.envFile, '--approval', 'ap_pending', '--code', 'DOC_DRIFT', '--text', '文档漂移', '--url', 'http://127.0.0.1:18787'], { fetchImpl: okFetch, logger: () => {} });
    rcBad = await main(['reject', '--console-db', e.dbPath, '--env-file', e.envFile, '--approval', 'ap_pending', '--code', 'lower_bad'], { fetchImpl: okFetch, logger: () => {} });
    // 本体闭集拒绝（形态合法但不在八码闭集，如 WRONG_OWNER 不在新闭集）
    rcClosedSet = await main(['reject', '--console-db', e.dbPath, '--env-file', e.envFile, '--approval', 'ap_pending', '--code', 'WRONG_OWNER', '--url', 'http://127.0.0.1:18787'], {
      fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ ok: false, error: { code: 'INVALID_ARG', message: 'reason_code 不在本体拒因闭集内' } }) }),
    });
  } finally {
    process.stdout.write = ow;
    process.stderr.write = ew;
  }
  assert.equal(rcOk, 0);
  assert.equal(rcBad, 1);
  assert.equal(rcClosedSet, 1);
  for (const text of [outBuf, errBuf]) {
    assert.ok(!text.includes(sentToken), 'CLI 输出不含 token');
    assert.ok(!text.includes('unit-env-secret-abcdef0123456789'), 'CLI 输出不含 SOFAGENT_TOKEN_SECRET');
  }
  assert.match(errBuf, /INVALID_ARG|reason_code/);

  // 闭集测试后 ap_pending 已被上方 okFetch mock 标为成功但库内 outcome 仍为 null（mock 不改库），再验非待签拒绝
  const db = new DatabaseSync(e.dbPath);
  db.prepare("UPDATE approval SET outcome='accept' WHERE approval_id='ap_d1_acc'").run();
  db.close();
  const again = await runReject({ consoleDb: e.dbPath, envFile: e.envFile, approvalId: 'ap_d1_acc', code: 'TESTS_FAIL', fetchImpl: okFetch });
  assert.equal(again.ok, false);
  assert.equal(again.code, 'ALREADY_DECIDED');

  // main reject 外域 URL 退出码非零且 fetch 0 调用
  let extFetchCalls = 0;
  const ow3 = process.stdout.write, ew3 = process.stderr.write;
  process.stdout.write = () => true; process.stderr.write = () => true;
  let rcExt;
  try {
    rcExt = await main(['reject', '--console-db', e.dbPath, '--env-file', e.envFile, '--approval', 'ap_pending', '--code', 'TESTS_FAIL', '--url', 'http://203.0.113.99:8787'], { fetchImpl: async () => { extFetchCalls++; } });
  } finally { process.stdout.write = ow3; process.stderr.write = ew3; }
  assert.equal(rcExt, 1);
  assert.equal(extFetchCalls, 0);
});

test('R1-21-6 label 拒幽灵 approval_id 与闭集外原因码（不写 labels.db、CLI 非零）；stats 样本回落 handoff_record.summary 并标来源', async () => {
  assert.equal(OPC_REASON_CODES.length, 8);
  const e = await makeFixtureDb();
  const lGhost = labelApproval({ consoleDb: e.dbPath, approvalId: 'ap_ghost_999', code: 'TESTS_FAIL', labelsDb: e.labelsDb });
  assert.equal(lGhost.ok, false);
  assert.equal(lGhost.code, 'APPROVAL_NOT_FOUND');
  assert.equal(fs.existsSync(e.labelsDb), false, '幽灵 approval 不创建 labels.db');

  const lBadCode = labelApproval({ consoleDb: e.dbPath, approvalId: 'ap_pending', code: 'NOT_A_REAL_CODE', labelsDb: e.labelsDb });
  assert.equal(lBadCode.ok, false);
  assert.equal(lBadCode.code, 'INVALID_REASON_CODE');
  assert.equal(fs.existsSync(e.labelsDb), false, '闭集外原因码不写 labels.db');

  const ow = process.stdout.write, ew = process.stderr.write;
  process.stdout.write = () => true; process.stderr.write = () => true;
  let rc1, rc2;
  try {
    rc1 = await main(['label', '--console-db', e.dbPath, '--labels-db', e.labelsDb, '--approval', 'ap_no_such', '--code', 'TESTS_FAIL']);
    rc2 = await main(['label', '--console-db', e.dbPath, '--labels-db', e.labelsDb, '--approval', 'ap_pending', '--code', 'NOT_A_REAL_CODE']);
  } finally { process.stdout.write = ow; process.stderr.write = ew; }
  assert.equal(rc1, 1);
  assert.equal(rc2, 1);
  assert.equal(fs.existsSync(e.labelsDb), false);

  // stats 样本：ap_r1_t（TESTS_FAIL）reason_text 为空 → 取 handoff_record.summary；ap_d1_rej reason_text 非空优先用并标来源
  const db = new DatabaseSync(e.dbPath);
  const tplHo = db.prepare('SELECT * FROM handoff_record LIMIT 1').get();
  const nextSeq = db.prepare('SELECT max(seq) AS m FROM handoff_record').get().m + 1;
  db.prepare(`INSERT INTO handoff_record (${Object.keys(tplHo).join(',')}) VALUES (${Object.keys(tplHo).map(() => '?').join(',')})`)
    .run(...Object.keys(tplHo).map((k) => ({
      ...tplHo, receipt_id: 'rc_reject_summary_sample', seq: nextSeq, task_id: 'task-r1', object_ref: 'ref-r1',
      verdict: 'reject', reason_code: 'TESTS_FAIL', summary: '退回证据：跑 node --test 退出码 1，缺接口挂载证明',
      version_before: 200, version_after: 201, state_before: 'pending_sign', state_after: 'assigned',
    })[k]));
  // runReject 版本锚点反例：插入同 task/version_after 但 domain_id 不同且 verdict=reject 的更高 seq 干扰行，正确 SQL 须忽略它
  const apRow = db.prepare("SELECT * FROM approval WHERE approval_id='ap_pending'").get();
  db.prepare("INSERT INTO domain (domain_id, name, org_root_id, created_at) VALUES ('d2', '二域', NULL, ?)").run(apRow.requested_at);
  db.prepare(`INSERT INTO handoff_record (${Object.keys(tplHo).join(',')}) VALUES (${Object.keys(tplHo).map(() => '?').join(',')})`)
    .run(...Object.keys(tplHo).map((k) => ({
      ...tplHo, receipt_id: 'rc_decoy_handoff', seq: nextSeq + 1, domain_id: 'd2', task_id: apRow.target_id, object_ref: 'ref-decoy-other',
      verdict: 'reject', reason_code: 'TESTS_FAIL', summary: '干扰行不应被版本查询选中',
      version_before: 500, version_after: 501, state_before: 'pending_sign', state_after: 'assigned',
    })[k]));
  db.prepare('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();

  const s = computeStats({ consoleDb: e.dbPath, labelsDb: e.labelsDb, days: 30 });
  assert.equal(s.ok, true, JSON.stringify(s));
  const testsFail = s.nativeReasons.find((r) => r.code === 'TESTS_FAIL');
  assert.ok(testsFail.samples.some((x) => x.source === 'handoff_record.summary' && x.text.includes('退回证据：跑 node --test 退出码 1')), JSON.stringify(testsFail.samples));
  const testsFailD1 = s.nativeReasons.find((r) => r.code === 'TESTS_FAIL');
  assert.ok(testsFailD1.samples.some((x) => x.source === 'approval.reason_text' && x.text === '单测红'));

  // 版本查询带 domain_id 与 verdict='pass'：干扰行 seq 更高也不影响锚定正确送审版本 5
  let sentBody = null;
  const vr = await runReject({
    consoleDb: e.dbPath, envFile: e.envFile, approvalId: 'ap_pending', code: 'TESTS_FAIL',
    url: 'http://127.0.0.1:18787', logger: () => {},
    fetchImpl: async (url, init) => { sentBody = JSON.parse(init.body); return { ok: true, status: 200, json: async () => ({ ok: true }) }; },
  });
  assert.equal(vr.ok, true, JSON.stringify(vr));
  assert.equal(sentBody.version, 5);
});

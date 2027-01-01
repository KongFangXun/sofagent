// apps/channel-dsh/test/bridge-http-hold.test.mjs · 卡 B：HTTP-on 确定性 403 / 已派发任务 404 静默冷却（含 S3 返修口径）
// 覆盖：403 no_grant 冷却与零调用早退/整点边界到期重试/跨进程 state.json 恢复/inode+mtime 不变；_held 日志过滤后缀；
// 瞬时错误（401/TOKEN_EXPIRED/status:0 PERMISSION_DENIED/网络错/500/非忙 503）与 TASK_BUSY 不进冷却；
// 写口 taskMissing 标记（精确上游「task 不存在」）404 冷却与原 step 保留、首轮去重告警（多轮循环最多 1 次）；
// 写侧 httpForbidden（HTTP 403 PERMISSION_DENIED）进 no_grant 冷却、tokenProvider status:0 错不冷却；
// 读侧 NOT_FOUND 与 status:0 PERMISSION_DENIED 不冷却、对象 asLib PERMISSION_DENIED 按透传 status===403 严判；
// 真 createConsoleHttpClient + 本地 node:http server 全链路（路由 404 vs task 不存在 404 vs 写口 403）；
// STATION_HTTP_FAIL_HOLD_MS=0 关闭；off 完全无视 hold。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';
delete process.env.STATION_BRIDGE_HTTP;
delete process.env.STATION_HTTP_FAIL_HOLD_MS;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-http-hold-'));
// off 直连 s1a writer 桩（不入仓，只落临时 s1a.db），确保任何 off 测试绝不碰真实库
const stub = path.join(tmp, 'task-writer-stub.cjs');
fs.writeFileSync(stub, `
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
let seq = 0;
function open(env) {
  const db = new DatabaseSync(path.join(env.S1A_HOME, 's1a.db'));
  db.exec('CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner TEXT NOT NULL, idempotency_key TEXT NOT NULL, status TEXT NOT NULL, domain TEXT NOT NULL, trigger_id TEXT NOT NULL, result TEXT, payload_digest TEXT NOT NULL, acceptance_when TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (tenant_id, owner, idempotency_key))');
  return db;
}
exports.createTask = function (o) {
  const db = open(o.env);
  try {
    const ex = db.prepare('SELECT id FROM tasks WHERE tenant_id=? AND owner=? AND idempotency_key=?').get(o.tenantId, o.owner, o.idempotencyKey);
    if (ex) return { id: ex.id, inserted: false };
    const id = 'ULID_HOLD_' + String(++seq).padStart(4, '0');
    const now = new Date().toISOString();
    db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(id, o.tenantId, o.owner, o.idempotencyKey, 'pending', o.domain, o.triggerId, null, o.payloadDigest, o.acceptanceWhen, now, now);
    return { id, inserted: true };
  } finally { db.close(); }
};
exports.transition = function (id, status, opts) { const db = open(opts.env); try { db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run(status, new Date().toISOString(), id); return { id, to: status }; } finally { db.close(); } };
exports.setResult = function (id, result, opts) { const db = open(opts.env); try { db.prepare('UPDATE tasks SET result=?, updated_at=? WHERE id=?').run(JSON.stringify(result), new Date().toISOString(), id); return { id }; } finally { db.close(); } };
`);
process.env.S1A_WRITER_PATH = stub;

const { openDb } = await import('../../bridge/src/lib.mjs');
const { loadOntology } = await import('../../bridge/src/ontology.mjs');
const { ports } = await import('../../bridge/src/ports.mjs');
const { readOntologyMeta } = await import('../../console/src/ontology-meta.mjs');
const { syncTicket, makeHttpTaskWriter } = await import('../src/ledger-bridge.mjs');
const { createConsoleHttpClient, ConsoleHttpError } = await import('../src/console-http-client.mjs');

ports.gate.check = async () => ({ allow: true, code: 'GATE_TEST_PASS', reason: 'unit gate', retryable: false });
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const ONTOLOGY_FILE = path.join(REPO, 'ontology/export.json');
const ONTOLOGY = loadOntology(ONTOLOGY_FILE);
const ONTOLOGY_META = readOntologyMeta(ONTOLOGY_FILE);
const DEFAULT_HOLD_MS = 1800000;

function mkTicket(id) {
  return { id, title: `hold ${id}`, mandate: { actor: { source: 'manual', id: 'u1' } }, execution: { directory: `/work/${id}` } };
}

function httpErr({ status, code, message, retryable }) {
  const e = new Error(message || code || 'http error');
  if (status !== undefined) e.status = status;
  if (code !== undefined) e.code = code;
  if (retryable !== undefined) e.retryable = retryable;
  return e;
}

function mkCase(name, { preState = null, httpEnv = { STATION_BRIDGE_HTTP: '1' }, nowStart = 1700000000000, alertChat = false } = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, `${name}-`));
  const statePath = path.join(dir, 'state.json');
  const s1aHome = path.join(dir, 's1a');
  fs.mkdirSync(s1aHome, { recursive: true });
  if (preState) fs.writeFileSync(statePath, JSON.stringify({ tickets: preState }, null, 2));
  const cfg = { statePath, domainId: 'd1', s1aHome, objectType: 'ticket', ontology: ONTOLOGY_FILE, consoleDb: path.join(dir, 'must-not-open-console.db') };
  let clock = nowStart;
  const alerts = [];
  const env = {
    ...process.env, S1A_HOME: s1aHome, ...httpEnv,
    ...(alertChat ? { STATION_ALERT_ENABLED: 'on', STATION_ALERT_CHAT_ID: 'oc_test_hold_unit' } : { STATION_ALERT_ENABLED: 'off' }),
  };
  const run = (ticket, httpClient, extra = {}) => syncTicket(ticket, {
    httpClient, ontology: ONTOLOGY, skipCard: true, s1aHome, s1aEnv: { ...env },
    nowMs: () => clock, cfg,
    sendFeishuTextAlert: async (text) => { alerts.push(text); return { ok: true, messageId: 'om_test_' + alerts.length }; },
    ...extra,
  });
  const readDisk = () => (fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : { tickets: {} });
  const recOnDisk = (id) => readDisk().tickets?.[id] || null;
  const fileSig = () => { const s = fs.statSync(statePath); return { ino: s.ino, mtimeMs: s.mtimeMs, raw: fs.readFileSync(statePath, 'utf8') }; };
  return { dir, statePath, cfg, run, readDisk, recOnDisk, fileSig, alerts, setNow: (v) => { clock = v; }, getNow: () => clock };
}

/** 计数全录的 HTTP-on mock；override 未自行 push 的自动补同名计数 */
function mkHttpMock(overrides = {}) {
  const calls = [];
  const count = (name) => calls.filter((c) => c === name || c.startsWith(name + ':')).length;
  const total = () => calls.length;
  const mock = {
    calls, count, total,
    async getOntologyMeta() { calls.push('getOntologyMeta'); return { ...ONTOLOGY_META }; },
    async readIdentity() { calls.push('readIdentity'); return { org_id: 'o1', domain_id: 'd1', retired_at: null }; },
    async readOrgNode(id) { calls.push('readOrgNode'); return { org_id: id, domain_id: 'd1', retired_at: null }; },
    async readRoleGrant() { calls.push('readRoleGrant'); return ['signer']; },
    async readTaskLink() { calls.push('readTaskLink'); return null; },
    async getObject(ref) { calls.push('getObject'); return { ok: true, object_ref: ref, state: 'pending_sign', version: 2 }; },
    async getObjectView(ref) { calls.push('getObjectView'); return { state: 'pending_sign', version: 2 }; },
    async readApproval() { calls.push('readApproval'); return null; },
    async createTask() { calls.push('createTask'); return { ok: true, id: 'T-NEW', inserted: true, tenant_id: 'o1' }; },
    async transitionTask(id) { calls.push('transitionTask'); return { ok: true, id }; },
    async setResult(id) { calls.push('setResult'); return { ok: true, id, result_bytes: 2 }; },
    async getTask(taskId) { calls.push('getTask'); return { id: taskId, tenant_id: 'o1', status: 'awaiting_human', result: null }; },
    ...overrides,
  };
  for (const k of Object.keys(overrides)) {
    if (typeof mock[k] === 'function' && !String(mock[k]).includes(`calls.push('${k}')`)) {
      const fn = mock[k];
      mock[k] = async (...args) => { calls.push(k); return fn(...args); };
    }
  }
  return mock;
}

const submittedPre = (id) => ({ dispatched: true, taskId: 'T-1', tenantId: 'o1', step: 'submitted', objectRef: `/work/${id}`, mode: 'live' });

// ── 1. 读侧 403 no_grant 冷却、零调用早退、inode/mtime 不变、跨进程生效、到期重试
test('1. 403 PERMISSION_DENIED 读侧失败 → 第1轮 rejected_no_grant 落盘；2/3轮零调用 http_no_grant_held 且 state.json inode/mtime 不变、0 告警；跨进程仍生效；到期重试再冷却', async () => {
  const c = mkCase('t1', { alertChat: true });
  let now = 1800000000000;
  c.setNow(now);
  const ticket = mkTicket('tk-hold-1');
  const mock = mkHttpMock({
    readRoleGrant: async () => { throw httpErr({ status: 403, code: 'PERMISSION_DENIED' }); },
  });
  const r1 = await c.run(ticket, mock);
  assert.equal(r1.stage, 'rejected_no_grant');
  assert.equal(r1.code, 'IDENTITY_NO_GRANT');
  const after1 = { total: mock.total(), meta: mock.count('getOntologyMeta'), grant: mock.count('readRoleGrant') };
  assert.equal(after1.grant, 1);
  assert.equal(after1.meta, 1);
  const diskRec = c.recOnDisk(ticket.id);
  assert.equal(diskRec.httpHoldKind, 'no_grant');
  assert.equal(diskRec.httpHoldUntil, now + DEFAULT_HOLD_MS);
  assert.equal(diskRec.httpHoldCode, 'PERMISSION_DENIED');
  assert.equal(diskRec.step, undefined);
  const sig1 = c.fileSig();

  for (let i = 0; i < 2; i++) {
    const rh = await c.run(ticket, mock);
    assert.equal(rh.stage, 'http_no_grant_held');
    assert.equal(/_held$/.test(rh.stage), true);
    assert.equal(rh.code, 'PERMISSION_DENIED');
    assert.equal(rh.deduped, true);
    assert.equal(rh.hold_until, now + DEFAULT_HOLD_MS);
  }
  assert.equal(mock.total(), after1.total, '冷却期所有 HTTP 方法调用计数零增长');
  assert.equal(mock.count('getOntologyMeta'), after1.meta, 'getOntologyMeta 零新增');
  assert.deepEqual(c.fileSig(), sig1, '早退严禁 persistRec：inode / mtimeMs / 文件内容完全不变');
  assert.equal(c.alerts.length, 0, 'no_grant 早退不调 emitStationAlert 发告警');

  const freshState = JSON.parse(fs.readFileSync(c.statePath, 'utf8'));
  const rhRestart = await c.run(ticket, mock, { state: freshState });
  assert.equal(rhRestart.stage, 'http_no_grant_held');
  assert.equal(mock.total(), after1.total);
  assert.deepEqual(c.fileSig(), sig1);

  now = now + DEFAULT_HOLD_MS + 1;
  c.setNow(now);
  const r4 = await c.run(ticket, mock);
  assert.equal(r4.stage, 'rejected_no_grant');
  assert.equal(mock.count('readRoleGrant'), after1.grant + 1);
  assert.equal(mock.count('getOntologyMeta'), after1.meta + 1);
  assert.equal(c.recOnDisk(ticket.id).httpHoldUntil, now + DEFAULT_HOLD_MS);
});

test('1b. STATION_HTTP_FAIL_HOLD_MS 默认值与非法值安全回落 1800000', async () => {
  for (const bad of [undefined, 'abc', '-5', '1.5', 'Infinity']) {
    const c = mkCase('def-hold', { httpEnv: { STATION_BRIDGE_HTTP: '1', ...(bad === undefined ? {} : { STATION_HTTP_FAIL_HOLD_MS: bad }) } });
    const mock = mkHttpMock({ readRoleGrant: async () => { throw httpErr({ status: 403, code: 'PERMISSION_DENIED' }); } });
    await c.run(mkTicket('tk-def'), mock);
    assert.equal(c.recOnDisk('tk-def').httpHoldUntil, c.getNow() + DEFAULT_HOLD_MS, `raw=${bad} 应回落默认 30 分钟`);
  }
});

test('1c. S2 建议1 整点边界：now === httpHoldUntil（恰好相等，不 +1）→ 早退不触发，真实重试 HTTP 计数 +1', async () => {
  const c = mkCase('exact-boundary');
  const t = mkTicket('tk-exact');
  const mock = mkHttpMock({ readRoleGrant: async () => { throw httpErr({ status: 403, code: 'PERMISSION_DENIED' }); } });
  await c.run(t, mock);
  const until = c.recOnDisk(t.id).httpHoldUntil;
  const grantAfter1 = mock.count('readRoleGrant');
  const totalAfter1 = mock.total();
  c.setNow(until - 1);
  assert.equal((await c.run(t, mock)).stage, 'http_no_grant_held');
  assert.equal(mock.total(), totalAfter1);
  c.setNow(until);
  const rEq = await c.run(t, mock);
  assert.equal(rEq.stage, 'rejected_no_grant');
  assert.equal(mock.count('readRoleGrant'), grantAfter1 + 1, 'now===httpHoldUntil 必须真实重试 +1');
});

// ── 2. held stage 均以 _held 结尾
test('2. http_no_grant_held 与 http_task_404_held 都满足 /_held$/（daemon 过滤不刷日志）', () => {
  const daemonFilter = (stage) => !/_held$/.test(String(stage || ''));
  assert.equal(daemonFilter('http_no_grant_held'), false);
  assert.equal(daemonFilter('http_task_404_held'), false);
  assert.equal(daemonFilter('rejected_no_grant'), true);
  assert.equal(daemonFilter('http_task_404'), true);
});

// ── 3. 瞬时/非 403 错误不进冷却（含 status:0 的 PERMISSION_DENIED）
test('3. 401(TOKEN_EXPIRED/UNAUTHORIZED)、status:0 PERMISSION_DENIED、无 status 网络错、500、非忙 503 → 不写 hold，下一轮真实重试', async () => {
  const variants = [
    httpErr({ status: 401, code: 'TOKEN_EXPIRED' }),
    httpErr({ status: 401, code: 'UNAUTHORIZED' }),
    httpErr({ status: 0, code: 'PERMISSION_DENIED' }), // 非 HTTP 403 来源的 PERMISSION_DENIED（如 tokenProvider）绝不进冷却
    httpErr({ code: 'PERMISSION_DENIED' }), // status 缺省同理
    httpErr({ code: 'CONSOLE_HTTP_UNAVAILABLE' }),
    httpErr({ status: 500, code: 'INTERNAL_ERROR' }),
    httpErr({ status: 503, code: 'GATE_UNAVAILABLE' }),
    httpErr({ status: 503, code: 'STATE_CONFLICT', retryable: false }),
  ];
  for (const [i, err] of variants.entries()) {
    const c = mkCase(`transient-${i}`);
    const mock = mkHttpMock({ readRoleGrant: async () => { throw err; } });
    const t = mkTicket(`tk-tr-${i}`);
    const r1 = await c.run(t, mock);
    assert.equal(r1.stage, 'rejected_no_grant', `variant ${i}`);
    assert.equal(c.recOnDisk(t.id)?.httpHoldUntil, undefined, `variant ${i} 不得写 httpHoldUntil`);
    assert.equal(c.recOnDisk(t.id)?.httpHoldKind, undefined);
    const callsAfter1 = mock.total();
    assert.equal(mock.count('readRoleGrant'), 1);
    const r2 = await c.run(t, mock);
    assert.equal(r2.stage, 'rejected_no_grant', `variant ${i} 第2轮仍原口径`);
    assert.equal(mock.count('readRoleGrant'), 2, `variant ${i} 第2轮真实重发 HTTP`);
    assert.ok(mock.total() > callsAfter1, `variant ${i} 总 HTTP 调用数增长`);
    assert.equal(c.recOnDisk(t.id)?.httpHoldUntil, undefined);
  }
});

test('3b. 对象读 httpGetObject 按透传 status 单判：仅 status:403 的 PERMISSION_DENIED 进冷却；status:0/缺省 status 不冷却；503 STATE_CONFLICT 保留 status 且 busy 优先', async () => {
  for (const badStatus of [undefined, 0]) {
    const c = mkCase('obj-perm-nostatus');
    const mock = mkHttpMock({
      getObject: async () => ({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'denied', ...(badStatus !== undefined ? { status: badStatus } : {}) } }),
    });
    const t = mkTicket('tk-objperm-no');
    assert.equal((await c.run(t, mock)).stage, 'rejected_no_grant');
    assert.equal(c.recOnDisk(t.id)?.httpHoldUntil, undefined);
    const total1 = mock.total();
    assert.equal((await c.run(t, mock)).stage, 'rejected_no_grant');
    assert.ok(mock.total() > total1, '非真 403 下轮真实重试');
  }
  // 真 status:403 → 冷却
  const c = mkCase('obj-perm403');
  const mock = mkHttpMock({
    getObject: async () => ({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'denied', status: 403 } }),
  });
  const t = mkTicket('tk-objperm');
  assert.equal((await c.run(t, mock)).stage, 'rejected_no_grant');
  assert.equal(c.recOnDisk(t.id).httpHoldKind, 'no_grant');
  const total1 = mock.total();
  assert.equal((await c.run(t, mock)).stage, 'http_no_grant_held');
  assert.equal(mock.total(), total1);

  // 对象 asLib 503 STATE_CONFLICT 带 status:503 + retryable:true → busy 分支仍优先 TASK_BUSY，不冷却
  const cb = mkCase('obj-busy');
  const mb = mkHttpMock({ getObject: async () => ({ ok: false, error: { code: 'STATE_CONFLICT', retryable: true, status: 503 } }) });
  const rb = await cb.run(mkTicket('tk-objbusy'), mb);
  assert.equal(rb.code, 'TASK_BUSY');
  assert.equal(cb.recOnDisk('tk-objbusy')?.httpHoldUntil, undefined);
});

// ── 4. TASK_BUSY 不进冷却
test('4. 503 retryable:true STATE_CONFLICT → TASK_BUSY retryable:true 且不写 hold，下轮仍重试', async () => {
  const c = mkCase('busy-503');
  const mock = mkHttpMock({
    readRoleGrant: async () => { throw httpErr({ status: 503, code: 'STATE_CONFLICT', retryable: true }); },
  });
  const t = mkTicket('tk-busy');
  const r1 = await c.run(t, mock);
  assert.equal(r1.stage, 'error');
  assert.equal(r1.code, 'TASK_BUSY');
  assert.equal(r1.retryable, true);
  assert.equal(c.recOnDisk(t.id)?.httpHoldUntil, undefined);
  const r2 = await c.run(t, mock);
  assert.equal(r2.code, 'TASK_BUSY');
  assert.equal(mock.count('readRoleGrant'), 2);
});

// ── 5. 写口 taskMissing 404 冷却、保留 step、首轮去重告警（多轮循环最多 1 次）、held 早退零写盘零告警
test('5. 写口 r.error 精确「task 不存在」（setResult / transitionTask）→ taskMissing 冷却；首轮 1 告警且到期再失败仍只 1 告警；held 零 HTTP 零告警零写盘', async () => {
  const c = mkCase('write-404', { preState: { 'tk-w404': submittedPre('tk-w404') }, alertChat: true });
  const t = mkTicket('tk-w404');
  const mock = mkHttpMock({
    setResult: async () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'task 不存在', retryable: false } }),
  });
  const r1 = await c.run(t, mock);
  assert.equal(r1.stage, 'http_task_404');
  assert.equal(r1.code, 'NOT_FOUND');
  assert.equal(/_held$/.test(r1.stage), false);
  assert.equal(r1.task_id, 'T-1');
  assert.equal(c.alerts.length, 1, '首轮进入 http_task_404 发 1 次告警');
  const rec1 = c.recOnDisk(t.id);
  assert.equal(rec1.step, 'submitted');
  assert.equal(rec1.httpHoldKind, 'task_not_found');
  assert.equal(rec1.httpHoldCode, 'NOT_FOUND');
  assert.equal(rec1.httpTaskAlerted, true);
  assert.equal(rec1.httpHoldUntil, c.getNow() + DEFAULT_HOLD_MS);
  const total1 = mock.total();
  const sig1 = c.fileSig();

  for (let i = 0; i < 3; i++) {
    const rh = await c.run(t, mock);
    assert.equal(rh.stage, 'http_task_404_held');
    assert.equal(/_held$/.test(rh.stage), true);
    assert.equal(rh.task_id, 'T-1');
  }
  assert.equal(mock.total(), total1, '冷却期任何 HTTP（含写口与 digest）零调用');
  assert.equal(c.alerts.length, 1, 'held 早退阶段绝不重复告警');
  assert.deepEqual(c.fileSig(), sig1, 'task 404 held 早退 state.json inode/mtime 不变');
  assert.equal(c.recOnDisk(t.id).step, 'submitted');

  c.setNow(rec1.httpHoldUntil + 1);
  const rRetry = await c.run(t, mock);
  assert.equal(rRetry.stage, 'http_task_404');
  assert.ok(mock.total() > total1, '到期后真实重试写口');
  assert.equal(c.alerts.length, 1, '后续冷却循环仍只 1 条告警（rec.httpTaskAlerted 去重）');
  assert.equal(c.recOnDisk(t.id).httpHoldUntil, rec1.httpHoldUntil + 1 + DEFAULT_HOLD_MS);
  assert.equal(c.recOnDisk(t.id).step, 'submitted');

  // transition 点同样走 taskMissing 冷却（history 模式 setResult 成功、transition 404「task 不存在」）
  const cid = mkCase('write-404-trans', { preState: { 'tk-w404t': { ...submittedPre('tk-w404t'), step: 'history_doing', mode: 'history' } } });
  const mt = mkHttpMock({
    getTask: async (taskId) => ({ id: taskId, tenant_id: 'o1', status: 'running', result: null }),
    transitionTask: async () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'task 不存在' } }),
  });
  const rt = await cid.run({ ...mkTicket('tk-w404t'), ended: { by: 'executor', outcome: 'completed' } }, mt);
  assert.equal(rt.stage, 'http_task_404');
  assert.equal(cid.recOnDisk('tk-w404t').httpHoldKind, 'task_not_found');
});

// ── 5c（卡 C-B2/B3）. http_task_404 告警：emit 前读 task_link——有行按「中心库有、s1a 表无」改 detail；无行用「桥调任务接口返回不存在」；按票一次性（到期不再 emit）
test('5c. http_task_404 告警 detail 按 task_link 有无分流 · readTaskLink 抛错按无行 · rec.httpTaskAlerted 已置则到期再失败 0 新告警', async () => {
  // (a) task_link 有行 → detail「任务在中心库但不在 s1a 表（DSH 工单非 board 任务）」+ 专属 hint「已停止跟进，无需处理」
  //     （S2b：任务不在 s1a 表，重试必然再 404，默认 hint「自动重试」对它是误导）；kind 仍 http_task_404（标题「桥读不到任务」）
  const ca = mkCase('w404-linked', { preState: { 'tk-w404-la': submittedPre('tk-w404-la') }, alertChat: true });
  const ma = mkHttpMock({
    setResult: async () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'task 不存在', retryable: false } }),
    readTaskLink: async () => ({ task_id: 'T-1', dsh_session_id: 'worker-tk-w404-la' }),
  });
  const ra = await ca.run(mkTicket('tk-w404-la'), ma);
  assert.equal(ra.stage, 'http_task_404');
  assert.equal(ca.alerts.length, 1, '首次 404 发 1 条告警');
  assert.ok(ca.alerts[0].includes('【桥读不到任务】'), ca.alerts[0]);
  assert.ok(ca.alerts[0].includes('任务在中心库但不在 s1a 表（DSH 工单非 board 任务）'), ca.alerts[0]);
  // 专属 hint 落在告警里；默认 hint 的「自动重试」不得出现（重试必然再 404）
  assert.ok(ca.alerts[0].includes('DSH 工单非 board 任务，桥已停止跟进，无需处理'), ca.alerts[0]);
  assert.ok(!ca.alerts[0].includes('自动重试'), `linked 分支不得带「自动重试」：${ca.alerts[0]}`);
  // 「无需处理」全文恰出现 1 次（只在 hint 行），detail 不再重复
  assert.equal(ca.alerts[0].split('无需处理').length - 1, 1, `「无需处理」应只在 hint 行出现 1 次：${ca.alerts[0]}`);
  assert.ok(!ca.alerts[0].includes('桥已冷却，无需处理'), ca.alerts[0]);
  assert.ok(ma.calls.includes('readTaskLink'), 'emit 前须读 task_link');
  assert.equal(ca.recOnDisk('tk-w404-la').httpTaskAlerted, true);

  // (b) task_link 无行（null）→ detail「桥调任务接口返回不存在」；hint 回落默认「自动重试」（无行分支口径不变）
  const cb = mkCase('w404-nolink', { preState: { 'tk-w404-nl': submittedPre('tk-w404-nl') }, alertChat: true });
  const mb = mkHttpMock({
    setResult: async () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'task 不存在', retryable: false } }),
    readTaskLink: async () => null,
  });
  await cb.run(mkTicket('tk-w404-nl'), mb);
  assert.equal(cb.alerts.length, 1);
  assert.ok(cb.alerts[0].includes('桥调任务接口返回不存在'), cb.alerts[0]);
  assert.ok(!cb.alerts[0].includes('任务在中心库'), cb.alerts[0]);
  assert.ok(cb.alerts[0].includes('自动重试'), `无行分支应带默认 hint「自动重试」：${cb.alerts[0]}`);
  assert.ok(!cb.alerts[0].includes('已停止跟进'), cb.alerts[0]);

  // (c) readTaskLink 抛错（403/网络）→ 按无行处理，不影响冷却落盘与告警
  const cc = mkCase('w404-linkerr', { preState: { 'tk-w404-le': submittedPre('tk-w404-le') }, alertChat: true });
  const mc = mkHttpMock({
    setResult: async () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'task 不存在', retryable: false } }),
    readTaskLink: async () => { throw httpErr({ status: 403, code: 'PERMISSION_DENIED' }); },
  });
  const rc = await cc.run(mkTicket('tk-w404-le'), mc);
  assert.equal(rc.stage, 'http_task_404');
  assert.equal(cc.recOnDisk('tk-w404-le').httpHoldKind, 'task_not_found');
  assert.ok(cc.alerts[0].includes('桥调任务接口返回不存在'), cc.alerts[0]);

  // (d) 按票一次性：httpTaskAlerted 已 true（持久游标里带来的）→ 首轮即不再 emit，冷却照常续期
  const cd = mkCase('w404-once', { preState: { 'tk-w404-once': { ...submittedPre('tk-w404-once'), httpTaskAlerted: true } }, alertChat: true });
  const md = mkHttpMock({
    setResult: async () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'task 不存在', retryable: false } }),
  });
  const rd = await cd.run(mkTicket('tk-w404-once'), md);
  assert.equal(rd.stage, 'http_task_404');
  assert.equal(cd.alerts.length, 0, '已告警过的票不再 emit');
  assert.ok(!md.calls.includes('readTaskLink'), '不再 emit 时也不读 task_link（少一次 HTTP）');
  assert.equal(cd.recOnDisk('tk-w404-once').httpHoldUntil, cd.getNow() + DEFAULT_HOLD_MS, '冷却仍照常续期');
  assert.equal(cd.recOnDisk('tk-w404-once').step, 'submitted');
});

// ── 5b（返修替换）：读侧 NOT_FOUND 一律不进 task_not_found 冷却
test('5b（新）. 读口 getObject / getObjectView 返回或抛 NOT_FOUND（经 httpReadFail）→ 不进任务 404 冷却，原 rejected_no_grant 且不写 httpHoldUntil', async () => {
  const ca = mkCase('read-obj-nf', { preState: { 'tk-rnf-a': submittedPre('tk-rnf-a') } });
  const ma = mkHttpMock({ getObject: async () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'obj gone' } }) });
  const ra1 = await ca.run(mkTicket('tk-rnf-a'), ma);
  assert.equal(ra1.stage, 'rejected_no_grant');
  assert.equal(ca.recOnDisk('tk-rnf-a')?.httpHoldUntil, undefined);
  assert.equal(ca.recOnDisk('tk-rnf-a')?.httpHoldKind, undefined);
  await ca.run(mkTicket('tk-rnf-a'), ma);
  assert.equal(ca.recOnDisk('tk-rnf-a')?.httpHoldUntil, undefined);

  const cb = mkCase('read-view-nf', { preState: { 'tk-rnf-b': submittedPre('tk-rnf-b') } });
  const mb = mkHttpMock({ getObjectView: async () => { throw httpErr({ status: 404, code: 'NOT_FOUND' }); } });
  assert.equal((await cb.run(mkTicket('tk-rnf-b'), mb)).stage, 'rejected_no_grant');
  assert.equal(cb.recOnDisk('tk-rnf-b')?.httpHoldUntil, undefined);
  const n1 = mb.total();
  assert.equal((await cb.run(mkTicket('tk-rnf-b'), mb)).stage, 'rejected_no_grant');
  assert.ok(mb.total() > n1, '下轮仍真实重试');

  // 对象 ANCHOR_NOT_FOUND 不误伤建单分支（原口径保留验证）
  const c2 = mkCase('obj-404-ok');
  let created = 0;
  const m2 = mkHttpMock({
    getObject: async () => ({ ok: false, error: { code: 'ANCHOR_NOT_FOUND', message: '对象不存在' } }),
    createObject: async (a) => { created += 1; return { ok: true, object_ref: a.object_ref, state: 'draft', version: 1 }; },
    handoff: async () => ({ ok: true, state: 'assigned', version: 2 }),
  });
  const rObj = await c2.run(mkTicket('tk-obj404'), m2);
  assert.notEqual(rObj.stage, 'http_task_404');
  assert.notEqual(rObj.stage, 'rejected_no_grant');
  assert.ok(created >= 1, 'ANCHOR_NOT_FOUND 进入建单分支');
  assert.equal(c2.recOnDisk('tk-obj404')?.httpHoldKind, undefined);
});

// ── 6. 反向对照（无 taskMissing 标记的 NOT_FOUND / rec.dispatched=false / 无 rec.taskId）
test('6. 未带 taskMissing=true 标记的写口 NOT_FOUND（含 message 恰好相同但无内部标记）、rec.dispatched=false、无 rec.taskId → 不进冷却', async () => {
  const ca = mkCase('neg-no-flag', { preState: { 'tk-neg-a': submittedPre('tk-neg-a') } });
  const ma = mkHttpMock({
    setResult: async () => { throw Object.assign(new Error('s1a task 写口 HTTP 失败（NOT_FOUND）'), { code: 'NOT_FOUND' }); },
  });
  await assert.rejects(() => ca.run(mkTicket('tk-neg-a'), ma), /s1a task 写口 HTTP 失败/);
  assert.equal(ca.recOnDisk('tk-neg-a')?.httpHoldUntil, undefined);
  assert.equal(ca.recOnDisk('tk-neg-a')?.httpHoldKind, undefined);

  const cb = mkCase('neg-route-404', { preState: { 'tk-neg-b': submittedPre('tk-neg-b') } });
  const mb = mkHttpMock({
    setResult: async () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'POST /v1/task/T-1/result 无此接口', retryable: false } }),
  });
  await assert.rejects(() => cb.run(mkTicket('tk-neg-b'), mb), /s1a task 写口 HTTP 失败（NOT_FOUND）/);
  assert.equal(cb.recOnDisk('tk-neg-b')?.httpHoldUntil, undefined);

  const cc = mkCase('neg-undisp', { preState: { 'tk-neg-c': { ...submittedPre('tk-neg-c'), dispatched: false } } });
  const mc = mkHttpMock({
    getObject: async (ref) => ({ ok: true, object_ref: ref, version: 1 }), // 无 state → 不置 rec.dispatched=true
    getObjectView: async () => ({}),
    setResult: async () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'task 不存在' } }),
  });
  await assert.rejects(() => cc.run(mkTicket('tk-neg-c'), mc), /s1a task 写口 HTTP 失败（NOT_FOUND）/);
  assert.equal(cc.recOnDisk('tk-neg-c')?.httpHoldUntil, undefined);
  assert.equal(cc.recOnDisk('tk-neg-c').step, 'submitted');

  const cd = mkCase('neg-notaskid');
  const md = mkHttpMock({ createTask: async () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'POST /v1/task 无此接口' } }) });
  await assert.rejects(() => cd.run(mkTicket('tk-neg-d'), md), /s1a task 写口 HTTP 失败（NOT_FOUND）/);
  assert.equal(cd.recOnDisk('tk-neg-d')?.httpHoldUntil, undefined);
});

// ── 6R. 真 createConsoleHttpClient + 本地 node:http server 全链路：HTTP → asLib → makeHttpTaskWriter → syncTicket catch
async function startTaskServer(writeResponder) {
  const hits = [];
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    for await (const chunk of req) { /* drain body */ }
    hits.push({ method: req.method, path: u.pathname });
    let out = null;
    if (u.pathname === '/v1/ontology/meta') out = { status: 200, json: { ok: true, ...ONTOLOGY_META } };
    else if (u.pathname === '/v1/identity/lookup') out = { status: 200, json: { ok: true, identity: { org_id: 'o1', domain_id: 'd1', retired_at: null } } };
    else if (u.pathname.startsWith('/v1/org-node/')) out = { status: 200, json: { ok: true, org_node: { org_id: 'o1', domain_id: 'd1', retired_at: null } } };
    else if (u.pathname === '/v1/role-grant') out = { status: 200, json: { ok: true, roles: ['signer'] } };
    else if (req.method === 'GET' && u.pathname.startsWith('/v1/object/')) out = { status: 200, json: { ok: true, object_ref: decodeURIComponent(u.pathname.slice('/v1/object/'.length)), state: 'pending_sign', version: 2 } };
    else if (req.method === 'POST' && u.pathname.startsWith('/v1/task/')) out = writeResponder(u.pathname);
    if (!out) out = { status: 404, json: { ok: false, error: { code: 'NOT_FOUND', message: `${req.method} ${u.pathname} 无此接口`, retryable: false } } };
    res.writeHead(out.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out.json));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    hits,
    writeHits: () => hits.filter((h) => h.method === 'POST' && h.path.startsWith('/v1/task/')),
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

test('6R-a（真 HTTP 链路反例）. server 回路由未注册 404「无此接口」→ makeHttpTaskWriter 抛错 taskMissing===false，外层 catch 不冷却、游标无 hold、不告警', async () => {
  const srv = await startTaskServer((p) => ({ status: 404, json: { ok: false, error: { code: 'NOT_FOUND', message: `POST ${p} 无此接口`, retryable: false } } }));
  try {
    const id = 'tk-real-route404';
    const c = mkCase('real-route404', { preState: { [id]: submittedPre(id) }, httpEnv: { STATION_BRIDGE_HTTP: '1', SOFAGENT_API_BASE: srv.origin }, alertChat: true });
    const rawClient = createConsoleHttpClient({ baseUrl: srv.origin, token: 't3.holdtest.dummysecret' });
    const tw = makeHttpTaskWriter(rawClient, () => 'rq-direct-1');
    await assert.rejects(() => tw.setResult('T-1', { a: 1 }), (err) => {
      assert.equal(err.code, 'NOT_FOUND');
      assert.equal(err.taskMissing, false);
      assert.equal(err.message, 's1a task 写口 HTTP 失败（NOT_FOUND）', 'e.message 不拼上游 message 原文');
      return true;
    });

    await assert.rejects(() => c.run(mkTicket(id), undefined, { tokenProvider: { get: async () => 't3.holdtest.dummysecret' } }), (err) => {
      assert.equal(err.code, 'NOT_FOUND');
      assert.equal(err.taskMissing, false);
      assert.equal(err.httpForbidden, false);
      return true;
    });
    assert.equal(c.recOnDisk(id).httpHoldUntil, undefined);
    assert.equal(c.recOnDisk(id).httpHoldKind, undefined);
    assert.equal(c.recOnDisk(id).step, 'submitted');
    assert.equal(c.alerts.length, 0);
  } finally { await srv.close(); }
});

test('6R-b（真 HTTP 链路正例）. server 对任务写口回 404「task 不存在」→ 真实链路落 http_task_404 冷却、首轮 1 告警、rec.step 不变、后续 _held 对 server 零请求', async () => {
  const srv = await startTaskServer(() => ({ status: 404, json: { ok: false, error: { code: 'NOT_FOUND', message: 'task 不存在', retryable: false } } }));
  try {
    const id = 'tk-real-task404';
    const c = mkCase('real-task404', { preState: { [id]: submittedPre(id) }, httpEnv: { STATION_BRIDGE_HTTP: '1', SOFAGENT_API_BASE: srv.origin }, alertChat: true });
    const run = () => c.run(mkTicket(id), undefined, { tokenProvider: { get: async () => 't3.holdtest.dummysecret' } });
    const r1 = await run();
    assert.equal(r1.stage, 'http_task_404');
    assert.equal(r1.code, 'NOT_FOUND');
    assert.equal(c.alerts.length, 1, '真链路首轮恰好 1 条告警');
    assert.equal(c.recOnDisk(id).httpHoldKind, 'task_not_found');
    assert.equal(c.recOnDisk(id).step, 'submitted');
    assert.equal(c.recOnDisk(id).httpTaskAlerted, true);
    const totalHits1 = srv.hits.length;
    const sig1 = c.fileSig();

    for (let i = 0; i < 3; i++) {
      const rh = await run();
      assert.equal(rh.stage, 'http_task_404_held');
      assert.equal(/_held$/.test(rh.stage), true);
    }
    assert.equal(srv.hits.length, totalHits1, 'held 轮对本地 server 请求数零增长');
    assert.deepEqual(c.fileSig(), sig1, 'held 轮 state.json inode/mtime 不变');
    assert.equal(c.alerts.length, 1);

    const until = c.recOnDisk(id).httpHoldUntil;
    c.setNow(until);
    const rRetry = await run();
    assert.equal(rRetry.stage, 'http_task_404');
    assert.ok(srv.writeHits().length >= 2, '到期向真实 server 重发写请求');
    assert.equal(c.alerts.length, 1);
  } finally { await srv.close(); }
});

test('6R-c（真 HTTP 链路写侧 403）. server 对任务写口回 HTTP 403 PERMISSION_DENIED → 第1轮 rejected_no_grant 落冷却，第2轮 http_no_grant_held 零写请求', async () => {
  const srv = await startTaskServer(() => ({ status: 403, json: { ok: false, error: { code: 'PERMISSION_DENIED', message: 'permission denied', retryable: false } } }));
  try {
    const id = 'tk-real-w403';
    const c = mkCase('real-w403', { preState: { [id]: submittedPre(id) }, httpEnv: { STATION_BRIDGE_HTTP: '1', SOFAGENT_API_BASE: srv.origin } });
    const run = () => c.run(mkTicket(id), undefined, { tokenProvider: { get: async () => 't3.holdtest.dummysecret' } });
    const r1 = await run();
    assert.equal(r1.stage, 'rejected_no_grant');
    assert.equal(r1.code, 'IDENTITY_NO_GRANT');
    assert.equal(r1.reason, 'HTTP 写口 403 无权限，进入静默冷却');
    assert.equal(c.recOnDisk(id).httpHoldKind, 'no_grant');
    assert.equal(c.recOnDisk(id).httpHoldCode, 'PERMISSION_DENIED');
    assert.equal(typeof c.recOnDisk(id).httpHoldUntil, 'number');
    const w1 = srv.writeHits().length;
    const hits1 = srv.hits.length;
    assert.equal(w1, 1);

    const r2 = await run();
    assert.equal(r2.stage, 'http_no_grant_held');
    assert.equal(srv.writeHits().length, w1, '写请求零增长');
    assert.equal(srv.hits.length, hits1, '连 ontology digest 等 GET 请求也零增长');
  } finally { await srv.close(); }
});

test('6R-d（tokenProvider 抛真实 ConsoleHttpError status:0 PERMISSION_DENIED）. 真 client 读侧、写口 asLib、getObject asLib 三条路径均不冷却且下轮重试', async () => {
  const srv = await startTaskServer(() => ({ status: 200, json: { ok: true, id: 'T-1', result_bytes: 2 } }));
  const mkErr = () => new ConsoleHttpError('PERMISSION_DENIED', 't3 refresh PERMISSION_DENIED', 0, false);
  try {
    // (a) 普通 httpRead 读侧（readIdentity）：tokenProvider 直接抛 ConsoleHttpError(status:0) → rejected_no_grant 不冷却
    const id = 'tk-tok-read';
    const c = mkCase('tok-read', { httpEnv: { STATION_BRIDGE_HTTP: '1', SOFAGENT_API_BASE: srv.origin } });
    let getCalls = 0;
    const tpRead = { get: async () => { getCalls += 1; if (getCalls % 2 === 1) return 't3.holdtest.dummysecret'; throw mkErr(); } };
    const r1 = await c.run(mkTicket(id), undefined, { tokenProvider: tpRead });
    assert.equal(r1.stage, 'rejected_no_grant');
    assert.equal(c.recOnDisk(id)?.httpHoldUntil, undefined);
    assert.equal(getCalls, 2);
    const r2 = await c.run(mkTicket(id), undefined, { tokenProvider: tpRead });
    assert.equal(r2.stage, 'rejected_no_grant');
    assert.equal(getCalls, 4, 'tokenProvider status:0 错下轮真实重试（get 计数增长）');
    assert.equal(c.recOnDisk(id)?.httpHoldUntil, undefined);

    // 干跑一轮确定「写口 setResult 请求」与「getObject（第2个对象 GET）」在单轮内的 1-based 取票序号（请求与 get 严格 1:1 顺序）
    const idDry = 'tk-tok-dry';
    const cd = mkCase('tok-dry', { preState: { [idDry]: submittedPre(idDry) }, httpEnv: { STATION_BRIDGE_HTTP: '1', SOFAGENT_API_BASE: srv.origin } });
    const hitsBefore = srv.hits.length;
    await cd.run(mkTicket(idDry), undefined, { tokenProvider: { get: async () => 't3.holdtest.dummysecret' } });
    const dryHits = srv.hits.slice(hitsBefore);
    const idxOf = (pred, nth = 1) => { let seen = 0; for (let i = 0; i < dryHits.length; i++) { if (pred(dryHits[i])) { seen += 1; if (seen === nth) return i + 1; } } return -1; };
    const kWrite = idxOf((h) => h.method === 'POST' && h.path.startsWith('/v1/task/'));
    const kObjGet = idxOf((h) => h.method === 'GET' && h.path.startsWith('/v1/object/'), 2); // 第1个对象 GET 是 getObjectView，第2个是 httpGetObject/getObject
    assert.ok(kWrite > 0 && kObjGet > 0, `干跑定位取票序号 kWrite=${kWrite} kObjGet=${kObjGet}`);

    // (b) 写口 setResult 经 asLib：tokenProvider 在写请求那次抛 ConsoleHttpError(status:0) → asLib 透传 status:0，httpForbidden=false，不冷却、下轮重试
    const idW = 'tk-tok-write-real';
    const cw = mkCase('tok-write-real', { preState: { [idW]: submittedPre(idW) }, httpEnv: { STATION_BRIDGE_HTTP: '1', SOFAGENT_API_BASE: srv.origin } });
    let inRoundW = 0, totalW = 0;
    const tpWrite = { get: async () => { inRoundW += 1; totalW += 1; if (inRoundW === kWrite) throw mkErr(); return 't3.holdtest.dummysecret'; } };
    inRoundW = 0;
    await assert.rejects(() => cw.run(mkTicket(idW), undefined, { tokenProvider: tpWrite }), (err) => {
      assert.equal(err.code, 'PERMISSION_DENIED');
      assert.equal(err.httpForbidden, false, 'status:0 经 asLib 后不得标 httpForbidden');
      return true;
    });
    assert.equal(cw.recOnDisk(idW)?.httpHoldUntil, undefined, 'R1 不写 httpHoldUntil');
    const totalW1 = totalW;
    inRoundW = 0;
    // R2 不返回 http_no_grant_held 而是再次真实重试写口并抛错
    await assert.rejects(() => cw.run(mkTicket(idW), undefined, { tokenProvider: tpWrite }));
    assert.ok(totalW > totalW1, 'R2 tokenProvider 真实重试计数增长');
    assert.equal(cw.recOnDisk(idW)?.httpHoldUntil, undefined);

    // (c) getObject 经 asLib：tokenProvider 在 getObject 那次抛 ConsoleHttpError(status:0) → httpGetObject 透传 status:0 → httpReadFail 不冷却、下轮重试
    const idO = 'tk-tok-obj-real';
    const co = mkCase('tok-obj-real', { preState: { [idO]: submittedPre(idO) }, httpEnv: { STATION_BRIDGE_HTTP: '1', SOFAGENT_API_BASE: srv.origin } });
    let inRoundO = 0, totalO = 0;
    const tpObj = { get: async () => { inRoundO += 1; totalO += 1; if (inRoundO === kObjGet) throw mkErr(); return 't3.holdtest.dummysecret'; } };
    inRoundO = 0;
    const ro1 = await co.run(mkTicket(idO), undefined, { tokenProvider: tpObj });
    assert.equal(ro1.stage, 'rejected_no_grant');
    assert.equal(co.recOnDisk(idO)?.httpHoldUntil, undefined, 'getObject status:0 R1 不写 hold');
    const totalO1 = totalO;
    inRoundO = 0;
    const ro2 = await co.run(mkTicket(idO), undefined, { tokenProvider: tpObj });
    assert.equal(ro2.stage, 'rejected_no_grant');
    assert.notEqual(ro2.stage, 'http_no_grant_held');
    assert.ok(totalO > totalO1, 'getObject R2 tokenProvider 计数增长');
    assert.equal(co.recOnDisk(idO)?.httpHoldUntil, undefined);
  } finally { await srv.close(); }
});

// ── 7. STATION_HTTP_FAIL_HOLD_MS='0' 关闭冷却
test("7. STATION_HTTP_FAIL_HOLD_MS='0' → 403 连续两轮均 rejected_no_grant 且两轮都真实调 HTTP，不写 hold", async () => {
  const c = mkCase('hold-zero', { httpEnv: { STATION_BRIDGE_HTTP: '1', STATION_HTTP_FAIL_HOLD_MS: '0' } });
  const mock = mkHttpMock({ readRoleGrant: async () => { throw httpErr({ status: 403, code: 'PERMISSION_DENIED' }); } });
  const t = mkTicket('tk-zero');
  assert.equal((await c.run(t, mock)).stage, 'rejected_no_grant');
  assert.equal((await c.run(t, mock)).stage, 'rejected_no_grant');
  assert.equal(mock.count('readRoleGrant'), 2);
  assert.equal(c.recOnDisk(t.id)?.httpHoldUntil, undefined);

  fs.writeFileSync(c.statePath, JSON.stringify({ tickets: { [t.id]: { httpHoldUntil: c.getNow() + 999999, httpHoldKind: 'no_grant' } } }));
  assert.equal((await c.run(t, mock)).stage, 'rejected_no_grant');
  assert.equal(mock.count('readRoleGrant'), 3);

  const cw = mkCase('hold-zero-w', { preState: { 'tk-zw': submittedPre('tk-zw') }, httpEnv: { STATION_BRIDGE_HTTP: '1', STATION_HTTP_FAIL_HOLD_MS: '0' }, alertChat: true });
  const mw = mkHttpMock({ setResult: async () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'task 不存在' } }) });
  await assert.rejects(() => cw.run(mkTicket('tk-zw'), mw));
  await assert.rejects(() => cw.run(mkTicket('tk-zw'), mw));
  assert.equal(cw.recOnDisk('tk-zw')?.httpHoldUntil, undefined);
  assert.equal(cw.alerts.length, 0);
});

// ── 8. off 路径完全无视未来 httpHoldUntil
test('8. off（STATION_BRIDGE_HTTP 未设或 0）下预置未来 rec.httpHoldUntil 照常走 off 流程，绝不早退 http_*_held', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'off-env-'));
  const dbFile = path.join(dir, 'console.db');
  const s1aHome = path.join(dir, 's1a');
  fs.mkdirSync(s1aHome, { recursive: true });
  const seeded = spawnSync(process.execPath, [path.join(REPO, 'apps/console/test/seed.mjs'), '--db', dbFile, '--upto', '2'], { cwd: REPO, env: process.env, encoding: 'utf8' });
  assert.equal(seeded.status, 0, seeded.stderr);
  const mainDb = openDb(dbFile);
  mainDb.exec("INSERT OR IGNORE INTO role_grant VALUES ('u1','d1','signer','2026-12-30T00:00:00Z','admin',NULL)");
  mainDb.prepare("INSERT OR IGNORE INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES ('manual','u1','d1','u1','2026-12-30T00:00:00Z',NULL)").run();

  try {
    for (const offFlag of [undefined, '0']) {
      for (const [kind, preRec] of [
        ['no_grant', { dispatched: true, taskId: 'T-off-1', tenantId: 'u1', objectRef: '/work/tk-off-1', step: 'submitted' }],
        ['task_not_found', { dispatched: true, taskId: 'T-off-2', tenantId: 'u1', objectRef: '/work/tk-off-2', step: 'submitted' }],
      ]) {
        const id = `tk-off-${kind}-${offFlag ?? 'unset'}`;
        const statePath = path.join(dir, `state-${id}.json`);
        fs.writeFileSync(statePath, JSON.stringify({ tickets: { [id]: { ...preRec, httpHoldUntil: Date.now() + 60000, httpHoldKind: kind, httpHoldCode: 'MOCK' } } }));
        const httpSpy = new Proxy({}, { get: (t, k) => async () => { throw new Error(`off 模式严禁调用 HTTP client.${String(k)}`); } });
        const env = { ...process.env, S1A_HOME: s1aHome };
        if (offFlag === undefined) delete env.STATION_BRIDGE_HTTP; else env.STATION_BRIDGE_HTTP = offFlag;
        const r = await syncTicket(mkTicket(id), {
          mainDb, httpClient: httpSpy, ontology: ONTOLOGY, skipCard: true, s1aHome, s1aEnv: env,
          cfg: { statePath, domainId: 'd1', s1aHome, objectType: 'ticket', ontology: ONTOLOGY_FILE, consoleDb: dbFile },
        });
        assert.ok(r.stage !== 'http_no_grant_held' && r.stage !== 'http_task_404_held', `off=${offFlag} kind=${kind} 不得早退 held`);
        assert.ok(typeof r.stage === 'string' && r.stage.length > 0 && !r.stage.startsWith('http_'), `off 走原流程，实际 ${r.stage}`);
      }
    }
  } finally {
    mainDb.close();
  }
});

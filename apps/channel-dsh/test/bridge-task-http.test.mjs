// apps/channel-dsh/test/bridge-task-http.test.mjs · RP27-P2 桥 15 个 s1a 调用点（A10 off/on 计数、A11 真实 s1a writer + 真实 server e2e、F-1 显式 request_id）
import test from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process'; import { createRequire } from 'node:module'; import { DatabaseSync } from 'node:sqlite'; import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url)); const REPO = path.resolve(HERE, '../../..');
process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || crypto.randomBytes(32).toString('hex'); process.env.NODE_ENV = 'test'; delete process.env.STATION_BRIDGE_HTTP;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp27-bridge-task-http-'));
// 真实 s1a task-writer（邻仓 sofagent-s1a 的 src/task-writer.js；仓内 sofagent-s1a 为 CI 子目录布局）：经 git common-dir 定位主仓再取邻仓，worktree 下亦可用；RP27_S1A_WRITER 可覆盖
function resolveS1aWriter() {
  if (process.env.RP27_S1A_WRITER) return process.env.RP27_S1A_WRITER;
  const out = spawnSync('git', ['-C', REPO, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }); const mainRepo = out.status === 0 ? path.dirname(out.stdout.trim()) : REPO;
  return [path.join(path.dirname(mainRepo), 'sofagent-s1a', 'src', 'task-writer.js'), path.join(path.dirname(REPO), 'sofagent-s1a', 'src', 'task-writer.js'), path.join(REPO, 'sofagent-s1a', 'src', 'task-writer.js')].find((p) => fs.existsSync(p));
}
const REAL_WRITER = resolveS1aWriter();
assert.ok(REAL_WRITER, '找不到真实 s1a task-writer（邻仓 sofagent-s1a 的 src/task-writer.js；可用 RP27_S1A_WRITER 覆盖）');
process.env.S1A_WRITER_PATH = REAL_WRITER; const realWriter = createRequire(import.meta.url)(REAL_WRITER); const S1A_MIGRATE = path.join(path.dirname(REAL_WRITER), 'migrate.js');
/** 给临时 s1aHome 跑真实 s1a 全量迁移（v14：tasks/task_event + 全部写口闸/trigger），子进程跑避免污染本进程 stdout */
function migrateS1a(s1aHome) {
  const r = spawnSync(process.execPath, ['-e', "require(process.argv[1]).migrate({ env: { S1A_HOME: process.argv[2] } })", S1A_MIGRATE, s1aHome], { encoding: 'utf8' }); assert.equal(r.status, 0, `s1a migrate 失败：${r.stderr}`);
}
const { openDb } = await import('../../bridge/src/lib.mjs'); const { loadOntology } = await import('../../bridge/src/ontology.mjs');
const { issueScopedToken } = await import('../../bridge/src/identity.mjs'); const { createConsoleServer } = await import('../../console/src/server.mjs');
const { createConsoleHttpClient } = await import('../src/console-http-client.mjs');
const { syncTicket, makeTaskRequestIdGen, makeHttpTaskWriter, sanitizeTaskReason } = await import('../src/ledger-bridge.mjs');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function mkEnv(name) {
  const dir = fs.mkdtempSync(path.join(tmp, `${name}-`)); const s1aHome = path.join(dir, 's1a'); const dbFile = path.join(dir, 'console.db'); migrateS1a(s1aHome);
  const seeded = spawnSync(process.execPath, [path.join(REPO, 'apps/console/test/seed.mjs'), '--db', dbFile, '--upto', '2'], { cwd: REPO, env: process.env, encoding: 'utf8' }); assert.equal(seeded.status, 0, seeded.stderr);
  const db = openDb(dbFile);
  // 部署前提夹具：bot owner org o1 有 d1 signer role_grant + 可映射 identity（方可签 bot 面 t3）
  db.exec("INSERT OR IGNORE INTO role_grant VALUES ('o1','d1','signer','2026-12-30T00:00:00Z','admin',NULL)");
  db.prepare("INSERT OR IGNORE INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES ('manual','o1-worker','d1','o1','2026-12-30T00:00:00Z',NULL)").run();
  return { dir, s1aHome, db, dbFile, ontology: loadOntology(path.join(dir, 'export.json')) };
}
const s1aRows = (env, sql, ...p) => { const d = new DatabaseSync(path.join(env.s1aHome, 's1a.db'), { readOnly: true }); try { return d.prepare(sql).all(...p); } finally { d.close(); } };
const TICKET = { id: 'tk-p2-e2e', title: 'P2 全链', mandate: { actor: { source: 'manual', id: 'u1' } }, execution: { directory: '/work/tk-p2-e2e' } };
const ENDED = { ...TICKET, ended: { by: 'executor', outcome: 'completed' }, artifacts: [{ path: 'deliverables/report.md' }], assignments: [{ state: 'ended', report: { state: 'ready', summary: 'P2_READY' } }] };
/** mock client：读/写口全录 calls 与 request_id；任务写口委托真实 s1a task-writer（让桥的 s1aStatus 读得到同库），并断言 on 走 HTTP */
function mkMockHttp(s1aHome) {
  const calls = []; const reqIds = []; const objects = new Map(); const approvals = []; const taskStatus = new Map(); const env = { S1A_HOME: s1aHome };
  return {
    calls, reqIds,
    async readIdentity({ source, userid }) { calls.push('readIdentity'); return source === 'manual' && userid === 'u1' ? { org_id: 'u1', domain_id: 'd1', retired_at: null } : null; },
    async readOrgNode(id) { calls.push('readOrgNode'); return { org_id: id, domain_id: 'd1', retired_at: null }; },
    async readRoleGrant({ org, domain }) { calls.push('readRoleGrant'); return org === 'u1' && domain === 'd1' ? ['signer'] : []; },
    async readTaskLink() { calls.push('readTaskLink'); return null; },
    async getObjectView(ref) { calls.push('getObjectView'); const o = objects.get(ref); return o ? { ok: true, object_ref: ref, state: o.state, version: o.version } : null; },
    async getObject(ref) { calls.push('getObject'); const o = objects.get(ref); return o ? { ok: true, object_ref: ref, state: o.state, version: o.version } : { ok: false, error: { code: 'ANCHOR_NOT_FOUND', message: '对象不存在' } }; },
    async createObject(a) { calls.push('createObject'); objects.set(a.object_ref, { state: 'draft', version: 1 }); return { ok: true, object_ref: a.object_ref, state: 'draft', version: 1 }; },
    async handoff(a, opt = {}) {
      calls.push('handoff:' + a.action_id + (opt.asBot === true ? ':bot' : '')); const o = objects.get(a.object_ref);
      if (!o || o.version !== a.expected_version) return { ok: false, error: { code: 'STATE_CONFLICT', message: '版本过期', retryable: true } };
      o.version += 1; o.state = a.action_id === 'reroute' ? 'assigned' : 'pending_sign';
      if (a.action_id === 'submit') approvals.push({ approval_id: 'ap_http_1', signer_org_id: a.to, outcome: null });
      return { ok: true, receipt_id: 'rc_http_' + o.version, task_id: a.task_id, version: o.version };
    },
    async readApproval() { calls.push('readApproval'); return approvals[0] ?? null; },
    async createTask(a) {
      calls.push('task:create'); reqIds.push(a.request_id);
      const r = realWriter.createTask({ tenantId: 'u1', owner: 'u1', idempotencyKey: a.idempotency_key, domain: a.domain, triggerId: a.trigger_id, payloadDigest: a.payload_digest, acceptanceWhen: a.acceptance_when, actor: 'org:u1', env });
      taskStatus.set(r.id, 'pending'); return { ok: true, id: r.id, inserted: r.inserted === true, tenant_id: 'u1' };
    },
    async transitionTask(id, to, o) {
      calls.push('task:transition:' + to); reqIds.push(o?.request_id); const from = taskStatus.get(id);
      const r = realWriter.transition(id, to, { env, actor: 'org:u1', reason: o?.reason }); taskStatus.set(id, to); return { ok: true, ...r, from };
    },
    async setResult(id, result, o) { calls.push('task:setResult'); reqIds.push(o?.request_id); const payload = realWriter.setResult(id, result, { env }); return { ok: true, id, result_bytes: payload.length }; },
    // RP27-P2（S3 第 3 轮裁定）：HTTP-on 状态读走 GET /v1/task/:id（mock 读真实 s1a writer 落库的同库；404→null）
    async getTask(taskId) {
      calls.push('task:get'); const d = new DatabaseSync(path.join(s1aHome, 's1a.db'), { readOnly: true });
      try { const row = d.prepare('SELECT id, tenant_id, owner, domain, status, result FROM tasks WHERE id = ?').get(taskId); return row ? { ...row } : null; } finally { d.close(); }
    },
  };
}

test('A10 开关 off：15 调用点仍走原 s1a 直连（真实 writer、注入的 HTTP client 0 调用）；on：任务写口全走 HTTP（mock 计数 + request_id 每次唯一）', async () => {
  const off = mkEnv('off'); const on = mkEnv('on');
  try {
    const mockOff = mkMockHttp(off.s1aHome);
    const cfgOff = { statePath: path.join(off.dir, 'state.json'), domainId: 'd1', s1aHome: off.s1aHome, objectType: 'ticket', consoleDb: off.dbFile };
    const runOff = (t) => syncTicket(t, { httpClient: mockOff, ontology: off.ontology, skipCard: true, s1aHome: off.s1aHome, s1aEnv: { ...process.env, S1A_HOME: off.s1aHome }, cfg: cfgOff });
    assert.equal((await runOff(TICKET)).stage, 'dispatched'); assert.equal((await runOff(ENDED)).stage, 'submitted');
    assert.equal(mockOff.calls.length, 0, 'off 时注入的 HTTP client 0 调用');
    const offTask = s1aRows(off, 'SELECT id, owner, status FROM tasks WHERE idempotency_key = ?', 'dsh:tk-p2-e2e')[0];
    assert.equal(offTask.owner, 'u1'); assert.equal(offTask.status, 'awaiting_human', 'off 走原直连真实 writer');
    assert.deepEqual(s1aRows(off, 'SELECT actor FROM task_event WHERE task_id = ? ORDER BY id', offTask.id).map((e) => e.actor), ['org:u1', 'bot:b.triage', 'bot:b.triage']);
    const mockOn = mkMockHttp(on.s1aHome);
    const cfgOn = { statePath: path.join(on.dir, 'state.json'), domainId: 'd1', s1aHome: on.s1aHome, objectType: 'ticket', consoleDb: path.join(on.dir, 'missing-console.db') };
    const runOn = (t) => syncTicket(t, { httpClient: mockOn, ontology: on.ontology, skipCard: true, s1aHome: on.s1aHome, s1aEnv: { ...process.env, S1A_HOME: on.s1aHome, STATION_BRIDGE_HTTP: '1' }, cfg: cfgOn });
    assert.equal((await runOn(TICKET)).stage, 'dispatched'); assert.equal((await runOn(ENDED)).stage, 'submitted');
    const cnt = (k) => mockOn.calls.filter((c) => c === k).length;
    // 追加 exercise：history 模式（首见已 ended → setResult + transition done）与人停（live 后再 ended.by=person → setResult + transition cancelled）
    const HIST = { ...TICKET, id: 'tk-p2-hist', ended: { by: 'executor', outcome: 'completed' }, execution: { directory: '/work/tk-p2-hist' } }; assert.equal((await runOn(HIST)).stage, 'history_done');
    const STOP = { ...TICKET, id: 'tk-p2-stop', execution: { directory: '/work/tk-p2-stop' } }; assert.equal((await runOn(STOP)).stage, 'dispatched');
    assert.equal((await runOn({ ...STOP, ended: { by: 'person' } })).stage, 'cancelled');
    assert.equal(cnt('task:create'), 3, 'createTask 走 HTTP');
    assert.equal(cnt('task:setResult'), 3, 'setResult 3 处走 HTTP（submitted / history / person-stop）');
    assert.equal(cnt('task:transition:running'), 3); assert.equal(cnt('task:transition:awaiting_human'), 1);
    assert.equal(cnt('task:transition:done'), 1); assert.equal(cnt('task:transition:cancelled'), 1);
    assert.equal(mockOn.calls.filter((c) => c.startsWith('task:') && c !== 'task:get').length, 12, 'on 时任务写口只走 HTTP client');
    // F-1：桥 12 次任务写口均带非空且互不相同的显式 request_id（每次逻辑操作唯一，形如 t:<ticketId>:<site>:<runNonce>:<seq>）
    assert.equal(mockOn.reqIds.length, 12);
    assert.ok(mockOn.reqIds.every((x) => typeof x === 'string' && /^t:tk-p2-[a-z0-9-]+:[a-z0-9:_-]+:[0-9a-f]{16}:\d+$/.test(x)), JSON.stringify(mockOn.reqIds));
    assert.equal(new Set(mockOn.reqIds).size, 12, '12 次写出 request_id 互不相同（不按内容 hash 复用）');
    // HTTP-on：s1a 状态读走 GET /v1/task/:id（mock 'task:get' ≥1 次，且桥不再读本地 s1a.db）；off 无 'task:get'
    assert.equal(cnt('task:get'), 6, 'on 状态读全部走 HTTP GET /v1/task/:id（TICKET 2 + HIST 2 + STOP 2）');
    assert.equal(mockOff.calls.filter((c) => c === 'task:get').length, 0);
    assert.equal(s1aRows(on, 'SELECT status FROM tasks WHERE idempotency_key = ?', 'dsh:tk-p2-e2e')[0].status, 'awaiting_human');
    // S3 第 4 轮建议 1：getTask 包进 httpRead —— 403 / 5xx 读失败 → stage=rejected_no_grant（code IDENTITY_NO_GRANT），不冒 stage:error
    for (const [i, mkErr] of [() => { const e = new Error('denied'); e.code = 'PERMISSION_DENIED'; return e; }, () => { const e = new Error('boom'); e.code = 'CONSOLE_HTTP_UNAVAILABLE'; return e; }].entries()) {
      const dm = mkMockHttp(on.s1aHome); dm.getTask = async () => { throw mkErr(); }; const tid2 = 'tk-p2-deny' + i;
      const r = await syncTicket({ ...TICKET, id: tid2, execution: { directory: '/work/' + tid2 } }, { httpClient: dm, ontology: on.ontology, skipCard: true, s1aHome: on.s1aHome, s1aEnv: { ...process.env, S1A_HOME: on.s1aHome, STATION_BRIDGE_HTTP: '1' }, cfg: cfgOn });
      assert.equal(r.stage, 'rejected_no_grant', JSON.stringify(r)); assert.equal(r.code, 'IDENTITY_NO_GRANT');
    }
  } finally { off.db.close(); on.db.close(); }
});

test('A11 真实 e2e（真实 s1a task-writer + server + seed 双令牌 + 真 client）：桥 on/off DB 等价；F-1 blocked→running 同 reason 真生效', async () => {
  const off = mkEnv('e2e-off'); const on = mkEnv('e2e-on'); let srv = null;
  try {
    const scopes = ['object:read', 'object:create', 'handoff:write', 'todo:read', 'task:write', 'task:read'];
    const u1Tok = issueScopedToken(on.db, { im_source: 'manual', im_userid: 'u1', scope: scopes }).token; const o1Tok = issueScopedToken(on.db, { im_source: 'manual', im_userid: 'o1-worker', scope: ['handoff:write'] }).token;
    srv = createConsoleServer({ db: on.db, ontology: on.ontology, s1aHome: on.s1aHome }); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const client = createConsoleHttpClient({ baseUrl: `http://127.0.0.1:${srv.address().port}`, token: u1Tok, botToken: o1Tok });
    const runOff = (t) => syncTicket(t, { ontology: off.ontology, skipCard: true, s1aHome: off.s1aHome, s1aEnv: { ...process.env, S1A_HOME: off.s1aHome }, cfg: { statePath: path.join(off.dir, 'state.json'), domainId: 'd1', s1aHome: off.s1aHome, objectType: 'ticket', consoleDb: off.dbFile } });
    const runOn = (t) => syncTicket(t, { httpClient: client, ontology: on.ontology, skipCard: true, s1aHome: on.s1aHome, s1aEnv: { ...process.env, S1A_HOME: on.s1aHome, STATION_BRIDGE_HTTP: '1' }, cfg: { statePath: path.join(on.dir, 'state.json'), domainId: 'd1', s1aHome: on.s1aHome, objectType: 'ticket', consoleDb: path.join(on.dir, 'missing-console.db') } });
    for (const run of [runOff, runOn]) { assert.equal((await run(TICKET)).stage, 'dispatched'); assert.equal((await run(ENDED)).stage, 'submitted'); }
    // ① s1a tasks：owner/tenant/idempotency_key/status/result 逐字段等价（两侧均真实 s1a task-writer；on 经 server task-http 落库）
    const rOff = s1aRows(off, 'SELECT * FROM tasks WHERE idempotency_key = ?', 'dsh:tk-p2-e2e'); const rOn = s1aRows(on, 'SELECT * FROM tasks WHERE idempotency_key = ?', 'dsh:tk-p2-e2e');
    assert.equal(rOff.length, 1); assert.equal(rOn.length, 1); assert.equal(rOn[0].status, 'awaiting_human');
    for (const k of ['owner', 'tenant_id', 'idempotency_key', 'status', 'domain', 'trigger_id', 'payload_digest', 'acceptance_when', 'result']) assert.deepEqual(rOn[0][k], rOff[0][k], 's1a tasks.' + k + ' 应等价');
    // ② task_event：from/to/reason 等价；actor 口径（on 一律 org:<token org>，off 保留原 bot:/org: 值）
    const evSql = 'SELECT from_status, to_status, reason, actor FROM task_event WHERE task_id = ? ORDER BY id';
    const evOff = s1aRows(off, evSql, rOff[0].id); const evOn = s1aRows(on, evSql, rOn[0].id);
    assert.deepEqual(evOn.map(({ from_status, to_status, reason }) => ({ from_status, to_status, reason })), evOff.map(({ from_status, to_status, reason }) => ({ from_status, to_status, reason })));
    assert.deepEqual(evOn.map((e) => e.actor), ['org:u1', 'org:u1', 'org:u1'], 'on：actor 由服务端按 token 解析');
    assert.deepEqual(evOff.map((e) => e.actor), ['org:u1', 'bot:b.triage', 'bot:b.triage'], 'off：原 actor 不变');
    // ③ 中心 console 账：对象态 / 交接记录 / 未决审批等价
    const ref = JSON.parse(rOn[0].result).object_ref; assert.equal(ref, '/work/tk-p2-e2e');
    const q = (db, sql, ...p) => ({ ...db.prepare(sql).get(...p) }); const all = (db, sql, ...p) => db.prepare(sql).all(...p).map((x) => ({ ...x }));
    const objSql = 'SELECT state, version, holder_kind, holder_ref, object_type FROM object_state WHERE object_ref = ?';
    assert.deepEqual(q(on.db, objSql, ref), q(off.db, objSql, ref)); assert.equal(q(on.db, objSql, ref).state, 'pending_sign');
    const hoSql = 'SELECT from_kind, from_ref, to_kind, to_ref, verdict, state_after FROM handoff_record WHERE object_ref = ? ORDER BY seq';
    assert.deepEqual(all(on.db, hoSql, ref), all(off.db, hoSql, ref));
    const apSql = 'SELECT kind, target_kind, signer_org_id, outcome FROM approval ORDER BY seq'; assert.deepEqual(all(on.db, apSql), all(off.db, apSql)); assert.ok(all(on.db, apSql).some((x) => x.signer_org_id === 'u1' && x.outcome === null));
    // ④ F-1（桥 taskW 适配器 → 真实 client → 真实 server → 真实 s1a writer）：同 reason 的 blocked→running 必须真生效（不重放旧回执）
    const nextRid = makeTaskRequestIdGen('tk-f1'); const tw = makeHttpTaskWriter(client, nextRid);
    const c = await tw.createTask({ idempotencyKey: 'dsh:tk-p2-f1', domain: 'd1', triggerId: 'tk-p2-f1', payloadDigest: 'sha256:f1', acceptanceWhen: 'x' });
    await tw.transition(c.id, 'running', { request_id: nextRid('first-hop:running'), reason: 'R-同文案' });
    await tw.transition(c.id, 'blocked', { request_id: nextRid('gate-fail:blocked'), reason: 'R-同文案' });
    await tw.transition(c.id, 'running', { request_id: nextRid('retry:running'), reason: 'R-同文案' });
    assert.equal(s1aRows(on, 'SELECT status FROM tasks WHERE id = ?', c.id)[0].status, 'running', 'blocked→running 同 reason 新 request_id 必须真执行');
    assert.deepEqual(s1aRows(on, 'SELECT from_status, to_status FROM task_event WHERE task_id = ? ORDER BY id', c.id).slice(-2).map((e) => ({ ...e })), [{ from_status: 'running', to_status: 'blocked' }, { from_status: 'blocked', to_status: 'running' }]);
    // 生成器口径：同 ticket 两次生成器互异（同票重放不误命中旧回执）；同生成器 seq 递增
    const g = makeTaskRequestIdGen('tk-x'); assert.notEqual(g('site'), g('site')); assert.notEqual(makeTaskRequestIdGen('tk-x')('site'), makeTaskRequestIdGen('tk-x')('site'));
  } finally { if (srv) { await new Promise((r) => srv.close(r)); srv.closeAllConnections?.(); } off.db.close(); on.db.close(); }
});

test('任务写口 client：request_id 可选追踪（缺省照发不重试；给了同行 5xx ≤1 次重试同键）；getTask 404→null；4xx 不重试；不泄 token', async () => {
  const TOKEN = 't3.SECRET-BRIDGE-PAYLOAD.SIGNATURE123';
  const mk = (h) => { const seen = []; return { seen, fetch: async (url, init) => { seen.push({ url: String(url), init }); return h(seen.length, seen[seen.length - 1]); } }; };
  // (a) 缺 request_id：照常发送一次；无 x-request-id / body 无 request_id；5xx 不重试（无追踪键）
  const a = mk(() => ({ status: 503, text: async () => JSON.stringify({ ok: false, error: { code: 'BUSY', message: 'busy', retryable: true } }) }));
  const cA = createConsoleHttpClient({ env: { SOFAGENT_API_BASE: 'http://127.0.0.1:8787', SOFAGENT_T3_TOKEN: TOKEN }, fetch: a.fetch });
  const rA = await cA.createTask({ idempotency_key: 'dsh:tk-1', domain: 'd1', trigger_id: 'tk-1', payload_digest: 'sha256:x', acceptance_when: 'a' });
  assert.equal(rA.ok, false); assert.equal(a.seen.length, 1, '无 request_id 不重试');
  assert.equal(a.seen[0].init.headers['x-request-id'], undefined); assert.ok(!('request_id' in JSON.parse(a.seen[0].init.body)));
  // (b) 带 request_id：5xx 重试 1 次，两次 x-request-id / body.request_id 同键 = 调用方给的值；不发自报归属字段
  const b = mk((n) => (n === 1 ? { status: 503, text: async () => JSON.stringify({ ok: false, error: { code: 'BUSY', message: 'busy', retryable: true } }) } : { status: 200, text: async () => JSON.stringify({ ok: true, id: 'ULID_T_0001', inserted: true, tenant_id: 'u1' }) }));
  const cB = createConsoleHttpClient({ env: { SOFAGENT_API_BASE: 'http://127.0.0.1:8787', SOFAGENT_T3_TOKEN: TOKEN }, fetch: b.fetch });
  const rB = await cB.createTask({ request_id: 'rq:create:1', idempotency_key: 'dsh:tk-1', domain: 'd1', trigger_id: 'tk-1', payload_digest: 'sha256:x', acceptance_when: 'a', actor: 'bot:self-claimed' });
  assert.equal(rB.ok, true); assert.equal(b.seen.length, 2, '5xx 只重试 1 次（共 2 次尝试，≤2）');
  assert.equal(b.seen[0].url, 'http://127.0.0.1:8787/v1/task'); assert.equal(b.seen[0].init.headers['x-request-id'], 'rq:create:1'); assert.equal(b.seen[1].init.headers['x-request-id'], 'rq:create:1');
  const sent = JSON.parse(b.seen[0].init.body); assert.equal(sent.request_id, 'rq:create:1');
  assert.ok(!('actor' in sent) && !('owner' in sent) && !('tenant_id' in sent), '不发自报归属字段');
  assert.equal((await cB.createTask({ request_id: '', idempotency_key: 'k' })).error.code, 'INVALID_ARG', 'request_id 给了但空 → INVALID_ARG');
  // (c) getTask：GET /v1/task/:id（200 回 task，404→null）
  const g = mk((n, s) => (s.url.endsWith('/v1/task/T1') ? { status: 200, text: async () => JSON.stringify({ ok: true, task: { id: 'T1', status: 'running', result: null } }) } : { status: 404, text: async () => JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'x' } }) }));
  const cG = createConsoleHttpClient({ env: { SOFAGENT_API_BASE: 'http://127.0.0.1:8787', SOFAGENT_T3_TOKEN: TOKEN }, fetch: g.fetch });
  assert.equal((await cG.getTask('T1')).status, 'running'); assert.equal(await cG.getTask('T2'), null);
  assert.equal(g.seen[0].init.method, 'GET'); assert.equal(g.seen[0].init.headers.authorization, `Bearer ${TOKEN}`);
  // (d) 4xx 不重试；错误脱敏
  let n = 0;
  const f2 = async () => { n += 1; return { status: 403, text: async () => JSON.stringify({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'denied ' + TOKEN, retryable: false } }) }; };
  const c2 = createConsoleHttpClient({ env: { SOFAGENT_API_BASE: 'http://127.0.0.1:8787', SOFAGENT_T3_TOKEN: TOKEN }, fetch: f2 });
  const r2 = await c2.transitionTask('ULID_T_0001', 'running', { reason: 'x', request_id: 'rq:tr:1' });
  assert.equal(r2.ok, false); assert.equal(r2.error.code, 'PERMISSION_DENIED'); assert.equal(n, 1, '4xx 不重试');
  assert.equal(r2.error.message, 'denied [REDACTED]'); assert.ok(!JSON.stringify(r2).includes('SECRET-BRIDGE-PAYLOAD')); assert.equal((await c2.setResult('ULID_T_0001', { a: 1 })).ok, false);
});

test('S3 第 4 轮建议 2：桥侧 transition reason 规范化（去 NUL + 截断 ≤200）在 HTTP 发送前与本地直连同用（on/off 等价）', async () => {
  assert.equal(sanitizeTaskReason('a\u0000b'), 'ab'); assert.equal(sanitizeTaskReason('y'.repeat(250)).length, 200);
  const seen = []; const w = makeHttpTaskWriter({ async transitionTask(id, to, o) { seen.push(o.reason); return { ok: true, id, from: 'pending', to }; } }, makeTaskRequestIdGen('tk-san'));
  await w.transition('T1', 'running', { request_id: 'rq:1', reason: 'A\u0000' + 'x'.repeat(250) });
  assert.equal(seen[0].length, 200, '发送前截断 ≤200'); assert.ok(!seen[0].includes('\u0000'), '去 NUL');
  // 桥侧同一 sanitizeTaskReason：6 处本地直连 transition reason + 适配器发送前共 7 处（on/off 同函数，A11 已断事件 reason 等价）
  const src = fs.readFileSync(path.resolve(REPO, 'apps/channel-dsh/src/ledger-bridge.mjs'), 'utf8'); assert.equal((src.match(/reason: sanitizeTaskReason\(/g) || []).length, 7, '6 处 off 直连 + 1 处 HTTP 适配器均经 sanitizeTaskReason');
});

test('C-2 读侧 503 retryable:true → 可重试忙（stage:error + TASK_BUSY，不落 rejected_no_grant）；403/401 → 仍 rejected_no_grant', async () => {
  const on = mkEnv('busy');
  try {
    const cfgOn = { statePath: path.join(on.dir, 'state.json'), domainId: 'd1', s1aHome: on.s1aHome, objectType: 'ticket', consoleDb: path.join(on.dir, 'missing-console.db') };
    const runWith = async (mkErr) => {
      const dm = mkMockHttp(on.s1aHome); dm.getTask = async () => { throw mkErr(); };
      const tid = 'tk-p2-busy-' + Math.random().toString(36).slice(2, 8);
      return syncTicket({ ...TICKET, id: tid, execution: { directory: '/work/' + tid } }, { httpClient: dm, ontology: on.ontology, skipCard: true, s1aHome: on.s1aHome, s1aEnv: { ...process.env, S1A_HOME: on.s1aHome, STATION_BRIDGE_HTTP: '1' }, cfg: cfgOn });
    };
    const mkE = (code, status, retryable) => () => { const e = new Error(code); e.code = code; e.status = status; e.retryable = retryable; return e; };
    const rBusy = await runWith(mkE('STATE_CONFLICT', 503, true));
    assert.equal(rBusy.stage, 'error', JSON.stringify(rBusy)); assert.equal(rBusy.code, 'TASK_BUSY', '503 忙 → TASK_BUSY，不是 IDENTITY_NO_GRANT'); assert.equal(rBusy.retryable, true);
    assert.notEqual(rBusy.code, 'IDENTITY_NO_GRANT');
    const r403 = await runWith(mkE('PERMISSION_DENIED', 403, false));
    assert.equal(r403.stage, 'rejected_no_grant', JSON.stringify(r403)); assert.equal(r403.code, 'IDENTITY_NO_GRANT');
    assert.equal((await runWith(mkE('UNAUTHENTICATED', 401, false))).stage, 'rejected_no_grant', '401 仍拒办');
    assert.equal((await runWith(mkE('GATE_UNAVAILABLE', 503, false))).stage, 'rejected_no_grant', '非 retryable 的 503 仍按原口径拒办');
    // F-2（C-2 收窄）：503 忙判据须 code==='STATE_CONFLICT' —— GATE_UNAVAILABLE 等其它 503（即便 retryable:true）不判 TASK_BUSY，仍按原口径拒办
    const rGate503 = await runWith(mkE('GATE_UNAVAILABLE', 503, true));
    assert.equal(rGate503.stage, 'rejected_no_grant', JSON.stringify(rGate503)); assert.equal(rGate503.code, 'IDENTITY_NO_GRANT'); assert.notEqual(rGate503.code, 'TASK_BUSY');
    const rOther503 = await runWith(mkE('INTERNAL', 503, true));
    assert.equal(rOther503.stage, 'rejected_no_grant', JSON.stringify(rOther503)); assert.equal(rOther503.code, 'IDENTITY_NO_GRANT');
    // 真 client 形状：GET /v1/task/:id 回 503 STATE_CONFLICT retryable:true → ConsoleHttpError{status:503, retryable:true}（httpRead 据此判忙）
    const cBusy = createConsoleHttpClient({ env: { SOFAGENT_API_BASE: 'http://127.0.0.1:8787', SOFAGENT_T3_TOKEN: 't3.X.Y' }, fetch: async () => ({ status: 503, text: async () => JSON.stringify({ ok: false, error: { code: 'STATE_CONFLICT', message: 'busy', retryable: true } }) }) });
    await assert.rejects(() => cBusy.getTask('T1'), (e) => e.code === 'STATE_CONFLICT' && e.status === 503 && e.retryable === true);
    // 真 client 形状：503 GATE_UNAVAILABLE retryable:true 经真 client → httpRead 不判忙（走原口径 rejected_no_grant）
    const cGate = createConsoleHttpClient({ env: { SOFAGENT_API_BASE: 'http://127.0.0.1:8787', SOFAGENT_T3_TOKEN: 't3.X.Y' }, fetch: async () => ({ status: 503, text: async () => JSON.stringify({ ok: false, error: { code: 'GATE_UNAVAILABLE', message: 'gate down', retryable: true } }) }) });
    const dmGate = mkMockHttp(on.s1aHome); dmGate.getTask = (id) => cGate.getTask(id);
    const tidG = 'tk-p2-busy-gate'; const rRealGate = await syncTicket({ ...TICKET, id: tidG, execution: { directory: '/work/' + tidG } }, { httpClient: dmGate, ontology: on.ontology, skipCard: true, s1aHome: on.s1aHome, s1aEnv: { ...process.env, S1A_HOME: on.s1aHome, STATION_BRIDGE_HTTP: '1' }, cfg: cfgOn });
    assert.equal(rRealGate.stage, 'rejected_no_grant', JSON.stringify(rRealGate)); assert.equal(rRealGate.code, 'IDENTITY_NO_GRANT');
    const dmBusy = mkMockHttp(on.s1aHome); dmBusy.getTask = (id) => cBusy.getTask(id);
    const tidB = 'tk-p2-busy-real'; const rRealBusy = await syncTicket({ ...TICKET, id: tidB, execution: { directory: '/work/' + tidB } }, { httpClient: dmBusy, ontology: on.ontology, skipCard: true, s1aHome: on.s1aHome, s1aEnv: { ...process.env, S1A_HOME: on.s1aHome, STATION_BRIDGE_HTTP: '1' }, cfg: cfgOn });
    assert.equal(rRealBusy.stage, 'error', JSON.stringify(rRealBusy)); assert.equal(rRealBusy.code, 'TASK_BUSY'); assert.equal(rRealBusy.retryable, true);
  } finally { on.db.close(); }
});

test('C-6 getObject 包进 httpRead：对象读抛错 / asLib 失败（非 ANCHOR_NOT_FOUND）→ 读侧归口，不冒 stage:error；503 忙 → TASK_BUSY', async () => {
  const on = mkEnv('getobj');
  try {
    const cfgOn = { statePath: path.join(on.dir, 'state.json'), domainId: 'd1', s1aHome: on.s1aHome, objectType: 'ticket', consoleDb: path.join(on.dir, 'missing-console.db') };
    const runWith = async (impl) => {
      const dm = mkMockHttp(on.s1aHome); dm.getObject = impl;
      const tid = 'tk-p2-getobj-' + Math.random().toString(36).slice(2, 8);
      return syncTicket({ ...TICKET, id: tid, execution: { directory: '/work/' + tid } }, { httpClient: dm, ontology: on.ontology, skipCard: true, s1aHome: on.s1aHome, s1aEnv: { ...process.env, S1A_HOME: on.s1aHome, STATION_BRIDGE_HTTP: '1' }, cfg: cfgOn });
    };
    // (a) 极端网络错：getObject 抛（client 内部异常）→ 不抛、不冒 stage:error，按读侧归口 rejected_no_grant
    const rThrow = await runWith(async () => { const e = new Error('boom'); e.code = 'CONSOLE_HTTP_UNAVAILABLE'; throw e; });
    assert.equal(rThrow.stage, 'rejected_no_grant', JSON.stringify(rThrow)); assert.equal(rThrow.code, 'IDENTITY_NO_GRANT');
    // (b) asLib 形制失败（403 PERMISSION_DENIED，不抛）→ 同归口（此前会落 stage:error）
    const rDenied = await runWith(async () => ({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'denied', retryable: false } }));
    assert.equal(rDenied.stage, 'rejected_no_grant', JSON.stringify(rDenied)); assert.equal(rDenied.code, 'IDENTITY_NO_GRANT');
    // (c) asLib 形制瞬时忙（STATE_CONFLICT + retryable:true）→ 可重试忙 TASK_BUSY
    const rBusy = await runWith(async () => ({ ok: false, error: { code: 'STATE_CONFLICT', message: 'busy', retryable: true } }));
    assert.equal(rBusy.stage, 'error', JSON.stringify(rBusy)); assert.equal(rBusy.code, 'TASK_BUSY'); assert.equal(rBusy.retryable, true);
  } finally { on.db.close(); }
});

test('F-1（S3 第 1 轮裁定）HTTP-on 挂起单状态不可用不落终态：404→null / 403 / 503 / 网络错 / 无 getHold 的只读 mock / 未知 state（G-2）均保持 gate_held（step 仍 gate_held、不置 gateHoldExpired）→ 下轮明确 approved 正常推进 submitted；明确 expired/rejected 才落 gate_denied；全程不碰 wdb', async () => {
  const on = mkEnv('holdmock');
  try {
    const id = 'tk-p5-holdmock'; const ref = '/work/' + id; const HOLD = 'hold_abc123def4567890';
    // 夹具：真实 s1a 任务（已 awaiting_human），供 approved 分支走 setResult 后不再 transition
    const TID = realWriter.createTask({ tenantId: 'u1', owner: 'u1', idempotencyKey: 'dsh:' + id, domain: 'd1', triggerId: id, payloadDigest: 'sha256:hm', acceptanceWhen: 'x', actor: 'org:u1', env: { S1A_HOME: on.s1aHome } }).id;
    realWriter.transition(TID, 'running', { env: { S1A_HOME: on.s1aHome }, actor: 'org:u1' });
    realWriter.transition(TID, 'awaiting_human', { env: { S1A_HOME: on.s1aHome }, actor: 'org:u1', reason: 'fixture awaiting_human' });
    // 游标夹具按 tag 落盘：同 tag 复用 = 同一张票的「下一轮」
    const statePathOf = (tag) => path.join(on.dir, `state-${tag}.json`);
    const seedState = (tag) => { const p = statePathOf(tag); fs.writeFileSync(p, JSON.stringify({ tickets: { [id]: { step: 'gate_held', gateHoldId: HOLD, taskId: TID, tenantId: 'u1', objectRef: ref, dispatched: true, mode: 'live' } } })); return p; };
    const mkRun = async (tag, getHoldImpl) => {
      const dm = mkMockHttp(on.s1aHome);
      dm.getObject = async () => ({ ok: true, object_ref: ref, state: 'assigned', version: 2 });
      dm.getObjectView = async () => ({ ok: true, object_ref: ref, state: 'assigned', version: 2 });
      if (getHoldImpl) dm.getHold = async (hid) => { dm.calls.push('hold:get:' + hid); return getHoldImpl(hid); };
      const statePath = fs.existsSync(statePathOf(tag)) ? statePathOf(tag) : seedState(tag);
      const cfgOn = { statePath, domainId: 'd1', s1aHome: on.s1aHome, objectType: 'ticket', consoleDb: path.join(on.dir, 'missing-console.db') };
      const r = await syncTicket({ ...TICKET, id, execution: { directory: ref } }, { httpClient: dm, ontology: on.ontology, skipCard: true, s1aHome: on.s1aHome, s1aEnv: { ...process.env, S1A_HOME: on.s1aHome, STATION_BRIDGE_HTTP: '1' }, cfg: cfgOn });
      const saved = JSON.parse(fs.readFileSync(statePath, 'utf8')).tickets[id];
      return { r, dm, saved };
    };
    const mkErr = (code, status, retryable) => () => { const e = new Error(code); e.code = code; e.status = status; e.retryable = retryable; throw e; };
    // pending：经 HTTP 读回挂起单状态原样 gate_held（consoleDb 不存在 → 证明不碰 wdb）
    const pend = await mkRun('pending', async () => ({ hold_id: HOLD, state: 'pending' }));
    assert.equal(pend.r.stage, 'gate_held', JSON.stringify(pend.r)); assert.equal(pend.r.hold_id, HOLD);
    assert.deepEqual(pend.dm.calls.filter((c) => c.startsWith('hold:get:')), ['hold:get:' + HOLD], '读挂起单状态走 HTTP client.getHold');
    assert.equal(pend.saved.step, 'gate_held');
    // 不落终态五连（R1 重要）：读不到明确状态 → 保持 gate_held、step 仍 gate_held、无 gateHoldExpired、不写 s1a
    for (const [tag, impl, why] of [
      ['null', async () => null, 'NOT_FOUND'],
      ['denied', mkErr('PERMISSION_DENIED', 403, false), 'PERMISSION_DENIED'],
      ['busy', mkErr('STATE_CONFLICT', 503, true), 'STATE_CONFLICT'],
      ['gate503', mkErr('GATE_UNAVAILABLE', 503, true), 'GATE_UNAVAILABLE'],
      ['net', mkErr('CONSOLE_HTTP_UNAVAILABLE', 0, true), 'CONSOLE_HTTP_UNAVAILABLE'],
      ['noget', null, 'CONSOLE_HTTP_UNAVAILABLE'],
      // RP27-P6 G-2：未知 state（闭集外，如未来新增状态）视同不可用——保持 gate_held、不落 expired/gate_denied 终态
      ['unknown_state', async () => ({ hold_id: HOLD, state: 'archived_v2' }), 'UNKNOWN_STATE'],
    ]) {
      const x = await mkRun(tag, impl);
      assert.equal(x.r.stage, 'gate_held', tag + '：' + JSON.stringify(x.r));
      assert.equal(x.r.hold_id, HOLD, tag); assert.equal(x.r.hold_state_unavailable, true, tag); assert.equal(x.r.code, why, tag);
      assert.equal(x.saved.step, 'gate_held', tag + '：step 保持 gate_held（不落 gate_denied）'); assert.ok(!x.saved.gateHoldExpired, tag + '：不得置 gateHoldExpired');
      assert.ok(!x.dm.calls.some((c) => c.startsWith('task:') && c !== 'task:get'), tag + '：不写 s1a（无 setResult/transition）');
    }
    // 下一轮返回明确 approved：复用 'null' 落盘游标（上轮已保持 gate_held 的同一张票）→ 正常推进 submitted（不崩不碰 wdb）
    const appr = await mkRun('null', async () => ({ hold_id: HOLD, state: 'approved' }));
    assert.equal(appr.r.stage, 'submitted', JSON.stringify(appr.r)); assert.equal(appr.r.task_id, TID);
    assert.ok(appr.dm.calls.includes('hold:get:' + HOLD) && appr.dm.calls.includes('task:setResult'), 'hold 读 + setResult 均走 HTTP：' + JSON.stringify(appr.dm.calls));
    // 明确 state 才落终态：expired → gate_denied / GATE_HOLD_EXPIRED / gateHoldExpired=true；rejected → gate_denied（不置 gateHoldExpired）
    const exp = await mkRun('expired', async () => ({ hold_id: HOLD, state: 'expired' }));
    assert.equal(exp.r.stage, 'gate_denied', JSON.stringify(exp.r)); assert.equal(exp.r.reason, 'GATE_HOLD_EXPIRED'); assert.equal(exp.saved.step, 'gate_denied'); assert.equal(exp.saved.gateHoldExpired, true);
    const rej = await mkRun('rejected', async () => ({ hold_id: HOLD, state: 'rejected' }));
    assert.equal(rej.r.stage, 'gate_denied', JSON.stringify(rej.r)); assert.equal(rej.saved.step, 'gate_denied'); assert.ok(!rej.saved.gateHoldExpired, 'rejected 不置 gateHoldExpired');
  } finally { on.db.close(); }
});

test('RP27-FIX report 非 ready：off/on 均把主仓 task 落 blocked 且只写一次，后续轮 early-return 不再 dispatched 不 submit', async () => {
  const off = mkEnv('rblk-off'); const on = mkEnv('rblk-on');
  try {
    const TB = {
      id: 'tk-p2-report-blocked', title: 'report blocked', mandate: { actor: { source: 'manual', id: 'u1' } },
      execution: { directory: '/work/tk-p2-report-blocked' },
      assignments: [{ state: 'ended', report: { state: 'blocked', summary: '复核 FAIL：证据缺失' } }],
    };
    // off：真实 s1a writer 直连
    const cfgOff = { statePath: path.join(off.dir, 'state.json'), domainId: 'd1', s1aHome: off.s1aHome, objectType: 'ticket', consoleDb: off.dbFile };
    const runOff = (t) => syncTicket(t, { ontology: off.ontology, skipCard: true, s1aHome: off.s1aHome, s1aEnv: { ...process.env, S1A_HOME: off.s1aHome }, cfg: cfgOff });
    const o1 = await runOff(TB);
    assert.equal(o1.stage, 'report_blocked', JSON.stringify(o1));
    assert.equal(o1.code, 'REPORT_BLOCKED');
    assert.equal(o1.main_state, 'assigned');
    assert.equal((await runOff(TB)).stage, 'report_blocked_held');
    assert.equal((await runOff(TB)).stage, 'report_blocked_held');
    const rowOff = s1aRows(off, 'SELECT id, status FROM tasks WHERE idempotency_key = ?', 'dsh:tk-p2-report-blocked')[0];
    assert.equal(rowOff.status, 'blocked');
    const evOff = s1aRows(off, 'SELECT from_status, to_status FROM task_event WHERE task_id = ? ORDER BY id', rowOff.id).map((e) => ({ ...e }));
    assert.deepEqual(evOff, [{ from_status: null, to_status: 'pending' }, { from_status: 'pending', to_status: 'running' }, { from_status: 'running', to_status: 'blocked' }], 'off：建单 pending + 首跳 running + blocked 一次');
    // on：任务写口走 HTTP mock（委托真实 writer）
    const mockOn = mkMockHttp(on.s1aHome);
    const cfgOn = { statePath: path.join(on.dir, 'state.json'), domainId: 'd1', s1aHome: on.s1aHome, objectType: 'ticket', consoleDb: path.join(on.dir, 'missing-console.db') };
    const runOn = (t) => syncTicket(t, { httpClient: mockOn, ontology: on.ontology, skipCard: true, s1aHome: on.s1aHome, s1aEnv: { ...process.env, S1A_HOME: on.s1aHome, STATION_BRIDGE_HTTP: '1' }, cfg: cfgOn });
    const n1 = await runOn(TB);
    assert.equal(n1.stage, 'report_blocked', JSON.stringify(n1));
    assert.equal(n1.code, 'REPORT_BLOCKED');
    assert.equal((await runOn(TB)).stage, 'report_blocked_held');
    assert.equal((await runOn(TB)).stage, 'report_blocked_held');
    const rowOn = s1aRows(on, 'SELECT id, status FROM tasks WHERE idempotency_key = ?', 'dsh:tk-p2-report-blocked')[0];
    assert.equal(rowOn.status, 'blocked');
    const evOn = s1aRows(on, 'SELECT from_status, to_status FROM task_event WHERE task_id = ? ORDER BY id', rowOn.id).map((e) => ({ ...e }));
    assert.deepEqual(evOn, [{ from_status: null, to_status: 'pending' }, { from_status: 'pending', to_status: 'running' }, { from_status: 'running', to_status: 'blocked' }], 'on：建单 pending + 首跳 running + blocked 一次');
    assert.equal(mockOn.calls.filter((c) => c === 'task:transition:blocked').length, 1, 'HTTP-on blocked transition 只调一次');
    assert.equal(mockOn.calls.filter((c) => c === 'task:setResult').length, 0, 'report_blocked 不 setResult');
    assert.equal(mockOn.calls.filter((c) => c.startsWith('handoff:submit')).length, 0, 'report_blocked 不 submit');
    assert.equal(mockOn.reqIds.filter((x) => typeof x === 'string' && x.includes('report-blocked:blocked')).length, 1, 'on 显式 request_id 仅一次');
    assert.equal(mockOn.calls.filter((c) => c === 'task:get').length, 2, '首轮两次状态读（首跳+收口）；后续 held 轮早退不重复读状态机');
  } finally { off.db.close(); on.db.close(); }
});

test('RP27-FIX 硬门禁 gate_failed_blocked 终态：off/on 首轮落 blocked 一次，后续轮 gate_blocked_held 早退（不重跑门禁/不重写状态机）', async () => {
  const off = mkEnv('gblk-off'); const on = mkEnv('gblk-on');
  try {
    const TG = {
      id: 'tk-p2-gate-blocked', title: 'gate blocked', mandate: { actor: { source: 'manual', id: 'u1' } },
      execution: { directory: '/work/tk-p2-gate-blocked' },
      artifacts: [{ path: 'deliverables/report.md' }],
      assignments: [{ state: 'ended', report: { state: 'ready', summary: 'P2 自称完成' } }],
    };
    const failGateOf = () => { let n = 0; const fn = () => { n++; return { status: 'fail', reason_code: 'TESTS_FAIL', reason: '注入门禁失败', checks: [{ name: 'inject', rc: 1 }] }; }; return { fn, count: () => n }; };
    // off：真实 s1a writer 直连
    const offGate = failGateOf();
    const cfgOff = { statePath: path.join(off.dir, 'state.json'), domainId: 'd1', s1aHome: off.s1aHome, objectType: 'ticket', consoleDb: off.dbFile };
    const runOff = () => syncTicket(TG, { ontology: off.ontology, skipCard: true, s1aHome: off.s1aHome, s1aEnv: { ...process.env, S1A_HOME: off.s1aHome }, cfg: cfgOff, runHardGate: offGate.fn });
    const ro1 = await runOff();
    assert.equal(ro1.stage, 'gate_failed_blocked', JSON.stringify(ro1));
    assert.equal(offGate.count(), 1);
    assert.equal((await runOff()).stage, 'gate_blocked_held');
    assert.equal((await runOff()).stage, 'gate_blocked_held');
    assert.equal(offGate.count(), 1, 'off：后续轮不再调用 runHardGate');
    const rowOff = s1aRows(off, 'SELECT id, status FROM tasks WHERE idempotency_key = ?', 'dsh:tk-p2-gate-blocked')[0];
    assert.equal(rowOff.status, 'blocked');
    const evOff = s1aRows(off, 'SELECT from_status, to_status FROM task_event WHERE task_id = ? ORDER BY id', rowOff.id).map((e) => ({ ...e }));
    assert.deepEqual(evOff, [{ from_status: null, to_status: 'pending' }, { from_status: 'pending', to_status: 'running' }, { from_status: 'running', to_status: 'blocked' }], 'off：建单 pending + 首跳 running + blocked 一次');
    // on：任务写口走 HTTP mock（委托真实 writer）
    const mockOn = mkMockHttp(on.s1aHome);
    const onGate = failGateOf();
    const cfgOn = { statePath: path.join(on.dir, 'state.json'), domainId: 'd1', s1aHome: on.s1aHome, objectType: 'ticket', consoleDb: path.join(on.dir, 'missing-console.db') };
    const runOn = () => syncTicket(TG, { httpClient: mockOn, ontology: on.ontology, skipCard: true, s1aHome: on.s1aHome, s1aEnv: { ...process.env, S1A_HOME: on.s1aHome, STATION_BRIDGE_HTTP: '1' }, cfg: cfgOn, runHardGate: onGate.fn });
    const rn1 = await runOn();
    assert.equal(rn1.stage, 'gate_failed_blocked', JSON.stringify(rn1));
    assert.equal(onGate.count(), 1);
    assert.equal((await runOn()).stage, 'gate_blocked_held');
    assert.equal((await runOn()).stage, 'gate_blocked_held');
    assert.equal(onGate.count(), 1, 'on：后续轮不再调用 runHardGate');
    const rowOn = s1aRows(on, 'SELECT id, status FROM tasks WHERE idempotency_key = ?', 'dsh:tk-p2-gate-blocked')[0];
    assert.equal(rowOn.status, 'blocked');
    const evOn = s1aRows(on, 'SELECT from_status, to_status FROM task_event WHERE task_id = ? ORDER BY id', rowOn.id).map((e) => ({ ...e }));
    assert.deepEqual(evOn, [{ from_status: null, to_status: 'pending' }, { from_status: 'pending', to_status: 'running' }, { from_status: 'running', to_status: 'blocked' }], 'on：建单 pending + 首跳 running + blocked 一次');
    assert.equal(mockOn.calls.filter((c) => c === 'task:transition:blocked').length, 1, 'HTTP-on blocked transition 只调一次');
    assert.equal(mockOn.calls.filter((c) => c === 'task:setResult').length, 1, 'HTTP-on gate result 只写一次');
    assert.equal(mockOn.calls.filter((c) => c.startsWith('handoff:submit')).length, 0, 'gate fail 不 submit');
    assert.equal(mockOn.calls.filter((c) => c === 'task:get').length, 3, '首轮 3 次状态读（首跳 running + gate state + blocked 前 status）；后续 held 轮早退 0 读');
  } finally { off.db.close(); on.db.close(); }
});

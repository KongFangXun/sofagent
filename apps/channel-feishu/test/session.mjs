// apps/channel-feishu/test/session.mjs · 会话绑定（M1 遗留 #4 闭环）+ 重启后旧 nonce 仍 409
// 跑法：env -u SOFAGENT_TOKEN_SECRET node apps/channel-feishu/test/session.mjs
// 自设测试密钥；seal 落链要本机有 seal 的 CLI 产物（没有则该条 not-measured，退 3，不糊）。
// 退出码：0 全过 · 1 有红 · 3 未判（seal 未装）
// 测试态：resolveBase 生产态只收 https://，本件用 http 本机 mock，单跑也须钉 NODE_ENV=test。
process.env.NODE_ENV ??= 'test';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { migrate } from '../../db/migrate.mjs';
import { openDb, sign } from '../../bridge/src/lib.mjs';
import { loadOntology } from '../../bridge/src/ontology.mjs';
import { digestParams, createFeishuRouter } from '../src/callback.mjs';
import { bindSession } from '../src/session.mjs';
import { preparePrivateSeal } from '../../bridge/test/seal-snapshot.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const ONTOLOGY = path.join(REPO, 'ontology', 'export.json');

const KEY = 'm2-session-encrypt-key';
process.env.FEISHU_ENCRYPT_KEY = KEY;
process.env.SOFAGENT_TOKEN_SECRET = 'm2-session-token-secret';

let pass = 0;
let fail = 0;
let nm = 0; // not-measured：缺外部依赖（seal）导致判据不可测，单列不计红，末尾以 rc=3 退
async function check(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    if (e?.nm === true) {
      nm++;
      console.log(`  ○ ${name}\n      not-measured：${e.message.split('\n')[0]}`);
      return;
    }
    fail++;
    console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofagent-session-'));
const SEAL_BIN = preparePrivateSeal(tmp);
process.env.SOFAGENT_SEAL_BIN = SEAL_BIN;
const dbFile = path.join(tmp, 'session.db');
migrate(dbFile);

const T = '2026-12-04T00:00:00Z';
const DOM = 'dom.tech';
const FU = 'fu1';
let db = openDb(dbFile);
db.exec(`
  INSERT INTO domain VALUES ('${DOM}','技术开发','o1','${T}');
  INSERT INTO org_node VALUES ('o1','${DOM}','dept','技术开发部',NULL,'manual','${T}',NULL);
  INSERT INTO org_node VALUES ('u1','${DOM}','user','甲','o1','manual','${T}',NULL);
  INSERT INTO role_grant VALUES ('u1','${DOM}','signer','${T}','admin',NULL);
  INSERT INTO identity VALUES ('feishu','${FU}','${DOM}','u1','${T}',NULL);
  INSERT INTO bot_binding VALUES ('bd1','${DOM}','b.triage','o1','active',NULL,'${T}');
  INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
    VALUES ('SESS-1','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
  INSERT INTO handoff_record VALUES ('rc_s1', 1, '${DOM}', 't-sess-1', 'SESS-1',
    'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
  INSERT INTO approval VALUES ('ap_s1', 1, '${DOM}','sign','task','t-sess-1','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
  INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
    VALUES ('SESS-2','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
  INSERT INTO handoff_record VALUES ('rc_s2', 2, '${DOM}', 't-sess-2', 'SESS-2',
    'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
  INSERT INTO approval VALUES ('ap_s2', 2, '${DOM}','sign','task','t-sess-2','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
`);

const ontology = loadOntology(ONTOLOGY);
const signed = (raw, ts, nonce) =>
  crypto.createHash('sha256').update(`${ts}${nonce}${KEY}`, 'utf8').update(Buffer.from(raw, 'utf8')).digest('hex');

// ── seal 夹具（sign 之后才可能有 seal_link）：临时 git 仓 + HMAC + ≥2 条记录 ──
let sealReady = fs.existsSync(SEAL_BIN);
let sealHome = null;
if (sealReady) {
  sealHome = path.join(tmp, 'sealrepo');
  const wfDir = path.join(sealHome, '.github', 'workflows');
  fs.mkdirSync(wfDir, { recursive: true });
  const wf = path.join(wfDir, 'demo.yml');
  fs.writeFileSync(wf, 'name: d\non: push\njobs: {}\n');
  fs.writeFileSync(path.join(sealHome, '.gitignore'), '.seal/\n');
  process.env.SOFAGENT_SEAL_BIN = SEAL_BIN;
  process.env.SOFAGENT_SEAL_CWD = sealHome;
  process.env.SEAL_HMAC_KEY = 'm2-session-hmac-key'; // 必须在预置记录之前设：链一旦分叉就验不回 ok
  const git = (...a) => execFileSync('git', ['-C', sealHome, ...a], { stdio: 'ignore' });
  git('init', '-q', '.');
  git('add', '-A');
  git('-c', 'user.email=s@l', '-c', 'user.name=s', 'commit', '-qm', 'i');
  // 改用 `record --event` 预置（与 ledgerLocal.seal 同一条命令，一条事件恰一条记录），不再靠改 workflow 命中规则
  for (const subject of ['preset-1', 'preset-2']) {
    execFileSync(
      process.execPath,
      [SEAL_BIN, 'record', '--event', JSON.stringify({ surface: 'approval', action: 'record', subject, verdict: 'pass' })],
      { cwd: sealHome, stdio: 'ignore' }
    );
  }
  console.log(`  seal：${SEAL_BIN} · 已预置 2 条历史记录（record --event ×2，同一把 HMAC 密钥）`);
}

console.log('\n会话绑定 + 重启后重放');

try {
  // ① 缺参即拒
  await check('bindSession 缺 task_id → INVALID_ARG', () => {
    const r = bindSession(db, { dsh_session_id: 's-x', domain_id: DOM });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'INVALID_ARG');
  });

  // ② 首次绑定：补 session_link + 写 task_link
  const b1 = bindSession(db, { dsh_session_id: 's1', domain_id: DOM, task_id: 't-sess-1' });
  await check('bindSession 首次 → ok · created=true · session_link/task_link 各 1 行', () => {
    assert.equal(b1.ok, true, JSON.stringify(b1));
    assert.equal(b1.created, true);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM session_link WHERE dsh_session_id = 's1'").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM task_link WHERE task_id = 't-sess-1'").get().n, 1);
  });

  // ③ 幂等：同 task 重入不新增行
  const b2 = bindSession(db, { dsh_session_id: 's1', domain_id: DOM, task_id: 't-sess-1' });
  await check('bindSession 重复（同 task）→ ok · created=false · 行数不变', () => {
    assert.equal(b2.ok, true);
    assert.equal(b2.created, false);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_link').get().n, 1);
  });

  // ③.5 F-2：另一个会话要绑已被 s1 占住的 task → 冲突且回滚（不留半条 session_link）
  const beforeBind = db.prepare('SELECT COUNT(*) AS n FROM session_link').get().n;
  const b4 = bindSession(db, { dsh_session_id: 's2', domain_id: DOM, task_id: 't-sess-1' });
  await check('F-2 s2 绑 s1 已占的 task → STATE_CONFLICT · 行数不变 · task_link 仍指 s1', () => {
    assert.equal(b4.ok, false);
    assert.equal(b4.code, 'STATE_CONFLICT');
    assert.match(b4.message, /任务|task/i);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_link').get().n, beforeBind);
    assert.equal(db.prepare("SELECT dsh_session_id FROM task_link WHERE task_id = 't-sess-1'").get().dsh_session_id, 's1');
  });

  // ④ 同会话换绑另一个 task：拒（一个会话只绑一个 task）
  const b3 = bindSession(db, { dsh_session_id: 's1', domain_id: DOM, task_id: 't-sess-2' });
  await check('同会话换 task → STATE_CONFLICT（不静默改绑）', () => {
    assert.equal(b3.ok, false);
    assert.equal(b3.code, 'STATE_CONFLICT');
  });

  // ④.5 已结束会话不复用（M3 ⑤.1c）：ended_at 非空的会话不许再吃新 task
  db.prepare('INSERT INTO session_link (dsh_session_id, domain_id, binding_id, cwd, profile, started_at, ended_at) VALUES (?,?,NULL,?,?,?,?)').run(
    's-ended',
    DOM,
    'feishu',
    'feishu',
    T,
    T
  );
  const taskBefore = db.prepare('SELECT COUNT(*) AS n FROM task_link').get().n;
  const bEnded = bindSession(db, { dsh_session_id: 's-ended', domain_id: DOM, task_id: 't-ended' });
  await check('已结束会话 → STATE_CONFLICT · task_link 行数不变', () => {
    assert.equal(bEnded.ok, false);
    assert.equal(bEnded.code, 'STATE_CONFLICT');
    assert.match(String(bEnded.message), /会话已结束/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_link').get().n, taskBefore);
  });

  // ⑤ M1 遗留 #4 闭环：绑定后 sign 才查得到会话 → seal_link 有行
  const rSign = await sign(db, ontology, { org_id: 'u1', domain_id: DOM, task_id: 't-sess-1' }, {
    approval_id: 'ap_s1',
    expected_version: 1,
  });
  await check('bindSession 后 sign → seal_link 有行（chain=ok）', () => {
    assert.equal(rSign.ok, true, JSON.stringify(rSign));
    if (!sealReady) throw Object.assign(new Error(`seal 未装（${SEAL_BIN}）：判据无法测量`), { nm: true });
    const link = db.prepare("SELECT * FROM seal_link WHERE dsh_session_id = 's1'").get();
    assert.ok(link, 'seal_link 应有 1 行');
    assert.equal(link.verified_chain, 'ok');
    assert.equal(link.seq_from, link.seq_to);
  });

  // ⑥ 重启后旧 nonce 仍 409：先签一张（消费），关库，重开，再打同一张
  bindSession(db, { dsh_session_id: 's2', domain_id: DOM, task_id: 't-sess-2' });
  const card = {
    action: 'sign',
    params: { object_ref: 'SESS-2', expected_version: 1 },
    expected_version: 1,
    nonce: 'nc_restart',
    display: { object_ref: 'SESS-2', version: 1 },
  };
  db.prepare('INSERT INTO nonce (nonce, domain_id, approval_id, action, params_digest, issued_at) VALUES (?,?,?,?,?,?)').run(
    card.nonce,
    DOM,
    'ap_s2',
    'sign',
    digestParams(card),
    T
  );
  const raw = JSON.stringify({ schema: '2.0', event: { operator: { user_id: FU }, action: { value: card } } });

  async function postOnce(conn) {
    const server = http.createServer(async (req, res) => {
      const handled = await createFeishuRouter({ db: conn, ontology })(req, res);
      if (!handled) {
        res.writeHead(404);
        res.end('{}');
      }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const ts = Math.floor(Date.now() / 1000);
    const r = await fetch(`http://127.0.0.1:${server.address().port}/feishu/callback`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-lark-request-timestamp': String(ts),
        'x-lark-request-nonce': 'nc_head',
        'x-lark-signature': signed(raw, ts, 'nc_head'),
      },
      body: raw,
    });
    const body = await r.json();
    await new Promise((x) => server.close(x));
    return { status: r.status, body };
  }

  const first = await postOnce(db);
  db.close();
  db = openDb(dbFile);
  const second = await postOnce(db);
  await check('关库重开后旧 nonce 仍 409（核签计数不丢）', () => {
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(second.status, 409, JSON.stringify(second.body));
    assert.equal(second.body.code, 'STATE_CONFLICT');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM approval').get().n, 2, '不应新增 approval 行');
  });
} finally {
  try {
    db.close();
  } catch {
    /* 已关 */
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${fail > 0 ? '有红' : nm > 0 ? '未判' : '全绿'}：${pass} 通过 · ${fail} 失败${nm ? ` · ${nm} 未判` : ''} · 绑定幂等 · 重启后仍 409`);
process.exit(fail > 0 ? 1 : nm > 0 ? 3 : 0);

// apps/bridge/test/m35.mjs · M3.5 五条判据的 HTTP 面落点（判据 1/2/3/4；判据 5 在十二件回归里）
// 跑法：SOFAGENT_CONFLICT_THRESHOLD=0.5 env -u SOFAGENT_TOKEN_SECRET node apps/bridge/test/m35.mjs
//   阈值 0.5 是**夹具值，非生产阈值**；生产缺省 null ⇒ /v1/adopt 回 MEMORY_GATE_BLOCKED。
// 判据 1 走纯 HTTP：createConsoleServer + fetch，不直调 memory.mjs、不手改库。
// 采纳写运行时判据件（缺省 ./.sofagent/SKILL.md 或 SOFAGENT_SKILLS_PATH）；仓内 skill/bot.sofagent/SKILL.md
// 只是分发模板，本件断言它逐字不变（此前缺省落在仓内，测试得「开工备份、收工还原」替产品擦）。
// 退出码：0 全过 · 1 有红

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import { migrate } from '../../db/migrate.mjs';
import { openDb } from '../src/lib.mjs';
import { loadOntology } from '../src/ontology.mjs';
import { issueToken, TOKEN_TTL_SECONDS } from '../src/identity.mjs';
import { createConsoleServer } from '../../console/src/server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const ONTOLOGY = path.join(REPO, 'ontology', 'export.json');
const REPO_SKILL = path.join(REPO, 'skill', 'bot.sofagent', 'SKILL.md');
const repoSkillBefore = fs.readFileSync(REPO_SKILL, 'utf8'); // 收工断言逐字未变
const SECRET = 'm35-test-secret-not-for-production';
process.env.SOFAGENT_TOKEN_SECRET = SECRET;

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofagent-m35-'));
const dbFile = path.join(tmp, 'm35.db');
const RUNTIME_SKILL = path.join(tmp, 'SKILL.md'); // 运行时判据件落点（显式指定，不碰 cwd）
fs.writeFileSync(RUNTIME_SKILL, '# t\n');
process.env.SOFAGENT_SKILLS_PATH = RUNTIME_SKILL;
migrate(dbFile);

const T = '2026-12-04T00:00:00Z';
const DOM = 'dom.tech';
const DOM2 = 'dom.other';
let db = openDb(dbFile);
db.exec(`
  INSERT INTO domain VALUES ('${DOM}','技术开发','o1','${T}');
  INSERT INTO domain VALUES ('${DOM2}','别的域','o2','${T}');
  INSERT INTO org_node VALUES ('o1','${DOM}','dept','技术开发部',NULL,'manual','${T}',NULL);
  INSERT INTO org_node VALUES ('o2','${DOM2}','dept','其他部',NULL,'manual','${T}',NULL);
  INSERT INTO org_node VALUES ('u1','${DOM}','user','核签人','o1','manual','${T}',NULL);
  INSERT INTO org_node VALUES ('u2','${DOM}','user','旁观者','o1','manual','${T}',NULL);
  INSERT INTO org_node VALUES ('u4','${DOM2}','user','外域核签人','o2','manual','${T}',NULL);
  INSERT INTO role_grant VALUES ('u1','${DOM}','signer','${T}','admin',NULL);
  INSERT INTO role_grant VALUES ('u2','${DOM}','viewer','${T}','admin',NULL);
  INSERT INTO role_grant VALUES ('u4','${DOM2}','signer','${T}','admin',NULL);
  INSERT INTO identity VALUES ('manual','u1','${DOM}','u1','${T}',NULL);
  INSERT INTO identity VALUES ('manual','u2','${DOM}','u2','${T}',NULL);
  INSERT INTO identity VALUES ('manual','u4','${DOM2}','u4','${T}',NULL);
  -- 零域用户 u6（有 identity、无 role_grant）与双域用户 u7（dom.tech + dom.other 都是 viewer）
  INSERT INTO domain VALUES ('dom.third','第三个域','o3','${T}');
  INSERT INTO org_node VALUES ('o3','dom.third','dept','第三部',NULL,'manual','${T}',NULL);
  INSERT INTO org_node VALUES ('u6','${DOM}','user','零域用户','o1','manual','${T}',NULL);
  INSERT INTO org_node VALUES ('u7','${DOM}','user','双域用户','o1','manual','${T}',NULL);
  INSERT INTO identity VALUES ('manual','u6','${DOM}','u6','${T}',NULL);
  INSERT INTO identity VALUES ('manual','u7','${DOM}','u7','${T}',NULL);
  INSERT INTO role_grant VALUES ('u7','${DOM}','viewer','${T}','admin',NULL);
  INSERT INTO role_grant VALUES ('u7','${DOM2}','viewer','${T}','admin',NULL);
  INSERT INTO bot_binding VALUES ('bd1','${DOM}','b.triage','o1','active',NULL,'${T}');
`);

/** 造一张待签：对象 pending_sign v1 持有人 u1，上一跳来自 b.triage，approval 由 u1 签 */
const mkPending = (ref, task, seq) =>
  db.exec(`
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('${ref}','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
    INSERT INTO handoff_record VALUES ('rc_${ref}', ${seq}, '${DOM}', '${task}', '${ref}',
      'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
    INSERT INTO approval VALUES ('ap_${ref}', ${seq}, '${DOM}','sign','task','${task}','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
  `);
mkPending('M35-1', 't-m35-1', 1);
mkPending('M35-2', 't-m35-2', 2);
mkPending('M35-3', 't-m35-3', 3);
mkPending('M35-4', 't-m35-4', 4); // 采纳后的「第 4 单」
mkPending('M35-5', 't-m35-5', 5); // 判据 3 重启前的退一次
mkPending('M35-6', 't-m35-6', 6); // 判据 3 重启后的退一次
mkPending('M35-7', 't-m35-7', 7); // 阈值缺省（生产形态）那一组
mkPending('M35-8', 't-m35-8', 8);
mkPending('M35-9', 't-m35-9', 9);

const ontology = loadOntology(ONTOLOGY);
const token1 = issueToken(db, { im_source: 'manual', im_userid: 'u1' }).token;
const token2 = issueToken(db, { im_source: 'manual', im_userid: 'u2' }).token;
const token4 = issueToken(db, { im_source: 'manual', im_userid: 'u4' }).token;
const token6 = issueToken(db, { im_source: 'manual', im_userid: 'u6' }).token; // 零域
const token7 = issueToken(db, { im_source: 'manual', im_userid: 'u7' }).token; // 双域

/** 过期票：同钥同格式，iat 在两小时前（TTL 仍 3600 秒） */
function expiredToken(orgId, imUserid) {
  const iat = Math.floor(Date.now() / 1000) - 7200;
  const claims = { org_id: orgId, im_source: 'manual', im_userid: imUserid, iat, exp: iat + TOKEN_TTL_SECONDS };
  const b64u = (b) => Buffer.from(b).toString('base64url');
  const body = `t1.${b64u(JSON.stringify(claims))}`;
  const sig = crypto.createHmac('sha256', SECRET).update(body, 'utf8').digest();
  return `${body}.${b64u(sig)}`;
}

let server = null;
let base = '';
async function startServer() {
  server = createConsoleServer({ db, ontology });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
}
async function stopServer() {
  if (server) await new Promise((r) => server.close(r));
  server = null;
}
async function call(method, route, { token, body, headers: extra } = {}) {
  const headers = { ...(extra ?? {}) };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON 由断言判红 */
  }
  return { status: res.status, body: json };
}
const q = (sql, ...p) => db.prepare(sql).get(...p);
const reject = (token, ref, version) =>
  call('POST', '/v1/reject', { token, body: { approval_id: `ap_${ref}`, version, reason_code: 'MISSING_DOC', summary: '缺材料' } });

console.log('\nM3.5：记忆四段上 HTTP（阈值 0.5 = 夹具值，非生产阈值）');

try {
  await startServer();

  // ── 判据 1-A：纯 HTTP 连退三次 → 出候选 ────────────────────────────
  const r1 = await reject(token1, 'M35-1', 1);
  const r2 = await reject(token1, 'M35-2', 1);
  const r3 = await reject(token1, 'M35-3', 1);
  const facts = await call('GET', `GET`.length ? '/v1/facts?domain_id=' + DOM : '', { token: token1 });
  await check('判据 1-A：三次 /v1/reject 全 200 · hits 归 0 · 候选恰 1 条 pending · /v1/facts 可见', () => {
    for (const r of [r1, r2, r3]) assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r3.body.reason_counted, true, JSON.stringify(r3.body));
    assert.equal(q("SELECT hits FROM reason_count WHERE domain_id = ? AND reason_code = 'MISSING_DOC'", DOM).hits, 0);
    assert.equal(q("SELECT COUNT(*) AS n FROM memory_candidate WHERE status = 'pending'").n, 1);
    assert.equal(facts.status, 200, JSON.stringify(facts.body));
    assert.equal(facts.body.candidates.pending, 1);
    assert.equal(facts.body.readonly, true);
  });

  const cand = q("SELECT * FROM memory_candidate WHERE status = 'pending'");

  // ── 判据 2：adopt 五种越权 401/401/401/403/403 ──────────────────────
  const c2 = await call('POST', '/v1/adopt', { body: { candidate_id: cand.candidate_id } });
  const c3 = await call('POST', '/v1/adopt', { token: 't1.bogus.sig', body: { candidate_id: cand.candidate_id } });
  const c4 = await call('POST', '/v1/adopt', { token: expiredToken(DOM, 'u1'), body: { candidate_id: cand.candidate_id } });
  const c5 = await call('POST', '/v1/adopt', { token: token2, body: { candidate_id: cand.candidate_id } });
  const c6 = await call('POST', '/v1/adopt', { token: token4, body: { candidate_id: cand.candidate_id } });
  // R1-10 回归：跨域 signer 打他域「存在」候选与「不存在」候选 → 同码同句式（仅回显入参 id）——不再有 403/404 存在性枚举面
  const c6n = await call('POST', '/v1/adopt', { token: token4, body: { candidate_id: 'mc_nope_cross' } });
  // R1-04 回归：零域用户（u6，只有 identity、无 role_grant）打「存在」候选与「不存在」候选 → 均 403 PERMISSION_DENIED 逐字同体
  const c0a = await call('POST', '/v1/adopt', { token: token6, body: { candidate_id: cand.candidate_id } });
  const c0b = await call('POST', '/v1/adopt', { token: token6, body: { candidate_id: 'mc_nope_zero' } });
  await check('判据 2：无 token 401 · 伪造 401 · 过期 401 TOKEN_EXPIRED · viewer 403 · 非本域候选 404 同码（R1-10 收紧：原 403 即存在性枚举面）', () => {
    assert.equal(c2.status, 401, JSON.stringify(c2.body));
    assert.equal(c3.status, 401, JSON.stringify(c3.body));
    assert.equal(c4.status, 401, JSON.stringify(c4.body));
    assert.equal(c4.body.error.code, 'TOKEN_EXPIRED');
    assert.equal(c5.status, 403, JSON.stringify(c5.body));
    assert.equal(c5.body.error.code, 'PERMISSION_DENIED');
    assert.equal(c6.status, 404, JSON.stringify(c6.body));
    assert.equal(c6.body.error.code, 'ANCHOR_NOT_FOUND');
    assert.equal(c6n.status, 404, JSON.stringify(c6n.body));
    assert.equal(c6n.body.error.code, 'ANCHOR_NOT_FOUND');
    assert.equal(c6.body.error.code, c6n.body.error.code, '跨域存在 / 不存在候选须同码');
    assert.equal(
      c6.body.error.message.replace(cand.candidate_id, '<id>'),
      c6n.body.error.message.replace('mc_nope_cross', '<id>'),
      '跨域存在 / 不存在候选须同句式（仅回显入参 id）'
    );
    assert.equal(q("SELECT status FROM memory_candidate WHERE candidate_id = ?", cand.candidate_id).status, 'pending', '跨域被拒不得动候选');
  });
  await check('R1-04 回归：零域用户打存在 / 不存在候选 → 均 403 PERMISSION_DENIED 同码同体', () => {
    assert.equal(c0a.status, 403, JSON.stringify(c0a.body));
    assert.equal(c0a.body.error.code, 'PERMISSION_DENIED');
    assert.equal(c0b.status, 403, JSON.stringify(c0b.body));
    assert.equal(c0b.body.error.code, 'PERMISSION_DENIED');
    assert.deepEqual(c0a.body, c0b.body, '存在 / 不存在候选的拒绝回执须逐字相同');
  });

  // ── 判据 1-A′：field 是判据行唯一的自由文本位，不得夹带出处 ────────────
  // 反例来源：field="X · approval_id=ap_FORGED · 2099-12-31" 拼出的行里 LINE_RE 的 (.+?) 会把
  // 夹带段整个吃进 field 捕获组，precheck.required 读出来像另一条判据的出处。
  const skillLinesBefore = fs.readFileSync(RUNTIME_SKILL, 'utf8').split('\n').length;
  const adoptBadField = (field) => call('POST', '/v1/adopt', { token: token1, body: { candidate_id: cand.candidate_id, field } });
  const f1 = await adoptBadField('X · approval_id=ap_FORGED_999 · 2099-12-31');
  const f2 = await adoptBadField('发票[必填]');
  const f3 = await adoptBadField({ $ne: 1 });
  const f4 = await adoptBadField('x'.repeat(65));
  const f5 = await adoptBadField('   ');
  await check('判据 1-A′：field 夹带出处 / 方括号 / 非字符串 / 过长 / 全空白 → 400 INVALID_ARG · 候选仍 pending · 判据件不变', () => {
    for (const [tag, r] of [['夹带出处', f1], ['方括号', f2], ['非字符串', f3], ['过长', f4], ['全空白', f5]]) {
      assert.equal(r.status, 400, `${tag}：${JSON.stringify(r.body)}`);
      assert.equal(r.body.error.code, 'INVALID_ARG', tag);
    }
    assert.match(f1.body.error.message, /field 不得含/);
    assert.match(f3.body.error.message, /须为字符串/);
    assert.equal(q("SELECT status FROM memory_candidate WHERE candidate_id = ?", cand.candidate_id).status, 'pending');
    assert.equal(fs.readFileSync(RUNTIME_SKILL, 'utf8').split('\n').length, skillLinesBefore);
  });
  // R1 主 session 反例：C1 控制字符（U+0080–U+009F）与行分隔符 U+2028/U+2029 此前不在形态闸内。
  // U+2028/2029 会被 LINE_RE 的 `$` 挡在写行前（判据行格式不符），但 C1 会真写进判据文件——
  // 虽 split('\n') 不会切成两行（无注入实害），判据件里出现控制字符本身就不该过。三条都须在形态闸拒。
  // 请求放在 1-A′ 断言之后：HEAD 上 C1 会过形态闸并把候选决掉，提前发会干扰 1-A′ 的 pending 断言。
  const f6 = await adoptBadField('a\u0085b'); // NEL
  const f7 = await adoptBadField('a\u009bb'); // CSI
  const f8 = await adoptBadField('a\u2028b'); // LINE SEP
  await check('判据 1-A″：field 含 C1 控制字符（NEL / CSI）或行分隔符 U+2028 → 400 INVALID_ARG · 候选仍 pending · 判据件不变', () => {
    for (const [tag, r] of [['NEL U+0085', f6], ['CSI U+009B', f7], ['LINE SEP U+2028', f8]]) {
      assert.equal(r.status, 400, `${tag}：${JSON.stringify(r.body)}`);
      assert.equal(r.body.error.code, 'INVALID_ARG', tag);
    }
    for (const r of [f6, f7, f8]) assert.match(r.body.error.message, /控制字符|格式不符/);
    assert.equal(q("SELECT status FROM memory_candidate WHERE candidate_id = ?", cand.candidate_id).status, 'pending');
    assert.equal(fs.readFileSync(RUNTIME_SKILL, 'utf8').split('\n').length, skillLinesBefore);
  });
  // S2 第 3 轮反例：① 形态闸判的是 trim() 后的值，写行用原始 field——两端 TAB/VT/FF 被 trim 剥掉后过闸，
  // 再原样落盘（中部 TAB 拒、两端不拒）。② NBSP 包裹的 ASCII 中点 + 全角等号：闸只认 ASCII「 · 」「approval_id=」，
  // 归一后就是分隔符——写进去再 precheck 读回，读者看到的是另一条判据的出处。
  const g1 = await adoptBadField('\ta'); // 前导 TAB
  const g2 = await adoptBadField('a\t'); // 尾 TAB
  const g3 = await adoptBadField('\u000Ba'); // 前导 VT
  const g4 = await adoptBadField('a\f'); // 尾 FF
  const g5 = await adoptBadField('a\u00A0·\u00A0approval_id\uFF1Dap_FAKE\u00A0·\u00A02020-01-01'); // NBSP 中点 + 全角等号
  const g6 = await adoptBadField('发票［必填］'); // 全角方括号
  await check('判据 1-A‴：两端控制字符（TAB/VT/FF）与归一后成分隔符的 NBSP 中点 / 全角等号 / 全角方括号 → 400 INVALID_ARG · 候选仍 pending · 判据件不变', () => {
    for (const [tag, r] of [['前导 TAB', g1], ['尾 TAB', g2], ['前导 VT', g3], ['尾 FF', g4], ['NBSP 中点+全角等号', g5], ['全角方括号', g6]]) {
      assert.equal(r.status, 400, `${tag}：${JSON.stringify(r.body)}`);
      assert.equal(r.body.error.code, 'INVALID_ARG', tag);
      assert.match(r.body.error.message, /field 不得含/, tag);
    }
    assert.equal(q("SELECT status FROM memory_candidate WHERE candidate_id = ?", cand.candidate_id).status, 'pending');
    assert.equal(fs.readFileSync(RUNTIME_SKILL, 'utf8').split('\n').length, skillLinesBefore);
  });
  const adoptRes = await call('POST', '/v1/adopt', { token: token1, body: { candidate_id: cand.candidate_id, field: '发票扫描件' } });
  const pre4 = await call('POST', '/v1/precheck', { token: token1, body: { object_ref: 'M35-4', reason_code: 'MISSING_DOC' } });
  await check('判据 1-B：采纳 200 · 运行时判据件多一行 · precheck.required 含该字段', () => {
    assert.equal(adoptRes.status, 200, JSON.stringify(adoptRes.body));
    assert.equal(adoptRes.body.ok, true);
    assert.match(fs.readFileSync(RUNTIME_SKILL, 'utf8'), /须补 发票扫描件/);
    assert.doesNotMatch(fs.readFileSync(REPO_SKILL, 'utf8'), /须补 发票扫描件/, '采纳不得写仓内模板');
    assert.equal(pre4.status, 200, JSON.stringify(pre4.body));
    assert.deepEqual(pre4.body.required, ['发票扫描件']);
  });

  // ── 判据 1-C：第 4 单补齐后走签收 → 200（未因同因被退）──────────────
  const sign4 = await call('POST', '/v1/sign', { token: token1, body: { approval_id: 'ap_M35-4', version: 1 } });
  await check('判据 1-C：第 4 单（ap_M35-4）签收 → 200 · 状态 closed', () => {
    assert.equal(sign4.status, 200, JSON.stringify(sign4.body));
    assert.equal(q("SELECT state FROM object_state WHERE object_ref = 'M35-4'").state, 'closed');
  });

  // ── 判据 3：重启后计数不丢、候选不重复 ─────────────────────────────
  const pendingBeforeRestart = q("SELECT COUNT(*) AS n FROM memory_candidate WHERE status = 'pending'").n;
  const before = await reject(token1, 'M35-5', 1);
  const hitsBefore = q("SELECT hits FROM reason_count WHERE domain_id = ? AND reason_code = 'MISSING_DOC'", DOM).hits;
  await stopServer();
  db.close();
  db = openDb(dbFile);
  await startServer();
  const after = await reject(token1, 'M35-6', 1);
  const hitsAfter = q("SELECT hits FROM reason_count WHERE domain_id = ? AND reason_code = 'MISSING_DOC'", DOM).hits;
  await check('判据 3：重启前 hits=1 → 重启后再退一次 hits=2（不归零）· pending 数不增', () => {
    assert.equal(before.status, 200, JSON.stringify(before.body));
    assert.equal(after.status, 200, JSON.stringify(after.body));
    assert.equal(hitsBefore, 1);
    assert.equal(hitsAfter, 2, '重启后计数必须续着走，不能归零');
    assert.equal(q("SELECT COUNT(*) AS n FROM memory_candidate WHERE status = 'pending'").n, pendingBeforeRestart);
  });

  // ── 判据 4：未鉴权抽样 5 次全拒、账不变 ────────────────────────────
  const objCount = q('SELECT COUNT(*) AS n FROM object_state').n;
  const outs = await Promise.all([
    call('POST', '/v1/adopt', { body: { candidate_id: cand.candidate_id } }),
    call('GET', `/v1/facts?domain_id=${DOM}`),
    call('POST', '/v1/reject', { body: { approval_id: 'ap_M35-5', version: 2, reason_code: 'X' } }),
    call('POST', '/v1/adopt', { token: 't1.aaa.bbb', body: { candidate_id: cand.candidate_id } }),
    // 旧调用：只给 X-Org-Id（无 Bearer）——必须先 401，不得被承认
    call('GET', `/v1/facts?domain_id=${DOM}`, { headers: { 'x-org-id': 'u1' } }),
  ]);
  // 跨域读：token1 只有 dom.tech，问 dom.other 必须 403（读侧同样不按域硬编码、也不放行）
  const rCrossFacts = await call('GET', `/v1/facts?domain_id=${DOM2}`, { token: token1 });
  // 多域 / 零域：不带 domain_id 时不能「随便挑一个域」——多域要显式问、零域没有可问的域
  const rMultiNoDomain = await call('GET', '/v1/facts', { token: token7 });
  const rZeroNoDomain = await call('GET', '/v1/facts', { token: token6 });
  const rMultiOther = await call('GET', `/v1/facts?domain_id=${DOM2}`, { token: token7 });
  await check('判据 4：未鉴权 5/5 全 401 · 跨域 403 · 双域/零域不带 domain_id 均 400 · 双域显式问 200', () => {
    for (const o of outs) assert.equal(o.status, 401, `实得 ${o.status} ${JSON.stringify(o.body)}`);
    assert.equal(rCrossFacts.status, 403, `跨域 facts 实得 ${rCrossFacts.status} ${JSON.stringify(rCrossFacts.body)}`);
    assert.equal(rCrossFacts.body.error.code, 'DOMAIN_MISMATCH', JSON.stringify(rCrossFacts.body));
    assert.equal(rMultiNoDomain.status, 400, `双域不带 domain_id 实得 ${rMultiNoDomain.status} ${JSON.stringify(rMultiNoDomain.body)}`);
    assert.equal(rMultiNoDomain.body.error.code, 'INVALID_ARG');
    assert.equal(rZeroNoDomain.status, 400, `零域不带 domain_id 实得 ${rZeroNoDomain.status} ${JSON.stringify(rZeroNoDomain.body)}`);
    assert.equal(rZeroNoDomain.body.error.code, 'INVALID_ARG');
    assert.equal(rMultiOther.status, 200, `双域显式问 dom.other 实得 ${rMultiOther.status} ${JSON.stringify(rMultiOther.body)}`);
    assert.equal(q('SELECT COUNT(*) AS n FROM object_state').n, objCount);
  });
  // ── 附：阈值「空串」与「未设」都按 not-measured 处理 → adopt 必拒 403 ──────
  // 空串尤其危险：Number('') = 0，会被当成 0 阈值把三闸放过去（零容忍，宁可 fail-closed）。
  const savedThreshold = process.env.SOFAGENT_CONFLICT_THRESHOLD;
  const rw = (ref) =>
    call('POST', '/v1/reject', { token: token1, body: { approval_id: `ap_${ref}`, version: 1, reason_code: 'WRONG_OWNER' } });
  await rw('M35-7');
  await rw('M35-8');
  await rw('M35-9');
  const cand2 = q("SELECT * FROM memory_candidate WHERE reason_code = 'WRONG_OWNER' AND status = 'pending'");
  const resetPending = () =>
    db.prepare("UPDATE memory_candidate SET status = 'pending', decided_at = NULL, decided_by = NULL WHERE candidate_id = ?").run(cand2.candidate_id);

  process.env.SOFAGENT_CONFLICT_THRESHOLD = ''; // 空串
  const rEmpty = await call('POST', '/v1/adopt', { token: token1, body: { candidate_id: cand2.candidate_id } });
  resetPending();
  delete process.env.SOFAGENT_CONFLICT_THRESHOLD; // 未设
  const rUnset = await call('POST', '/v1/adopt', { token: token1, body: { candidate_id: cand2.candidate_id } });
  if (savedThreshold !== undefined) process.env.SOFAGENT_CONFLICT_THRESHOLD = savedThreshold;
  await check('附（生产形态）：阈值空串与未设 → adopt 均 403 MEMORY_GATE_BLOCKED · 候选不留在 pending', () => {
    assert.equal(rEmpty.status, 403, `空串实得 ${rEmpty.status} ${JSON.stringify(rEmpty.body)}`);
    assert.equal(rEmpty.body.error.code, 'MEMORY_GATE_BLOCKED', JSON.stringify(rEmpty.body));
    assert.match(String(rEmpty.body.error.message), /阈值/);
    assert.equal(rEmpty.body.error.gates.replay.threshold, null, '空串须按 not-measured（threshold null）而非 0');
    assert.equal(rUnset.body.error.gates.verdict, 'blocked');
    assert.equal(rUnset.status, 403, `未设实得 ${rUnset.status} ${JSON.stringify(rUnset.body)}`);
    assert.equal(rUnset.body.error.code, 'MEMORY_GATE_BLOCKED', JSON.stringify(rUnset.body));
    assert.equal(q("SELECT status FROM memory_candidate WHERE candidate_id = ?", cand2.candidate_id).status, 'rejected');
  });

} finally {
  await stopServer();
  try {
    db.close();
  } catch {
    /* 已关 */
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

await check('仓内 skill/bot.sofagent/SKILL.md 全程逐字未变（采纳只写运行时落点）', () => {
  assert.equal(fs.readFileSync(REPO_SKILL, 'utf8'), repoSkillBefore);
});

console.log(`\n${fail === 0 ? '全绿' : '有红'}：${pass} 通过 · ${fail} 失败 · 判据 1/2/3/4 · 阈值 0.5=夹具值非生产`);
process.exit(fail === 0 ? 0 : 1);

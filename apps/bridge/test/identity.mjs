// apps/bridge/test/identity.mjs · 身份与 token 五码守卫（错误码表补守卫断言，所有者裁 V1-c）
// 跑法：env -u SOFAGENT_TOKEN_SECRET node apps/bridge/test/identity.mjs
// 本件守的是 ERROR-CODES.md 里身份类六码在 identity.mjs 真实出口的落点，不只核文档：
//   TOKEN_SECRET_NOT_SET（子进程 CLI）· UNAUTHENTICATED · TOKEN_INVALID · TOKEN_EXPIRED · IDENTITY_NOT_MAPPED · INVALID_ARG
// 退出码：0 全过 · 1 有红

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { migrate } from '../../db/migrate.mjs';
import { issueToken, issueBotToken, verifyToken, TOKEN_TTL_SECONDS, TokenError } from '../src/identity.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const IDENTITY_BIN = path.join(REPO, 'apps', 'bridge', 'src', 'identity.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofagent-identity-'));
const dbFile = path.join(tmp, 'identity.db');
migrate(dbFile);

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

// 夹具：一个在册身份 u1、一个退役身份 u2（org 退役）、一个 identity 退役 u3
const T = '2026-12-07T00:00:00Z';
const DOM = 'dom.tech';
const db = new DatabaseSync(dbFile);
db.exec(`
  INSERT INTO domain VALUES ('${DOM}','技术开发','o1','${T}');
  INSERT INTO org_node VALUES ('o1','${DOM}','dept','技术开发部',NULL,'manual','${T}',NULL);
  INSERT INTO org_node VALUES ('u1','${DOM}','user','在册','o1','manual','${T}',NULL);
  INSERT INTO org_node VALUES ('u2','${DOM}','user','org 退役','o1','manual','${T}','${T}');
  INSERT INTO org_node VALUES ('u3','${DOM}','user','identity 退役','o1','manual','${T}',NULL);
  INSERT INTO identity VALUES ('manual','u1','${DOM}','u1','${T}',NULL);
  INSERT INTO identity VALUES ('manual','u2','${DOM}','u2','${T}',NULL);
  INSERT INTO identity VALUES ('manual','u3','${DOM}','u3','${T}','${T}');
  INSERT INTO bot_binding VALUES ('bd_active','${DOM}','b.active','u1','active',NULL,'${T}');
  INSERT INTO bot_binding VALUES ('bd_ret','${DOM}','b.retired','u1','retired','${T}','${T}');
`);

console.log('\nTOKEN_SECRET_NOT_SET · 子进程 CLI，env -u SOFAGENT_TOKEN_SECRET');
// 子进程调用：本件自身可能被串跑器以带 secret 的 env 起动，所以这里显式构造「无 secret」的 env，
// 不能依赖父进程环境——串跑器已删 secret，但单跑者未必。
const noSecretEnv = { ...process.env };
delete noSecretEnv.SOFAGENT_TOKEN_SECRET;
const r = spawnSync(process.execPath, [IDENTITY_BIN, 'issue', '--db', dbFile, '--source', 'manual', '--userid', 'u1'], {
  env: noSecretEnv,
  encoding: 'utf8',
});
await check('identity.mjs issue 在无 SOFAGENT_TOKEN_SECRET 下退出码非 0', () => {
  assert.notEqual(r.status, 0, `期望非 0，实得 ${r.status}`);
  assert.equal(r.signal, null, `被信号杀：${r.signal}`);
});
await check('stderr 含 TOKEN_SECRET_NOT_SET（码原样可 grep）', () => {
  const out = (r.stdout ?? '') + (r.stderr ?? '');
  assert.ok(out.includes('TOKEN_SECRET_NOT_SET'), `输出里没有该码：${JSON.stringify(out)}`);
});
// R5-观察 b：经 /tmp 符号链接绝对路径调用（macOS /tmp → /private/tmp），自入口守卫仍须触发
const linkDir = fs.mkdtempSync(path.join('/tmp', 'sofagent-id-link-'));
const linkBin = path.join(linkDir, 'identity.mjs');
fs.symlinkSync(IDENTITY_BIN, linkBin);
const rLink = spawnSync(process.execPath, [linkBin, 'issue', '--db', dbFile, '--source', 'manual', '--userid', 'u1'], {
  env: noSecretEnv,
  encoding: 'utf8',
});
await check('经 /tmp 符号链接路径调用 identity.mjs → 守卫触发（非 0 · 回 TOKEN_SECRET_NOT_SET）', () => {
  assert.notEqual(rLink.status, 0, `符号链接路径下守卫未触发，rc=${rLink.status}`);
  assert.equal(rLink.signal, null, `被信号杀：${rLink.signal}`);
  assert.ok(((rLink.stdout ?? '') + (rLink.stderr ?? '')).includes('TOKEN_SECRET_NOT_SET'), `输出里没有该码：${JSON.stringify(rLink)}`);
});
fs.rmSync(linkDir, { recursive: true, force: true });
await check('同进程 issueToken 返 ok:false 且 error.code=TOKEN_SECRET_NOT_SET · retryable=false', () => {
  const saved = process.env.SOFAGENT_TOKEN_SECRET;
  delete process.env.SOFAGENT_TOKEN_SECRET;
  try {
    const res = issueToken(db, { im_source: 'manual', im_userid: 'u1' });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'TOKEN_SECRET_NOT_SET');
    assert.equal(res.error.retryable, false);
  } finally {
    if (saved !== undefined) process.env.SOFAGENT_TOKEN_SECRET = saved;
  }
});

// 其余断言一律带 secret 跑
const SAVED = process.env.SOFAGENT_TOKEN_SECRET;
process.env.SOFAGENT_TOKEN_SECRET = 'identity-test-secret-not-for-production-0123456789';

console.log('\nUNAUTHENTICATED · IDENTITY_NOT_MAPPED · INVALID_ARG · TOKEN_INVALID · TOKEN_EXPIRED（进程内直调）');
await check('IDENTITY_NOT_MAPPED：在册身份表里没有的人 → 拒，不自动建号 · 文案不带身份串', () => {
  const res = issueToken(db, { im_source: 'manual', im_userid: 'ghost' });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'IDENTITY_NOT_MAPPED');
  assert.equal(res.error.retryable, false);
  assert.equal(res.error.message, 'identity 表无映射（不自动建号）');
  assert.ok(!res.error.message.includes('ghost'), `回执透出内部身份串：${res.error.message}`);
  assert.ok(!res.error.message.includes('manual'), `回执透出内部 im_source：${res.error.message}`);
});
await check('IDENTITY_NOT_MAPPED：identity 行退役 / org_node 退役都按未映射（fail-closed）', () => {
  for (const uid of ['u2', 'u3']) {
    const res = issueToken(db, { im_source: 'manual', im_userid: uid });
    assert.equal(res.ok, false, `${uid} 不该签出`);
    assert.equal(res.error.code, 'IDENTITY_NOT_MAPPED', `${uid}：${res.error.code}`);
  }
});
await check('INVALID_ARG：缺 im_source / im_userid → 拒', () => {
  assert.equal(issueToken(db, { im_userid: 'u1' }).error.code, 'INVALID_ARG');
  assert.equal(issueToken(db, { im_source: 'manual' }).error.code, 'INVALID_ARG');
});
const good = issueToken(db, { im_source: 'manual', im_userid: 'u1' });
await check('在册身份签得出：ok=true · claims.org_id=u1 · exp-iat=TOKEN_TTL_SECONDS', () => {
  assert.equal(good.ok, true, JSON.stringify(good.error ?? {}));
  assert.equal(good.claims.org_id, 'u1');
  assert.equal(good.claims.exp - good.claims.iat, TOKEN_TTL_SECONDS);
});
await check('UNAUTHENTICATED / TOKEN_INVALID 分层：缺票 → UNAUTHENTICATED；有票但坏 → TOKEN_INVALID', () => {
  // 「没带」与「带了坏的」是两个码（错误码表分行），不能混
  for (const t of ['', null, undefined]) {
    const res = verifyToken(db, t);
    assert.equal(res.ok, false, `不该过：${String(t)}`);
    assert.equal(res.error.code, 'UNAUTHENTICATED', `${String(t)}：${res.error.code}`);
  }
  const [b, p, s] = good.token.split('.');
  const forged = `${b}.${p}.${s.slice(0, -2)}xx`;
  const wrongVersion = `t9.${p}.${s}`;
  for (const t of [forged, 'not-a-token', 'a.b', wrongVersion, `${b}.${p}`]) {
    const res = verifyToken(db, t);
    assert.equal(res.ok, false, `不该过：${String(t)}`);
    assert.equal(res.error.code, 'TOKEN_INVALID', `${String(t)}：${res.error.code}`);
    assert.equal(res.error.retryable, false);
  }
});
await check('TOKEN_EXPIRED：过期票 → 拒，且码是 EXPIRED 不是 INVALID（先验签再验期）', () => {
  // 用真密钥签一张已过期的票：走 verifyToken 的期限关，不碰签名关
  const iat = Math.floor(Date.now() / 1000) - 7200;
  const claims = { org_id: 'u1', im_source: 'manual', im_userid: 'u1', iat, exp: iat + TOKEN_TTL_SECONDS };
  const body = `t1.${Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')}`;
  const sig = crypto.createHmac('sha256', process.env.SOFAGENT_TOKEN_SECRET).update(body, 'utf8').digest();
  const res = verifyToken(db, `${body}.${sig.toString('base64url')}`);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'TOKEN_EXPIRED', `实得 ${res.error.code}`);
  assert.equal(res.error.retryable, false);
});
/** 用当前真密钥按给定 claims 签一张票（只改期限，不碰签名关）：验签四关里只让「期限」一关动 */
const mint = (claims) => {
  const body = `t1.${Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')}`;
  const sig = crypto.createHmac('sha256', process.env.SOFAGENT_TOKEN_SECRET).update(body, 'utf8').digest();
  return `${body}.${sig.toString('base64url')}`;
};
await check('TOKEN_INVALID：exp <= iat（负 / 零有效期）→ 拒；TTL 关只看上界，负期限须单独拦', () => {
  const now = Math.floor(Date.now() / 1000);
  const base = { org_id: 'u1', im_source: 'manual', im_userid: 'u1' };
  // 负有效期（exp 在 iat 前 1 小时）· 零有效期（exp == iat）· 极端负值（exp-iat = -2^40）
  for (const [label, iat, exp] of [
    ['exp < iat 一小时', now, now - 3600],
    ['exp == iat', now, now],
    ['exp-iat = -2^40', now, now - 2 ** 40],
  ]) {
    const res = verifyToken(db, mint({ ...base, iat, exp }));
    assert.equal(res.ok, false, `${label}：不该过`);
    assert.equal(res.error.code, 'TOKEN_INVALID', `${label}：实得 ${res.error.code}（须是 INVALID，不是 EXPIRED：期限本身非法，不是「过了期」）`);
    assert.equal(res.error.retryable, false);
    assert.match(res.error.message, /exp .* <= iat/, `${label}：文案须点名 exp <= iat`);
  }
});
await check('IDENTITY_NOT_MAPPED：票内身份已无映射 → verifyToken 拒 · 文案不带身份串', () => {
  const now = Math.floor(Date.now() / 1000);
  const t = mint({ org_id: 'u1', im_source: 'manual', im_userid: 'ghost', iat: now, exp: now + 3600 });
  const res = verifyToken(db, t);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'IDENTITY_NOT_MAPPED');
  assert.equal(res.error.message, 'identity 表已无映射');
  assert.ok(!res.error.message.includes('ghost'), `回执透出内部身份串：${res.error.message}`);
});

// R9：bot 凭据回执固定文案，不回显 bot_id / domain_id / 状态号
const mintBot = (claims) => {
  const body = `t2.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
  const sig = crypto.createHmac('sha256', process.env.SOFAGENT_TOKEN_SECRET).update(body, 'utf8').digest();
  return `${body}.${sig.toString('base64url')}`;
};
await check('issueBotToken 无绑定 bot → IDENTITY_NOT_MAPPED · 文案不带 bot_id/domain', () => {
  const res = issueBotToken(db, { bot_id: 'ghost-bot', domain_id: DOM });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'IDENTITY_NOT_MAPPED');
  assert.equal(res.error.message, 'bot_binding 无此 bot（不自动建号）');
  assert.ok(!res.error.message.includes('ghost-bot'), `回执透出内部 bot_id：${res.error.message}`);
  assert.ok(!res.error.message.includes(DOM), `回执透出内部 domain_id：${res.error.message}`);
});
await check('issueBotToken 退役 bot → PERMISSION_DENIED · 文案不带 bot_id/状态号', () => {
  const res = issueBotToken(db, { bot_id: 'b.retired', domain_id: DOM });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'PERMISSION_DENIED');
  assert.equal(res.error.message, 'bot 凭据已退役，不得签发凭据');
  assert.ok(!res.error.message.includes('b.retired'), `回执透出内部 bot_id：${res.error.message}`);
  assert.ok(!res.error.message.includes('retired'), `回执透出状态号：${res.error.message}`);
});
await check('verifyToken 未在册 bot → PERMISSION_DENIED · 文案不带 bot_id/domain', () => {
  const now = Math.floor(Date.now() / 1000);
  const t = mintBot({ bot_id: 'ghost-bot', domain_id: DOM, iat: now, exp: now + 3600 });
  const res = verifyToken(db, t);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'PERMISSION_DENIED');
  assert.equal(res.error.message, 'bot 未在册');
  assert.ok(!res.error.message.includes('ghost-bot'), `回执透出内部 bot_id：${res.error.message}`);
});
await check('verifyToken 退役 bot → PERMISSION_DENIED · 文案不带 bot_id/状态号', () => {
  const now = Math.floor(Date.now() / 1000);
  const t = mintBot({ bot_id: 'b.retired', domain_id: DOM, iat: now, exp: now + 3600 });
  const res = verifyToken(db, t);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'PERMISSION_DENIED');
  assert.equal(res.error.message, 'bot 凭据失效');
  assert.ok(!res.error.message.includes('b.retired'), `回执透出内部 bot_id：${res.error.message}`);
});
await check('对照：exp > iat 且未过期的票仍过（期限下界闸不误伤正常票）', () => {
  const res = verifyToken(db, good.token);
  assert.equal(res.ok, true, JSON.stringify(res.error ?? {}));
  assert.equal(res.claims.org_id, 'u1');
});
await check('TokenError 带 code 字段（供上层按码分流，不靠 message 字串）', () => {
  const e = new TokenError('TOKEN_SECRET_NOT_SET', 'x');
  assert.equal(e.code, 'TOKEN_SECRET_NOT_SET');
  assert.equal(e.name, 'TokenError');
});

// 还原父进程 env，不影响同进程后续件
if (SAVED === undefined) delete process.env.SOFAGENT_TOKEN_SECRET;
else process.env.SOFAGENT_TOKEN_SECRET = SAVED;

db.close();
fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n${fail === 0 ? '全绿' : '有红'}：${pass} 通过 · ${fail} 失败 · 身份六码（SECRET_NOT_SET · UNAUTHENTICATED · NOT_MAPPED · INVALID_ARG · TOKEN_INVALID · TOKEN_EXPIRED）· TTL ${TOKEN_TTL_SECONDS} 秒`);
process.exit(fail === 0 ? 0 : 1);

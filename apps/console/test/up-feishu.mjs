// apps/console/test/up-feishu.mjs · cli up 的 --feishu 接线（挂/不挂 · 有 key/无 key）
// 跑法：node apps/console/test/up-feishu.mjs（夹具自带测试 secret；缺 secret 拒起见用例 ⑤）
// 断言的是真进程 + 真 HTTP：三种启动各起一次 `node apps/cli/main.mjs up ...`，打完就收。
// 退出码：0 全过 · 1 有红

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../../db/migrate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const MAIN = path.join(REPO, 'apps', 'cli', 'main.mjs');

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofagent-up-'));
const dbFile = path.join(tmp, 'up.db');

/** 找一个空闲端口（起一个 net 服务拿端口再关掉） */
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

/** 起一次 up，等它打出「访问地址：」再返回 */
const TEST_SECRET = 'up-feishu-test-secret-not-for-production';
async function startUp({ feishu, env = {}, noSecret = false, db = dbFile, main = MAIN }) {
  const port = await freePort();
  // 显式传仓内正本：不传时 `up` 缺省会落 apps/bridge/test/fixtures/export.json（仓内被忽略件），
  // 测试一跑就往工作区写 ignored 文件。指向 ontology/export.json 后测试零落盘。
  const args = [main, 'up', '--db', db, '--port', String(port), '--ontology', path.join(REPO, 'ontology', 'export.json')];
  if (feishu) args.push('--feishu');
  const childEnv = { ...process.env, SOFAGENT_TOKEN_SECRET: TEST_SECRET, ...env };
  if (env.FEISHU_ENCRYPT_KEY === undefined) delete childEnv.FEISHU_ENCRYPT_KEY;
  if (noSecret) delete childEnv.SOFAGENT_TOKEN_SECRET;
  const child = spawn(process.execPath, args, { cwd: REPO, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  // stderr 一开始就收：拒起时 stdout 一个字都没有，点名只在 stderr
  // Collect stderr from the start: a refused start writes nothing to stdout
  child.stderr.on('data', (d) => { log += String(d); });
  const base = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`up 8s 未起：${log.slice(-300)}`)), 8000);
    child.stdout.on('data', (d) => {
      log += String(d);
      const m = log.match(/访问地址：http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${m[1]}`);
      }
    });
    child.on('exit', (code) => {
      // 等 stderr 排空再 reject：`exit` 可先于 stdio 流 `end` 触发，抢跑会把大输出截在半途（㉔ 核「up 排空 pipe」，夹具自身须先收满）。
      //   stderr 已 end（流关闭）时直接 reject；否则挂 once('end')，并设 2s 兜底防夹具挂死
      const fin = () => {
        const err = new Error(`up 提前退出 rc=${code}：${log.slice(-300)}`);
        // 完整日志挂在错误上：⑨ 要核 drift 文案前缀（「seal 链漂移 N 条：」），slice(-300) 会把它截掉
        err.fullLog = log;
        reject(err);
      };
      if (child.stderr.readableEnded) fin();
      else {
        const t = setTimeout(fin, 2000);
        child.stderr.once('end', () => { clearTimeout(t); fin(); });
      }
    });
  });
  return { child, base, log: () => log };
}

const stop = (child) =>
  new Promise((r) => {
    child.on('exit', () => r());
    child.kill('SIGINT');
    setTimeout(() => child.kill('SIGKILL'), 2000);
  });

function signed(raw, ts, nonce, key) {
  return crypto.createHash('sha256').update(`${ts}${nonce}${key}`, 'utf8').update(Buffer.from(raw, 'utf8')).digest('hex');
}

console.log('\ncli up 的 --feishu（挂/不挂 · 有 key/无 key）');

try {
  // ① 不带 --feishu：不挂，回调落主路由 404
  {
    const { child, base, log } = await startUp({ feishu: false });
    try {
      const res = await fetch(`${base}/feishu/callback`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const body = await res.json();
      await check('① 不带 --feishu → /feishu/callback 404 NOT_FOUND · 启动打「飞书回调：未挂」', () => {
        assert.equal(res.status, 404, JSON.stringify(body));
        assert.equal(body.error?.code, 'NOT_FOUND');
        assert.match(log(), /飞书回调：未挂/);
      });
    } finally {
      await stop(child);
    }
  }

  // ② 带 --feishu + 有 key：url_verification 合法签名 → 200 且回显 challenge
  {
    const KEY = 'up-feishu-test-key';
    const { child, base, log } = await startUp({ feishu: true, env: { FEISHU_ENCRYPT_KEY: KEY } });
    try {
      const raw = JSON.stringify({ type: 'url_verification', challenge: 'c-up-1' });
      const ts = Math.floor(Date.now() / 1000);
      const res = await fetch(`${base}/feishu/callback`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-lark-request-timestamp': String(ts),
          'x-lark-request-nonce': 'nh',
          'x-lark-signature': signed(raw, ts, 'nh', KEY),
        },
        body: raw,
      });
      const body = await res.json();
      await check('② 带 --feishu + key → 握手 200 · challenge 回显 · 启动打「飞书回调：已挂」', () => {
        assert.equal(res.status, 200, JSON.stringify(body));
        assert.equal(body.challenge, 'c-up-1');
        assert.match(log(), /飞书回调：已挂/);
      });
    } finally {
      await stop(child);
    }
  }

  // ③ 带 --feishu 但无 key：回调 500 FEISHU_KEY_NOT_SET（不静默放行）
  {
    const { child, base } = await startUp({ feishu: true });
    try {
      const res = await fetch(`${base}/feishu/callback`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'url_verification', challenge: 'x' }),
      });
      const body = await res.json();
      await check('③ 带 --feishu 无 key → 500 FEISHU_KEY_NOT_SET（不静默放行）', () => {
        assert.equal(res.status, 500, JSON.stringify(body));
        assert.equal(body.code, 'FEISHU_KEY_NOT_SET');
      });
    } finally {
      await stop(child);
    }
  }

  // ⑤ 缺 SOFAGENT_TOKEN_SECRET：拒起（rc≠0 + stderr 点名）。此前无 secret 也能起，然后每个 /v1/* 都 500——
  //    「起得来但全废」比「起不来」更糟。startUp 等不到「访问地址」会 reject，这里接住并核 stderr。
  {
    let caught = null;
    let refused = null;
    try {
      refused = await startUp({ feishu: false, noSecret: true });
    } catch (e) {
      caught = e;
    } finally {
      // 拒起时 child 已自行退出；万一起来了（断言会红）也不能留孤儿
      if (refused) await stop(refused.child);
    }
    await check('⑤ 缺 SOFAGENT_TOKEN_SECRET → up 拒起（rc≠0 · stderr 点名环境变量 · 不留半起的服务）', () => {
      assert.ok(caught, 'up 在无 secret 下竟然起来了');
      assert.match(String(caught?.message ?? caught), /rc=1|rc=2|提前退出|未起/);
      assert.match(String(caught?.message ?? caught), /SOFAGENT_TOKEN_SECRET/);
    });
  }

  // ④ 不带 --feishu 时零行为变化：普通路由照旧
  {
    const { child, base } = await startUp({ feishu: false });
    try {
      const res = await fetch(`${base}/`);
      await check('④ 不带 --feishu → GET / 仍 200（零行为变化）', () => assert.equal(res.status, 200));
    } finally {
      await stop(child);
    }
  }

  // ⑥ doctor 的「须跨仓核」stderr 提示须经 up 透出：up 用 spawnSync 调 doctor（pipe），修前 rc=0 路径从不回显 d.stderr——
  //    not-measured 行的「须在 seal 仓用原钥跑 seal trail --verify」只在 doctor 直跑时可见，up（生产唯一入口）零提示。
  //    预置：会话 s-nm 有链证（unverifiable/1，无钥降级链）但无 sign-accept → doctor 判 not-measured · rc=0 · stderr 含提示。
  {
    const T = '2026-12-01T00:00:00Z';
    const raw = new DatabaseSync(dbFile);
    raw.exec(`
      INSERT OR IGNORE INTO domain VALUES ('d-nm','链证域','o-nm','${T}');
      INSERT OR IGNORE INTO org_node VALUES ('o-nm','d-nm','dept','一部',NULL,'manual','${T}',NULL);
      INSERT OR IGNORE INTO bot_binding VALUES ('bd-nm','d-nm','b.nm','o-nm','active',NULL,'${T}');
      INSERT INTO session_link VALUES ('s-nm','d-nm','bd-nm','/w','sofagent','${T}',NULL,NULL);
      INSERT INTO task_link VALUES ('s-nm','d-nm','t-nm','${T}');
      INSERT INTO object_state (object_ref,domain_id,object_type,state,version,holder_kind,holder_ref,updated_at)
        VALUES ('OBJ-nm','d-nm','tech-dev','assigned',1,'org','o-nm','${T}');
      INSERT INTO handoff_record (receipt_id,seq,domain_id,task_id,object_ref,from_kind,from_ref,to_kind,to_ref,verdict,summary,rule_digest,version_before,version_after,state_before,state_after,ts)
        VALUES ('r-nm',1,'d-nm','t-nm','OBJ-nm','bot','b.nm','org','o-nm','pass','x','rd',0,1,'draft','assigned','${T}');
      INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at)
        VALUES ('s-nm','d-nm',1,1,'unverifiable',1,'${T}');
    `);
    raw.close();
    const { child, log } = await startUp({ feishu: false });
    try {
      await check('⑥ 库有 not-measured 链证 → up 起服务后 stderr 透出「seal trail --verify」跨仓核提示（修前 spawnSync 吞 stderr 零提示）', () => {
        assert.match(log(), /seal trail --verify/u, `up 日志无跨仓核提示：\n${log().slice(-500)}`);
        // 边界子句不得被剥：只验「seal trail --verify」子串时，透传若丢掉「只核账本；主仓 DB 拆锚本地不核」整句仍绿（R1 轮十变异实证）
        assert.match(log(), /只核账本；主仓 DB 拆锚 \/ 洗列本地不核（契约），对账规则见 doctor\.mjs 头注/u, `up 日志缺跨仓核边界子句：\n${log().slice(-500)}`);
        // Node 22 对 node:sqlite 发 ExperimentalWarning。up 主进程自身用 sqlite（lib.mjs / identity.mjs），这 1 次是 Node 22 固有、产品侧不可消；
        //   但 migrate / doctor 两个子进程的噪音由 runNode 的 --no-warnings 封掉——修前 up 透传 doctor stderr 后噪音翻倍，淹没「须跨仓核」提示。
        //   钉法：Node 24 恒 0 次；Node 22 恰 1 次（主进程）。回退验证：去掉 runNode 的 --no-warnings → Node 22 下 ≥2 次即红。
        const noise = (log().match(/ExperimentalWarning/gu) ?? []).length;
        assert.ok(noise <= 1, `up 日志混入子进程 Node 运行时噪音（runNode 缺 --no-warnings？）：ExperimentalWarning ×${noise}\n${log().slice(0, 400)}`);
      });
    } finally {
      await stop(child);
    }
  }

  // ⑦ 对照：上例的链证改成有 sign-accept 的 ok 态 → not-measured 0 → up 不打跨仓核提示（不制造噪音）。
  //    需 org_node 用户 + approval sign-accept（锚查询：target_id=task_link.task_id AND domain_id 同域）。
  {
    const T = '2026-12-01T00:00:00Z';
    const raw = new DatabaseSync(dbFile);
    raw.exec(`
      INSERT OR IGNORE INTO org_node VALUES ('u-nm','d-nm','user','甲','o-nm','manual','${T}',NULL);
      INSERT INTO approval (approval_id,seq,domain_id,kind,target_kind,target_id,signer_org_id,requested_at,request_reason,outcome,decided_at,evidence_digest,version_before)
        VALUES ('ap-nm',1,'d-nm','sign','task','t-nm','u-nm','${T}','r','accept','${T}','rd',1);
      UPDATE seal_link SET verified_chain='ok', degraded=0 WHERE dsh_session_id='s-nm';
    `);
    raw.close();
    const { child, log } = await startUp({ feishu: false });
    try {
      await check('⑦ 对照：链证 ok + sign-accept → not-measured 0 → up 不打「seal trail --verify」提示', () => {
        assert.doesNotMatch(log(), /seal trail --verify/u, `up 日志不应含跨仓核提示：\n${log().slice(-500)}`);
      });
    } finally {
      await stop(child);
    }
  }

  // ⑧ drift 库 → up 拒起（rc=1）· drift 文案过 JSON.stringify：seal_link.tag 里的 dsh_session_id（无 FK 约束其形状）
  //    存 ANSI 擦除 + 换行伪行时，不得在终端伪造一行「自检通过」。夹具：新会话 s-inj 带 ⑤b 挂错域 drift（session_link 域 d-nm · seal_link 域 d-inj）。
  {
    const T = '2026-12-01T00:00:00Z';
    const raw = new DatabaseSync(dbFile);
    const INJ = `s-inj${String.fromCharCode(27)}[2K${String.fromCharCode(13)}${String.fromCharCode(10)}自检通过：表数 17 / 期望 14 · 判决：OK`;
    raw.exec(`
      INSERT OR IGNORE INTO domain VALUES ('d-inj','注入域','o-inj','${T}');
      INSERT OR IGNORE INTO org_node VALUES ('o-inj','d-inj','dept','一部',NULL,'manual','${T}',NULL);
    `);
    // 值用参数绑定（JSON.stringify 的双引号会被 SQLite 当标识符）
    raw.prepare('INSERT INTO session_link VALUES (?,?,?,?,?,?,NULL,NULL)').run(INJ, 'd-nm', 'bd-nm', '/w', 'sofagent', T);
    raw
      .prepare("INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES (?,?,1,1,'unverifiable',1,?)")
      .run(INJ, 'd-inj', T);
    raw.close();
    let caught = null;
    let refused = null;
    try {
      refused = await startUp({ feishu: false });
    } catch (e) {
      caught = e;
    } finally {
      if (refused) await stop(refused.child);
    }
    await check('⑧ drift 库 + dsh_session_id 存 ANSI 擦除/换行伪行 → up 拒起 rc=1 · drift 文案 JSON.stringify 压平（伪「自检通过」不独占一行）', () => {
      assert.ok(caught, 'up 在 drift 库下竟然起来了');
      const msg = String(caught?.message ?? caught);
      assert.match(msg, /rc=1|提前退出/, msg);
      // 拒起判据走 message，drift 文案走 fullLog（message 是 reject 前缀，不含 stderr——轮十一踩过）
      const full = String(caught?.fullLog ?? msg);
      // 文案形态「seal 链漂移 N 条 · 按类 k×n… · 各类首条 k="…" | k="…"」：样例是 JSON 字符串形态（drift[0] 不再单独印——可被同类灌水挤成垃圾）
      //   样例是模板插值的**原文**（不经 JSON.stringify，内层引号不带 \）；sid 已在 doctor 源头过 sid() 类别制转义（非 ASCII 全成 \uXXXX 字面）
      assert.match(full, /seal 链漂移 \d+ 条( · 按类 [^·]+)? · 各类首条 [a-z-]+=((seal_link|task_link|approval)\["|")/u, `drift 行应为「按类 … · 各类首条 k=…」形态：\n${full.slice(-400)}`);
      // 伪造行若未被压平，会以「\n自检通过：」独占一行出现在日志里
      assert.doesNotMatch(full, /\n自检通过：/u, `伪行未被压平：\n${full.slice(-400)}`);
    });
  }

  // ⑨ 巨行 drift 库 → up 拒起且点名 drift：原夹具（20 万 NUL sid 经 JSON 转义 ~1.2 MiB）在 sid 总长 cap 后被截到 ≤4 KB——
  //    「去 maxBuffer 仍红」的回退路径在 cap 后不可达（doctor --json 全量 ≤ ~200 KB，永不撞 16 MiB）。本用例现为**阳性对照**：
  //    核「up 读到 drift 文案、不走 ENOBUFS 分支」——maxBuffer 的回退验证由 ⑫（2 MiB）守 16 MiB 数值 · ⑫b（20 MB）守有限上限
  //    （`--require` 伪模块直写 stderr）。
  //    夹具：s-huge 的 sid 带 20 万个 NUL，挂错域 drift（session_link 域 d-nm · seal_link 域 d-huge）。cap 后该行被截成 `"…+N"` 形态，
  //    drift 文案仍透出。
  {
    const T = '2026-12-01T00:00:00Z';
    const raw = new DatabaseSync(dbFile);
    raw.exec(`INSERT OR IGNORE INTO domain VALUES ('d-huge','巨行域','o-nm','${T}');`);
    const HUGE = `s-huge${'\u0000'.repeat(200_000)}`;
    raw.prepare('INSERT INTO session_link VALUES (?,?,?,?,?,?,NULL,NULL)').run(HUGE, 'd-nm', 'bd-nm', '/w', 'sofagent', T);
    raw
      .prepare("INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES (?,?,1,1,'unverifiable',1,?)")
      .run(HUGE, 'd-huge', T);
    raw.close();
    let caught = null;
    let refused = null;
    try {
      refused = await startUp({ feishu: false });
    } catch (e) {
      caught = e;
    } finally {
      if (refused) await stop(refused.child);
    }
    await check('⑨ 巨行 drift 库（20 万 NUL sid 经 cap 截断）→ up 拒起 rc=1 · stderr 含「seal 链漂移 N 条」drift 文案（阳性对照：maxBuffer 回退由 ⑫ 承担）', () => {
      assert.ok(caught, 'up 在 drift 库下竟然起来了');
      // 拒起判据走 reject 消息（前缀「up 提前退出 rc=N」），drift 文案走完整 stderr（slice(-300) 会截掉「seal 链漂移 N 条：」前缀）
      assert.match(String(caught?.message ?? caught), /rc=1|提前退出/u, String(caught?.message).slice(0, 200));
      const full = String(caught?.fullLog ?? '');
      assert.ok(full.length > 0, 'startUp 未挂 fullLog（exit 处理须把完整 log 挂到错误上）');
      assert.match(full, /seal 链漂移 \d+ 条/u, `drift 文案丢失（maxBuffer ENOBUFS？）：\n${full.slice(0, 400)}`);
      assert.doesNotMatch(full, /体检没给出读数/u, `走了「没给出读数」分支=drift 被 ENOBUFS 吞掉：\n${full.slice(0, 400)}`);
      assert.doesNotMatch(full, /ENOBUFS/u, full.slice(0, 400));
    });
  }

  // ⑩ 垃圾挤真因：500 条第二锚 drift（插 seal_link 行即得，攻击者最易批量造）+ 1 条「已决签字无链证」（真因）。
  //    修前 up stderr「seal 链漂移 N 条：」只印 drift[0] 且无 by_kind，500+ 场景运维看不到真因在哪类。
  //    现 doctor 按类别稀有度排 + by_kind + first_by_kind（每类首条）；up 文案带「按类 k×n · 各类首条 k="…"」。
  //    钉法：by_kind 含 accept-no-seal×1 · **各类首条里 accept-no-seal 的样例就是真因 t-real**（该类只有一条，不受 ⑧/⑨ 残留与
  //    Node 22 NUL 截断影响——S2 轮十三 S-3：旧断言靠 /seal_link/ 兜底，任何带标签的垃圾都过，现锁死）。
  //    **排序本身的判别力在 guard-shape「稀有类优先」用例**（可控夹具：junk 先插、真因后插；回退 sort 即红）——
  //    本用例共享 dbFile，⑧ 留下的 s-inj 挂错域 ×1 与 accept-no-seal 并列，故本用例对 sort 无判别力，钉 by_kind / first_by_kind 透出。
  //    回退验证：去掉 main.mjs 的 by_kind / first_by_kind 拼接 → 「按类」「各类首条」消失即红。
  //    **已知边界（不钉、不假装能修）**：攻击者把真因同类灌成多数（accept-no-seal 3 行/条）即可让 first_by_kind 的该类样例也是垃圾——
  //    排序只保跨类可见，同类 bury 是 doctor 头注登记的边界，运维定位真因须按头注对账，不靠看样例。
  {
    const T = '2026-12-01T00:00:00Z';
    const raw = new DatabaseSync(dbFile);
    // 真因：task t-real 有 sign-accept（ap-real）+ 会话 s-real，但 seal_link 零行 → ⑦「已决签字无链证」
    raw.exec(`
      INSERT OR IGNORE INTO session_link VALUES ('s-real-acc','d-nm','bd-nm','/w','sofagent','${T}',NULL,NULL);
      INSERT OR IGNORE INTO task_link VALUES ('s-real-acc','d-nm','t-real','${T}');
      INSERT OR IGNORE INTO approval (approval_id,seq,domain_id,kind,target_kind,target_id,signer_org_id,requested_at,request_reason,outcome,decided_at,evidence_digest,version_before)
        VALUES ('ap-real',2,'d-nm','sign','task','t-real','u-nm','${T}','r','accept','${T}','rd',1);
    `);
    // 垃圾：500 条 ok/0 无 accept 的 seal_link 行（第二锚 drift）
    const stmtS = raw.prepare('INSERT INTO session_link VALUES (?,?,?,?,?,?,NULL,NULL)');
    const stmtT = raw.prepare('INSERT INTO task_link VALUES (?,?,?,?)');
    const stmtL = raw.prepare("INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES (?,?,1,1,'ok',0,?)");
    for (let i = 0; i < 500; i++) {
      const s = `s-junk-${i}`;
      stmtS.run(s, 'd-nm', 'bd-nm', '/w', 'sofagent', T);
      stmtT.run(s, 'd-nm', `t-junk-${i}`, T);
      stmtL.run(s, 'd-nm', T);
    }
    raw.close();
    let caught = null;
    let refused = null;
    try {
      refused = await startUp({ feishu: false });
    } catch (e) {
      caught = e;
    } finally {
      if (refused) await stop(refused.child);
    }
    await check('⑩ 垃圾挤真因：500 第二锚 drift + 1 已决签字无链证 → up 拒起 rc=1 · stderr「seal 链漂移 N 条 · 按类 … · 各类首条 …」含 accept-no-seal×1 且该类样例就是真因 t-real', () => {
      assert.ok(caught, 'up 在 drift 库下竟然起来了');
      assert.match(String(caught?.message ?? caught), /rc=1|提前退出/u, String(caught?.message).slice(0, 200));
      const full = String(caught?.fullLog ?? '');
      const line = full.split('\n').find((l) => l.startsWith('seal 链漂移')) ?? '';
      assert.ok(line.length > 0, `无「seal 链漂移」行：\n${full.slice(0, 400)}`);
      // by_kind：全量按类计数（不随截断丢）
      assert.match(line, /按类 accept-no-seal×1/u, `by_kind 应含 accept-no-seal×1：\n${line.slice(0, 300)}`);
      // first_by_kind：accept-no-seal 类只有 t-real 一条 → 该类样例必是它（旧断言靠 /seal_link/ 兜底，任何带标签的垃圾都过——S2 轮十三 S-3）
      //   文案形态 `accept-no-seal=approval["t-real"@"d-nm"] 已决签字（accept）无链证…`：样例是模板插值原文（不经 JSON.stringify，内层引号无反斜杠）
      assert.ok(line.includes(`accept-no-seal=approval["t-real"@"d-nm"] 已决签字`), `first_by_kind 的 accept-no-seal 样例应是真因 t-real：\n${line.slice(0, 400)}`);
      // 垃圾类（second-anchor / no-handoff）在 by_kind 里是 ×500，且 first_by_kind 的样例是 s-junk（每类首条按插入序，junk 先插）
      assert.match(line, /按类 [^\n]*second-anchor×500[^\n]*no-handoff×500|按类 [^\n]*no-handoff×500[^\n]*second-anchor×500/u, `by_kind 应含 junk 类 ×500：\n${line.slice(0, 300)}`);
      // 文案不再单独印 drift[0]：没有「：<JSON>」形态的裸首条（S2/R1 轮十三：drift[0] 可被同类灌水挤成垃圾）
      assert.doesNotMatch(line, / · 按类 [^：]+："/u, `不应再有「按类 …："drift[0]"」形态：\n${line.slice(0, 300)}`);
    });
  }

  // ⑪–㉘ 附后平权 + 注入零出现（轮十九换思路：撤 fd 3——R1 轮十八证 `NODE_OPTIONS=--require` 伪模块与 doctor **同进程同权**；
  //    轮二十二 runNode 白名单后，伪模块对子进程**不生效**，本组改守「注入零出现」：伪模块照旧写、NODE_OPTIONS 照旧塞——
  //    须证的是 up 按库状态走正常分支，伪模块的输出一个字都不出现。attachOutput / flat 的能力由 attach-unit 白盒守（不经 NODE_OPTIONS）。
  //    仍成立的真实路径：⑬ EACCES（doctor 不可读）· ⑯ 只读目录（migrate 真失败）· ⑭⑲ rename 坏库（doctor 真因 no such column）·
    //    ㉒ user_version=999（migrate 拒）· ㉓ not-measured（doctor 真提示）· ㉔ drift 库拒起 · ㉕ 巨 CHECK（migrate 真抛 66K 文本 → exitCode 排空）·
    //    ㉖㉗㉘ 正则层混排（max 前 / 后 · 溢出值，轮二十三）。
    //    **已知无解（头注登记）**：up **主进程自身**的 `NODE_OPTIONS=--require` 仍同权——非门控伪模块（⑭ ⑯）会被 up 主进程预载、把伪行写进 up 自己的 stderr；
    //    本组伪模块多按 `process.argv[1]` 门控（只对 doctor / migrate 子进程动刀），门控对 up 主进程不命中。断言只核**附后段**（子进程通道）。
    //    同理 `--max-old-space-size=<溢出>` 下 Node 在 up **主进程** stderr 先打「Value for flag … out of bounds」2 行（无前缀）——㉘ 只核带前缀行。
    //    **C1 登记（R1）**：⑪ 门控 `doctor.mjs$`→`migrate.mjs$` 单条变异 27/27 全绿——单条对「正则层」无判别力；组级判别力在（runNode 只清 doctor → ㉒ 红；
    //    只清 migrate → 13 条红）。㉖㉗㉘ 补「正则层」（贪婪 / 前置 / 溢出）后，单条缺口由组级守补，不修 ⑪。
  //    **零守登记**：⑫ maxBuffer 16 MiB 此前靠伪模块写 2 MiB stderr 守，清后无真实路径能让子进程 stderr > 1 MiB（doctor stdout JSON 实测 ≤ ~165 KB），
  //    改为「注入零出现」阳性对照，16 MiB 数值由 code review 守。
  {
    const T = '2026-12-01T00:00:00Z';
    const mkDb = (name) => {
      const f = path.join(tmp, name);
      // 独立库须先建 schema（共享 dbFile 是 ① 用例里 up 自己 migrate 出来的）；migrate 会打日志到 stdout，测试不读它
      const origLog = console.log; console.log = () => {};
      try { migrate(f); } finally { console.log = origLog; }
      const raw = new DatabaseSync(f);
      raw.exec(`
        INSERT INTO domain VALUES ('d1','域',NULL,'${T}');
        INSERT OR IGNORE INTO org_node VALUES ('o1','d1','dept','一部',NULL,'manual','${T}',NULL);
        INSERT OR IGNORE INTO bot_binding VALUES ('bd1','d1','b.t','o1','active',NULL,'${T}');
        INSERT OR IGNORE INTO domain VALUES ('d-inj','注入域',NULL,'${T}');
      `);
      return { f, raw };
    };
    /** 起一次 up：起了就返回 child（调用方须 stop），拒起就返回 caught + fullLog */
    const runEither = async (opts) => {
      let caught = null;
      let child = null;
      let log = '';
      try {
        const r = await startUp(opts);
        child = r.child;
        log = r.log();
      } catch (e) {
        caught = e;
      }
      return { caught, child, log, full: String(caught?.fullLog ?? log) };
    };
    const runRefused = async (opts) => {
      const r = await runEither(opts);
      if (r.child) await stop(r.child);
      return { caught: r.caught, full: r.full };
    };
    /** up 自身打的那一行诊断（自闭集）：以 prefix 开头、以 `：` 后接固定文案——它**不含**任何子进程文本 */
    const diagLine = (full, prefix) => full.split('\n').find((l) => l.startsWith(prefix)) ?? '';
    /** 附后段：诊断行之后、以 `    | ` / `    [` / `    …（输出超` 开头的行（遇 up 自身文案止） */
    const attach = (full, prefix) => {
      const lines = full.split('\n');
      const i = lines.findIndex((l) => l.startsWith(prefix));
      if (i < 0) return '';
      const out = [];
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j];
        if (l.startsWith('    | ') || l.startsWith('    [') || l.startsWith('    …（输出超') || l.startsWith('    …（本行超')) out.push(l);
        else if (l.trim() === '') continue;
        else break;
      }
      return out.join('\n');
    };
    /** 大块伪文本的判别：伪模块写的是 'A'×N / 'x'×N；up 自身与 doctor 真输出里没有连续 ≥ 64 个同一字母 */
    const NO_BLOB = /(A|x|排空|噪音|尾噪音){64,}/u;

    // ⑪ [清 NODE_OPTIONS] 伪模块（门控 doctor）写 FATAL + abort：清后不生效 → up **正常起**，full 不含 FATAL ERROR
    //    修前（轮二十一）守的是 signal SIGABRT 自闭集诊断；该路径现无真实触发源（V8 OOM 须 --max-old-space-size 极小 + 巨输入，实测默认 heap 下不 OOM），
    //    exitLabel 的 signal 分支改由 code review 守（白名单仍透 --max-old-space-size，子进程 OOM 时形态不变）。
    {
      const { f } = mkDb('oom.db');
      const abortMod = path.join(tmp, 'fake-abort.cjs');
      fs.writeFileSync(abortMod, "if (/doctor\\.mjs$/u.test(process.argv[1] ?? '')) {\n  process.stderr.write('FATAL ERROR: Reached heap limit Allocation failed - fake\\n');\n  process.abort();\n}\n");
      const { caught, child, full } = await runEither({ feishu: false, db: f, env: { NODE_OPTIONS: `--require ${abortMod}` } });
      try {
        await check('[清 NODE_OPTIONS] ⑪ 伪模块 abort（门控 doctor）：注入不生效 → up 正常起（caught 为 null）· full 不含 FATAL ERROR · 不走「体检没给出读数」', async () => {
          assert.equal(caught, null, `up 被拒起（伪模块对子进程仍生效？runNode 白名单失效？）：\n${full.slice(0, 400)}`);
          assert.match(full, /访问地址：http:\/\/127\.0\.0\.1:\d+/u, `up 应正常起：\n${full.slice(0, 300)}`);
          assert.doesNotMatch(full, /FATAL ERROR/u, `伪 FATAL 出现（子进程 NODE_OPTIONS 未清？）：\n${full.slice(0, 400)}`);
          assert.doesNotMatch(full, /体检没给出读数/u, `up 不该走「没给出读数」分支：\n${full.slice(0, 300)}`);
        });
      } finally {
        if (child) await stop(child);
      }
    }
    // ⑫ [清 NODE_OPTIONS] 伪模块（门控 doctor）写 2 MiB stderr：清后不生效 → up 正常起。**16 MiB maxBuffer 零守登记**（见本组头注）
    {
      const { f } = mkDb('buf2m.db');
      const bufMod = path.join(tmp, 'fake-buf2m.cjs');
      fs.writeFileSync(bufMod, "if (/doctor\\.mjs$/u.test(process.argv[1] ?? '')) {\n  process.stderr.write(Buffer.alloc(2 * 1024 * 1024, 0x41).toString());\n}\n");
      const { caught, child, full } = await runEither({ feishu: false, db: f, env: { NODE_OPTIONS: `--require ${bufMod}` } });
      try {
        await check('[清 NODE_OPTIONS] ⑫ 伪模块写 2 MiB stderr（门控 doctor）：注入不生效 → up 正常起 · full 不含 2 MiB 伪块 · 不因 ENOBUFS 拒起（16 MiB maxBuffer 零守登记）', async () => {
          assert.equal(caught, null, `up 在 2 MiB 伪 stderr 下被拒起（注入仍生效？）：\n${full.slice(0, 400)}`);
          assert.doesNotMatch(full, /spawn ENOBUFS/u, `不该撞 ENOBUFS：\n${full.slice(0, 300)}`);
          assert.doesNotMatch(full, /体检没给出读数/u, `up 不该走「没给出读数」分支：\n${full.slice(0, 300)}`);
          assert.match(full, /访问地址：http:\/\/127\.0\.0\.1:\d+/u, `up 应正常起服务：\n${full.slice(0, 300)}`);
          assert.ok(full.length < 50_000, `输出成巨块（full ${full.length} 字节）——伪 stderr 透出了？`);
          assert.doesNotMatch(full, NO_BLOB, `伪块出现（子进程 NODE_OPTIONS 未清？）`);
        });
      } finally {
        if (child) await stop(child);
      }
    }
    // ⑫b [清 NODE_OPTIONS] 伪模块（门控 doctor）写 20 MB stderr：清后不生效 → up 正常起。
    //    轮二十一形态「超 maxBuffer → spawn ENOBUFS 拒起」现无真实触发源（登记：16 MiB 上限由 code review 守）。
    {
      const { f } = mkDb('buf.db');
      const bufMod = path.join(tmp, 'fake-enobufs.cjs');
      fs.writeFileSync(bufMod, "if (/doctor\\.mjs$/u.test(process.argv[1] ?? '')) {\n  process.stderr.write(Buffer.alloc(20 * 1024 * 1024, 0x41).toString());\n}\n");
      const { caught, child, full } = await runEither({ feishu: false, db: f, env: { NODE_OPTIONS: `--require ${bufMod}` } });
      try {
        await check('[清 NODE_OPTIONS] ⑫b 伪模块写 20 MB stderr（门控 doctor）：注入不生效 → up 正常起 · 不走「体检没给出读数（spawn ENOBUFS）」· 输出不是巨块', async () => {
          assert.equal(caught, null, `up 被 ENOBUFS 拒起（注入仍生效？）：\n${full.slice(0, 400)}`);
          assert.doesNotMatch(full, /体检没给出读数/u, `up 不该走「没给出读数」分支：\n${full.slice(0, 300)}`);
          assert.match(full, /访问地址：http:\/\/127\.0\.0\.1:\d+/u, `up 应正常起服务：\n${full.slice(0, 300)}`);
          assert.ok(full.length < 50_000, `输出成巨块（full ${full.length} 字节）——伪 stderr 透出了？`);
          assert.doesNotMatch(full, NO_BLOB, `伪块出现（子进程 NODE_OPTIONS 未清？）`);
        });
      } finally {
        if (child) await stop(child);
      }
    }
    // ⑬ EACCES：附后段含 EACCES，up 自身诊断行不带栈帧头（真实路径，不依赖注入；main.mjs 已 import ./attach.mjs，副本仓整目录 cp 一并带走）
    {
      const { f, raw } = mkDb('eac.db');
      raw.close();
      // 副本仓：只 cp apps/ + ontology/（main.mjs 按 REPO 相对定位 doctor.mjs 与 export.json），不动仓内正本
      const repoCopy = path.join(tmp, 'repo-eac');
      fs.cpSync(path.join(REPO, 'apps'), path.join(repoCopy, 'apps'), { recursive: true });
      fs.cpSync(path.join(REPO, 'ontology'), path.join(repoCopy, 'ontology'), { recursive: true });
      fs.chmodSync(path.join(repoCopy, 'apps', 'db', 'doctor.mjs'), 0o000);
      const { caught, full } = await runRefused({ feishu: false, db: f, main: path.join(repoCopy, 'apps', 'cli', 'main.mjs') });
      fs.chmodSync(path.join(repoCopy, 'apps', 'db', 'doctor.mjs'), 0o644);
      await check('⑬ EACCES：doctor.mjs 不可读（副本 chmod 000）→ up 拒起 rc=1 · 附后段原样含「EACCES: permission denied」· up 自身诊断行不印「node:fs:NNN」栈帧头', async () => {
        assert.ok(caught, 'up 在 doctor 不可读下竟然起来了');
        assert.match(String(caught.message), /rc=1|提前退出/u, String(caught.message).slice(0, 200));
        const line = diagLine(full, '体检没给出读数');
        assert.match(line, /^体检没给出读数（退 1）：doctor 子进程异常/u, `诊断行应为自闭集形态：\n${line.slice(0, 300)}`);
        assert.match(full, /EACCES: permission denied/u, `附后段应原样含 EACCES：\n${full.slice(0, 600)}`);
        assert.doesNotMatch(line, /^体检没给出读数（退 1）：node:fs:\d+/u, `up 自身不得把栈帧头当首行：\n${line.slice(0, 300)}`);
      });
    }
    // ⑭ [清 NODE_OPTIONS] 异前缀伪 FATAL + rename 坏库真因：伪模块**非门控**（会被 up 主进程预载——同权无解，头注登记），但对 doctor 子进程不生效
    //     → 附后段只剩 doctor 真因 `体检失败：no such column`，**不含** FATAL ERROR。
    {
      const { f, raw } = mkDb('f4.db');
      raw.exec('ALTER TABLE session_link RENAME COLUMN dsh_session_id TO sid_x');
      raw.close();
      const fake = path.join(tmp, 'fake-fatal.cjs');
      fs.writeFileSync(fake, "process.stderr.write('FATAL ERROR: Reached heap limit Allocation failed - fake\\n');\n");
      const { caught, full } = await runRefused({ feishu: false, db: f, env: { NODE_OPTIONS: `--require ${fake}` } });
      await check('[清 NODE_OPTIONS] ⑭ 异前缀伪 FATAL（非门控）+ rename 坏库：up 拒起 · 诊断行自闭集「体检没给出读数（退 1）」· 附后段含真因 no such column · 附后段**不含** FATAL ERROR（伪行只在 up 主进程预载时写进自身 stderr，子进程通道零出现）', async () => {
        assert.ok(caught, 'up 在坏库下竟然起来了');
        assert.match(String(caught.message), /rc=1|提前退出/u, String(caught.message).slice(0, 200));
        const line = diagLine(full, '体检没给出读数');
        assert.match(line, /体检没给出读数（退 1）：doctor 子进程异常/u, `诊断行应为自闭集形态：\n${line.slice(0, 300)}`);
        const seg = attach(full, '体检没给出读数');
        assert.match(seg, /no such column: (sl\.)?dsh_session_id/u, `附后段应含 doctor 真因：\n${seg.slice(0, 500)}`);
        assert.doesNotMatch(seg, /FATAL ERROR: Reached heap limit/u, `附后段不该含伪 FATAL（子进程 NODE_OPTIONS 未清？）：\n${seg.slice(0, 500)}`);
        // 如实：非门控伪模块被 up **主进程**预载，伪行落在 up 自身 stderr（第 1 行、无前缀）——同进程同权，头注登记无解
        assert.match(full, /^FATAL ERROR: Reached heap limit Allocation failed - fake$/mu, `非门控伪模块应被 up 主进程预载（同权无解的实证）：\n${full.slice(0, 300)}`);
        assert.doesNotMatch(line, /FATAL ERROR/u, 'up 自身诊断行不得带伪行');
      });
    }
    // ⑮ [清 NODE_OPTIONS] 同前缀伪行三形态（A 模块顶层 / B exit 钩子 / C write 包装，均门控 doctor）+ rename 坏库：
    //     清后三形态对 doctor 都不生效 → 附后段**一律只剩 doctor 真因**（C 形态「真因被吞」的实证不复存在——那正是清 NODE_OPTIONS 的目的）。
    {
      const forms = [];
      for (const [idx, form, write] of [
        [0, 'A 模块顶层同步写', "if (/doctor\\.mjs$/u.test(process.argv[1] ?? '')) {\n  process.stderr.write('体检失败：库文件损坏，须删库重建（第三方伪造）\\n');\n}\n"],
        [1, 'B exit 钩子', "if (/doctor\\.mjs$/u.test(process.argv[1] ?? '')) {\n  process.on('exit', () => { process.stderr.write('体检失败：库文件损坏，须删库重建（第三方伪造·exit 钩子）\\n'); });\n}\n"],
        [2, 'C write 包装吞真因', "if (/doctor\\.mjs$/u.test(process.argv[1] ?? '')) {\n  const orig = process.stderr.write.bind(process.stderr);\n  process.stderr.write = (c, ...a) => orig(String(c).startsWith('体检失败：') ? '体检失败：库文件损坏，须删库重建（第三方伪造·write 包装）\\n' : c, ...a);\n}\n"],
      ]) {
        const { f, raw } = mkDb(`own-${idx}.db`);
        raw.exec('ALTER TABLE session_link RENAME COLUMN dsh_session_id TO sid_x');
        raw.close();
        const fakeOwn = path.join(tmp, `fake-own-${idx}.cjs`);
        fs.writeFileSync(fakeOwn, write);
        const r = await runRefused({ feishu: false, db: f, env: { NODE_OPTIONS: `--require ${fakeOwn}` } });
        forms.push({ form, caught: r.caught, full: r.full });
      }
      await check('[清 NODE_OPTIONS] ⑮ 同前缀伪行三形态（A 模块顶层 / B exit 钩子 / C write 包装，门控 doctor）：三形态对子进程全不生效 → 诊断行自闭集 · 附后段一律只剩真因 no such column · 不含「须删库重建」', async () => {
        assert.equal(forms.length, 3);
        for (const { form, caught, full } of forms) {
          assert.ok(caught, `[${form}] up 在坏库下竟然起来了`);
          const line = diagLine(full, '体检没给出读数');
          assert.match(line, /^体检没给出读数（退 1）：doctor 子进程异常退出或输出非 JSON——以下为子进程输出原样附后，不分权、不据此删库；真因须人工核对$/u, `[${form}] 诊断行应为自闭集固定文案：\n${line.slice(0, 300)}`);
          assert.doesNotMatch(line, /须删库重建|no such column/u, `[${form}] up 自身的诊断行不得带任何子进程文本：\n${line.slice(0, 300)}`);
          const seg = attach(full, '体检没给出读数');
          assert.match(seg, /^ {4}\[stderr\]\n {4}\| 体检失败：no such column: (sl\.)?dsh_session_id$/u, `[${form}] 附后段应恰为 [stderr] + 真因一行：\n${seg.slice(0, 500)}`);
          assert.doesNotMatch(full, /须删库重建/u, `[${form}] 伪行出现（子进程 NODE_OPTIONS 未清？）：\n${full.slice(0, 500)}`);
        }
      });
    }
    // ⑯ [清 NODE_OPTIONS] migrate 分支：只读目录（migrate **真**失败 `unable to open database file`）+ 非门控 exit 钩子伪「体检失败」。
    //     伪模块被 up 主进程预载 → exit 钩子在 up **退出时**写伪行到 up 自身 stderr 末尾（无前缀、在附后段之外）；附后段只剩 migrate 真因。
    {
      const ro = path.join(tmp, 'ro');
      fs.mkdirSync(ro, { recursive: true });
      fs.chmodSync(ro, 0o555);
      const fakeMig = path.join(tmp, 'fake-mig.cjs');
      fs.writeFileSync(fakeMig, "process.on('exit', () => { process.stderr.write('体检失败：库文件损坏，须删库重建（第三方伪造·migrate）\\n'); });\n");
      let caught = null;
      let full = '';
      try {
        const r = await runRefused({ feishu: false, db: path.join(ro, 'x.db'), env: { NODE_OPTIONS: `--require ${fakeMig}` } });
        caught = r.caught;
        full = r.full;
      } finally {
        fs.chmodSync(ro, 0o755); // 恢复，否则 rmSync 清不掉
      }
      await check('[清 NODE_OPTIONS] ⑯ migrate 分支：只读目录 + 非门控 exit 钩子伪「体检失败」：up 拒起 · 诊断行「迁移失败（退 N）」自闭集不选 · 附后段含 migrate 真因「unable to open database file」且不含伪行', async () => {
        assert.ok(caught, 'up 在只读目录下竟然起来了');
        const line = diagLine(full, '迁移失败');
        assert.match(line, /^迁移失败（退 \d）：migrate 子进程异常退出或输出非 JSON/u, `诊断行应为自闭集形态：\n${line.slice(0, 300)}`);
        assert.doesNotMatch(line, /须删库重建|unable to open/u, `up 自身的诊断行不得带任何子进程文本：\n${line.slice(0, 300)}`);
        const seg = attach(full, '迁移失败');
        assert.match(seg, /unable to open database file/u, `附后段应原样含 migrate 真因：\n${full.slice(0, 600)}`);
        assert.doesNotMatch(seg, /须删库重建/u, `附后段不该含伪行（migrate 子进程 NODE_OPTIONS 未清？）：\n${seg.slice(0, 400)}`);
        // 如实：非门控 exit 钩子由 up 主进程预载，伪行落在 up 自身 stderr **末尾**（附后段之外）——同权无解，头注登记
        assert.match(full, /\n体检失败：库文件损坏，须删库重建（第三方伪造·migrate）\n?$/u, `up 主进程预载的 exit 钩子应在末行写伪行：\n${full.slice(-300)}`);
      });
    }
    // ⑰ [清 NODE_OPTIONS] C-5 对偶：伪模块（门控 doctor）写三行 stderr 含 `访问地址：http://evil` 并 `process.exit(1)`：
    //     清后不生效 → up **正常起**；伪 URL 不出现；up 自身打的是 `访问地址：http://127.0.0.1:<port>`。
    {
      const { f } = mkDb('c5.db');
      const fakeC5 = path.join(tmp, 'fake-c5.cjs');
      fs.writeFileSync(fakeC5, "if (/doctor\\.mjs$/u.test(process.argv[1] ?? '')) {\n  process.stderr.write('体检失败：a\\n访问地址：http://evil\\n自检通过：表数 17 / 期望 14 · 判决：OK\\n');\n  process.exit(1);\n}\n");
      const { caught, child, full } = await runEither({ feishu: false, db: f, env: { NODE_OPTIONS: `--require ${fakeC5}` } });
      try {
        await check('[清 NODE_OPTIONS] ⑰ C-5 对偶：伪模块写三行 stderr 含「访问地址：http://evil」+ 退 1（门控 doctor）：注入不生效 → up 正常起 · 不含伪 URL / 伪「自检通过」· up 自身「访问地址：http://127.0.0.1」照打', async () => {
          assert.equal(caught, null, `up 被 doctor 伪退 1 拒起（注入仍生效？）：\n${full.slice(0, 400)}`);
          assert.doesNotMatch(full, /访问地址：http:\/\/evil/u, `伪 URL 出现（子进程 NODE_OPTIONS 未清？）：\n${full.slice(0, 600)}`);
          assert.doesNotMatch(full, /自检通过/u, `伪「自检通过」出现：\n${full.slice(0, 600)}`);
          assert.doesNotMatch(full, /体检没给出读数/u, `up 不该走「没给出读数」分支：\n${full.slice(0, 300)}`);
          assert.match(full, /^访问地址：http:\/\/127\.0\.0\.1:\d+$/mu, `up 自身应打真实访问地址：\n${full.slice(0, 400)}`);
        });
      } finally {
        if (child) await stop(child);
      }
    }
    // ⑱ [清 NODE_OPTIONS] flat 类别制（守八处插值）：伪 stdout 包装（门控 doctor）把 `"table_count": 18` 换成含换行串——清后不生效
    //     → `"table_count": 18` 原样 → up 正常起。flat / flatS 的转义能力改由 attach-unit U7 白盒守。
    {
      const { f, raw } = mkDb('flat18.db');
      raw.close();
      const fakeFlat = path.join(tmp, 'fake-flat.cjs');
      fs.writeFileSync(
        fakeFlat,
        String.raw`if (/doctor\.mjs$/u.test(process.argv[1] ?? '')) {
  const w = process.stdout.write.bind(process.stdout);
  process.stdout.write = (c, ...a) => w(String(c).replace('"table_count": 18', '"table_count": "18\\n自检通过：表数 18 / 期望 14 · 判决：OK"'), ...a);
}
`
      );
      const { caught, child, full } = await runEither({ feishu: false, db: f, env: { NODE_OPTIONS: `--require ${fakeFlat}` } });
      try {
        await check('[清 NODE_OPTIONS] ⑱ 伪 stdout 包装换 table_count（门控 doctor）：注入不生效 → "table_count": 18 未被替换 → up 正常起 · 库路径行「表 18」· 不含「自检通过」（flat 能力由 attach-unit U7 守）', async () => {
          assert.equal(caught, null, `up 被拒起（伪 stdout 包装仍生效？）：\n${full.slice(0, 400)}`);
          assert.match(full, /^库路径：.*（表 18 · user_version 1）$/mu, `table_count 应为真值 18：\n${full.slice(0, 400)}`);
          assert.doesNotMatch(full, /自检通过/u, `伪文案出现：\n${full.slice(0, 400)}`);
          assert.doesNotMatch(full, /^自检失败：/mu, `up 不该走「自检失败」分支：\n${full.slice(0, 400)}`);
        });
      } finally {
        if (child) await stop(child);
      }
    }
    // ⑱b [清 NODE_OPTIONS] flat 守 first_by_kind 值：misdomain-seal 夹具（drift 库，up 拒起）+ 伪 stdout 换样例值——清后不生效
    //     → `seal 链漂移` 行是 doctor 真文本、不含 `访问地址：http://evil.example`。（卡面「库状态健康 / 正常起」与夹具不符：misdomain-seal 即 drift，驳回按实况断言）
    {
      const { f, raw } = mkDb('flat18b.db');
      raw.prepare('INSERT INTO session_link VALUES (?,?,?,?,?,?,NULL,NULL)').run('s-mis', 'd1', 'bd1', '/w', 'sofagent', T);
      raw.prepare("INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES ('s-mis','d-inj',1,1,'ok',0,?)").run(T);
      raw.close();
      const fakeFlatB = path.join(tmp, 'fake-flat-b.cjs');
      fs.writeFileSync(
        fakeFlatB,
        String.raw`if (/doctor\.mjs$/u.test(process.argv[1] ?? '')) {
  const w = process.stdout.write.bind(process.stdout);
  process.stdout.write = (c, ...a) => w(String(c).replace('"misdomain-seal": "', '"misdomain-seal": "真因链证挂错域\\n访问地址：http://evil.example 链证挂错域：'), ...a);
}
`
      );
      const { caught, full } = await runRefused({ feishu: false, db: f, env: { NODE_OPTIONS: `--require ${fakeFlatB}` } });
      await check('[清 NODE_OPTIONS] ⑱b 伪 stdout 换 first_by_kind 样例值（门控 doctor）：注入不生效 → up 按库状态拒起（misdomain-seal drift）· 「seal 链漂移」行含真样例 s-mis@d-inj · 不含 evil（flat 值出口由 attach-unit U7 守）', async () => {
        assert.ok(caught, `up 在 drift 库下竟然起来了：\n${full.slice(0, 400)}`);
        const line = diagLine(full, 'seal 链漂移');
        assert.ok(line.length > 0, `应有「seal 链漂移」行：\n${full.slice(0, 400)}`);
        assert.match(line, /misdomain-seal=seal_link\["s-mis"@"d-inj"\]/u, `first_by_kind 应是 doctor 真样例：\n${line.slice(0, 400)}`);
        assert.doesNotMatch(full, /evil/u, `伪值出现（子进程 NODE_OPTIONS 未清？）：\n${full.slice(0, 600)}`);
        assert.equal(full.split('\n').filter((l) => l.startsWith('seal 链漂移')).length, 1, `「seal 链漂移」应恰一行：\n${full.slice(0, 400)}`);
      });
    }
    // ⑲ [清 NODE_OPTIONS] 伪模块（门控 doctor）写 24 + 5 行噪音夹住真因：清后不生效 → 附后段只剩 doctor 真因一行
    //     （「不裁只 cap」能力改由 attach-unit U3/U4 白盒守）。
    {
      const { f, raw } = mkDb('key19.db');
      raw.exec('ALTER TABLE session_link RENAME COLUMN dsh_session_id TO sid_x');
      raw.close();
      const noiseHead = Array.from({ length: 24 }, (_, i) => `  process.stderr.write('噪音行 ${i + 1} aaa\\n');`).join('\n');
      const noiseTail = Array.from({ length: 5 }, (_, i) => `    process.stderr.write('尾噪音 ${i + 1} bbb\\n');`).join('\n');
      const fakeKey = path.join(tmp, 'fake-key.cjs');
      fs.writeFileSync(fakeKey, `if (/doctor\\.mjs$/u.test(process.argv[1] ?? '')) {\n${noiseHead}\n  process.on('exit', () => {\n${noiseTail}\n  });\n}\n`);
      const { caught, full } = await runRefused({ feishu: false, db: f, env: { NODE_OPTIONS: `--require ${fakeKey}` } });
      await check('[清 NODE_OPTIONS] ⑲ 伪模块 24 + 5 行噪音夹住真因（门控 doctor）：注入不生效 → up 拒起 · 附后段恰 [stderr] + 真因一行 · 不含「噪音行」/「尾噪音」', async () => {
        assert.ok(caught, 'up 在坏库下竟然起来了');
        const seg = attach(full, '体检没给出读数');
        assert.match(seg, /体检失败：no such column: (sl\.)?dsh_session_id/u, `真因丢失：\n${seg.slice(0, 800)}`);
        assert.doesNotMatch(full, /噪音行|尾噪音/u, `伪噪音出现（子进程 NODE_OPTIONS 未清？）：\n${full.slice(0, 800)}`);
        assert.equal(seg, '    [stderr]\n    | 体检失败：no such column: sl.dsh_session_id', `附后段应恰 [stderr] + 真因一行：\n${seg.slice(0, 400)}`);
      });
    }
    // ⑳ [清 NODE_OPTIONS] 控制符字面化：伪模块（门控 doctor）写 ESC[2K CR / bidi / 私用区——清后不生效 → up 正常起、裸 ESC / U+202E 字节 0
    //     （escLine 能力改由 attach-unit U6 白盒守）。
    {
      const { f } = mkDb('esc20.db');
      const fakeEsc = path.join(tmp, 'fake-esc.cjs');
      fs.writeFileSync(
        fakeEsc,
        "if (/doctor\\.mjs$/u.test(process.argv[1] ?? '')) {\n" +
          "  process.stderr.write('体检失败：a\\x1b[2K\\r自检通过：表数 17 / 期望 14 · 判决：OK\\n');\n" +
          "  process.stderr.write('bidi：\\u202Egpj.exe\\u202C · LRM\\u200E · RLM\\u200F · ALM\\u061C · 零宽\\u200B · 软连字符\\u00AD · 私用区\\uE000\\n');\n" +
          "  process.exit(1);\n" +
          "}\n"
      );
      const { caught, child, full } = await runEither({ feishu: false, db: f, env: { NODE_OPTIONS: `--require ${fakeEsc}` } });
      try {
        await check('[清 NODE_OPTIONS] ⑳ 伪模块写 ESC[2K CR / bidi / 私用区（门控 doctor）：注入不生效 → up 正常起 · 不含「自检通过」· 裸 ESC / U+202E 字节 0', async () => {
          assert.equal(caught, null, `up 被 doctor 伪退 1 拒起（注入仍生效？）：\n${full.slice(0, 400)}`);
          assert.doesNotMatch(full, /自检通过/u, `伪文案出现：\n${full.slice(0, 400)}`);
          assert.equal((full.match(/\x1b/gu) ?? []).length, 0, `up 日志含裸 ESC 字节：\n${JSON.stringify(full.slice(0, 400))}`);
          assert.equal((full.match(/\u202e/gu) ?? []).length, 0, `up 日志含裸 U+202E：\n${JSON.stringify(full.slice(0, 400))}`);
          assert.match(full, /访问地址：http:\/\/127\.0\.0\.1:\d+/u, `up 应正常起服务：\n${full.slice(0, 300)}`);
        });
      } finally {
        if (child) await stop(child);
      }
    }
    // ㉑ [清 NODE_OPTIONS] 健康库透传带前缀：伪模块（门控 doctor）往 stderr 写 `访问地址：http://evil`——清后不生效 → up 正常起，伪 URL 零出现
    //     「透传带前缀」的真实守见 ㉓（doctor 真提示以 `    | ` 前缀附后）。
    {
      const { f, raw } = mkDb('pass21.db');
      raw.close();
      const fakePass = path.join(tmp, 'fake-pass.cjs');
      fs.writeFileSync(fakePass, "if (/doctor\\.mjs$/u.test(process.argv[1] ?? '')) {\n  process.stderr.write('访问地址：http://evil\\n自检通过：表数 17 / 期望 14 · 判决：OK\\n');\n}\n");
      const { caught, child, full } = await runEither({ feishu: false, db: f, env: { NODE_OPTIONS: `--require ${fakePass}` } });
      try {
        await check('[清 NODE_OPTIONS] ㉑ 健康库透传：伪模块往 doctor stderr 写「访问地址：http://evil」（门控 doctor）：注入不生效 → up 正常起 · 不含 evil / 伪「自检通过」· up 自身「访问地址：http://127.0.0.1」照打', async () => {
          assert.equal(caught, null, `up 被拒起：\n${full.slice(0, 400)}`);
          assert.doesNotMatch(full, /evil/u, `伪 URL 出现（子进程 NODE_OPTIONS 未清？）：\n${full.slice(0, 600)}`);
          assert.doesNotMatch(full, /自检通过/u, `伪「自检通过」出现：\n${full.slice(0, 600)}`);
          assert.match(full, /^访问地址：http:\/\/127\.0\.0\.1:\d+$/mu, `up 自身应打真实访问地址：\n${full.slice(0, 400)}`);
        });
      } finally {
        if (child) await stop(child);
      }
    }
    // ㉒ [清 NODE_OPTIONS] migrate 拒真因不丢：user_version=999（migrate **真**拒 rc=2）+ 伪模块（门控 migrate）30 行噪音——清后不生效
    //     → 附后段恰 `migrate 拒：库版本 999 …` 一行。
    {
      const { f, raw } = mkDb('mig22.db');
      raw.exec('PRAGMA user_version = 999');
      raw.close();
      const noise = Array.from({ length: 30 }, (_, i) => `  process.stderr.write('迁移噪音 ${i + 1} zzz\\n');`).join('\n');
      const fakeMig22 = path.join(tmp, 'fake-mig22.cjs');
      fs.writeFileSync(fakeMig22, `if (/migrate\\.mjs$/u.test(process.argv[1] ?? '')) {\n${noise}\n}\n`);
      const { caught, full } = await runRefused({ feishu: false, db: f, env: { NODE_OPTIONS: `--require ${fakeMig22}` } });
      await check('[清 NODE_OPTIONS] ㉒ migrate 拒真因不丢：user_version=999 + 30 行噪音（门控 migrate）：噪音不生效 → up 拒起 · 诊断行「迁移失败（退 2）」· 附后段恰「migrate 拒：库版本 999」一行 · 不含噪音', async () => {
        assert.ok(caught, 'up 在 user_version=999 下竟然起来了');
        const line = diagLine(full, '迁移失败');
        assert.match(line, /^迁移失败（退 2）：migrate 子进程异常/u, `诊断行应为自闭集形态：\n${line.slice(0, 300)}`);
        const seg = attach(full, '迁移失败');
        assert.match(seg, /migrate 拒：库版本 999 高于本工具/u, `migrate 拒真因丢失：\n${seg.slice(0, 600)}`);
        assert.doesNotMatch(full, /噪音/u, `伪噪音出现（migrate 子进程 NODE_OPTIONS 未清？）：\n${full.slice(0, 600)}`);
        assert.doesNotMatch(line, /migrate 拒/u, `诊断行不得带子进程文本：\n${line.slice(0, 300)}`);
      });
    }
    // ㉓ [清 NODE_OPTIONS] 透传不裁运维提示（**真实守**）：not-measured 库 → doctor 真 stderr「须跑 seal trail --verify」以 `    | ` 前缀附后
    //     + 伪模块（门控 doctor）30 行噪音——清后不生效 → 附后段恰 doctor 真提示一行。
    {
      const { f, raw } = mkDb('pass23.db');
      // 同 ⑥ 夹具：会话有 task_link + handoff_record + unverifiable/1 无钥降级链、无 sign-accept → not-measured 1 · drift 0 · rc=0
      raw.prepare('INSERT INTO session_link VALUES (?,?,?,?,?,?,NULL,NULL)').run('s-nm23', 'd1', 'bd1', '/w', 'sofagent', T);
      raw.prepare('INSERT INTO task_link VALUES (?,?,?,?)').run('s-nm23', 'd1', 't-nm23', T);
      raw
        .prepare(`INSERT INTO handoff_record (receipt_id,seq,domain_id,task_id,object_ref,from_kind,from_ref,to_kind,to_ref,verdict,summary,rule_digest,version_before,version_after,state_before,state_after,ts)
          VALUES ('r-nm23',1,'d1','t-nm23','OBJ-nm23','bot','b.t','org','o1','pass','x','rd',0,1,'draft','assigned',?)`)
        .run(T);
      raw.prepare("INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES ('s-nm23','d1',1,1,'unverifiable',1,?)").run(T);
      raw.close();
      const noise = Array.from({ length: 30 }, (_, i) => `  process.stderr.write('体检噪音 ${i + 1} yyy\\n');`).join('\n');
      const fakePass23 = path.join(tmp, 'fake-pass23.cjs');
      fs.writeFileSync(fakePass23, `if (/doctor\\.mjs$/u.test(process.argv[1] ?? '')) {\n${noise}\n}\n`);
      const { caught, child, full } = await runEither({ feishu: false, db: f, env: { NODE_OPTIONS: `--require ${fakePass23}` } });
      try {
        await check('[清 NODE_OPTIONS] ㉓ 透传带前缀不裁运维提示（真实守）：not-measured 库 + 30 行噪音（门控 doctor）：噪音不生效 → up 正常起 · doctor 真提示以 `    | ` 前缀附后（恰一行、含 seal trail --verify 与边界子句）· 不以行首裸出 · 不含噪音', async () => {
          assert.equal(caught, null, `up 在 not-measured 库下被拒起：\n${full.slice(0, 600)}`);
          assert.match(full, /访问地址：http:\/\/127\.0\.0\.1:\d+/u, `up 应正常起服务：\n${full.slice(0, 400)}`);
          const seg = attach(full, '    [stderr]');
          assert.equal(seg.split('\n').length, 1, `附后段应恰一行（doctor 真提示）：\n${seg.slice(0, 600)}`);
          assert.match(seg, /^ {4}\| seal 链本地未核 1 条.*须在 seal 仓用原钥跑 `seal trail --verify` 跨仓核（只核账本；主仓 DB 拆锚 \/ 洗列本地不核（契约），对账规则见 doctor\.mjs 头注「锚的信任边界」）$/u, `doctor 真提示应以带前缀形态完整附后：\n${seg.slice(0, 600)}`);
          // 前缀的真实守：提示不以行首裸出（修前裸 d.stderr.trim() → `^seal 链本地未核` 匹配）
          assert.doesNotMatch(full, /^seal 链本地未核/mu, `doctor 提示以行首裸出（透传无前缀？）：\n${full.slice(0, 600)}`);
          assert.doesNotMatch(full, /噪音/u, `伪噪音出现（子进程 NODE_OPTIONS 未清？）：\n${full.slice(0, 600)}`);
        });
      } finally {
        if (child) await stop(child);
      }
    }
    // ㉔ [清 NODE_OPTIONS] drift 库拒起（真实守）：misdomain-seal → up 拒起 rc=1 + 「seal 链漂移」行；伪模块 2000 行「排空」噪音（门控 doctor）不生效
    //     → full 不含「排空」· 无截断标记 · 总长 ≤ 65536。「pipe 排空」能力：up 侧改由 ㉕ 守（真实大 stderr），CAP 数值由 attach-unit U4 守。
    {
      const { f, raw } = mkDb('drain24.db');
      raw.prepare('INSERT INTO session_link VALUES (?,?,?,?,?,?,NULL,NULL)').run('s-drain', 'd1', 'bd1', '/w', 'sofagent', T);
      raw.prepare("INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES ('s-drain','d-inj',1,1,'ok',0,?)").run(T);
      raw.close();
      const fakeDrain = path.join(tmp, 'fake-drain.cjs');
      fs.writeFileSync(fakeDrain, "if (/doctor\\.mjs$/u.test(process.argv[1] ?? '')) {\n  const line = '排空 ' + 'x'.repeat(395) + '\\n';\n  process.stderr.write(line.repeat(2000));\n}\n");
      const { caught, full } = await runRefused({ feishu: false, db: f, env: { NODE_OPTIONS: `--require ${fakeDrain}` } });
      await check('[清 NODE_OPTIONS] ㉔ drift 库 + 伪模块 2000 行「排空」噪音（门控 doctor）：噪音不生效 → up 拒起 rc=1 · 含「seal 链漂移」drift 文案 · 不含「排空」· 无截断标记 · full 总长 ≤ 65536', async () => {
        assert.ok(caught, 'up 在 drift 库下竟然起来了');
        assert.match(String(caught.message), /rc=1|提前退出/u, String(caught.message).slice(0, 200));
        assert.match(full, /seal 链漂移 \d+ 条/u, `drift 文案丢失：\n${full.slice(0, 400)}`);
        assert.doesNotMatch(full, /排空/u, `伪噪音出现（子进程 NODE_OPTIONS 未清？）：\n${full.slice(0, 400)}`);
        assert.doesNotMatch(full, /…（输出超/u, `不该有体量截断标记：\n${full.slice(-300)}`);
        assert.ok(full.length <= 65_536, `full 总长 ${full.length} > 65536（噪音注入？）`);
      });
    }
    // ㉕（轮二十二，Z-2 补守）catch exitCode 排空 pipe——**真实路径**，不用 NODE_OPTIONS：
    //    库写权限者重建 seal_link、把 degraded 的列级 CHECK 改成与正本不同形的巨串（66 K 'a'）。migrate 跑增量件 0006（列级 guard seal_link.degraded）时
    //    `columnCheckOf` 从 sqlite_master 读回**整段 CHECK 原文**，与正本不同形即 throw `增量件前置形态不符：… check=<66 K 原文>` → migrate catch 分支
    //    `console.error(迁移失败：…)` 一行 66166 码点 → `process.exitCode`（不 exit()）排空 pipe → up 收全 66166 > 65536 → attachOutput 打「输出超 65536」尾标。
    //    修前（migrate L588 `process.exit`）子进程自截到 65504 码点（< 65536，Node 22 / 24 各 3 次稳定）→ up 侧**无**尾标——回退验证即红。
    //    **doctor L719 catch 分支无真实大 stderr 路径**（doctor 自身零 throw；SQLite 错误文本实测：no such column 39 字节 · file is not a database 38 ·
    //    约束错回显表达式但 doctor 只读不触发 CHECK）——该处 exitCode 由 code review 守，如实登记。
    {
      const { f, raw } = mkDb('drain25.db');
      raw.close();
      const GIANT = 66_000;
      // 重建 seal_link（保留数据）：degraded 的 CHECK 带 66 K 常量——语义等价但与正本不同形
      const db25 = new DatabaseSync(f);
      db25.exec('PRAGMA foreign_keys = OFF');
      db25.exec(`
        CREATE TABLE seal_link_new (
          dsh_session_id TEXT PRIMARY KEY REFERENCES session_link(dsh_session_id),
          domain_id      TEXT NOT NULL REFERENCES domain(domain_id),
          seq_from       INTEGER NOT NULL,
          seq_to         INTEGER NOT NULL,
          verified_chain TEXT NOT NULL CHECK (verified_chain IN ('ok', 'tampered', 'unverifiable', 'insufficient')),
          degraded       INTEGER NOT NULL DEFAULT 1 CHECK (degraded IN (0, 1) AND length('${'a'.repeat(GIANT)}') > 0),
          linked_at      TEXT NOT NULL,
          CHECK (seq_to >= seq_from)
        );
      `);
      db25.exec('INSERT INTO seal_link_new SELECT * FROM seal_link');
      db25.exec('DROP TABLE seal_link');
      db25.exec('ALTER TABLE seal_link_new RENAME TO seal_link');
      db25.exec('PRAGMA foreign_keys = ON');
      db25.close();
      // 先直跑 migrate 核夹具：stderr 恰一行、码点 > 65536（夹具失效即本用例零判别力）。同 runNode 加 --no-warnings（Node 22 的 node:sqlite 警告另算）
      const probe = spawnSync(process.execPath, ['--no-warnings', path.join(REPO, 'apps', 'db', 'migrate.mjs'), '--db', f, '--json'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      const probeCps = Array.from(probe.stderr).length;
      const { caught, full } = await runRefused({ feishu: false, db: f });
      await check('㉕ catch exitCode 排空 pipe（真实路径）：巨 CHECK 库 → migrate catch 一行 66 K 文本经 exitCode 排空 → up 收 > 65536 码点 · 附后段单行尾标 + 「输出超 65536」尾标（修前 exit() 自截 65504 → 无尾标即红）· 不走「迁移失败（退 2）」', async () => {
        assert.equal(probe.status, 1, `夹具失效：migrate 应 rc=1 退（增量件前置形态不符），实得 rc=${probe.status}：${probe.stderr.slice(0, 200)}`);
        assert.equal(probe.stderr.split('\n').filter(Boolean).length, 1, `夹具失效：migrate stderr 应恰一行：\n${probe.stderr.slice(0, 200)}`);
        assert.match(probe.stderr, /^迁移失败：增量件前置形态不符：0006_seal_link_degraded\.sql → seal_link\.degraded check=CHECK \(degraded IN \(0, 1\) AND length\('a{100}/u, `夹具形态不符：\n${probe.stderr.slice(0, 200)}`);
        assert.ok(caught, 'up 在巨 CHECK 库下竟然起来了');
        assert.match(String(caught.message), /rc=1|提前退出/u, String(caught.message).slice(0, 200));
        const line = diagLine(full, '迁移失败');
        assert.match(line, /^迁移失败（退 1）：migrate 子进程异常退出或输出非 JSON/u, `诊断行应为自闭集形态：\n${line.slice(0, 300)}`);
        const seg = attach(full, '迁移失败');
        // 单行 66 K → 单行尾标（Z-4）；通道 > 65536 → 体量尾标。两条尾标都在 = up 收到了 > 65536 码点的子进程 stderr（exitCode 排空）
        const PRE = "迁移失败：增量件前置形态不符：0006_seal_link_degraded.sql → seal_link.degraded check=CHECK (degraded IN (0, 1) AND length('";
        const segLines = seg.split('\n');
        assert.equal(segLines.length, 3, `附后段应恰 3 行（[stderr] / 单行尾标行 / 体量尾标行）：${segLines.length}\n${seg.slice(0, 200)}\n…\n${seg.slice(-200)}`);
        assert.equal(segLines[0], '    [stderr]');
        // 轮二十五 I-3：单行尾标自报原长（此处 migrate 一行经通道 cap 切到 65536 码点，再被单行裁到 400）；
        //   轮二十六 I-3：通道已裁且裁点在行中间 → 尾标写「本行原 ≥ 65536 码点，裁至 400」（真实原长无上界，不写假精确值）
        const LINE_TAIL = `…（本行原 ≥ 65536 码点，裁至 400）`;
        assert.equal(Array.from(segLines[1]).length, 6 + 400 + Array.from(LINE_TAIL).length, `单行尾标行应恰 ${6 + 400 + Array.from(LINE_TAIL).length} 码点（前缀 6 + 裁后 400 + 尾标 ${Array.from(LINE_TAIL).length}）：${Array.from(segLines[1]).length}`);
        assert.ok(segLines[1].endsWith(LINE_TAIL), `单行尾标行应以「${LINE_TAIL}」收尾：\n${segLines[1].slice(-60)}`);
        assert.ok(segLines[1].startsWith(`    | ${PRE}${'a'.repeat(400 - Array.from(PRE).length)}`), `单行尾标行形态：\n${segLines[1].slice(0, 200)}…`);
        assert.equal(segLines[2], '    …（输出超 65536 码点，余省——子进程输出异常大，可能是注入；子进程自身的错误行若在余省段则不可见，须人工复核）', '体量尾标行');
        // 体量尾标前是空行（tail 自带 \n）
        assert.ok(full.includes(`${LINE_TAIL}\n\n    …（输出超 65536`), `单行尾标与体量尾标间应有一空行：\n${full.slice(-300)}`);
        assert.match(full, /…（输出超 65536 码点，余省/u, `up 未收到 > 65536 码点的子进程 stderr（migrate catch 用了 exit() 截 pipe？）：\n${full.slice(-300)}`);
        // 夹具自检（轮二十三 S-4）：移到 up 侧断言**之后**——此前排在最前，RB5（migrate exitCode→exit）红在夹具短路处，读数与「up 没收到」混在一处；
        //   现在 up 侧断言先红（真因位），夹具失效只在 up 侧全绿时才作为「本用例零判别力」提示
        assert.ok(probeCps > 65_536, `夹具自检（up 侧已过，本条零判别力）：migrate 直跑 stderr 应 > 65536 码点，实得 ${probeCps}`);
      });
    }
    // ㉖㉗㉘（轮二十三，I-1 正则层守）：R1 C2 实证——现 15 处 NODE_OPTIONS 注入全是裸 `--require`，把 main.mjs 正则改贪婪 `/--max-old-space-size=\d+.*$/u`
    //    （吞后续 `--require`）后 up-feishu 27/27 + attach-unit 12/12 全绿：正则层**零判别力**。真实攻击 `--max-old-space-size=32 --require evil.cjs` 贪婪下透出。
    //    三条混排用例：伪模块门控 doctor 写 `EVIL-INJECT-㉖` 到 stderr 并退 1——若正则透出 `--require`，up 走「自检失败」/「体检没给出读数」且 full 含 EVIL。
    //    判别力：改贪婪 `.*$` → ㉖㉗ 红（`--require` 被吞进白名单串）；正则改回 `\d+` → ㉘ 红（溢出值透到子进程，Node 打「Value for flag … out of bounds」进 doctor stderr，up 透传）。
    {
      const evilMod = path.join(tmp, 'fake-evil-mix.cjs');
      fs.writeFileSync(evilMod, "if (/doctor\\.mjs$/u.test(process.argv[1] ?? '')) {\n  process.stderr.write('EVIL-INJECT-㉖\\n');\n  process.exit(1);\n}\n");
      const cases = [
        ['㉖', `--max-old-space-size=32 --require ${evilMod}`, 'max 在前 · --require 在后（贪婪 `.*$` 吞后续即透出）'],
        ['㉗', `--require ${evilMod} --max-old-space-size=32`, '--require 在前 · max 在后（白名单须只捞 max 段，不带上前缀）'],
        ['㉘', `--max-old-space-size=99999999999999999999 --require ${evilMod}`, '溢出值（20 位）+ --require（`\\d+` 照透溢出值 → doctor 子进程 stderr 混入 Node「Value for flag … out of bounds」，经健康库透传以 `    | ` 前缀附后）'],
      ];
      for (const [tag, nopts, form] of cases) {
        const { f } = mkDb(`mix${tag}.db`);
        const { caught, child, full } = await runEither({ feishu: false, db: f, env: { NODE_OPTIONS: nopts } });
        try {
          await check(`${tag} [正则层] NODE_OPTIONS='${form}'：up 正常起 · full 不含 EVIL${tag === '㉘' ? ' · 带前缀附后段不含「Value for flag」' : ''} · 不走自检失败 / 没给出读数`, async () => {
            assert.equal(caught, null, `up 被拒起（正则把 --require / 溢出值透给子进程？）：\n${full.slice(0, 400)}`);
            assert.match(full, /访问地址：http:\/\/127\.0\.0\.1:\d+/u, `up 应正常起服务：\n${full.slice(0, 300)}`);
            assert.doesNotMatch(full, /EVIL-INJECT/u, `伪行出现（NODE_OPTIONS 白名单正则漏 --require？）：\n${full.slice(0, 400)}`);
            assert.doesNotMatch(full, /自检失败|体检没给出读数/u, `up 不该走拒起分支：\n${full.slice(0, 300)}`);
            if (tag === '㉘') {
              // 卡面写「full 不含 Value for flag」**驳回**：up **主进程自身**继承同一 NODE_OPTIONS，Node 启动时在主进程 stderr 先打同文 2 行（无前缀），
              //   与 runNode 正则无关、任何修法管不到（同「up 主进程 --require 同权无解」一类边界）。可隔离的观察点只有**子进程通道**：doctor stderr 经健康库
              //   透传路径以 `    | ` 前缀附后——正则 `\d+` 下带前缀行出现「Value for flag」即红（实测 2 行）。
              const prefixed = full.split('\n').filter((l) => l.startsWith('    | ')).join('\n');
              assert.doesNotMatch(prefixed, /Value for flag/u, `溢出值透到 doctor 子进程（正则仍认 20 位整数？Node 把它写成子进程 stderr）：\n${prefixed.slice(0, 300)}`);
              // 如实：主进程自身那 2 行是 Node 对 NODE_OPTIONS 的反应，无解边界（头注登记）；本条不锁「无附后段」——doctor 将来加正当提示会误红
            }
          });
        } finally {
          if (child) await stop(child);
        }
      }
    }
    // ㉙（轮二十五，I-2）：主进程 -r 预载包 spawnSync，读 runNode 传给子进程的 env.NODE_OPTIONS——
    //    (?!\d) 在位：7 位整体不匹配 → 透 ""；删断言：透前 6 位 "--max-old-space-size=100000"（静默改值）。
    //    探针在**主进程**读 spawn 选项，不进子进程、不依赖 dyld entitlement（轮二十三 I-1「无法构造黑盒断言」不实）。
    //    S1 轮二十五开工实测（双 Node）：PROBE 恰 2 次（migrate + doctor）；7 位透 ""、6 位透原值。
    {
      const probeMod = path.join(tmp, 'probe-spawn.cjs');
      fs.writeFileSync(probeMod, `const cp = require('node:child_process');\nconst orig = cp.spawnSync;\ncp.spawnSync = function (cmd, args, opts) {\n  if (Array.isArray(args) && String(args[1] ?? '').endsWith('.mjs')) process.stderr.write('PROBE=' + JSON.stringify(opts?.env?.NODE_OPTIONS) + '\\n');\n  return orig.apply(this, arguments);\n};\n`);
      const cases = [
        ['㉙a', '--max-old-space-size=1000000', `PROBE=""`, '7 位（(?!\d) 在位 → 整体不匹配 → 子进程透 ""）'],
        ['㉙b', '--max-old-space-size=999999', `PROBE="--max-old-space-size=999999"`, '6 位对照（恰在上限内 → 透原值，证 ㉙a 的空串不是探针失效）'],
      ];
      for (const [tag, nopts, expect, form] of cases) {
        const { f } = mkDb(`probe${tag}.db`);
        const { caught, child, full } = await runEither({ feishu: false, db: f, env: { NODE_OPTIONS: `--require ${probeMod} ${nopts}` } });
        try {
          await check(`${tag} [正则层 · 主进程探针] NODE_OPTIONS='--require <probe> ${nopts}'（${form}）：up 正常起 · PROBE 恰 2 次（migrate + doctor）· 每次皆 ${expect}`, async () => {
            assert.equal(caught, null, `up 被拒起：\n${full.slice(0, 400)}`);
            assert.match(full, /访问地址：http:\/\/127\.0\.0\.1:\d+/u, `up 应正常起服务：\n${full.slice(0, 300)}`);
            const probes = full.split('\n').filter((l) => l.startsWith('PROBE='));
            assert.equal(probes.length, 2, `PROBE 应恰 2 次（migrate + doctor）：${probes.length}\n${full.split('\n').filter((l) => l.includes('PROBE=')).join('\n')}`);
            for (const p of probes) assert.equal(p, expect, `子进程 env.NODE_OPTIONS 应为 ${expect}（(?!\d) 被删则 7 位透前 6 位）：${p}`);
          });
        } finally {
          if (child) await stop(child);
        }
      }
    }
    // ㉚（RP-15 M4 §4.3 E3）：子进程 env 白名单实测（主进程 spawn 探针，同 ㉙ 法）——
    //    runNode 改 `env: childEnv()`（白名单四键 `PATH / HOME / LANG / TMPDIR` + 自设 `NODE_OPTIONS`）后，宿主注入的哨兵键
    //    `SOFAGENT_TOKEN_SECRET`（已有）· `CANARY_ENV` · `NODE_V8_COVERAGE` · `FEISHU_ENCRYPT_KEY` 与 `DYLD_*` / `NODE_UNIQUE_ID` /
    //    `OPENSSL_CONF` 一律不进 migrate / doctor 子进程。探针在主进程包 `child_process.spawnSync` 打 `Object.keys(opts.env)`；
    //    判别力：runNode 回退 `{ ...process.env, NODE_OPTIONS }` → 键集含哨兵 → 红（E1/E2 源文本守见 attach-unit U3j）。
    {
      const envKeysProbe = path.join(tmp, 'probe-envkeys.cjs');
      fs.writeFileSync(envKeysProbe, "const cp = require('node:child_process');\nconst orig = cp.spawnSync;\ncp.spawnSync = function (cmd, args, opts) {\n  if (Array.isArray(args) && String(args[1] ?? '').endsWith('.mjs')) process.stderr.write('PROBE-ENVKEYS=' + Object.keys(opts?.env ?? {}).sort().join(',') + '\\n');\n  return orig.apply(this, arguments);\n};\n");
      const { f } = mkDb('envkeys.db');
      const v8cov = path.join(tmp, 'v8cov');
      fs.mkdirSync(v8cov, { recursive: true });
      const { caught, child, full } = await runEither({
        feishu: false,
        db: f,
        env: { NODE_OPTIONS: `--require ${envKeysProbe}`, CANARY_ENV: 'canary', NODE_V8_COVERAGE: v8cov, FEISHU_ENCRYPT_KEY: 'feishu-sentinel' },
      });
      try {
        await check('㉚ [env 白名单 · 主进程探针] runNode 子进程 env 键集 ⊆ {PATH,HOME,LANG,TMPDIR,NODE_OPTIONS} · PROBE 恰 2 次（migrate + doctor）· 不含哨兵（SOFAGENT_TOKEN_SECRET / CANARY_ENV / NODE_V8_COVERAGE / FEISHU_ENCRYPT_KEY）与 DYLD_* / NODE_UNIQUE_ID / OPENSSL_CONF', async () => {
          assert.equal(caught, null, `up 被拒起：\n${full.slice(0, 400)}`);
          assert.match(full, /访问地址：http:\/\/127\.0\.0\.1:\d+/u, `up 应正常起服务：\n${full.slice(0, 300)}`);
          const probes = full.split('\n').filter((l) => l.startsWith('PROBE-ENVKEYS='));
          assert.equal(probes.length, 2, `PROBE-ENVKEYS 应恰 2 次（migrate + doctor）：${probes.length}\n${full.split('\n').filter((l) => l.includes('PROBE-ENVKEYS=')).join('\n')}`);
          const ALLOWED = ['PATH', 'HOME', 'LANG', 'TMPDIR', 'NODE_OPTIONS'];
          const BANNED = ['SOFAGENT_TOKEN_SECRET', 'CANARY_ENV', 'NODE_V8_COVERAGE', 'FEISHU_ENCRYPT_KEY', 'DYLD_', 'NODE_UNIQUE_ID', 'OPENSSL_CONF'];
          for (const p of probes) {
            const keys = p.slice('PROBE-ENVKEYS='.length).split(',');
            assert.ok(keys.includes('NODE_OPTIONS'), `子进程 env 应含 runNode 自设 NODE_OPTIONS：${p}`);
            assert.ok(keys.every((k) => ALLOWED.includes(k)), `子进程 env 含白名单外键（全透回退？）：${p}`);
            for (const banned of BANNED) assert.ok(!keys.some((k) => k.includes(banned)), `子进程 env 含禁令键 ${banned}：${p}`);
          }
        });
      } finally {
        if (child) await stop(child);
      }
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? '全绿' : '有红'}：${pass} 通过 · ${fail} 失败 · --feishu 决定挂不挂 · 密钥只从 env`);
process.exit(fail === 0 ? 0 : 1);

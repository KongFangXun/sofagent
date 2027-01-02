#!/usr/bin/env node
// apps/db/doctor.mjs · 库体检：表数 · 表名清单 · user_version · 驱动版本 · 可写性 · seal 链本地一致性
// 用法：node apps/db/doctor.mjs --db <path> [--json]
// 判据：十四表缺任一张即退 1（缺表不比缺列轻——缺表时内核一跑就崩）
// 退出码：0 十四表齐 · 1 缺表或库不可读 · 2 用法错 / 库只读（db-readonly）/ seal 链本地漂移（seal-chain-drift）

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tableShapeCheck } from './migrate.mjs';
import { fileURLToPath } from 'node:url';
// 十四表清单 + 表数字面锚住 table-count.mjs（零 sqlite 依赖）；本件 re-export 保既有 import 路径（upgrade.mjs 等）不破
import { FOURTEEN_TABLES, EXPECTED_TABLE_COUNT, ALLOWED_EXTENSION_TABLES } from './table-count.mjs';
export { FOURTEEN_TABLES, EXPECTED_TABLE_COUNT };
/** `--json` 里 drift / not_measured 两数组各最多进多少行；全量计数走 `*_total` 字段，消费方据 total 判、不必依赖数组完整。 */
const JSON_LIST_CAP = 500;

function failUsage(msg) {
  console.error(`用法错：${msg}`);
  console.error('用法：node apps/db/doctor.mjs --db <path> [--json]');
  process.exit(2);
}

function parseArgs(argv) {
  const out = { db: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--db') out.db = argv[++i] ?? null;
    else if (a.startsWith('--db=')) out.db = a.slice(5);
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') failUsage('见下');
    else failUsage(`未知参数 ${a}`);
  }
  if (!out.db) failUsage('缺 --db');
  return out;
}

/**
 * 可写性探针（SOF-R2-09）：`BEGIN IMMEDIATE` → 写一行再 `ROLLBACK`，整段不留痕。
 * 为什么不是裸 `BEGIN IMMEDIATE; ROLLBACK`：实测（macOS · node:sqlite 24）对 chmod 444 的库文件，裸 BEGIN IMMEDIATE
 * 照样成功——SQLite 在拿到 RESERVED 锁前不碰日志文件，锁一下又回滚根本没写到盘；真去写（INSERT）才报 SQLITE_READONLY。
 * 所以探针必须在事务里真做一次写：`PRAGMA user_version = <原值>` 是零语义变更的写（值不变），却足以逼 SQLite 打开日志，
 * 只读库当场抛 errcode 8（SQLITE_READONLY）→ rc=2 `db-readonly`。可写库上探针通过且库零变化（ROLLBACK 兜底）。
 * 探针失败只报「只读」，不吞其他错误码（磁盘满 / 损坏等按原样抛给调用方，不冒充只读）。
 * @returns {null|{code:'SQLITE_READONLY', message:string}}
 */
function probeWritable(dbFile) {
  let db;
  try {
    // timeout 2s：与内核（WAL · busy 5s）同库并存时给锁等待，不把「内核正持锁」误报成只读
    db = new DatabaseSync(dbFile, { timeout: 2000 });
  } catch (e) {
    if (Number(e?.errcode) === 8) {
      return { code: 'SQLITE_READONLY', message: `库不可写（打开即只读）：${e.message}` };
    }
    throw e;
  }
  try {
    const uv = db.prepare('PRAGMA user_version').get().user_version;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`PRAGMA user_version = ${uv}`);
    } finally {
      // 无论成功失败都回滚：探针的定义就是「不留痕」
      try {
        db.exec('ROLLBACK');
      } catch {
        /* 已回滚 */
      }
    }
    return null;
  } catch (e) {
    if (Number(e?.errcode) === 8) {
      return { code: 'SQLITE_READONLY', message: `库不可写（试写被拒 SQLITE_READONLY）：${e.message}` };
    }
    throw e;
  } finally {
    db.close();
  }
}

/**
 * 只读恢复指引（SOF-R2-09）：WAL 模式下 `chmod 444 x.db` 期间被建出的 `x.db-wal` / `x.db-shm` 可能也是 444——
 * 只恢复主文件权限仍写不进（WAL 写被拒）。列出三件的实际 mode，运维一眼看出该 chmod 哪几个。
 * sidecar 不存在时只列主文件（此时恢复主文件即可）。
 */
function readonlyHint(dbFile) {
  const fmt = (f) => {
    try {
      return `${path.basename(f)} ${(fs.statSync(f).mode & 0o777).toString(8)}`;
    } catch {
      return null;
    }
  };
  const parts = [fmt(dbFile), fmt(`${dbFile}-wal`), fmt(`${dbFile}-shm`)].filter(Boolean);
  return `文件权限：${parts.join(' · ')}（若已恢复主文件权限仍报只读，请同时恢复 ${path.basename(dbFile)}-wal / ${path.basename(dbFile)}-shm）`;
}

/* ---------- drift / notMeasured 出口：转义 + 结构封 ---------- */
// 标签里的 dsh_session_id / domain_id 是库内字段（dsh_session_id 是 PK 无形状约束）：进文案前过 JSON.stringify 压平换行与控制字符，
//   否则存 `\x1b[2K\r\n自检通过：…` 就能在终端伪造一行「通过」（人读 console.log 路径与 up 透传路径都经本标签）。
// JSON.stringify 只转义 <0x20（U+007F 原样），不压双向控制符 / 零宽字符 / U+2028/2029——这些在终端是视觉干扰面。
// 转义按**类别**不按手维护白名单：白名单两轮漏两次（U+202E · U+2066–2069 LRI/RLI/FSI/PDI · U+0085/U+009B C1 · U+00AD · U+061C · U+180E · U+E0001）。
//   规则：ASCII 可打印（0x20–0x7E）**减去结构分隔符**原样，其余一切（含 U+007F、C1、所有非 ASCII、孤立代理对）转 \uXXXX / \u{…} 字面。
//   结构分隔符 `|` `=` `[` `]` `` ` `` 也转（sid 存 `x | accept-no-seal=approval["t-fake"@"d1"]` 即在人读「各类首条」段视觉上插入伪类别样例）。
//   `"` `\` 由 JSON.stringify 转成 `\"` `\\` 已不成 tag 边界，不重复转。
//   代价：中文 sid 会显示成 \u4e2d 形态——sid 是机器标识不是人读文本，可读性让位于「终端显示的 = 字面的」。
const SAFE = Symbol('sid');
/** 单段字符串按类别转义（含 JSON.stringify 的首尾引号） */
const escapeAll = (s) => JSON.stringify(s).replace(/[^\x20-\x7e]|[|=\[\]`]/gu, (c) => {
  const cp = c.codePointAt(0);
  return cp <= 0xffff ? '\\u' + cp.toString(16).padStart(4, '0') : '\\u{' + cp.toString(16) + '}';
});
// 值按类型分流：string 一律 JSON.stringify + 类别转义（带引号，与库内 TEXT 列读回形态一致）；
//   number / bigint / boolean / null / undefined 无注入面，直接 String()——`degraded=0` 不加引号（INTEGER 列读回 number，与轮十四前形态一致）；
//   **object / function 一律先 String() 再按 string 规则转义**（R1 轮十六 I-3：`new String('\n自检通过')` / `{toString}` / 数组走 String() 会裸出换行——
//   现状 values 皆 primitive / Uint8Array 故守住，但分支条件是「非 string」而非「无注入面类型」，后来者写 `${new String(x)}` 即绕）。
//   空串跳过不加 `""`（模板里 `${cond ? ' · 子句' : ''}` 的 else 分支，旧模板插值空串即消失，新形态须保持）。
// **总长 cap**：单 sid 无上界——40 万 NUL 经 JSON.stringify 成 240 万字节，`first_by_kind` 单行 2.4 MB 无字节 cap。
//   截在 SID_CAP（含转义后），尾标 `…+N`（N = 截掉的码点数）；被截的 sid 仍带引号、仍经同一转义，注入面不变。
const SID_CAP = 256;
const sid = (v) => {
  if (v === '') return '';
  let s = v;
  // 非原始类型先归一成 string（再走 string 规则）；primitive 保持原分流
  const isStr = typeof s === 'string';
  const plain = isStr || (typeof s !== 'object' && typeof s !== 'function');
  if (!plain) s = String(s);
  let t;
  if (isStr || !plain) {
    if (s === '') return '';
    t = escapeAll(s);
    if (t.length > SID_CAP) {
      // 逐码点累加（单次扫，不重跑整串）：每码点独立转义后追加，超 cap 即停。首尾引号各占 1，尾标 `…+N"` 至多 10 字节预留。
      //   不在已转义串上切：`\uXXXX` 切半成非法字面、`\"` 切半成裸 `"`。
      const cps = Array.from(s);
      let head = '';
      let i = 0;
      while (i < cps.length) {
        const e = escapeAll(cps[i]).slice(1, -1);
        if (head.length + e.length > SID_CAP - 12) break;
        head += e;
        i++;
      }
      t = `"${head}…+${cps.length - i}"`;
    }
  } else {
    t = String(s);
  }
  const o = new String(t);
  o[SAFE] = true;
  return o;
};
// render 回带 SAFE 标记的 String 对象：tag 预构造串（`const tag = nm\`seal_link[…]\``）再进 drift/nm 模板时不二次转义。
const render = (strings, values) => {
  let text = '';
  for (let i = 0; i < strings.length; i++) {
    text += strings[i];
    if (i < values.length) {
      const v = values[i];
      text += v !== null && typeof v === 'object' && v[SAFE] === true ? v.toString() : sid(v).toString();
    }
  }
  const o = new String(text);
  o[SAFE] = true;
  return o;
};
// lit()：代码内常量子句（`${cond ? lit(' · approval 有 sign-accept') : ''}`）免转义——它是源码字面不是库内值，
//   走 sid() 会被加引号成 `" · approval…"`。只许用于**源码字符串字面**；库内值一律不包 lit。
const lit = (t) => { const o = new String(t); o[SAFE] = true; return o; };
/** 人读输出的表名单行转义：普通表名字符原样保留，控制字符 / ESC / CR / LF / 双向与零宽控制符转 \uXXXX 字面，防伪造独立「自检通过」行 */
const oneLineName = (s) => String(s).replace(/[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/gu,
  (c) => '\\u' + c.codePointAt(0).toString(16).padStart(4, '0'));
/** 出口工厂（两出口的结构封）：driftRows / notMeasured 两数组住在本闭包里，对外只露三个 tag 函数与 drain()。
 *  调用方（sealChainScan）拿不到数组本体——绕开 tag 就没有可写的出口。tag 函数在运行时把 strings[] / values[] 分开交给 render，
 *  每个 value 强制过 sid()，值以什么源码形态出现无关（别名 / 解构 / 嵌套模板最终都是 values[] 的一个元素）。
 *  **tag 入口校验 strings.raw**（R1 轮十八 C-4）：tag 函数被当普通函数调用时引擎不会拦——`const {drift: leak} = outlets; leak('LEAK')('裸串')`
 *  的 strings 是裸串、values 是空数组，`render(strings, values)` 原样拼回「裸串」，不经 sid()。三个 tag 入口都先 `assertTag(strings)`：
 *  非模板字面量调用（strings.raw 缺失）即抛 TypeError，不经 render 的路径在运行时封死。
 *  轮二十补 raw **等长**校验（R1 轮十九 I-4）：只查 `'raw' in strings` 可被 `Object.assign(['LEAK\n自检通过…'], {raw: []})` 伪对象绕——
 *  render 拿 `strings[0]` 不经 sid。合法模板对象由 V8 保证 `strings.raw` 与 `strings` 等长，不等长即非模板字面量调用。
 *  drain 回冻结视图：行对象与数组均 Object.freeze——drain 后任何写入在严格模式抛 TypeError，不依赖源码正则
 *  （R1 轮十七证：`d[d.length] = {kind, text}` / `driftRows[driftRows.length] = …` / `row.text += …` 绕过 `.push(` 计数且 guard 全绿；
 *  索引赋值 / 属性改写由引擎兜，`.push(` 恰 2 只是「不新增出口」的必要非充分条件）。 */
const makeOutlets = () => {
  const driftRows = [];
  const notMeasured = [];
  const assertTag = (strings) => {
    // 合法模板字面量调用：strings 是数组、strings.raw 是与 strings 等长的数组（V8 模板对象保证）。
    //   只查 `'raw' in strings` 可被 Object.assign(['裸串'], {raw: []}) 伪对象绕（R1 轮十九 I-4）——加 raw 等长校验。
    if (!strings || !Array.isArray(strings) || !Array.isArray(strings.raw) || strings.raw.length !== strings.length) {
      throw new TypeError('tag 函数须以模板字面量调用（strings.raw 须为等长数组）——普通函数调用会让值绕过 render/sid()');
    }
  };
  const drift = (kind) => (strings, ...values) => { assertTag(strings); return driftRows.push({ kind, text: render(strings, values).toString() }); };
  // nm 回文本（tag 预构造用）· pushNm 入 notMeasured 数组（语句用）：两者都走 render，values 一律 sid()
  const nm = (strings, ...values) => { assertTag(strings); return render(strings, values); };
  const pushNm = (strings, ...values) => { assertTag(strings); notMeasured.push(render(strings, values).toString()); };
  /** 一次性取走两数组（取走后闭包内置空，再调回空——防二次读）。回冻结视图：数组与每个行对象均 Object.freeze，
   *  drain 后的索引赋值 / push / row.text 改写在严格模式（ESM）一律抛 TypeError——出口写死由引擎兜，不靠源码正则。 */
  const drain = () => {
    const d = driftRows.splice(0);
    const n = notMeasured.splice(0);
    for (const row of d) Object.freeze(row);
    return { driftRows: Object.freeze(d), notMeasured: Object.freeze(n) };
  };
  return { drift, pushNm, nm, drain };
};

/**
 * seal 链本地一致性（SOF-R3-02）：对每条 `seal_link` 行，用本地 handoff / approval / task_link 复算它的「主张」。
 * seal_link 的本地可复算主张（不假设它「只能由 sign 写入」——M1.5 的 `check --record` 也会落链，历史库合法）：
 *   ① 会话能经 task_link 落到一个 task（链证有主）；
 *   ② 该 task 在本地账本至少有一跳交接（没有交接就没有可链的东西，链证凭空出现）；
 *   ③ seq 区间形状：seq_from <= seq_to 且两者皆为有限整数（CHECK 只守大小序、不守整数性——INTEGER 亲和列可存 real / text，等值 TEXT 恒过 CHECK；这里按本地读数再核，不依赖约束存在）；
 *      两列经 `CAST(… AS TEXT)` 读回按**字面**判（纯数字串且 ≤ MAX_SAFE_INTEGER 且 ≥ 1）——不 CAST 时 node:sqlite 读 >MAX_SAFE_INTEGER 的 INTEGER
 *      列即抛 RangeError（doctor 整体退 1 无 JSON，全库 drift 一并丢）；CAST 后不崩，坏形状按 seq-shape 报；
 *   ④ 时序：若该 task 有已决（accept）签字，seal_link.linked_at 不得早于 decided_at（签字在后、落链在先是倒置）。
 *      签字**未决**不算漂移：未决单上可以有链证（`check --record` 落的非签字链），本地无从也无需否认它；
 *   ⑤b 链证域 = 会话域（seal_link.domain_id 须等于 session_link.domain_id）；
 *   ⑦ 反向：有会话的已决（accept）签字必有链证（见下）。
 * `verified_chain` 是 seal 自己对哈希链的判定，本地无从复算其值——本地能复算的是「这条链证该不该存在、区间与时序是否自洽」。
 * seal 自报态 × degraded（落链时有无 HMAC 签名背书）分三类（schema CHECK 闭集为 ok/tampered/unverifiable/insufficient，本函数不依赖 CHECK 存在）：
 *   · tampered（及闭集外任何值）→ 计漂移：链证已被篡改，doctor 不置一词就是漏报；
 *   · insufficient 看 degraded（**锚的适用范围，见下**）：
 *     insufficient 是 seal 对「账本记录 < 2 条」的合法态（chain-kernel 语义：一条记录无从比对），
 *     与有钥无钥无关——有钥首签时 record 回执带签名（degraded=0），链读数照样是 insufficient；
 *     零历史账本首次 sign 必落此值。
 *     - degraded=1 → **not-measured**：无钥首签，没有可比对的链也没有签名，未测量不计漂移。
 *     - degraded=0 → **not-measured**：有钥首签态——签名可复算只是账本不足 2 条无从比对（钥强度未判：degraded=0 只说明 record 回执带了签名，不说明钥够强）；
 *       判漂移会让全新有钥部署首签后 up 拒起，直到第二次签字。有无 sign-accept 锚同判（锚下文案注明「有钥首签态」）。
 *   · unverifiable 看 degraded（**锚的适用范围，见下**）：
 *     - degraded=1 → **not-measured**：无钥降级链，签字本身合法，只是链没有 HMAC 可核。判漂移会让所有未配 `SEAL_HMAC_KEY`
 *       的部署 up 拒起。本地能复算的主张（①–④）对它照常核，不因自报态放行。
 *     - degraded=0 → **drift**：record 回执带了签名，trail 却自报不可核——签名被剥离或后读异常，不是合法未测量。
 *     - degraded 列缺席（老库未跑 0006）→ 按 DEFAULT 1 计：宁报 not-measured，不替人断言「有签名」。
 *   · ok 是唯一放行态。
 * **本地锚（degraded 列不可信）**：`verified_chain` 与 `degraded` 两列均为落链方**自报**，有 DB 写权者一条
 *   `UPDATE seal_link SET degraded=1` 就能把本应 drift 的 `unverifiable` 行洗成 not-measured（rc=2 → rc=0）。
 *   所以 doctor 不只信列：经 `seal_link → task_link → approval` 查该会话的 task 是否有 `kind='sign' AND outcome='accept'`
 *   的已决签字——这是内核签字路径**必然**留下的本地事实，不随 seal_link 两列改写而变：
 *   · 有 sign-accept：`insufficient` 看 degraded 列——`degraded=0` 是有钥首签态（账本 <2 条 · 签名可复算）→ not-measured；
 *     `degraded=1` → drift（有签字却自报无钥首签，不合理）；`ok` → ok。
 *     `unverifiable` 仍按 degraded 列分流（1 → not-measured · 0 → drift），**不**因锚改判——见下「无钥降级链的放行须在锚下成立」。
 *   · 无 sign-accept：按列值判（上面三分支原样）。
 * **无钥降级链的放行须在锚下成立**：真实 `sign` 路径必留 sign-accept 锚，故无钥降级链（`unverifiable · degraded=1`）的放行
 *   须在锚下成立，否则所有未配 `SEAL_HMAC_KEY` 的部署首签后 `up` 拒起且第二签不复原（锚在，每一签都落 `unverifiable/1`）。
 *   锚下 `unverifiable · degraded=0` 才是『有签名却不可核』的攻击面（签名被剥离）→ drift。
 *   本地无法区分『有钥却洗成无钥』与『真无钥』——该边界不是 doctor 能证的：有钥部署被
 *   `UPDATE seal_link SET verified_chain='unverifiable', degraded=1` 洗白后，与真无钥部署逐列相同。
 *   **跨仓核（`seal trail --verify`，须持原钥）只读 seal 账本、不读主仓 DB**：账本里的签名在、`hmacSig` 可复算，
 *   核的是「账本本身有没有被改」；本行被洗成什么态它看不见——对主仓 DB 的列改写**零检出力**（不是「归它核」，是「谁都核不到」）。
 *   能把它与真无钥区分开的只有对账：seal 账本里该签字（subject `sign:<approval_id>`）的记录有非空 `hmacSig` 字段 vs 本行 `degraded=1` 即矛盾
 *   （无钥行的 `hmacSig` 是字段缺席，不是 null——字面 `!== null` 对无钥行为 true，不可用作判据）。
 *   **对账按 subject 全量，不按 `seq_from`/`seq_to` 区间**：区间两列与 `degraded` 同为落链方自报、同库可写，缩到只含攻击者无钥追加记录的区间即绕「区间任一有签名」口径；
 *   须取账本中该 subject 的**全部**记录，任一有非空 `hmacSig` 而 `seal_link.degraded=1` 即矛盾。
 *   **这是契约选择，不是做不到**：账本无钥可读（`seal trail --json` rc=0；每行带 seq / subject；`hmacSig` **有钥行才有、无钥行字段缺席**；`taskId` 是 record 的**可选字段，任意 surface 都可带**——本仓 `ports.mjs` 只在 sign 类事件写入，账本里非 sign 行带 `taskId` 不构成异常，不可拿它当对账判据），主仓 `ports.mjs` 已有 `readTrail`；
 *   doctor 子进程虽继承 `SOFAGENT_SEAL_BIN` / `SOFAGENT_SEAL_CWD`（`runNode` 不裁 env），但按「无会话一次不调 seal」契约不调，故本仓选择不自动对账，留给运维。
 *   锚下文案注明「approval 有 sign-accept：未配 SEAL_HMAC_KEY 部署的合法签字形态」。
 *   · **第二锚「有签名却无 accept」**：无 sign-accept 但链证自报「有钥已核」（`verified_chain='ok'` 或 `degraded=0`）
 *     → drift「签字被删或改写」。合法形态下有钥链只能经 sign-accept 落链（内核只经 sign 调 seal；`check --record`
 *     落的非签字链是无钥降级链，seal 无钥时 verified_chain 落 unverifiable、degraded 落 1，不会是 ok / degraded=0）。
 *   **锚查询按域**：`approval.target_id`（task_id）不随域唯一约束兜底，锚查询与 ④ 时序查询都补 `domain_id` 条件——
 *     否则手插一条别域 `approval(target_id=本域 task, outcome=accept)` 就能冒充本域锚：把本域无 accept 的 `ok/0` 放行（洗白），
 *     或把本域合法的 `unverifiable/1` 抬成 drift（误伤）。域的权威源是 **`seal_link.domain_id`**（⑤b 已核它 = 会话域），
 *     不是 `task_link.domain_id`——后者无人核验，`task_link` 挂错域（domain_id=d2）时按它取域，d2 的 accept 就能为 d1 会话作锚。
 *     ① 另核 `task_link.domain_id = session_link.domain_id`（挂错域即漂移，全表独立扫描，见下「挂错域独立扫描」）；task_link 只借它的 task_id。
 *     写法与内核 `sessionOfTask`（task_id + domain_id 双条件）一致。
 *   **锚的信任边界（如实陈述）**：`approval` 与 `seal_link` **同库同写权**——`UPDATE approval SET outcome='reject', reason_code='x'`
 *   或 `DELETE FROM approval WHERE kind='sign'` 即可拆锚，再 `UPDATE seal_link SET degraded=1` 洗成 not-measured rc=0。
 *   本锚把洗白从 1 条 UPDATE 抬到 2 条，**不是不可洗白**。**拆锚 / 洗列全是主仓 DB 写，seal 账本一字不动**——
 *   `seal trail --verify`（须持原钥）只读账本，对本族**零检出力**：账本仍完整、签名仍可复算，它核不出主仓 DB 被改过什么。
 *   2 写边界之内的洗白本地不可证、跨仓核亦不覆盖；检出须对账 seal 账本 vs `seal_link`——**按 subject 全量**，不按 `seq_from`/`seq_to` 区间（区间亦自报，可缩区间绕）：该签字 subject 在账本的任一记录有非空 `hmacSig` 字段而本行自报 `degraded=1` 即矛盾。
 *   对账规则明确、账本无钥可读，但 doctor 不调 seal（契约选择，见上），留给运维。
 *   同成本的 2 写拆锚形态还有（任一列被改都让 ⑦ 的 JOIN 零行，与「无会话 accept」逐列同形、本地不可分辨）：
 *     `DELETE FROM seal_link` + ① `UPDATE task_link SET task_id='ghost'` · ② `DELETE FROM task_link` · ③ `UPDATE approval SET kind='redo'`
 *     · ④ `UPDATE approval SET target_id='ghost'` · ⑤ `UPDATE approval SET outcome=NULL`（撤签）。`task_link` / `approval` 两表
 *     每一列都是开关，doctor 不逐列加判据（加一个判据多一个可绕面）——以上形态 doctor 与跨仓核**都检不出**，不假装任一方能证；
 *     检出路径同上：seal 账本有该会话的签名记录而主仓 `seal_link` 零行 / `task_link` 无主，须对账，属人工 / 运维。
 *   锚查询只认 `kind='sign'`：本版内核只写 sign（`lib.mjs` INSERT 硬编码 'sign'，schema 注释称 redo 不落表）；
 *   若启用 redo 写入路径须同步放开此处为 `kind IN ('sign','redo')`，否则 redo-accept 会话会被第二锚误判。
 * 日期不可解析同样计漂移，不静默跳过：跳过等于「伪造一个非法日期串就能绕过时序检查」。
 * ⑤⑥ 先于 ③ 的 continue：seq 形状坏时 tampered / 坏日期的事实不得被吞（R1-07）。
 * ⑤b 链证挂错域：seal_link.domain_id ≠ session_link.domain_id → 漂移（seal_link 按 dsh_session_id 主键合区间，跨域即串账）。
 * ① 挂错域独立扫描：遍历 `task_link` 全表（seal_link 有行无行都核），task_link.domain_id ≠ session_link.domain_id → 漂移「task_link 挂错域」。
 *    只挂在 seal_link 行循环内时，seal_link 零行的会话永不核——而 ⑦ 恰恰只在 seal_link 零行时才有意义，挂错域的会话会从 ⑦ 的 JOIN 里消失。
 *    缺 `session_link` 表时跳过（缺表由 missing 另报）。
 * ⑦ 已决签字无链证：approval.outcome='accept' 的 task 有会话（task_link + session_link 有行）但 seal_link 零行 → 漂移。
 *    只核有会话的 accept——无会话一次不调 seal（契约），无会话的 accept 不算。
 *    JOIN 的域以 `session_link.domain_id` 为准（与锚查询 / ⑤b 同源）：`task_link.domain_id` 与 `approval.domain_id` 都不参与会话域的判定——
 *    前者无人核验（挂错域另由 ① 独立扫描报），后者被改写时 accept 仍须被找到，不得因改域而从 ⑦ 消失。
 * seq 区间是否越出 seal 账本长度（现象 C）本地无从知——**`seal trail --verify` 亦不覆盖**：它只读账本、不读 `seal_link`，
 * 核的是账本自身哈希链，不比对 `seq_to` vs 账本条数。检出须对账 `seal_link.seq_to` ≤ 账本末条 seq（账本 NDJSON 末行 seq 可读；`seq_to` 亦自报，
 * 缩区间可让此判通过——须与「按 subject 全量对账」合用），
 * 对账规则明确（账本末行 seq 可无钥读），但 doctor 不调 seal（契约选择，见上），留给运维；本函数不计，ok 行不因此落 not-measured（落链时 seal 已回 ok，本地无新事实可核）。
 * 任一不符 → doctor 判漂移（rc=2 `seal-chain-drift`），列出每条不一致的 dsh_session_id 与原因；不自动改写。
 * @returns {{drift:string[], driftByKind:Record<string,number>, driftFirstByKind:Record<string,string>, notMeasured:string[], anchorChecked:boolean}} drift = 漂移描述（空 = 一致；按类别条数升序稳定排，稀有类先入）；driftByKind = 全量按类计数（不随 cap 截断丢）；driftFirstByKind = 每类首条（点名面用它不用 drift[0]——drift[0] 可被同类灌水挤成垃圾，见函数头已知边界）；notMeasured = insufficient（无锚或锚 + degraded=0 有钥首签态）/ unverifiable+degraded=1（无钥降级链，有无 sign-accept 锚同判）/ 缺锚表时的 ok 行（合法未测量）；anchorChecked = 锚表齐备、第二锚已核（false 时摘要前缀作「未全核」，不以文案子串判）
 */
export function sealChainScan(db, tables) {
  // drift 按「类别稀有度」排序后再截 cap：第二锚类（插 seal_link 行即得）攻击者最易批量造，若按插入序截 500 条，
  //   1 条真因（时序倒置 / 已决签字无链证等）会被挤出数组、up 的 stderr 点名的是垃圾（R1/S2 轮十二实证）。
  //   每条带类别键，返回前按「该类别条数升序」稳定排（同类内保插入序）——只保**跨类**可见：稀有类先入数组。
  //   **已知边界（S2/R1 轮十三各自独立实证，不再假装能修）**：攻击者把真因**同类**灌成多数类（accept-no-seal 3 行/条、time-invert 5 行/条，纯 INSERT
  //   不需 UPDATE，比第二锚还便宜），真因仍被同类垃圾淹没——drift[0] 是垃圾、真因不在数组。「保证每类至少 1 条进 cap」对 14 类 × 1000 条也
  //   不成立（cap=500 只容 1 + 499）。同类内加二次键不能解决（垃圾可先插、⑦ 的 ORDER BY target_id 让攻击者选前缀即埋真因）。
  //   点名面因此不靠 drift[0]，靠 firstByKind：每类**各取首条**（≤ 类别数条，有界、不随 junk 膨胀）——它只保证「每类有一条可见」，
  //   同类内哪条被看到仍由查询序决定，攻击者可让真因不在其中——**每类的序**：seal_link 循环类（second-anchor / misdomain-seal / bad-date /
  //   seq-shape / no-task-link / no-handoff / time-invert / chain-unknown / insufficient-anchored）按 rowid 即插入序（主查询无 ORDER BY）；
  //   misdomain-task 按 `tl.dsh_session_id` 字母序；accept-no-seal 按 `a.target_id` 字母序。运维看 by_kind 判「有没有不常见的类」，看 firstByKind 看该类样例，
  //   定位真因须按头注对账，不是看首条。
  // **两出口的结构封（R1/S2 轮十六致命）**：轮十五 tag 函数让 `drift('k')\`…\`` 的 values[] 强制过 sid()，但 `driftRows` / `notMeasured` 两数组
  //   在本函数作用域裸露——`driftRows.push({kind, text: \`LEAK ${tl.task_id}\n自检通过…\`})` 不经任何 tag，签名锁定只数 `\bdrift\(` 对它零检出
  //   （红队实证：补丁后 guard 112/112 全绿、doctor 人读漏独立伪行）。改为：两数组住进 `makeOutlets()` 闭包，`sealChainScan` 只拿到
  //   `drift` / `pushNm` / `nm` 三个 tag 函数与 `drain()`（末尾一次性取走两数组）。数组名不再出现在本函数体内——绕开 tag 就没有可写的出口。
  //   **轮十八补刀**：`drain()` 回冻结视图（数组 + 行对象均 Object.freeze）——R1 轮十七证 `d[d.length] = …` / `row.text = …` 不走 `.push(`
  //   绕过源码计数；现在 drain 后任何写入在严格模式抛 TypeError，写死由引擎兜。故 drain 后段只读：排序对副本 `[...driftRows]`，插入序经 Map 带入比较器。
  const outlets = makeOutlets();
  const { drift, pushNm, nm } = outlets;
  // 转义规则 / tag 函数出口唯一化 / sid cap：见模块级 `SAFE` / `sid` / `render` / `makeOutlets` 定义处注释

  // 早退路径返回空数组而非 drift 函数本身（此前 `drift` 键是 push 闭包，sealChainDrift().drift 会拿到函数——缺 seal_link 表走 missing 分支没显形）
  if (!tables.includes('seal_link')) return { drift: [], driftByKind: {}, driftFirstByKind: {}, notMeasured: [], anchorChecked: false };
  const hasDegraded = db.prepare('PRAGMA table_info(seal_link)').all().some((c) => c.name === 'degraded');
  // seq_from / seq_to 经 CAST(… AS TEXT) 读回（R1 轮十五 F2）：node:sqlite 读 >MAX_SAFE_INTEGER 的 INTEGER 列即抛 RangeError
  //   `Value is too large to be represented as a JavaScript number`——doctor 整体退 1 无 JSON，全库 drift 文案一并丢失。
  //   TEXT 读回后由下方 ③ 守卫按字面判：非纯数字串 / 超 MAX_SAFE_INTEGER / <1 均报 seq-shape drift，不崩栈。
  //   其余列不 CAST：dsh_session_id / domain_id / verified_chain / linked_at 本就 TEXT；degraded 是 0/1 小整数。
  const rows = db
    .prepare(
      `SELECT dsh_session_id, domain_id, CAST(seq_from AS TEXT) AS seq_from, CAST(seq_to AS TEXT) AS seq_to, verified_chain, linked_at, ${hasDegraded ? 'degraded' : '1'} AS degraded
       FROM seal_link`
    )
    .all();
  // 本地锚所需的表（老库 / 半建库可缺）：缺任一即只按列值判，缺表由 doctor 的 missing 路径另报。
  //   含 session_link：锚查询经 task_link 找 task、① 挂错域扫描与 ⑦ 反向核都经 session_link JOIN——缺它时 ⑦ 静默跳过，
  //   「锚表齐备才说 ok」的前缀若不含它，缺 session_link + seal_link 零行 + 有 accept 会印 ok。
  const canAnchor = ['task_link', 'approval', 'session_link'].every((t) => tables.includes(t));
  // 锚查询的域以 seal_link 行自身的 domain_id 为准（⑤b 已核它 = session_link.domain_id）；task_link.domain_id 无人核验，
  //   按它取域时 task_link 挂错域（domain_id=d2）就能让 d2 的 accept 为 d1 会话作锚。只借它的 task_id。
  const anchorStmt = canAnchor
    ? db.prepare(
        `SELECT 1 AS hit FROM approval a
         WHERE a.target_id = (SELECT task_id FROM task_link WHERE dsh_session_id = ?)
           AND a.domain_id = ?
           AND a.kind = 'sign' AND a.outcome = 'accept' LIMIT 1`
      )
    : null;
  for (const r of rows) {
    const tag = nm`seal_link[${r.dsh_session_id}@${r.domain_id}]`;
    const degraded = Number(r.degraded) === 1;
    // 本地锚：该会话的 task 有**本域** sign-accept 已决签字（内核只经 sign 调 seal）。insufficient 在锚下看 degraded 列；
    //   unverifiable 的放行须在锚下成立（真实 sign 必留锚，否则未配 SEAL_HMAC_KEY 的部署首签后 up 永远拒起），锚下只把 degraded=0 判漂移
    const anchored = anchorStmt !== null && anchorStmt.get(r.dsh_session_id, r.domain_id) !== undefined;
    // ⑤ seal 自报态 × degraded（字面量 IN，不依赖 CHECK）：ok 放行（缺锚表改落 not-measured）· insufficient / unverifiable+degraded 单列 not-measured · 其余一律漂移
    //   有 sign-accept 锚时 insufficient 按 degraded 列分流：0 = 有钥首签态 → not-measured，1 = drift「有签字却自报无钥首签」
    // 第二锚「有签名却无 accept」：链证自报有钥已核却没有任何 sign-accept 签字——合法有钥链只经 sign-accept 落，
    //   此形态只能是签字被删（DELETE approval）或改写（UPDATE outcome='reject'）后再洗列；放在 ok 放行之前，ok 不再无条件放行。
    //   覆盖 ok（任意 degraded）与 insufficient+degraded=0（有钥首签态却无任何 accept，同样不合理）；unverifiable+degraded=0 由下方「有签名却不可核」支同样判漂移
    if (!anchored && canAnchor && (r.verified_chain === 'ok' || (r.verified_chain === 'insufficient' && !degraded))) {
      drift('second-anchor')`${tag} seal_link 自报有钥链（verified_chain=${r.verified_chain} / degraded=${r.degraded}）但 task 无 sign-accept：签字被删或改写`;
    } else if (r.verified_chain === 'ok') {
      // 放行；缺锚表时无从判第二锚，改落 not-measured（见下），不让 ok 在「无从核」时冒充「一致」
      if (!canAnchor) {
        pushNm`${tag} verified_chain=ok · 无锚可核（锚表不齐：task_link / approval / session_link 缺任一，第二锚无从判；缺表由 missing 另报）`;
      }
    } else if (r.verified_chain === 'insufficient' && anchored && !degraded) {
      // 有钥首签态：record 回执带签名（degraded=0）但账本 <2 条，seal 无从比对——签名可复算，未测量不计漂移
      pushNm`${tag} verified_chain=insufficient · degraded=0（有钥首签态：账本 <2 条无从比对，签名可复算；未测量不计漂移）`;
    } else if (r.verified_chain === 'insufficient' && anchored) {
      drift('insufficient-anchored')`${tag} verified_chain=insufficient · degraded=${r.degraded}（有签字却自报无钥首签 · approval 有 sign-accept，按有钥判：有钥首签不会落 degraded=1）`;
    } else if (r.verified_chain === 'insufficient') {
      // 无 sign-accept 锚：按列值如实分述——有钥首签态（degraded=0，锚表缺席时无从判第二锚）与无钥首签态同属未测量
      pushNm`${tag} verified_chain=insufficient${degraded ? '' : lit(' · degraded=0')}（账本记录 <2 条无从比对${degraded ? '' : lit('，签名可复算')} · 无 sign-accept 锚，未测量不计漂移）`;
    } else if (r.verified_chain === 'unverifiable' && degraded) {
      // 无钥降级链：签字合法，只是链没有 HMAC 可核。真实 sign 必留 sign-accept 锚，故有无锚同判 not-measured——
      //   否则未配 SEAL_HMAC_KEY 的部署首签后 up 拒起且第二签不复原。本地无法区分「有钥却洗成无钥」与「真无钥」，
      //   跨仓核（seal trail --verify）只读账本不读主仓 DB，对该洗白同样零检出力（见函数头「锚的信任边界」）；检出须对账账本 vs seal_link。
      pushNm`${tag} verified_chain=unverifiable · degraded=1（无钥降级链${anchored ? lit(' · approval 有 sign-accept：未配 SEAL_HMAC_KEY 部署的合法签字形态') : ''}${hasDegraded ? '' : lit(' · degraded 列缺席按默认 1 计')} · 未测量不计漂移）`;
    } else if (r.verified_chain === 'unverifiable') {
      // degraded=0：record 回执有签名而链自报不可核——有无锚都是攻击面（签名被剥离），不是合法未测量
      drift('unverifiable-stripped')`${tag} verified_chain=unverifiable 但 degraded=${r.degraded}（record 回执有签名而链自报不可核：签名被剥离或后读异常，不是合法未测量${anchored ? lit(' · approval 有 sign-accept') : ''}）`;
    } else {
      drift('chain-unknown')`${tag} seal 自报 verified_chain=${r.verified_chain}（链证未获 seal 背书）`;
    }
    // ⑤b 链证挂错域：seal_link 与 session_link 同会话不同域即串账（无 session_link 行的孤儿由 ① 会话无主分支另报；缺表跳过由 missing 另报）
    const sl = tables.includes('session_link') ? db.prepare('SELECT domain_id FROM session_link WHERE dsh_session_id = ?').get(r.dsh_session_id) : undefined;
    if (sl && sl.domain_id !== r.domain_id) {
      drift('misdomain-seal')`${tag} 链证挂错域：session_link.domain_id=${sl.domain_id} ≠ seal_link.domain_id=${r.domain_id}`;
    }
    // ⑥ linked_at 自身须可解析：不挂在「有无签字」之下——坏日期本身就是坏账，时序检查也因此无从做起
    const tLink = Date.parse(r.linked_at);
    if (!Number.isFinite(tLink)) {
      drift('bad-date')`${tag} 日期不可解析：linked_at=${r.linked_at}（时序无从核，不静默跳过）`;
    }
    // ③ seq 区间形状（本地读数复算，不依赖 CHECK）——放在 ⑤⑥ 之后，形状坏不吞自报态/坏日期（R1-07）
    // seq 两列读回恒为 TEXT（上方 CAST）：按字面判——纯数字串且 ≤ MAX_SAFE_INTEGER 且 from ≥ 1 且 to ≥ from 才算形状自洽
    const seqOk = (t) => typeof t === 'string' && /^\d{1,16}$/u.test(t) && Number.isSafeInteger(Number(t));
    const sf = seqOk(r.seq_from) ? Number(r.seq_from) : NaN;
    const st = seqOk(r.seq_to) ? Number(r.seq_to) : NaN;
    if (!Number.isSafeInteger(sf) || !Number.isSafeInteger(st) || sf < 1 || st < sf) {
      // seq_from / seq_to 是 INTEGER 亲和列但非 STRICT——可存 TEXT / REAL（CHECK 只守 seq_to >= seq_from，等值 TEXT 恒过）；
      //   R1 轮十四攻 2d / S2 I-1：存 `c\n\n自检通过：…判决：OK` → doctor stdout 与 up stderr 两路伪行独占。库内值一律过 sid()
      drift('seq-shape')`${tag} seq 区间不自洽：seq_from=${r.seq_from} seq_to=${r.seq_to}`;
      continue;
    }
    // ① 会话 → task（缺表守卫：DROP TABLE task_link 后 doctor 须报缺表而非崩栈，缺表由 missing 另报）
    if (!tables.includes('task_link')) {
      drift('no-task-table')`${tag} 缺表 task_link，①无从核（缺表优先于锚，非链漂移；缺表由 missing 另报）`;
      continue;
    }
    // 域随 seal_link 行取（⑤b 已核它 = 会话域）：task_link.domain_id 无人核验，同 task_id 可能有多域绑定行，按它取域会被挂错域的行带偏。
    //   task_link 挂错域由下方「挂错域独立扫描」全表报出，此处不重复记
    const tl = db.prepare('SELECT task_id, domain_id FROM task_link WHERE dsh_session_id = ?').get(r.dsh_session_id);
    if (!tl) {
      drift('no-task-link')`${tag} 会话无 task_link：链证无主（找不到对应的 task）`;
      continue;
    }
    // ② 本地账本至少一跳（缺表守卫同 ①）
    if (!tables.includes('handoff_record')) {
      drift('no-handoff-table')`${tag} 缺表 handoff_record，②无从核（缺表优先于锚，非链漂移；缺表由 missing 另报）`;
      continue;
    }
    const hops = db.prepare('SELECT COUNT(*) AS n FROM handoff_record WHERE task_id = ?').get(tl.task_id).n;
    if (hops === 0) {
      drift('no-handoff')`${tag} task ${tl.task_id} 本地零交接：链证凭空出现`;
      continue;
    }
    // ④ 时序：有**本域**已决签字才比（未决不算漂移；approval 缺表时无从比，缺表由 missing 另报）
    //   域取 seal_link 行自身的 r.domain_id（与锚查询同口径）：别域手插的同 target_id accept 不参与本域时序判定
    if (!tables.includes('approval')) continue;
    const ap = db
      .prepare("SELECT decided_at FROM approval WHERE target_id = ? AND domain_id = ? AND kind = 'sign' AND outcome = 'accept' ORDER BY decided_at DESC LIMIT 1")
      .get(tl.task_id, r.domain_id);
    if (ap) {
      const tDecided = Date.parse(ap.decided_at);
      if (!Number.isFinite(tDecided)) {
        drift('bad-date')`${tag} 日期不可解析：签字 decided_at=${ap.decided_at}（时序无从核，不静默跳过）`;
      } else if (Number.isFinite(tLink) && tLink < tDecided) {
        drift('time-invert')`${tag} 时序倒置：linked_at ${r.linked_at} 早于签字 decided_at ${ap.decided_at}`;
      }
    }
  }
  // ① 挂错域独立扫描：遍历 task_link 全表，与 session_link 同会话不同域即漂移。
  //   不挂在 seal_link 行循环内——那样 seal_link 零行的会话永不核，而 ⑦ 恰恰只在 seal_link 零行时才有意义。
  //   有 seal_link 行的会话沿用 `seal_link[sid@dom]` 前缀（与循环内其余 ①–⑤ 文案同标签）；零行的用 `task_link[sid]`。
  //   缺 session_link 表时跳过（缺表由 missing 另报）；session_link 无行的孤儿由 FK 另报。
  if (tables.includes('task_link') && tables.includes('session_link')) {
    const misdomain = db
      .prepare(
        `SELECT tl.dsh_session_id, tl.domain_id AS tl_domain, sl.domain_id AS sl_domain,
                (SELECT s.domain_id FROM seal_link s WHERE s.dsh_session_id = tl.dsh_session_id) AS seal_domain
         FROM task_link tl JOIN session_link sl ON sl.dsh_session_id = tl.dsh_session_id
         WHERE tl.domain_id <> sl.domain_id
         ORDER BY tl.dsh_session_id`
      )
      .all();
    for (const m of misdomain) {
      const tag = m.seal_domain !== null && m.seal_domain !== undefined
        ? nm`seal_link[${m.dsh_session_id}@${m.seal_domain}]`
        : nm`task_link[${m.dsh_session_id}]`;
      drift('misdomain-task')`${tag} task_link 挂错域：task_link.domain_id=${m.tl_domain} ≠ session_link.domain_id=${m.sl_domain}`;
    }
  }
  // ⑦ 已决签字无链证：accept 的 task 有会话（task_link + session_link 有行）却没有任何 seal_link 行。
  //    只核有会话的——无会话一次不调 seal 是契约，无会话的 accept 零链证合法，不算。
  //    redo 类不计：本版无 redo 写入路径（`approval.kind` 闭集含 redo 但内核只写 sign）；若启用 redo 须同步放开此处。
  //    缺 approval / task_link / session_link 任一表（老库 / 半建库）无从 JOIN：跳过，缺表由 doctor 的 missing 路径另报。
  //    域以 session_link.domain_id 为准（与锚查询 / ⑤b 同源）：`task_link.domain_id` 无人核验（挂错域由上方独立扫描报），
  //    `approval.domain_id` 可被改写——两者都不许让 accept 从本核里消失：
  //      攻击 `DELETE FROM seal_link` + `UPDATE task_link SET domain_id='d2'`（或改 approval.domain_id）此前让 JOIN 零行 → rc=0 零漂移。
  //    approval 行只借 target_id（task_id）；task_id 在 task_link 内 UNIQUE，不会串 task。
  if (['approval', 'task_link', 'session_link'].every((t) => tables.includes(t))) {
    const decidedNoSeal = db
      .prepare(
        `SELECT a.target_id AS task_id, sl.domain_id
         FROM approval a
         JOIN task_link tl ON tl.task_id = a.target_id
         JOIN session_link sl ON sl.dsh_session_id = tl.dsh_session_id
         WHERE a.kind = 'sign' AND a.outcome = 'accept'
           AND NOT EXISTS (SELECT 1 FROM seal_link x WHERE x.dsh_session_id = tl.dsh_session_id)
         ORDER BY a.target_id`
      )
      .all();
    for (const d of decidedNoSeal) {
      drift('accept-no-seal')`approval[${d.task_id}@${d.domain_id}] 已决签字（accept）无链证：task 有会话但 seal_link 零行`;
    }
  }
  // 稀有类优先：count 升序为第一键，插入序为第二键（Array.prototype.sort 在 Node ≥11 稳定，显式带 seq 双保险）
  //   drain() 一次性从 makeOutlets 闭包取走两数组并**冻结**（取走后闭包内置空，再调回空——防二次读）：
  //   数组与行对象均不可写，排序须对副本 [...driftRows]（冻结数组上 .sort 原地写会抛），插入序经 Map(row → idx) 带入比较器（不往 row 上写 .seq）。
  const { driftRows, notMeasured } = outlets.drain();
  const count = new Map();
  for (const row of driftRows) count.set(row.kind, (count.get(row.kind) ?? 0) + 1);
  const seq = new Map(driftRows.map((row, i) => [row, i]));
  // 排序副本也冻结（R1 轮十八 I-1：drain 冻结了闭包内两数组，但返回给调用方的 drift / driftByKind / driftFirstByKind 三视图仍是可写副本——
  //   调用方 `r.drift.push('LEAK')` / `r.driftByKind.fake = 99` 不抛）。三视图一并 Object.freeze：返回面与 drain 面同级只读。
  const sorted = Object.freeze([...driftRows].sort((a, b) => (count.get(a.kind) - count.get(b.kind)) || (seq.get(a) - seq.get(b))));
  const byKind = Object.freeze(Object.fromEntries([...count.entries()].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))));
  // 每类首条（排序后每个 kind 第一次出现的那条）：点名面用它不用 drift[0]——条数 ≤ 类别数，不受同类灌水影响；
  //   但同类内「哪条」仍按插入序，真因可在同类里被埋（见函数头已知边界），本字段只保「每类可见」不保「真因可见」
  const firstByKind = {};
  for (const row of sorted) if (!(row.kind in firstByKind)) firstByKind[row.kind] = row.text;
  return { drift: Object.freeze(sorted.map((r) => r.text)), driftByKind: byKind, driftFirstByKind: Object.freeze(firstByKind), notMeasured, anchorChecked: canAnchor };
}

/** 兼容旧导出：只回漂移列表（不含 insufficient / unverifiable not-measured） */
export function sealChainDrift(db, tables) {
  return sealChainScan(db, tables).drift;
}

export function doctor(dbFile, { json = false } = {}) {
  if (dbFile !== ':memory:' && !fs.existsSync(dbFile)) {
    const miss = { ok: false, db: dbFile, error: '库文件不存在', missing: FOURTEEN_TABLES, table_count: 0, tables: [], user_version: null };
    if (json) console.log(JSON.stringify(miss, null, 2));
    else console.error(`缺库：${dbFile} 不存在（先跑 migrate）`);
    return { report: miss, code: 1 };
  }

  // 可写性探针（SOF-R2-09）：只读库上 doctor 的「OK」是假绿——内核一起来每个写都 SQLITE_READONLY。
  // 先探再体检；只读 → rc=2 `db-readonly`，报告照给（表数等读数仍有效，调用方看得到库长什么样）。
  const readonly = dbFile === ':memory:' ? null : probeWritable(dbFile);
  if (readonly) {
    const hint = readonlyHint(dbFile);
    const report = { ok: false, db: dbFile, error: 'db-readonly', reason: readonly.message, hint, table_count: null, tables: [], user_version: null };
    if (json) console.log(JSON.stringify(report, null, 2));
    else {
      console.error(`库只读：${readonly.message}（doctor 判 db-readonly，退 2；内核起来也写不进）`);
      console.error(hint);
    }
    return { report, code: 2 };
  }

  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => r.name);
    const userVersion = db.prepare('PRAGMA user_version').get().user_version;
    const sqliteVersion = db.prepare('SELECT sqlite_version() AS v').get().v;
    const missing = FOURTEEN_TABLES.filter((t) => !tables.includes(t));
    const extra = tables.filter((t) => !FOURTEEN_TABLES.includes(t));
    const badExtra = extra.filter((t) => !ALLOWED_EXTENSION_TABLES.includes(t));
    const allowedExtra = extra.filter((t) => ALLOWED_EXTENSION_TABLES.includes(t));
    // 记忆两表形状：复用 migrate 的表级比对（列/外键/索引/UNIQUE/STRICT/生成列一起看），
    // 期望来自 0003_memory.sql 自身；有人手改过表（加列/删索引）这里当场红。
    const migFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations', '0003_memory.sql');
    let memoryShapeBad = [];
    if (!fs.existsSync(migFile)) memoryShapeBad = ['缺 0003_memory.sql（无从比对记忆两表形状）'];
    else if (!tables.includes('reason_count') || !tables.includes('memory_candidate')) {
      memoryShapeBad = ['缺 reason_count / memory_candidate（缺表已在表数项判红）'];
    } else {
      memoryShapeBad = tableShapeCheck(db, fs.readFileSync(migFile, 'utf8')).bad;
    }
    // 白名单扩展表形状：token_revocation 若存在，须齐 jti / revoked_at / reason 三列（identity.mjs revokeScopedToken INSERT 列清单；
    // 缺任一的同名表形同虚设，自检判 FAIL 退 1、up 随之拒启）
    const extensionShapeBad = [];
    if (tables.includes('token_revocation')) {
      const cols = db.prepare('PRAGMA table_info(token_revocation)').all().map((c) => c.name);
      const missCols = ['jti', 'revoked_at', 'reason'].filter((c) => !cols.includes(c));
      if (missCols.length) extensionShapeBad.push(`token_revocation(缺 ${missCols.join('/')} 列)`);
    }
    // 协同板三表（0008 迁移）形状：列集合取自 0008_swarm_board.sql；表不存在不判红（懒建/迁移后存在），
    // 存在但缺必备列即进 extension_shape_bad，与 token_revocation 同语义判 FAIL 退 1。JSON 键不变。
    const SWARM_TABLE_COLUMNS = {
      swarm_announce: ['id', 'domain_id', 'org_id', 'actor', 'title', 'body', 'created_at'],
      swarm_notes: ['id', 'domain_id', 'org_id', 'actor', 'body', 'created_at'],
      swarm_tasks: ['id', 'domain_id', 'org_id', 'actor', 'title', 'body', 'state', 'claimed_by', 'claimed_at', 'lease_until', 'attempts', 'created_at', 'updated_at'],
    };
    for (const [table, required] of Object.entries(SWARM_TABLE_COLUMNS)) {
      if (!tables.includes(table)) continue;
      const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
      const missCols = required.filter((c) => !cols.includes(c));
      if (missCols.length) extensionShapeBad.push(`${table}(缺 ${missCols.join('/')} 列)`);
    }
    // 边界幂等表 edge_idem（edge-http.mjs 懒建）：存在才判列形状；缺必备列进 extension_shape_bad，与上面同语义
    const EDGE_IDEM_COLUMNS = ['scope', 'request_id', 'fingerprint', 'result_json', 'created_at'];
    if (tables.includes('edge_idem')) {
      const cols = db.prepare('PRAGMA table_info(edge_idem)').all().map((c) => c.name);
      const missCols = EDGE_IDEM_COLUMNS.filter((c) => !cols.includes(c));
      if (missCols.length) extensionShapeBad.push(`edge_idem(缺 ${missCols.join('/')} 列)`);
    }

    // 外键体检：跨表引用断了，账本再齐也是假的（退回/签字都会指到不存在的行）
    const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
    // 孤儿 consumed：卡被消费了、签字却没落账且发行超 24h —— 判 FAIL（code 1），但不自动释放：
    // doctor 是只读体检，自动释放是写操作（K-1）。人工核后手动 UPDATE nonce SET consumed_at=NULL。
    // 两表任一缺席即跳过（JOIN approval 在 DROP TABLE approval 后会崩栈，缺表由 missing 另报）
    const orphanConsumed = tables.includes('nonce') && tables.includes('approval')
      ? db
          .prepare(
            `SELECT n.nonce, n.issued_at, n.consumed_at FROM nonce n
               JOIN approval a ON a.approval_id = n.approval_id
              WHERE n.consumed_at IS NOT NULL AND a.outcome IS NULL`
          )
          .all()
          .filter((r) => {
            const t = Date.parse(r.issued_at);
            return Number.isFinite(t) && Date.now() - t > 24 * 3600 * 1000;
          })
      : [];
    // 对象类型分布：迁移后只该有 legacy / tech-dev 两种；冒出第三种说明回填口径被绕开
    const objectTypes = tables.includes('object_state')
      ? db
          .prepare('SELECT object_type, COUNT(*) AS n FROM object_state GROUP BY object_type ORDER BY object_type')
          .all()
      : [];
    // seal 链本地一致性（SOF-R3-02）：seal_link 行的主张 vs 本地 handoff / approval / task_link
    const { drift: sealDrift, driftByKind, driftFirstByKind, notMeasured: sealNotMeasured, anchorChecked } = sealChainScan(db, tables);

    const report = {
      ok: missing.length === 0 && badExtra.length === 0 && fkViolations.length === 0 && orphanConsumed.length === 0 && memoryShapeBad.length === 0 && extensionShapeBad.length === 0,
      db: dbFile,
      tables,
      table_count: tables.length,
      core_table_count: FOURTEEN_TABLES.length - missing.length,
      expected_count: EXPECTED_TABLE_COUNT,
      missing,
      extra,
      allowed_extra_tables: allowedExtra,
      bad_extra_tables: badExtra,
      object_types: objectTypes,
      orphan_consumed: orphanConsumed.length,
      foreign_key_violations: fkViolations.length,
      memory_shape_bad: memoryShapeBad,
      extension_shape_bad: extensionShapeBad,
      // 两数组各截 JSON_LIST_CAP 行：单行经 JSON 转义可撑大（控制字符 ×6），全量进 JSON 会撑爆 up 的 spawnSync maxBuffer；
      //   total 给全量计数，drift 的 up rc 与 stderr 文案走 total 不走数组。
      //   drift 数组已按「类别稀有度」排序（稀有类先入，见 sealChainScan 头注），截断只会丢多条同类，不会让某类整体消失；
      //   by_kind 给每类全量计数，消费方据此判「数组里没出现的类 = 零条」而不必反推。
      seal_chain_drift: sealDrift.slice(0, JSON_LIST_CAP),
      seal_chain_drift_total: sealDrift.length,
      seal_chain_drift_truncated: sealDrift.length > JSON_LIST_CAP,
      seal_chain_drift_dropped: Math.max(0, sealDrift.length - JSON_LIST_CAP),
      seal_chain_drift_by_kind: driftByKind,
      // 每类首条：点名面看它不看 drift[0]（drift[0] 可被同类灌水挤成垃圾——见 sealChainScan 头注已知边界）
      seal_chain_drift_first_by_kind: driftFirstByKind,
      seal_chain_not_measured: sealNotMeasured.slice(0, JSON_LIST_CAP),
      seal_chain_not_measured_total: sealNotMeasured.length,
      seal_chain_not_measured_truncated: sealNotMeasured.length > JSON_LIST_CAP,
      // 锚表是否齐备（task_link / approval / session_link）：false 时 not-measured 的「无锚可核」行与 ⑦ 反向核都无从判，
      // 人读前缀作「未全核」；JSON 消费方据本字段区分「ok」与「未全核」，不必从 missing 反推
      seal_chain_anchor_checked: anchorChecked,
      // not-measured 行（首签态 / 无钥降级链 / 无锚可核）本地 rc=0 放行但账本哈希链未验：true 时运维须持原钥到 seal 仓跑 `seal trail --verify`。
      //   人读路有 stderr 提示，JSON 消费方据本字段判，不必从 not_measured 数组反推。
      //   **false ≠ 已核**：只表示「本轮没有 not-measured 行触发提示」。ok 行的 verified_chain=ok 是落链当时 seal `trail --json` 对全账本验过一次的自报，
      //   doctor 本身不验账本哈希链，之后账本被改它不知道；
      //   主仓 DB 拆锚 / 洗列后的 unverifiable/1 行 not-measured 会非空、布尔会 true，但 seq_to 越界等对账面（见 sealChainScan 头注）不触发本字段。
      //   跨仓核只读账本，对主仓 DB 拆锚零检出力。
      seal_chain_cross_repo_verify_required: sealNotMeasured.length > 0,
      user_version: userVersion,
      driver: { name: 'node:sqlite', version: process.versions.node, sqlite: sqliteVersion },
    };

    if (json) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`库：${report.db}`);
      console.log(`表数：${report.table_count} / 期望 ${report.expected_count}`);
      console.log(`表名：${tables.map(oneLineName).join(' · ') || '(空)'}`);
      console.log(
        `对象类型：${objectTypes.length ? objectTypes.map((r) => `${oneLineName(r.object_type ?? '(NULL)')}=${r.n}`).join(' · ') : '(无 object_state)'}`
      );
      console.log(`外键：${fkViolations.length === 0 ? 'ok' : `${fkViolations.length} 条违规`}`);
      console.log(
        `记忆两表形状：${memoryShapeBad.length === 0 ? 'ok' : `${memoryShapeBad.length} 条差异（${memoryShapeBad.slice(0, 3).join(' · ')}）`}`
      );
      console.log(
        `卡片：孤儿 consumed ${orphanConsumed.length} 条` +
          (orphanConsumed.length ? `（发行超 24h 仍未决，判决 FAIL，不自动释放，人工核后手动 UPDATE nonce SET consumed_at=NULL）` : '')
      );
      // 摘要前缀：drift=0 且锚未核（锚表不齐）时不说 ok——第二锚无从判，ok 与「未核」并列会把「未全核」读成「全核一致」。
      //   按结构位 anchorChecked 判，不按文案子串匹配（文案一改判据就失效）。首签态 / 无钥降级链的 not-measured 不改前缀（合法未测量，不是「无从核」）。
      // 明细行最多印 5 条（按稀有类排序，先印的是条数最少的类）；截断时 by_kind 让人看到每类各有多少，不必翻 JSON
      const sealPrefix =
        sealDrift.length === 0
          ? anchorChecked ? 'ok' : '未全核'
          : `${sealDrift.length} 条漂移 · 按类 ${Object.entries(driftByKind).map(([k, n]) => `${k}×${n}`).join(' ')} · 各类首条：${Object.entries(driftFirstByKind).map(([k, t]) => `${k}=${t}`).join(' | ')}`;
      console.log(
        `seal 链本地一致性：${sealPrefix}` +
          (sealNotMeasured.length ? ` · not-measured ${sealNotMeasured.length} 条（首签态 / 无钥降级链 / 无锚可核，不计漂移）` : '')
      );
      console.log(`user_version：${userVersion}`);
      console.log(`驱动：${report.driver.name} ${report.driver.version}（sqlite ${sqliteVersion}）`);
      if (missing.length) console.log(`缺表：${missing.join(' · ')}`);
      if (allowedExtra.length) console.log(`允许扩展表：${allowedExtra.map(oneLineName).join(' · ')}`);
      if (badExtra.length) console.log(`未知额外表：${badExtra.map(oneLineName).join(' · ')}`);
      if (fkViolations.length) {
        for (const v of fkViolations.slice(0, 5)) console.log(`外键违规：${oneLineName(v.table)} rowid=${v.rowid} → ${oneLineName(v.parent)}`);
      }
      for (const d of sealDrift.slice(0, 5)) console.log(`seal 链漂移：${d}`);
      for (const d of sealNotMeasured.slice(0, 5)) console.log(`seal 链 not-measured：${d}`);
      const why = missing.length
        ? '缺表'
        : badExtra.length
          ? `未知额外表：${badExtra.map(oneLineName).join(' · ')}`
          : fkViolations.length
          ? '外键违规'
          : extensionShapeBad.length
            ? `扩展表形状不符：${extensionShapeBad.join(' · ')}`
            : memoryShapeBad.length
              ? `记忆两表形状不符：${memoryShapeBad.join(' · ')}`
              : `孤儿 consumed ${orphanConsumed.length} 条，不自动释放，人工核后手动 UPDATE nonce SET consumed_at=NULL`;
      if (sealDrift.length > 0) {
        console.log(`判决：DRIFT（seal-chain-drift · ${sealDrift.length} 条，退 2，不自动改写）`);
      } else {
        console.log(report.ok ? '判决：OK' : `判决：FAIL（${why}）`);
      }
    }
    // seal 链漂移单列退 2（SOF-R3-02）：它不是「缺表」那类结构病，是「链证与本地账本对不上」——
    // 表数 / 外键 / 形状全 ok 也可能漂，与 ok 字段分开判，不混进 FAIL(1) 的口径。
    // 本地核不到的内容须点名跨仓核（json / 人读两路都打 stderr，不改 rc、不拒起）：
    //   doctor 只复算「链证该不该存在、区间与时序是否自洽」，不验 seal 账本哈希链、不辨「有钥洗成无钥」与「真无钥」——
    //   账本哈希链只有 seal 仓的 `seal trail --verify` 带原钥能核。not-measured 行（首签态 / 无钥降级链 / 无锚可核）本地全是 rc=0 放行，
    //   不点名就只是「doctor 本地没报漂移」，不是「核过」。这是运维动作——doctor 不调 seal 是契约选择（见 sealChainScan 头注「锚的信任边界」），不是做不到。
    //   跨仓核的边界：它只读账本，核的是「账本有没有被改」；主仓 DB 侧的拆锚 / 洗列（seal_link / task_link / approval 改写）它看不见，
    //   对账规则是**两条独立判据、针对两个现象**，不是一个口径（R1 轮十三 4d：并排写像同一口径）——见头注：
    //     ① 签名剥离：按 subject 全量——账本该 subject任一记录有非空 `hmacSig` **字段** vs seal_link.degraded=1 即矛盾（无钥行是字段缺席不是 null，字面 `!== null` 不可作判据）。
    //     ② 区间越界：seal_link.seq_to ≤ 账本末条 seq。**这是弱判据**：seq_to 自报，缩区间即可让 ② 通过，须与 ① 合用、不能单独当对账。
    //   本提示不替对账，文案不写「核过即安全」。
    if (sealNotMeasured.length > 0) {
      console.error(
        `seal 链本地未核 ${sealNotMeasured.length} 条（首签态 / 无钥降级链 / 无锚可核）：本地不验账本哈希链，须在 seal 仓用原钥跑 \`seal trail --verify\` 跨仓核（只核账本；主仓 DB 拆锚 / 洗列本地不核（契约），对账规则见 doctor.mjs 头注「锚的信任边界」）`
      );
    }
    return { report, code: sealDrift.length > 0 ? 2 : report.ok ? 0 : 1 };
  } finally {
    db.close();
  }
}

/**
 * 自入口守卫：直接 `node doctor.mjs …` 才进 CLI；被别的模块 import 时不执行。
 * macOS 的 /tmp 是符号链接（→ /private/tmp）：`node /tmp/<x>/apps/db/doctor.mjs` 时 argv[1] 词面路径与
 * import.meta.url 的 realpath 不等值，裸比会让 CLI 分支静默跳过——库有 drift 也 rc=0 零输出（假绿）。
 * 两侧都过 realpath 再比（文件已存在才 realpath，不存在保留原值）。
 */
function invokedAsSelf() {
  if (!process.argv[1]) return false;
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  };
  return real(path.resolve(process.argv[1])) === real(fileURLToPath(import.meta.url));
}

if (invokedAsSelf()) {
  const args = parseArgs(process.argv.slice(2));
  try {
    const { code } = doctor(args.db, { json: args.json });
    // 用 exitCode 不用 exit()：exit() 在 pipe stdout 尚未排空时就终止进程，--json 大输出（≥ ~570 行 not-measured）
    //   会被截在半截 JSON——up 用 spawnSync 调本件，解析失败即「体检没给出读数（退 0）」拒起一个健康库（Node 22 / 24 同）。
    process.exitCode = code;
  } catch (e) {
    // 自身错误只写 stderr（轮十九撤 fd 3）：`NODE_OPTIONS=--require` 伪模块与本进程同权，exit 钩子可在本行之后写任何通道——
    //   带外通道在同进程同权下不可私有，up 侧不再从任何子进程文本里选「根因行」，stderr 原样附后与真因平权（见 apps/cli/main.mjs 头注）。
    console.error(`体检失败：${e.message}`);
    // exitCode 不用 exit()（与上方正常路径同口径）：exit() 在 pipe 尚未排空时终止，伪模块写大 stderr 时本行之后的输出被截在 64 KiB
    process.exitCode = 1;
  }
}

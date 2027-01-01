#!/usr/bin/env node
// apps/cli/main.mjs · 一条命令起来。子命令只有一个：up。
// 用法：node apps/cli/main.mjs up [--db <path>] [--port <n>] [--ontology <path>] [--feishu]
// 顺序：建库目录 → apps/db/migrate.mjs（子进程，复用同一份 DDL 逻辑）→ apps/db/doctor.mjs 自检
//       → 装本体（缺省用仓内固定件）→ 起 apps/console/src/server.mjs 同进程前台服务，Ctrl-C 停。
// 不写全局命令、不改 PATH、不装到系统目录：本件只在仓内以 node 调用。
// 退出码：0 成功 · 1 自检失败 · 2 用法错
// 用 exitCode 不用 exit()：exit() 在 pipe 尚未排空时就终止进程，附后段 > 64 KiB 时被截（doctor.mjs 同口径）；
//   用法错（parseArgs / requireTokenSecret）仍走 exit(2)——那两处只有 up 自身短文案，无巨输出。
//   **CLOSURE 面**：`DYLD_JUST_BUILD_CLOSURE=1` 让 node 不跑 JS，process.exit(N) / exitCode=N 全归 0——用法错 · up 拒起 · seal 门控在 CI 看 $? 皆「通过」；**不限于 node**：`/usr/bin/false` · `git rev-parse` · `/bin/sh -c` 任意 Mach-O 进程 rc 皆归 0（轮三十二 · 轮三十三扩面 · **任意值含空串**——`=0` / `=` 空同效，与下文 `NODE_UNIQUE_ID` 同口径，轮三十四；详见 attach.mjs DYLD 段）。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { openDb } from '../bridge/src/lib.mjs';
import { loadOntology } from '../bridge/src/ontology.mjs';
import { ensureFixtureOntology, ONTOLOGY_FIXTURE } from '../bridge/src/fixture-ontology.mjs';
import { createConsoleServer } from '../console/src/server.mjs';
// 期望表数只认独立字面锚 EXPECTED_TABLE_COUNT：仓内不留第二处硬编码（本件此前写死 10）。
//   从 table-count.mjs 取而非 doctor.mjs：后者顶层 import node:sqlite + migrate.mjs，整条链拖进 up 主进程——
//   主进程本就经 lib.mjs 用 sqlite，但没必要为取一个数再多拉一条（子进程噪音另由 runNode 的 --no-warnings 封）
import { EXPECTED_TABLE_COUNT, ALLOWED_EXTENSION_TABLES } from '../db/table-count.mjs';
// 附后段 / 插值面转义：轮二十二抽到 attach.mjs（main.mjs 顶层直接 main() 无 export，白盒用例 attach-unit 直调不到）
import { attachOutput, flat, flatS } from './attach.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..'); // apps/cli → 仓根
const MIGRATE = path.join(REPO, 'apps', 'db', 'migrate.mjs');
const DOCTOR = path.join(REPO, 'apps', 'db', 'doctor.mjs');

const DEFAULT_DB = path.join('.sofagent', 'console.db');
const DEFAULT_PORT = 8787;
const TABLE_COUNT = EXPECTED_TABLE_COUNT;

const USAGE = [
  '用法：node apps/cli/main.mjs up [--db <path>] [--port <n>] [--ontology <path>] [--feishu]',
  `  --db        库文件路径，缺省 ${DEFAULT_DB}（目录不存在则建）`,
  `  --port      监听端口，缺省 ${DEFAULT_PORT}（只听 127.0.0.1）`,
  '  --ontology  本体 export.json，缺省用仓内固定件 apps/bridge/test/fixtures/export.json',
  '  --feishu    挂飞书回调 POST /feishu/callback（密钥只从环境变量 FEISHU_ENCRYPT_KEY 读；不带则不挂、不读）',
  '退出码：0 成功 · 1 自检失败 · 2 用法错',
];

function usage(msg) {
  console.error(`用法错：${msg}`);
  for (const l of USAGE) console.error(l);
  process.exit(2);
}

function parseArgs(argv) {
  const cmd = argv[0];
  if (cmd === undefined) usage('缺子命令（本版只有 up）');
  if (cmd !== 'up') usage(`未知子命令 ${cmd}（本版只有 up）`);

  const out = { db: null, port: DEFAULT_PORT, ontology: null, feishu: false };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    const val = (flag) => {
      const v = argv[++i];
      if (v === undefined) usage(`${flag} 缺值`);
      return v;
    };
    if (a === '--db') out.db = val(a);
    else if (a.startsWith('--db=')) out.db = a.slice(5);
    else if (a === '--port') out.port = Number(val(a));
    else if (a.startsWith('--port=')) out.port = Number(a.slice(7));
    else if (a === '--ontology') out.ontology = val(a);
    else if (a.startsWith('--ontology=')) out.ontology = a.slice(11);
    else if (a === '--feishu') out.feishu = true;
    else usage(`未知参数 ${a}`);
  }
  if (!Number.isInteger(out.port) || out.port < 1 || out.port > 65535) usage('--port 须为 1..65535 的整数');
  return out;
}

/**
 * token 签发密钥必须在起服务前就位：缺了不是「少个功能」，而是起来后每个 /v1/* 都 500。
 * 宁可拒起并指出下一步，不留一个「起得来但全废」的服务。
 * The token secret must exist before serving: without it every /v1/* call is a 500,
 * so refuse to start and name the next step instead of serving a dead API.
 */
function requireTokenSecret() {
  const secret = (process.env.SOFAGENT_TOKEN_SECRET || '').trim();
  if (secret !== '') return;
  console.error('缺 SOFAGENT_TOKEN_SECRET：/v1/* 的 Bearer token 靠它签发与校验，缺了服务起来也每个请求都 500。');
  console.error('先 export SOFAGENT_TOKEN_SECRET=<一个真随机串>，再用同一个 secret 签 token：');
  console.error('  node apps/bridge/src/identity.mjs issue --db .sofagent/console.db --source manual --userid u1');
  process.exit(2);
}

/** 子进程跑仓内脚本，拿它的 stdout 与退出码；迁移与体检各有一份 CLI，这里不复制其逻辑。
 *  `--no-warnings`：压掉子进程**所有** Node 警告（不只是 ExperimentalWarning——Deprecation / MaxListeners 同吞；实测两子进程及其
 *  import 链零 emitWarning，防降级等走 console.error 不受影响）。要压的是：migrate / doctor 子进程顶层 import node:sqlite，
 *  Node 22 对它发 ExperimentalWarning 到子进程 stderr，up 透传 doctor stderr 后运维会恒看到成倍 Node 内部噪音，淹没「须跨仓核」提示；
 *  Node 24 不发该警告，故只在 22 上显形。（up 主进程自身经 lib.mjs 用 sqlite，Node 22 下固有 1 次警告，本旗管不到——那是另一道。）
 *  `maxBuffer`：spawnSync 默认 1 MiB，doctor `--json` 单行 sid 经 JSON 转义撑大（控制字符 ×6）即 ENOBUFS——
 *  健康库被拒起、drift 库降级为「没给出读数」丢 drift 文案。16 MiB 与 server.mjs 子进程口径同量级；
 *  超 16 MiB（实测 500 行 × 3000 NUL ≈ 21 MB）或子进程 OOM（须配合 `--max-old-space-size` 极小值：实测 `NODE_OPTIONS=--max-old-space-size=32` + 单行 40 万 NUL
 *  → V8 heap SIGABRT；**默认 heap 下 40 万 NUL 只是 8 MiB stdout，不 OOM**）仍拒起，属明确上限，
 *  降级文案点名 signal（exitLabel 只用 up 自己拿到的 status / signal / error，自闭集），不把它们折成「退 1」冒充 doctor 自己的 rc 表。
 *  退码面：interpose hook `exit`/`_exit` 可改子进程 status（doctor 退 2→0 绕 drift 自检闸，up 自身 rc 1 亦改 0）——exitLabel 读到的 status 本身可伪（轮三十；详见 attach.mjs interpose 段）。
 *  **子进程 `NODE_OPTIONS` 已白名单**（只透 `--max-old-space-size`）：`--require` 等注入对 migrate / doctor 不生效（轮二十二）。
 *  但 up **主进程自身**的 `--require` 仍同权——S2 轮二十一 C1② 实证可包 `process.stderr.write` 吞诊断行，同进程下无解，本函数不试图解。
 *  up 仍**不从中选「根因行」**，只打自闭集诊断 + 子进程输出原样附后（attachOutput：单行 400 · 每通道 64 Ki 码点，不按行裁不选行）。
 *  `!doc` 分支与健康库透传路径**都带前缀附后**，
 *  up 自身行不含子进程文本。真要私有问题归所有者：nonce 握手同 env 可读、仍同权，不采用。 */
/** 子进程 NODE_OPTIONS 白名单：只透 `--max-old-space-size=N`，其余（--require / --import / --loader / --inspect 等）全清——
 *  轮二十二，R1 轮二十一 Z-1：runNode 此前继承 process.env，`NODE_OPTIONS=--require` 对 migrate / doctor 子进程生效，
 *  与子进程同进程同权（exit 钩子 / stdout 包装 / abort），up 侧只能靠 cap / 前缀 / 转义兜。清掉后攻击面在源头消失。
 *  **值形态受限（轮二十三，R1 S-1'）**：N 只认 `[1-9]\d{0,5}`（1..999999）——`\d+` 此前把 `99999999999999999999` 这类溢出值照透，
 *  Node 不拒起、只在子进程 stderr 打一行「Value for flag --max-old-space-size=… out of bounds」（rc 仍 0）：up 透传 doctor stderr
 *  时运维恒看到一行与库无关的 Node 内部噪音。现溢出值在源头清掉，不进子进程；另加尾界 `(?!\d)`——无锚 `match` 下 `[1-9]\d{0,5}` 会把
 *  `99999999999999999999` 切成 `999999`、`1000000` 切成 `100000` **静默改值**透传，前瞻让 7 位以上整体不匹配。
 *  **已知无解**：up **主进程自身**继承同一 NODE_OPTIONS，Node 启动时在主进程 stderr 先打「Value for flag …」+「Try --help」各 1 行（无前缀、rc 仍 0）——与正则无关、本函数管不到；
 *  up-feishu ㉘ 只锁子进程通道（带 `    | ` 前缀的附后行零出现）。
 *  **已知残余（已修（RP-15 M4））**：`NODE_V8_COVERAGE` 等 env 此前全透（非代码执行，只写 coverage JSON 文件）——原归所有者未裁；2026-12-27 裁白名单并修：runNode 白名单（`CHILD_ENV_KEYS` 四键 + 自设 `NODE_OPTIONS`，见下 `childEnv()`）后子进程无此键（up 主进程自身仍由启动方决定，另立卡）。同族登记：`OPENSSL_CONF` 语法错 →
 *  node 启动前即退 rc 101、up 一行自身文案都没有（**静默拒起，DoS**；轮二十五 S1 双 Node 实测 `OpenSSL configuration error: … missing equal sign`；
 *  轮二十六 S1 双 Node 补：文件无权限 rc 13 · 指向目录 / 不存在文件 rc 0 不拒起——卡面「rc 100」本机测不出）。本函数只管 NODE_OPTIONS。
 *  **`NODE_UNIQUE_ID` 同族**（R1 轮二十五 A5；S1 轮二十六双 Node 亲证；R1 轮二十六 D7/D8 扩展）：`NODE_UNIQUE_ID=<任意值> node apps/cli/main.mjs up …` → **rc 0 · stdout 0 字节 · up 自身零诊断行 · 服务不起**
 *  （S1 探针：3.5 s 后进程已退，Node 24 退 139 ms / Node 22 退 170 ms，端口不可连；对照组无此 env 正常起。**任意值**含空串 `=` 与合法数字 `=1`——Node 判据是 `!== undefined`，非「非法值」；
 *  Node 22 stderr 169 B 是原生 `ExperimentalWarning: SQLite`，非 up 输出）。Node 视作 fork 子进程，`server.listen` 不报错、回调永不触发。
 *  比 OPENSSL_CONF（rc 101）更隐蔽：rc 0 与成功不可区分。DYLD 族同形：`DYLD_JUST_BUILD_CLOSURE=1` rc 0 · 零输出 · 服务不起（轮三十一；详见 attach.mjs DYLD 段）。**已修（RP-15 M4）**（归所有者：是否改白名单 env —— 2026-12-27 裁白名单：`childEnv()` 四键 + 自设 `NODE_OPTIONS`，`NODE_UNIQUE_ID` 不再进 migrate / doctor 子进程；up 主进程自身仍由启动方决定，另立卡）。
 *  **`DYLD_INSERT_LIBRARIES` 同透**（S2 / R1 轮二十三 I-2）：WorkBuddy 分发 node 带 dyld entitlement，dylib 注入对子进程**可代码执行**——与 NODE_OPTIONS 白名单不同族，本函数不封，见 attach.mjs 头注登记。
 *  轮二十五 I-1：(b) ctor `setenv("NODE_OPTIONS", "--require evil2.cjs")` 在子进程 `main()` 前恢复子进程 NODE_OPTIONS → 本函数的 JS 白名单整体失效（evil2 在子进程 JS 层执行）。
 *  ctor 早于 Node 解析 NODE_OPTIONS → evil2 **在主进程也执行**（S2 轮二十五 A3），子进程亦执行。
 *  PRINT 族同透：`DYLD_PRINT_ENV=1` 不注入代码即泄全部 env 主子 ×2（轮三十；详见 attach.mjs DYLD 段）。同族 `DYLD_PRINT_TO_FILE` 与 PRINT_ENV 联用 stderr 零痕迹、写任意路径泄 ×3（轮三十一；详见 attach.mjs DYLD 段）。
 *  **`DYLD_FRAMEWORK_PATH` 影子 CoreFoundation / Security 同透**（轮二十八 S-5 补）：runNode `{ ...process.env }` 正是透传到 doctor 子进程 ctor 再泄的唯一通道——ctor 在子进程 `main()` 前读 `SOFAGENT_TOKEN_SECRET` 直写 stderr，经 attachOutput 附后段再泄（详见 attach.mjs 头注 FRAMEWORK 段；R1 轮二十六 A5）。
 *  interpose 拦 fd 1 时 up 自身 stdout 四行（库路径 / 本体路径 / 访问地址 / 飞书回调状态）同可整行换，假失败形态服务照起（轮二十九；详见 attach.mjs interpose 段）。
 *  **`(?!\d)` 守**（轮二十三 I-1 · 轮二十五补）：up-feishu ㉙a 主进程 `-r` 预载包 `spawnSync` 读子进程 env——7 位透 `""`、6 位透原值。
 *  **所有者裁定（2026-12-26）**：保留 `(?!\d)`——在位时 7 位以上整体不透（子进程默认 heap），回退则透前 6 位静默改值（`1000000`→`100000`，heap 1000192→100192 MB）；前者更安全。
 *  轮二十三 I-1 写「无法构造黑盒断言」不实——探针在**主进程**读 spawn 选项即可，不必进子进程。
 *  **守点与判别力（轮二十三 C1 登记）**：up-feishu ⑪ 门控伪模块 `doctor.mjs$` 单条改成 `migrate.mjs$` 变异 → 27/27 仍全绿（单条对「正则层」无判别力）；
 *  组级判别力在：runNode 白名单只清 doctor 不清 migrate → ㉒ 红；只清 migrate 不清 doctor → 13 条红。㉖㉗㉘ 覆盖「正则层」（混排 · 前置 · 溢出）。
 *  单条缺口语义是「单条变异无红、组级回退有红」，如实登记、不假装单条全能守。 */
const childNodeOptions = () => (process.env.NODE_OPTIONS ?? '').match(/--max-old-space-size=[1-9]\d{0,5}(?!\d)/gu)?.join(' ') ?? '';
/** 子进程 env 白名单键集（RP-15 M4 §4.1）：恰四键，与 bridge 侧九键 `CHILD_ENV_KEYS` 同名不同集、不得混读。
 *  `NODE_OPTIONS` 不在此列——由 `childEnv()` 自设（`childNodeOptions()` 只抽 `--max-old-space-size` 段，不透宿主原值）。
 *  白名单形制（非黑名单删键）：`DYLD_*` / `NODE_UNIQUE_ID` / `OPENSSL_CONF` / `NODE_V8_COVERAGE` / `SOFAGENT_TOKEN_SECRET` /
 *  `FEISHU_*` 等一律不进子进程；migrate / doctor 两子命令零 env 读取（参数全走 `--db` / `--json`），四键是常规形制。 */
const CHILD_ENV_KEYS = Object.freeze(['PATH', 'HOME', 'LANG', 'TMPDIR']);
/** runNode 子进程 env：只取 `CHILD_ENV_KEYS` 四键（空串 / 未配置视同未设，不写键）+ 自设 `NODE_OPTIONS`（`childNodeOptions()`）。 */
function childEnv() {
  const env = {};
  for (const k of CHILD_ENV_KEYS) {
    const v = process.env[k];
    if (v !== undefined && v !== '') env[k] = v;
  }
  env.NODE_OPTIONS = childNodeOptions();
  return env;
}
function runNode(script, args) {
  const r = spawnSync(process.execPath, ['--no-warnings', script, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv() });
  if (r.error) return { status: null, signal: null, error: r.error.code ?? r.error.message, stdout: '', stderr: r.error.message };
  // signal 非空时 status 为 null：保留两者，调用方按「有 signal 先报 signal」拼文案，不折成 1（doctor rc 表里 1 = 缺表，会误导诊）
  return { status: r.status, signal: r.signal ?? null, error: null, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
/** 子进程「退了几」的人读形态：有 signal 报 signal（SIGABRT / SIGKILL），有 spawn 错误报 code，否则报 status；null 一律写 unknown。
 *  只用 up 自己从 spawnSync 拿到的 status / signal / error——不经子进程任何文本，自闭集。 */
const exitLabel = (r) => (r.signal ? `signal ${r.signal}` : r.error ? `spawn ${r.error}` : `退 ${r.status ?? 'unknown'}`);

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  requireTokenSecret();

  const dbFile = path.resolve(process.cwd(), opts.db ?? DEFAULT_DB);
  try {
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  } catch (e) {
    console.error(`库目录建不出来：${path.dirname(dbFile)}（${e.message}）`);
    process.exitCode = 1;
    return;
  }

  // ① 迁移：走 migrate.mjs 的 CLI，拿到 user_version 前后
  const m = runNode(MIGRATE, ['--db', dbFile, '--json']);
  const mig = parseJson(m.stdout);
  if (m.status !== 0 || !mig) {
    // 轮十九：up 不从 migrate 子进程的 stderr / stdout 里选「根因行」（同进程同权可伪造）——只打自闭集诊断（exitLabel）+ 输出原样附后、不分权
    console.error(`迁移失败（${exitLabel(m)}）：migrate 子进程异常退出或输出非 JSON——以下为子进程输出原样附后，不分权、不据此删库`);
    console.error(attachOutput(m));
    process.exitCode = 1;
    return;
  }

  // ② 自检：表数 ≠ 14 就退 1（缺表时内核一跑就崩，不能带病起服务）
  const d = runNode(DOCTOR, ['--db', dbFile, '--json']);
  const doc = parseJson(d.stdout);
  if (!doc) {
    // 轮十九：up 不从 doctor 子进程的 stderr / stdout 里选「根因行」——只打自闭集诊断（exitLabel）+ 输出原样附后（带 `    | ` 前缀，控制符字面化）。
    //   真因与伪行在附后段里平权出现，不单选、不据此删库；stderr 不再在上面原样透一遍（否则附后段重复）。
    console.error(`体检没给出读数（${exitLabel(d)}）：doctor 子进程异常退出或输出非 JSON——以下为子进程输出原样附后，不分权、不据此删库；真因须人工核对`);
    console.error(attachOutput(d));
    process.exitCode = 1;
    return;
  }
  // doctor 的 stderr（not-measured 的「须跑 seal trail --verify 跨仓核」提示等）不随 stdout JSON 走，不透出就是 up 路径零提示。
  //   轮二十：带前缀透传——子进程 stderr 曾是同权可写面（`--require` 伪模块可写「体检失败：须删库重建」；轮二十二 runNode 白名单后对子进程不再生效，
  //   前缀保留作纵深），健康库路径无前缀直打会让伪行与 up 自身文案（「访问地址：」）平权（R1 轮十九 S-4 / S2 I-1）。前缀 `    | ` 与附后段同形态；空不打。
  //   轮二十一：透传**不裁**——此前走 attachOutput 的前 20 后 5 骨架，把 doctor 的「seal 链本地未核 N 条…须跑 seal trail --verify 跨仓核」
  //   运维提示裁掉（修前裸 d.stderr.trim() 不裁，F1 回归）；现 attachOutput 不按行裁，只兜体量。
  if (d.stderr.trim()) console.error(attachOutput({ stderr: d.stderr }));
  const missing = Array.isArray(doc.missing) ? doc.missing : [];
  const badExtra = Array.isArray(doc.bad_extra_tables)
    ? doc.bad_extra_tables
    : Array.isArray(doc.extra) ? doc.extra.filter((t) => !ALLOWED_EXTENSION_TABLES.includes(t)) : [];
  const coreCount = Number.isInteger(doc.core_table_count) ? doc.core_table_count : doc.table_count;
  if (d.status !== 0 || coreCount !== TABLE_COUNT || missing.length > 0 || badExtra.length > 0) {
    // F3（轮十九）插值面核：doc.* 是子进程 stdout JSON 解析后的值——doctor 真身已在源头过 sid() 类别制转义，但 up 不信子进程
    //   （轮二十二前 `NODE_OPTIONS=--require` 可包装 process.stdout.write 换整份 JSON；现子进程 NODE_OPTIONS 已白名单，该注入面封死——
    //   转义仍留作纵深：doc.* 进库值的部分仍是可写面）。凡直接进模板的 doc.* 字段一律过 flat / flatS：轮二十起为类别制
    //   （控制符 / bidi / 行段分隔转 \uXXXX 字面；标识类字段另转结构分隔符）——换行成 `\u000a` 字面而非空格，伪文案不得在同一行里冒出。
    //   `first_by_kind` 的**值**只过 flat（doctor 自己的说明文本天然含 `[ ] =`，转结构符会把真因打成 \u005b）；其余七处过 flatS。
    //   flat / flatS 由 apps/console/test/attach-unit.mjs U7 白盒守（轮二十二：up-feishu ⑱ 的 NODE_OPTIONS 注入不再生效）。
    //   drift[0] 本就 JSON.stringify；*_total 已 Number.isInteger 判型。
    console.error(
      `自检失败：表数 ${flatS(coreCount)} / 期望 ${TABLE_COUNT} · user_version ${flatS(doc.user_version)}` +
        (missing.length ? ` · 缺表 ${missing.map(flatS).join('·')}` : '') +
        (badExtra.length ? ` · 未知额外表 ${badExtra.map(flatS).join('·')}` : '')
    );
    // 表数 14 / 期望 14 却自检失败时，必须点名真原因（R1-01：seal 漂移曾被「表数 14 / 期望 14」盖住）
    //   drift 文案含库内字段插值（dsh_session_id / domain_id 等）：过 JSON.stringify 压平换行与控制字符，
    //   否则 seal_link.domain_id 存 `\x1b[2K\r\n自检通过：…判决：OK` 就能在终端伪造一行「通过」
    //   条数走 *_total：doctor --json 的数组截在 500 行（JSON_LIST_CAP），601 条 drift 按数组报会成「500 条」
    const drift = Array.isArray(doc.seal_chain_drift) ? doc.seal_chain_drift : [];
    const driftTotal = Number.isInteger(doc.seal_chain_drift_total) ? doc.seal_chain_drift_total : drift.length;
    // 点名面用 by_kind（全量按类计数）+ first_by_kind（每类首条，≤ 类别数条）：drift[0] 可被**同类**灌水挤成垃圾
    //   （S2/R1 轮十三实证：accept-no-seal 3 行/条、time-invert 5 行/条，纯 INSERT 即得）——排序只保跨类可见，不保真因可见（doctor 头注已知边界）
    if (driftTotal > 0) {
      const byKind = doc.seal_chain_drift_by_kind && typeof doc.seal_chain_drift_by_kind === 'object' ? doc.seal_chain_drift_by_kind : null;
      const firstByKind = doc.seal_chain_drift_first_by_kind && typeof doc.seal_chain_drift_first_by_kind === 'object' ? doc.seal_chain_drift_first_by_kind : null;
      const kindNote = byKind ? ` · 按类 ${Object.entries(byKind).map(([k, n]) => `${flatS(k)}×${flatS(n)}`).join(' ')}` : '';
      const sampleNote = firstByKind
        ? ` · 各类首条 ${Object.entries(firstByKind).map(([k, t]) => `${flatS(k)}=${flat(t)}`).join(' | ')}`
        : `：${JSON.stringify(drift[0])}`;
      console.error(`seal 链漂移 ${driftTotal} 条${kindNote}${sampleNote}`);
    }
    const bad = [];
    if ((doc.foreign_key_violations ?? 0) > 0) bad.push(`外键违规 ${flatS(doc.foreign_key_violations)} 条`);
    if ((doc.memory_shape_bad ?? []).length > 0) bad.push(`记忆两表形状不符：${doc.memory_shape_bad.map(flatS).join('·')}`);
    if ((doc.extension_shape_bad ?? []).length > 0) bad.push(`扩展表形状不符：${doc.extension_shape_bad.map(flatS).join('·')}`);
    if ((doc.orphan_consumed ?? 0) > 0) bad.push(`孤儿 consumed ${flatS(doc.orphan_consumed)} 条`);
    if (bad.length > 0 && driftTotal === 0) console.error(`自检失败原因：${bad.join(' · ')}`);
    process.exitCode = 1;
    return;
  }

  // ③ 本体：缺参数用仓内固定件；固定件不在就按同款逻辑补一份（缺参数不等于回 503）
  let ontoFile;
  try {
    ontoFile = opts.ontology ? path.resolve(process.cwd(), opts.ontology) : ensureFixtureOntology(ONTOLOGY_FIXTURE);
  } catch (e) {
    console.error(`本体固定件补不出来：${e.message}`);
    process.exitCode = 1;
    return;
  }
  let ontology;
  try {
    ontology = loadOntology(ontoFile);
  } catch (e) {
    console.error(`本体装载失败：${e.code ?? ''} ${e.message}`);
    process.exitCode = opts.ontology ? 2 : 1;
    return;
  }

  // ④ 前台起服务（同进程：Ctrl-C 一次收干净，不必管孤儿进程）
  const db = openDb(dbFile);
  // --feishu 只决定挂不挂；密钥由回调层在请求时从环境变量读（不带开关就不读、不报缺）
  const server = createConsoleServer({ db, ontology, feishu: opts.feishu ? true : null });
  server.on('error', (e) => {
    console.error(`起服务失败：${e.code ?? ''} ${e.message}`);
    db.close();
    process.exitCode = 1;
  });
  server.listen(opts.port, '127.0.0.1', () => {
    const port = server.address().port;
    console.log(`库路径：${dbFile}（表 ${flatS(doc.table_count)} · user_version ${flatS(doc.user_version)}）`);
    console.log(`本体路径：${ontoFile}`);
    console.log(`访问地址：http://127.0.0.1:${port}`);
    if (!opts.feishu) console.log('飞书回调：未挂');
    else {
      const hasKey = Boolean((process.env.FEISHU_ENCRYPT_KEY ?? '').trim());
      console.log(`飞书回调：已挂${hasKey ? '' : '（缺 FEISHU_ENCRYPT_KEY，回调将 500 FEISHU_KEY_NOT_SET）'}`);
    }
  });

  const bye = () =>
    server.close(() => {
      db.close();
      process.exit(0);
    });
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}

main();

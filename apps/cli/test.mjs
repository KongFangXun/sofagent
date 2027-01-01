// 二十件回归串跑器（本仓回归门：有红退 1；无红但有未判退 3；全绿退 0）。
// 逐件起子进程，rc=3（not-measured：判据在本环境不可判）单列未判不计红；末行恒打「N/20 绿」并附红 / 未判数。
// 每件子进程一律 `env -u SOFAGENT_TOKEN_SECRET`：防宿主环境残留密钥把 401 用例喂成 200。
// m35 另加 SOFAGENT_CONFLICT_THRESHOLD=0.5（夹具值，非生产阈值）。
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

// [文件, 额外 env]。顺序固定：db → bridge(m35) → channel-feishu → console。
const SUITE = [
  ['apps/db/test/guard-shape.mjs', {}],
  ['apps/db/test/upgrade.mjs', {}],
  ['apps/bridge/test/l1.mjs', {}],
  ['apps/bridge/test/gate-route.mjs', {}],
  ['apps/bridge/test/gate-envelope.mjs', {}],
  ['apps/bridge/test/gate-contract.mjs', {}],
  ['apps/bridge/test/m15.mjs', {}],
  ['apps/bridge/test/memory.mjs', {}],
  ['apps/bridge/test/identity.mjs', {}],
  ['apps/bridge/test/slice.mjs', {}],
  ['apps/bridge/test/ontology-map.mjs', {}],
  ['apps/channel-feishu/test/callback.mjs', {}],
  ['apps/channel-feishu/test/card.mjs', {}],
  ['apps/channel-feishu/test/session.mjs', {}],
  ['apps/console/test/http-v1.mjs', {}],
  ['apps/console/test/memory-rrf.mjs', {}],
  ['apps/console/test/up-feishu.mjs', {}],
  // attach.mjs 白盒（轮二十二）：清子进程 NODE_OPTIONS 后 up-feishu ⑱⑱b⑲⑳㉒㉓㉔ 只靠注入守的能力全部零守，改由此件直调守
  ['apps/console/test/attach-unit.mjs', {}],
  ['apps/mcp/test/mcp-shell.mjs', {}],
  ['apps/bridge/test/m35.mjs', { SOFAGENT_CONFLICT_THRESHOLD: '0.5' }],
];
const TIMEOUT_MS = 120_000;

// 复制宿主 env 再删 token 密钥：不污染父进程，也不让密钥漏进子进程。
// 钉 NODE_ENV=test：channel-feishu 的 resolveBase 在生产态只收 https://（SOF-R2-08），
// 测试件用 http://127.0.0.1 本机 mock，须显式以测试态跑——单跑各件时由各件自设同值。
const baseEnv = { ...process.env, NODE_ENV: 'test' };
delete baseEnv.SOFAGENT_TOKEN_SECRET;

// R2-R1-06 自测守卫：末行读数必须来自 stdout——子进程 stderr 注入残缺堆栈 `}`，
// 取行结果仍应为 stdout 摘要行（此前 last 仅展示，回退拼接不改任何套件 rc，无断言钉死）。
// R3-O-2 反向对照：stderr 末行须是 `}` 且与 stdout 摘要不同，证明守卫取的是 stdout 而非回落分支；
// 若取行被改成 stderr 优先，本断言即红。
const probe = spawnSync(
  process.execPath,
  ['-e', "process.stdout.write('14/14 绿'); process.stderr.write('}')"],
  { encoding: 'utf8' }
);
const probeOut = (probe.stdout || '').trim();
const probeLast = probeOut.split('\n').at(-1) || (probe.stderr || '').trim().split('\n').at(-1) || '';
const probeErrLast = (probe.stderr || '').trim().split('\n').at(-1) || '';
if (probeLast !== '14/14 绿' || probeErrLast !== '}' || probeErrLast === probeLast) {
  console.error(`末行读数守卫失败：stdout=${JSON.stringify(probeLast)} stderr=${JSON.stringify(probeErrLast)}（应来自 stdout 摘要行）`);
  process.exit(1);
}

const rows = [];
for (const [file, extra] of SUITE) {
  const abs = path.join(ROOT, file);
  const started = Date.now();
  const r = spawnSync(process.execPath, [abs], {
    cwd: ROOT,
    env: { ...baseEnv, ...extra },
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
  });
  const rc = r.status ?? (r.signal ? 124 : 1); // 超时或被信号杀 → 124（与 coreutils timeout 对齐）
  // 末行读数只取 stdout：各套件的摘要行都由 console.log 打在 stdout；子进程内服务端兜底的
  // console.error 栈（如 closed-db 请求）落在 stderr，末行是堆栈 `}`，混进来会盖住真实摘要。
  // stdout 为空时才回落 stderr 末行（崩溃早于任何日志的情形）。
  const out = (r.stdout || '').trim();
  const last = out.split('\n').at(-1) || (r.stderr || '').trim().split('\n').at(-1) || '';
  rows.push({ file, rc, last, ms: Date.now() - started });
  console.log(`${rc === 0 ? '✓' : '✗'} ${file} · rc=${rc} · ${rows.at(-1).ms}ms`);
  console.log(`    ${last}`);
}

// rc=3 = not-measured（判据在本环境不可判，fail-closed 退 3）：单列未判，不计红，不盖过真红。
const failed = rows.filter((r) => r.rc !== 0 && r.rc !== 3);
const nm = rows.filter((r) => r.rc === 3);
const red = failed.length;
const green = rows.length - red - nm.length;
if (red > 0) console.log(`\n红件：${failed.map((r) => r.file).join(' · ')}`);
if (nm.length > 0) console.log(`未判（NM）：${nm.map((r) => r.file).join(' · ')}`);
// 末行恒打 `${green}/${rows.length} 绿`（有红加红、有未判加未判）：缺依赖退 3 的件不许被「20/20 绿」盖掉。
console.log(`\n${green}/${rows.length} 绿${red ? ` · ${red} 红` : ''}${nm.length ? ` · ${nm.length} 未判` : ''}`);
process.exit(red > 0 ? 1 : nm.length > 0 ? 3 : 0);

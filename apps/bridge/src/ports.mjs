// apps/bridge/src/ports.mjs · 三个对外端口：gate.check · ledger.append · ontology.source
// 为什么单独一层：动作语义 · CAS · 错误码与外壳无关。M1 只交 HTTP 壳，MCP 壳与 plugin 壳
//   将来装在同一组端口上，调用方（lib.mjs）零改动。判据 11 的「换实现 lib.mjs 零改动」就是这条的守门。
// 形态：签名固定 · 默认实现可跑 · 实现由环境变量切换：
//   SOFAGENT_GATE_IMPL      gate  【stub（默认）· http · cli（直连 s1a 命令行）】
//   SOFAGENT_LEDGER_IMPL    ledger【local（默认；append 写账 + seal 落链）】
//   SOFAGENT_ONTOLOGY_IMPL  ontology【json（默认）】
// 实现名拼错不静默落回默认：gate 返 allow=false + GATE_UNAVAILABLE（fail-closed），
//   ledger / ontology 直接抛错（拼错等于把落账或本体关掉，必须显式失败）。
// 每端口同时导出 JSON Schema（schemas）：input 已由 apps/mcp 壳消费生成工具描述，output 未接入 MCP tools/list 下发。

import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { postEgress as egressPost } from './egress-gate.mjs';

const ENV_OF = {
  gate: 'SOFAGENT_GATE_IMPL',
  ledger: 'SOFAGENT_LEDGER_IMPL',
  ontology: 'SOFAGENT_ONTOLOGY_IMPL',
};

// ── gate：交接前的门控。stub 放行；http 走远端门控，不可达即 fail-closed ─────────
// check() 是异步的：远端门控必然走网络；只有写路径等它，读接口不经过这里。
const gateStub = {
  name: 'stub',
  async check() {
    return {
      allow: true,
      code: 'GATE_STUB',
      reason: 'stub 实现不做判定（真实门控在 M1.5 接 s1a）',
      retryable: false,
      trace: { impl: 'stub', provider: 'stub', calls: 1 },
    };
  },
};

/** 子进程 stdout / stderr 各自上限（4 MiB）：超限即杀，防判定件刷屏把宿主内存吃光 */
const MAX_BUFFER = 4 * 1024 * 1024;

/**
 * 跑一次子进程（异步，禁 spawnSync）：返回 { code, stdout, stderr, timedOut, overflow, truncated }
 * overflow=true：stdout 或 stderr 超 MAX_BUFFER，已 SIGKILL；调用方按「不可重试的不可用」处理（不是超时、不是拒办）。
 * truncated=true：stdout/stderr 读满 MAX_BUFFER 上限（含恰好读满）；输出可能被截断，残缺结果不可判（N4）。
 */
function runNode(args, { env = process.env, cwd = process.cwd(), timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let overflow = false;
    let truncated = false;
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut, overflow, truncated });
    };
    const take = (which) => (d) => {
      if (overflow) return;
      const next = (which === 'out' ? stdout : stderr) + d;
      if (next.length >= MAX_BUFFER) {
        // 读满缓冲上限即判截断：尾部判定可能已被丢弃，不得据前半段输出放行（N4）
        overflow = true;
        truncated = true;
        if (which === 'out') stdout = next.slice(0, MAX_BUFFER);
        else stderr = next.slice(0, MAX_BUFFER);
        child.kill('SIGKILL');
        return;
      }
      if (which === 'out') stdout = next;
      else stderr = next;
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', take('out'));
    child.stderr.on('data', take('err'));
    child.on('error', (e) => {
      stderr += String(e.message);
      finish(-1);
    });
    child.on('close', (code) => finish(code));
  });
}

/** 给任何 gate 实现补 trace：判定件调用次数与 provider 名必须显式可见 */
function withTrace(name, impl) {
  return {
    name,
    async check(input, opts) {
      const r = await impl.check(input, opts);
      return { ...r, trace: r.trace ?? { impl: name, provider: name, calls: 1 } };
    },
  };
}

// R19/R20/R21：超时上限值域闸——有限正整数；上界取 32-bit signed 上限（AbortSignal.timeout 按 32 位有符号解析，
// 超过 2147483647 会触发 TimeoutOverflowWarning 并被钳到 1ms，合法超大配置反被误判不可达）。
// 非法（''/非数/0/负/超界/Infinity/NaN/hex/指数/符号/空白/前导零）返 null，由支 fail-closed
const GATE_TIMEOUT_MAX_MS = 2147483647;
function parseGateTimeoutMs(raw, fallback = 2000) {
  if (raw === undefined || raw === null) return fallback;
  let n;
  if (typeof raw === 'number') n = raw;
  // R20/R21：严格十进整数字面量——拒 hex（0x10）、指数（1e3）、前导加号、两侧空白、前导零（'007'）；
  // 只认无前导零的 0-9 串再做范围闸（'0' 由范围闸拒）
  else if (typeof raw === 'string' && /^(0|[1-9][0-9]*)$/.test(raw)) n = Number(raw);
  else return null;
  if (!Number.isInteger(n) || n < 1 || n > GATE_TIMEOUT_MAX_MS) return null;
  return n;
}

const gateHttpInner = {
  name: 'http',
  async check(input, opts = {}) {
    const url = opts.url ?? process.env.SOFAGENT_GATE_URL;
    const timeoutMs = parseGateTimeoutMs(opts.timeoutMs ?? process.env.SOFAGENT_GATE_TIMEOUT_MS);
    if (!url) {
      // R22/N-2：缺 URL 属部署配置缺失，即时重试不改变结果 → 稳定故障不可重试；env 键名进日志，回执不回显配置串
      console.error('门控 http 支缺 SOFAGENT_GATE_URL（SOFAGENT_GATE_IMPL=http）');
      return { allow: false, code: 'GATE_UNAVAILABLE', reason: '门控地址未配置（http 支缺门控服务地址）', retryable: false };
    }
    if (timeoutMs === null) {
      // R19：超时配置非法属稳定故障，fail-closed 且不可重试；原值进日志，不回显配置串
      console.error('门控超时配置非法: SOFAGENT_GATE_TIMEOUT_MS=', process.env.SOFAGENT_GATE_TIMEOUT_MS);
      return { allow: false, code: 'GATE_UNAVAILABLE', reason: '门控超时配置非法（须为正整数）', retryable: false };
    }
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'manual',
      });
      if (!res.ok) {
        // R18/R19/R20：403 否决分流 GATE_DENY（403 · 不可重试）；3xx 与 4xx 除 429 为稳定故障 → UNAVAILABLE 不可重试；
        // 429 与 5xx 为瞬时故障 → UNAVAILABLE 可重试。上游状态/原文进日志；code/reason 自由文本不进回执
        console.error(`门控 HTTP 非 2xx: status=${res.status}`);
        if (res.status === 403) {
          return { allow: false, code: 'GATE_DENY', reason: '门控判定否决（veto）', retryable: false };
        }
        const stableFault = (res.status >= 300 && res.status < 400) || (res.status >= 400 && res.status < 500 && res.status !== 429);
        // R21：稳定故障不可重试，reason 去掉「请稍后重试」暗示；瞬时故障（429/5xx）保留重试文案
        return { allow: false, code: 'GATE_UNAVAILABLE', reason: stableFault ? '门控服务不可达' : '门控服务不可达，请稍后重试', retryable: !stableFault };
      }
      const v = await res.json();
      if (typeof v?.allow !== 'boolean') throw new Error('回执缺 allow');
      // R17：http 支与 cli 支同口径——code 只取受控枚举，reason 用固定文案；上游 v.code / v.reason 自由文本不进回执，细节进日志
      console.error(`门控 http 上游回执: code=${v.code ?? '(缺)'} reason=${v.reason ?? '(缺)'} retryable=${String(v.retryable)}`);
      return {
        allow: v.allow,
        code: v.allow ? 'GATE_ALLOW' : 'GATE_DENY',
        reason: v.allow ? '门控放行' : '门控判定否决（veto）',
        retryable: false,
        // W-GATE：仅上游回执显式携带 gate_route === 'ask' 时透传；其余族（含缺字段）一律不带。
        ...(v.gate_route === 'ask' ? { gate_route: 'ask' } : {}),
      };
    } catch (e) {
      // fail-closed：门控连不上就不放行（静默 fail-open 等于门控形同虚设）
      // R5-S-3：异常名/文本不进回执；固定文案对外，细节进服务端日志
      console.error(e);
      return { allow: false, code: 'GATE_UNAVAILABLE', reason: '门控服务不可达，请稍后重试', retryable: true };
    }
  },
};

const gateHttp = withTrace('http', gateHttpInner);

// ── gate.cli：直连 s1a 命令行（s1a 仓内零 HTTP server，不做薄壳）──────────────────
// 六个约束（卡 §⑧.0，缺一条即 FAIL）：rc=2 按 stdout 分流 · stdout 不 JSON.parse ·
// 启动探测防假 s1a · 三个 env 任一缺 fail-closed · async + spawn · 超时按不可达。
// code 缺省 GATE_UNAVAILABLE；参数形态错（以 - 开头的注入面）给 INVALID_ARG——那是调用方的错，不是门控不可用
const UNAVAILABLE = (reason, retryable = true, code = 'GATE_UNAVAILABLE') => ({
  allow: false,
  code,
  reason,
  retryable,
  trace: { impl: 'cli', provider: 'unavailable', calls: 0 },
});

let cliProbe = null;

/** 启动探测：`node <bin> --version` rc=0 且回版本号才认作 s1a（退 0 的非 s1a 不得放行） */
function probeS1a(bin, env, timeoutMs) {
  if (cliProbe) return cliProbe;
  cliProbe = runNode([bin, '--version'], { env, timeoutMs }).then((r) => {
    const v = (r.stdout || '').trim();
    return r.code === 0 && /^\d+\.\d+\.\d+/.test(v);
  });
  return cliProbe;
}

/** 从 s1a 的人读 stdout 里取 provider（没有就标 s1a-cli，不冒充真件名） */
function providerOf(stdout) {
  const m = String(stdout).match(/^provider=(\S+)$/m);
  return m ? m[1] : 's1a-cli';
}

/** ANSI 转义序列（CSI 颜色/光标 + 两字符字符集转义）：标记解析前先剥，防颜色包裹骗过匹配 */
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;:?]*[ -\/]*[@-~]|[()][0-9A-Za-z]|[@-_])/g;

/** 规范判定令牌：`key=value` 形态（键名字母/下划线开头，值不含空白）；标记只从这类行提取 */
const TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_]*=\S+$/;
/** 规范 verdict 令牌：`verdict=<值>`（大小写不敏感匹配键名；正面 pass 严格只认小写 `pass`） */
const VERDICT_VALUE_RE = /^verdict=(\S+)$/i;
/** 行内 verdict 令牌（大小写不敏感；信息前缀掩埋行 / route 混合行同样纳入否决面） */
const VERDICT_EMBED_RE = /\bverdict=(\S+)/gi;
/** 否决族近形：折小写后以 reject / veto / block / den 起头（rejected、blocked、deny、denied 等同收）；abstain 不在内 */
const REJECT_FAMILY_RE = /^(reject|veto|block|den)/;
function isRejectValue(value) {
  return REJECT_FAMILY_RE.test(String(value || '').toLowerCase());
}

/**
 * 信息前缀行：剥掉前缀后对余段做否决令牌全扫（reject/veto/blocked 进否决面，否决优先）。
 * 此处扫到的 `verdict=pass` **不算正面标记**——pass 仍只从规范 key=value 令牌行取（N2 守护：
 * 散文行 / JSON 串里的 verdict=pass 不得放行）。纯信息文本（如 `warn: ratelimit uncalibrated`）
 * 不含 verdict= 令牌，不会被误判为否决。
 */
const INFO_SCAN_PREFIX = ['warn:', 'split:', 'note:', 'postgate:', 'egress:', 'pregate:', 'twohop:', 'top1='];

/** 剥 ANSI 转义 / 尾随 CR / 首尾空白，并规范化等号两侧空白（含制表符） */
function normalizeVerdictLine(rawLine) {
  return rawLine.replace(ANSI_ESCAPE_RE, '').replace(/\r+$/, '').trim().replace(/\s*=\s*/g, '=');
}

/**
 * 逐行解析 s1a 判定输出（stdout 与 stderr 同口径纳入，N3）。fail-closed 口径：
 *  - 正面标记必须位于规范 key=value 行：JSON 串 / 引号 / 散文行内出现的 verdict=pass 不算（N2）；
 *  - 否决面另扫信息前缀掩埋行：`warn:/split:/note:/postgate:/egress:/pregate:/twohop:/top1=`
 *    剥前缀后余段出现 reject/veto/blocked 即进否决面（FAM-R2-01 · R3-S2-01）；
 *  - 同一行可带多个判定令牌：同行既出 pass 又出 reject/veto/blocked 时否决优先，与出现顺序无关（N1）；
 *  - 否决面做大小写归一 + 近形族覆盖（R5-R1-02）；正面 pass 仍严格只认小写 `pass`。
 * 返回 { hasPass, hasReject }。
 */
function parseVerdictMarks(...streams) {
  let hasPass = false;
  let hasReject = false;
  for (const stream of streams) {
    for (const rawLine of String(stream || '').split('\n')) {
      const line = normalizeVerdictLine(rawLine);
      if (!line) continue;
      // 引号 / 花括号行：自由文本或 JSON 串，行内 verdict=... 不提取为标记
      if (/["'{}]/.test(line)) continue;
      const tokens = line.split(/[\s;]+/);
      if (tokens.every((token) => TOKEN_RE.test(token))) {
        for (const token of tokens) {
          const m = token.match(VERDICT_VALUE_RE);
          if (!m) continue;
          // 正面 pass 严格只认小写 `pass`；大写/近形不得设正面标记。否决面做大小写归一 + 近形族覆盖。
          if (m[1] === 'pass') hasPass = true;
          else if (isRejectValue(m[1])) hasReject = true;
        }
        continue;
      }
      // 非规范行：仅信息前缀行剥前缀后扫否决令牌；前缀行内的 pass 不设正面标记
      const prefix = INFO_SCAN_PREFIX.find((p) => line.startsWith(p));
      if (!prefix) continue;
      for (const hit of line.slice(prefix.length).matchAll(VERDICT_EMBED_RE)) {
        if (isRejectValue(hit[1])) hasReject = true;
      }
    }
  }
  return { hasPass, hasReject };
}

/**
 * verdict 令牌面宽扫：任一行（混合行 / 信息前缀行 / 引号花括号行，按原始行）出现过
 * `verdict=<值>`（含 `verdict=abstain`）即算 verdict 面。仅用于判定「是否需要 judgment 锚点」，
 * 不作为正面放行标记（正面 pass 仍只认规范 key=value 令牌行，N2 守护不变）。
 */
const VERDICT_ANYWHERE_RE = /\bverdict=\S+/i;
function hasAnyVerdictToken(...streams) {
  return streams.some((stream) => String(stream || '').split('\n').some((line) => VERDICT_ANYWHERE_RE.test(line)));
}

/** 规范 route 行：剥 ANSI/CR/trim 后唯一匹配 `route: <值>`；引号/花括号行（JSON 串/自由文本）不算 */
const ROUTE_LINE_RE = /^route:\s*(\S.*?)\s*$/;
/** 判定落锚行：`judgment: <id>`（真 s1a 通过通路末行留痕） */
const JUDGMENT_LINE_RE = /^judgment:\s*\S/;
/** ULID：26 位 Crockford base32 大写（字符集去 I/L/O/U）；route 兜底通路的合法终端锚点 */
const ULID_RE = /[0-9A-HJKMNP-TV-Z]{26}/;
const JUDGMENT_ULID_RE = new RegExp(`^judgment:\\s*(${ULID_RE.source})\\s*$`);
/** Crockford base32 字母表（与 s1a task-writer.js 同表）；ULID 前 10 位 = 48 位毫秒时间戳大端，后 16 位随机 */
const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** 时间戳合理性窗口：不早于 epoch、不晚于 now + 7 天（桥侧只做形状/时间合理性；链上归属互证仍属有界外） */
const ULID_FUTURE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
function decodeUlidTimestamp(ulid) {
  let ts = 0;
  for (let i = 0; i < 10; i += 1) {
    const idx = CROCKFORD_ALPHABET.indexOf(ulid[i]);
    if (idx < 0) return null;
    ts = ts * 32 + idx;
  }
  return ts;
}
function ulidTimestampPlausible(ulid) {
  const ts = decodeUlidTimestamp(ulid);
  return ts !== null && ts > 0 && ts <= Date.now() + ULID_FUTURE_WINDOW_MS;
}

/** 已知 route 值：归一（折叠空白）后必须精确等值；未知后缀/注释/粘连/近形一律 fail-closed。
 *  取值面对齐真 s1a `gate/route.js` · `gate/dispatch.js` · `gate/request.js` 实际发出的 route 行 */
const ROUTE_PASS_THROUGH = 'pass-through local';
const ROUTE_LOCAL = 'local';
const ROUTE_SHADOW_LOCAL = 'shadow→local';
const ROUTE_RATE_LIMITED = 'rate-limited';
const ROUTE_ASK = 'ask→awaiting_human';
const ROUTE_ASK_ALREADY = 'ask→awaiting_human (already)';
const ROUTE_BLOCKED_HUMAN = 'blocked→human';

function classifyRouteValue(raw) {
  const value = String(raw || '').replace(/\s+/g, ' ').trim();
  if (value === ROUTE_PASS_THROUGH || value === ROUTE_LOCAL || value === ROUTE_SHADOW_LOCAL) return 'passThrough';
  if (value === ROUTE_RATE_LIMITED) return 'defer:rate-limited';
  if (value === ROUTE_ASK || value === ROUTE_ASK_ALREADY) return 'defer:ask';
  if (value === ROUTE_BLOCKED_HUMAN) return 'deny';
  return null;
}

/** 解析一条 route 行的分段：剥嵌套 `route:` 前缀、剔除行内 verdict 令牌后逐段归类 */
function routeSegments(line) {
  const m = line.match(ROUTE_LINE_RE);
  if (!m) return null;
  let remainder = m[1].replace(VERDICT_EMBED_RE, ' ');
  return remainder.split(';').map((seg) => seg.replace(/^route:\s*/, '').replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/**
 * 解析规范 route 行（stdout + stderr 同口径，与 verdict 侧 N3 对齐）。
 * R3-R1-01：route 行内夹带的否决令牌纳入否决面（pass 不抵否决）；同行第二条 route（`;` 分隔，
 *           可再带嵌套 `route:` 前缀）一并解析。
 * R3-R1-02：route 值归一后必须精确命中已知族；夹带未识别段的行不按前缀直通（tainted，仅挡 route 兜底）。
 * repeated：同族（passThrough / rate-limited / ask）route 重复出现（真 s1a 一条通路只留一条 route 行），
 *           按伪造留痕形态 fail-closed。
 * 多 route 行并存时保守优先：defer 压过 pass-through（见 check 内裁决顺序）。
 * 返回 { passThrough, defer, count, hasReject, tainted, repeated }。
 */
function parseRouteMarks(...streams) {
  let passThrough = false;
  let defer = null;
  let count = 0;
  let hasReject = false;
  let tainted = false;
  let repeated = false;
  const seenFamilies = new Set();
  for (const stream of streams) {
    for (const rawLine of String(stream || '').split('\n')) {
      const line = normalizeVerdictLine(rawLine);
      if (!line) continue;
      if (/["'{}]/.test(line)) continue;
      const segments = routeSegments(line);
      if (!segments) continue;
      count += 1;
      const embedded = [...line.matchAll(VERDICT_EMBED_RE)];
      for (const hit of embedded) {
        if (isRejectValue(hit[1])) hasReject = true;
      }
      if (embedded.length > 0) tainted = true; // route 行夹带 verdict 令牌本身即异常混合形态
      for (const segment of segments) {
        const kind = classifyRouteValue(segment);
        if (kind) {
          if (seenFamilies.has(kind)) repeated = true;
          seenFamilies.add(kind);
        }
        if (kind === 'passThrough') passThrough = true;
        else if (kind === 'defer:rate-limited') defer = 'rate-limited';
        else if (kind === 'defer:ask') defer = 'ask→awaiting_human';
        else if (kind === 'deny') hasReject = true;
        else tainted = true;
      }
    }
  }
  return { passThrough, defer, count, hasReject, tainted, repeated };
}

/** 信息尾随行前缀：真 s1a 留痕里锚点行之后可能尾随的结构化日志位，锚点自尾向前回跳这些行再认定 */
const INFO_TRAILER_PREFIX = ['warn:', 'postgate:', 'egress:', 'pregate:', 'twohop:', 'split:', 'top1=', 'note:'];
function isInfoTrailer(line) {
  return INFO_TRAILER_PREFIX.some((p) => line.startsWith(p));
}

/** 规范 verdict 令牌行上的可识别值：pass 或否决族；abstain 等其它值不构成 verdict 锚点 */
function isRecognizedVerdictToken(token) {
  const m = token.match(VERDICT_VALUE_RE);
  return Boolean(m) && (m[1] === 'pass' || isRejectValue(m[1]));
}

/**
 * 终端判定锚点（N4a 桥侧收口：子进程提前退出致管道残缺，父侧 close rc=0、无截断标记）。
 * 判据：输出以换行结尾；自尾向前跳过信息尾随行后，最近一条非信息行是完整规范行——
 * verdict 令牌行 / `judgment: <ULID>` / 已知族 route 行之一。
 * 两遍：先找 judgment 锚点（可回跳 note 等全部信息尾随行）；再找 verdict / route 锚点，
 * 此时 `note:` 散文尾行阻断回跳（防头 pass + 散文 note 尾行被放行）。
 * 返回 { kind: 'verdict' | 'judgment' | 'judgment-bad' | 'route', ulid? }；
 * `judgment-bad` 为 judgment 行 id 形不对（非 26 位 Crockford 大写 / 时间戳不合理）；
 * 残缺形态（无换行、末行撕裂、JSON/散文、未知族 route）返回 null。
 */
function findJudgmentAnchor(lines) {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (/["'{}]/.test(line)) return null;
    if (isInfoTrailer(line)) continue;
    const ulidHit = line.match(JUDGMENT_ULID_RE);
    if (ulidHit && ulidTimestampPlausible(ulidHit[1])) return { kind: 'judgment', ulid: ulidHit[1] };
    if (JUDGMENT_LINE_RE.test(line)) return { kind: 'judgment-bad' };
  }
  return null;
}

function findOtherAnchor(lines) {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (/["'{}]/.test(line)) return null;
    // note: 自由文本散文行：阻断 verdict / route 锚点回跳（v2 fail-closed 守护不变）
    if (line.startsWith('note:')) return null;
    if (isInfoTrailer(line)) continue;
    const segments = routeSegments(line);
    if (segments) return segments.length > 0 ? { kind: 'route' } : null;
    const tokens = line.split(/[\s;]+/);
    if (tokens.every((t) => TOKEN_RE.test(t)) && tokens.some(isRecognizedVerdictToken)) return { kind: 'verdict' };
    return null;
  }
  return null;
}

function terminalAnchor(stdout) {
  const raw = String(stdout || '');
  if (!raw.endsWith('\n')) return null;
  const lines = raw.split('\n').map((l) => normalizeVerdictLine(l)).filter(Boolean);
  return findJudgmentAnchor(lines) ?? findOtherAnchor(lines);
}

/**
 * 子进程 env 白名单（SOF-R2-04）：只透传 s1a 真正需要的几项，**不透传 `SOFAGENT_TOKEN_SECRET` / `FEISHU_APP_SECRET`**
 * 等宿主密钥——此前 `{ ...process.env }` 把整个宿主环境（含 token 密钥、飞书 app secret）整包递给判定件，
 * 判定件（或它拉起的任何子进程）一行 `process.env.SOFAGENT_TOKEN_SECRET` 就能把签名密钥读走。
 * 白名单外的变量一律不给；要加新项须在此显式列出，不回落到「全部透传」。
 * `S1A_GATE_PROVIDER` / `S1A_DECIDER_CMD` / `S1A_DECIDER_WEIGHTS` 三键是 self 档判定配置：宿主配了就原样
 * 透传给 s1a 子进程，没配就不出现；`S1A_HOME` / `S1A_CRITERIA_DIR` 仍由 `childEnv(extra)` 的 extra 覆盖，不走宿主值。
 * **seal 的钥不进本白名单**：`SEAL_HMAC_KEY` 与 `SEAL_HMAC_KEY_FILE` 只在 `seal()` 端口经 `extra` 显式递给 seal 子进程——
 * 白名单是 gate.cli（s1a）与 seal 两路共用的，钥文件路径若列进来，s1a 子进程（同 uid）`readFileSync` 就能把钥全文读走。
 * The three S1A_* keys carry the self-tier decider config and pass through only when set;
 * S1A_HOME / S1A_CRITERIA_DIR are still overridden via childEnv(extra), never taken from the host.
 * Seal's key never enters this shared allowlist: SEAL_HMAC_KEY / SEAL_HMAC_KEY_FILE are passed only via `seal()`'s `extra`.
 */
const CHILD_ENV_KEYS = Object.freeze(['PATH', 'HOME', 'LANG', 'S1A_HOME', 'S1A_CRITERIA_DIR', 'SOFAGENT_S1A_BIN',
  'S1A_GATE_PROVIDER', 'S1A_DECIDER_CMD', 'S1A_DECIDER_WEIGHTS', 'S1A_GATE_STATE_ENABLED']);

function childEnv(extra = {}) {
  const env = {};
  for (const k of CHILD_ENV_KEYS) {
    // 空串 / 纯空白视同未配置（S-5）：`S1A_GATE_PROVIDER=''` 若原样透传，子进程侧对「空串」的解读不一
    // （有的当 self、有的当 stub）；宿主没配就不出现，子进程只见到「有值 / 无键」两态。
    // 纯空白（`' '`）同样视同未配置：seal 对空白 `SEAL_HMAC_KEY` 会静默走无签名降级链，透传等于把「配了钥」
    // 变成「看似配了实则没签」。
    // 只管白名单路径；extra 是调用方显式给的，原样合并不动。
    // Empty / whitespace-only string counts as unset (S-5) on the allowlist path only; `extra` is explicit caller intent.
    if (process.env[k] !== undefined && process.env[k].trim() !== '') env[k] = process.env[k];
  }
  return { ...env, ...extra };
}

/** 以 `-` 开头的值在命令行里会被当旗标（`--task -rf` 之类）：这类值不许进 argv */
const looksLikeFlag = (v) => typeof v === 'string' && v.startsWith('-');

const gateCli = {
  name: 'cli',
  async check(input, opts = {}) {
    const bin = (process.env.SOFAGENT_S1A_BIN || '').trim();
    const home = (process.env.SOFAGENT_S1A_HOME || '').trim();
    const criteria = (process.env.SOFAGENT_S1A_CRITERIA || '').trim();
    const timeoutMs = parseGateTimeoutMs(opts.timeoutMs ?? process.env.SOFAGENT_GATE_TIMEOUT_MS, 5000);
    if (timeoutMs === null) {
      // R20：超时配置非法属稳定故障，fail-closed 且不可重试；原值进日志，不回显配置串
      console.error('gate cli 超时配置非法: SOFAGENT_GATE_TIMEOUT_MS=', process.env.SOFAGENT_GATE_TIMEOUT_MS);
      return UNAVAILABLE('门控超时配置非法（须为正整数）', false);
    }

    // 四个 env 任一缺或 provider 非法：fail-closed，不回落 stub（R1-01/R2-01：漏配或链式/ stub 值都会让 s1a 走向桩档放行）
    const gateProv = (process.env.S1A_GATE_PROVIDER || '').trim();
    // L15 收紧：显式白名单全串锚定（禁 `/`、`..`、逗号、空白与别名），防 `deepseek/../x.js` 类值经桥方守卫
    // 后在 s1a `chainSpec` 落入 `.js` fallback 语法；`trim()` 已去首尾空白。
    // L15: full-string allowlist (no slash, dot-dot, comma, whitespace or aliases) so values like
    // `deepseek/../x.js` cannot pass the bridge and reach s1a's `.js` fallback chain syntax.
    const gateProvOk = gateProv !== '' && /^(self|remote|qwen|moark[A-Za-z0-9_-]*|deepseek[A-Za-z0-9_-]*)$/.test(gateProv);
    if (!bin || !home || !criteria || !gateProvOk) {
      // R23/R22-3：缺 env 属配置缺失稳定故障，不可重试；env 键名进日志，回执固定文案不带配置串
      console.error('cli 实现缺配置: SOFAGENT_S1A_BIN / SOFAGENT_S1A_HOME / SOFAGENT_S1A_CRITERIA / S1A_GATE_PROVIDER 未齐备（或非法/为 stub）');
      return UNAVAILABLE('cli 实现缺配置（s1a 命令行件 / 家目录 / 准则目录 / 判定件档未配置或非法/stub，不回落 stub）', false);
    }
    if (!fs.existsSync(bin)) {
      // R11：内部 bin 路径不进回执；细节进日志，GATE_UNAVAILABLE code 保留
      console.error(`s1a bin 不存在: ${bin}`);
      return UNAVAILABLE('s1a 可执行件不存在', false);
    }

    // remote 档四键（S1A_M3_AUTHORIZED / S1A_DECIDER_KEY / S1A_DECIDER_URL / S1A_DECIDER_MODEL）不进共享白名单，
    // 只经 extra 显式递 s1a 子进程；空串/纯空白视同未配置（与白名单路径同口径）。
    // `S1A_DECIDER_MODEL` 另加形态闸（S-4）：模型名进 System One 请求体 `{model}` 并参与 `weightsSha` 哈希，
    // 只许 `[A-Za-z0-9_.:-]{1,128}`——含换行/控制字符/超长的值视同未配置（不递给子进程），日志只点名键名不回显值。
    // 其余三键不加闸：KEY / URL 形态由 s1a 侧 remote.js 守（可见 ASCII / https），AUTHORIZED 只认 `'1'`。
    // The four remote-tier keys never enter the shared allowlist: they travel only via `extra`
    // to the s1a child, and empty / whitespace-only values count as unset (same rule as the allowlist path).
    // S1A_DECIDER_MODEL is additionally shape-gated (S-4): anything outside [A-Za-z0-9_.:-]{1,128} is treated as unset.
    const remoteExtra = {};
    for (const k of ['S1A_M3_AUTHORIZED', 'S1A_DECIDER_KEY', 'S1A_DECIDER_URL', 'S1A_DECIDER_MODEL']) {
      const v = process.env[k];
      if (v === undefined || v.trim() === '') continue;
      if (k === 'S1A_DECIDER_MODEL' && !/^[A-Za-z0-9_.:-]{1,128}$/.test(v)) {
        // S-4：形态非法视同未配置；键名进日志，值不回显
        console.error(`remote 档 ${k} 形态非法（须为 [A-Za-z0-9_.:-] 1–128 字符），视同未配置不递子进程`);
        continue;
      }
      remoteExtra[k] = v;
    }
    const env = childEnv({ S1A_HOME: home, S1A_CRITERIA_DIR: criteria, ...remoteExtra });
    if (!(await probeS1a(bin, env, timeoutMs))) {
      return UNAVAILABLE('启动探测失败：--version 未回版本号，不是 s1a', false);
    }

    const taskId = input.task_id ? String(input.task_id) : '';
    if (!taskId) return UNAVAILABLE('缺 task_id：s1a gate run 的 --task 必填', false);
    // 以 `-` 开头的 task_id / session_id 会被 s1a 的 argv 解析当成旗标（参数注入面）：按 INVALID_ARG 拒，不进 argv
    if (looksLikeFlag(taskId)) {
      // R11：内部 task id 不进回执；细节进日志，INVALID_ARG code 保留
      console.error(`task_id 旗标形态: ${JSON.stringify(taskId)}`);
      return UNAVAILABLE('task_id 不得以 - 开头', false, 'INVALID_ARG');
    }
    const sessionId = String(input.dsh_session_id ?? 'none');
    if (looksLikeFlag(sessionId)) {
      // R11：内部 session id 不进回执；细节进日志，INVALID_ARG code 保留
      console.error(`dsh_session_id 旗标形态: ${JSON.stringify(sessionId)}`);
      return UNAVAILABLE('dsh_session_id 不得以 - 开头', false, 'INVALID_ARG');
    }

    // RP-15 M2 · 先建后判（#5 裁 A）：s1a gate run 只认在册任务。主仓先幂等调 `s1a task ensure`
    // 建档（幂等键 = 桥方 task_id），再把回执里的 ULID 作为 gate run 的 --task 递下去；桥方不再
    // 假定调用方已预落 s1a 行。全部失败路径 fail-closed：细节只进 console.error，不回执、不打印
    // env / 密钥值 / 子进程 stdout 原文。
    // RP-15 M2 "ensure-then-judge": s1a gate run only accepts a registered task. The bridge first
    // calls `s1a task ensure` idempotently (key = bridge task_id), then passes the returned ULID
    // as gate run's --task. Every failure is fail-closed; details go to console.error only, never
    // to the receipt and never as raw env / key values / child stdout.
    const tenant = (process.env.SOFAGENT_S1A_TENANT || '').trim() || 't-default';
    const owner = 'sofagent';
    const domain = String(input.domain_id ?? '').trim();
    if (domain === '') return UNAVAILABLE('缺 domain_id：s1a task ensure 的 --domain 必填', false);
    // R2-01：domain_id / tenant 同样进 s1a 子进程 argv——以 `-` 开头会被 s1a argv 解析当成旗标（注入面），
    // 含 NUL 会让 spawn 同步抛 ERR_INVALID_ARG_VALUE（异常逃出 check，非结构化 fail-closed）。两者均在 ensure 前
    // 拦截：domain_id 属调用方入参错 → INVALID_ARG；tenant 来自宿主 env 属配置错 → 不归 INVALID_ARG 且不可重试。
    // 回执只给固定文案（不回显原值）；原值仅以 JSON.stringify 形态进 console.error。
    // R2-01: domain_id / tenant both reach the s1a argv. A leading `-` is parsed as a flag and a NUL byte makes
    // spawn throw synchronously (ERR_INVALID_ARG_VALUE); guard before ensure: bad domain_id is caller input
    // (INVALID_ARG), bad tenant is host config (fail-closed, not retryable, no INVALID_ARG). Receipts are fixed text.
    if (looksLikeFlag(domain)) {
      console.error(`domain_id 旗标形态: ${JSON.stringify(domain)}`);
      return UNAVAILABLE('domain_id 不得以 - 开头', false, 'INVALID_ARG');
    }
    if (/[\u0000]/.test(domain)) {
      console.error(`domain_id 含 NUL: ${JSON.stringify(domain)}`);
      return UNAVAILABLE('domain_id 含非法字符（NUL）', false, 'INVALID_ARG');
    }
    if (looksLikeFlag(tenant) || /[\u0000]/.test(tenant)) {
      console.error(`SOFAGENT_S1A_TENANT 非法形态: ${JSON.stringify(tenant)}`);
      return UNAVAILABLE('SOFAGENT_S1A_TENANT 非法（不得以 - 开头或含 NUL）', false);
    }
    const ensured = await runNode(
      [bin, 'task', 'ensure', '--tenant', tenant, '--owner', owner, '--idempotency-key', taskId, '--domain', domain, '--json'],
      { env, timeoutMs }
    );
    if (ensured.timedOut) return UNAVAILABLE(`s1a task ensure 超时（>${timeoutMs}ms）`);
    if (ensured.overflow || ensured.truncated) return UNAVAILABLE('s1a task ensure 输出被截断（fail-closed，不可重试）', false);
    if (ensured.code !== 0) {
      console.error('s1a task ensure 失败: rc=', ensured.code);
      return UNAVAILABLE('s1a task ensure 失败（fail-closed，不可重试）', false);
    }
    // ensure --json 回执单行 {"id":"<ULID>","inserted":bool}：取末个非空行解析，id 须为 26 位 Crockford
    // base32 大写 ULID 形态（与 s1a task-writer 同字符集）；形态不对一律 fail-closed，不拿畸形串作 --task。
    // Parse the last non-empty line; the id must be a 26-char Crockford-base32 uppercase ULID.
    let ensuredParsed = null;
    try {
      const lastLine = String(ensured.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean).at(-1);
      ensuredParsed = JSON.parse(lastLine);
    } catch {
      ensuredParsed = null;
    }
    if (!ensuredParsed || typeof ensuredParsed.id !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(ensuredParsed.id)) {
      return UNAVAILABLE('s1a task ensure 回执不可解析（fail-closed，不可重试）', false);
    }
    const s1aTaskId = ensuredParsed.id;

    const args = [
      bin,
      'gate',
      'run',
      '--task',
      s1aTaskId,
      '--input',
      JSON.stringify(input),
      '--session',
      sessionId,
      '--action',
      String(input.action_id ?? 'unknown'),
      '--actor',
      `${input.actor_kind ?? 'unknown'}:${input.actor_ref ?? 'unknown'}`,
    ];
    const r = await runNode(args, { env, timeoutMs });
    if (r.timedOut) return UNAVAILABLE(`s1a gate run 超时（>${timeoutMs}ms）`);
    // 输出截断（读满 4 MiB 上限，含溢出已杀）：残缺输出不可判，不得仅凭头部 pass 放行（N4）；这是环境病不是拒办，不可重试
    if (r.overflow || r.truncated) return UNAVAILABLE('s1a gate run 输出被截断（达 4 MiB 上限；残缺输出不可判，不可重试）', false);

    const trace = { impl: 'cli', provider: providerOf(r.stdout), calls: 1 };
    if (r.code === 0) {
      // rc=0  alone 不放行：必须带回 s1a 的正面判定标记 verdict=pass（与 s1a 自检 gate-locks 同口径）；
      // 无标记的退 0 输出按不可用 fail-closed、不可重试——退 0 的假 s1a / 坏实现不得凭空 stdout 过闸。
      // stderr 与 stdout 同口径纳入否决面（N3）：实测真 s1a 正常路径 stderr 为空，常规 warning 不进 stderr。
      const marks = parseVerdictMarks(r.stdout, r.stderr);
      const route = parseRouteMarks(r.stdout, r.stderr);
      const hasReject = marks.hasReject || route.hasReject;
      if (hasReject) {
        // 同一输出（stdout 或 stderr，含 route 混合行内嵌）出现否决族标记即否决优先：即便同流带 pass 也不放行（fail-closed）
        return { allow: false, code: 'GATE_DENY', reason: 's1a rc=0 但输出带否决标记（verdict 否决族 reject/veto/block/deny 起头；pass 不得抵消否决）', retryable: false, trace };
      }
      // 终端判定锚点（N4a）：输出被提前退出截断时末行撕裂/无换行/非规范判定行，残缺不可判，不得据头部 pass 放行。
      const anchor = terminalAnchor(r.stdout);
      if (!anchor) {
        return { ...UNAVAILABLE('s1a rc=0 但输出缺终端判定锚点（末行残缺/无换行/非规范判定行；残缺不可判，不可重试）', false), trace };
      }
      // 伪造留痕形态：同族 route 行重复出现（真 s1a 一条通路只留一条 route 行）；fail-closed 不放行。
      if (route.repeated) {
        return { ...UNAVAILABLE('s1a rc=0 · route 行重复出现（留痕形态异常；fail-closed，不可重试）', false), trace };
      }
      const judgmentOk = anchor.kind === 'judgment';
      // 锚点要求只绑 verdict 令牌面与 ask 族：verdict 面（任一行宽扫到 verdict=…，含 abstain）
      // 或 ask→awaiting_human 兜底才须见合法 judgment ULID。直通 / 限流是 s1a 早返回通路，
      // 按合同不落 judgment 行（实测 F3/F4），不套锚点要求，恢复按 route 族分流。
      const verdictAnywhere = hasAnyVerdictToken(r.stdout, r.stderr);
      const needsAnchor = verdictAnywhere || route.defer === 'ask→awaiting_human';
      if (marks.hasPass) {
        // verdict 令牌行优先于 route 归类（M03/F11 口径）：有正面判定标记即按 pass 放行。
        // 例外：pass 头与 pass-through route 混排、又无合法 judgment ULID 锚点时，按截断/伪造留痕 fail-closed。
        if (route.passThrough && !judgmentOk) {
          return { ...UNAVAILABLE('s1a rc=0 · verdict=pass 与 route 混排但缺合法 judgment: <ULID> 锚点（留痕形态异常；fail-closed，不可重试）', false), trace };
        }
        // 例外二（R4-R1-01）：pass 标记不得遮蔽 ask 族的锚点要求——ask 路由缺合法 ULID 锚点同样 fail-closed。
        // Exception 2: a pass mark must not mask the ask-family anchor requirement.
        if (route.defer === 'ask→awaiting_human' && !judgmentOk) {
          return { ...UNAVAILABLE('s1a rc=0 · verdict=pass 与 ask 路由混排但缺合法 judgment: <ULID> 锚点（留痕形态异常；fail-closed，不可重试）', false), trace };
        }
        return { allow: true, code: 'GATE_ALLOW', reason: 's1a rc=0 · verdict=pass', retryable: false, trace };
      }
      // verdict 面 / ask 族缺合法 judgment ULID 锚点 → 不可判，fail-closed 不可重试。
      if (needsAnchor && !judgmentOk) {
        return { ...UNAVAILABLE('s1a rc=0 · verdict 令牌面 / ask 族缺合法 judgment: <ULID> 锚点（残缺/伪造留痕不可判，不可重试）', false), trace };
      }
      // 无 verdict 标记：按规范 route 行分流（裁定①）。verdict 行存在时以 verdict 为准，故 route 只兜底无标记通路。
      if (route.defer) {
        // 限流退避是瞬时故障：退避后可再跑 → retryable:true。
        // 转人等待是稳定状态：任务不在可调度集（DISPATCHABLE={pending,running,blocked}），即时重试仍撞 rc=2
        // 「not dispatchable」，bridge/文档也没有路径把它搬走——「可重试」在这条路上是空头支票 → retryable:false。
        // 既有枚举里 GATE_DENY 语义为「审过了但不过，重试无用」（403 · retryable:false，见 ontology/ERROR-CODES.md §GATE_DENY），
        // 不匹配；唯一带 retryable:true 的门控拒办码是 GATE_UNAVAILABLE（503 · 可重试），故限流复用之，reason 内注明 route 族。
        const isAsk = route.defer === 'ask→awaiting_human';
        const deferReason = isAsk ? '转人等待（不可即时重试）' : '限流退避（可重试）';
        return {
          allow: false,
          code: 'GATE_UNAVAILABLE',
          reason: `s1a route: ${route.defer}（${deferReason}）`,
          retryable: !isAsk,
          trace,
          gate_route: isAsk ? 'ask' : 'rate_limited',
        };
      }
      if (route.passThrough && !route.tainted) {
        return { allow: true, code: 'GATE_ALLOW', reason: 's1a rc=0 · route: pass-through local', retryable: false, trace };
      }
      return { ...UNAVAILABLE('s1a rc=0 但 stdout 无 verdict=pass 正面标记、也无规范 route 行（fail-closed，不可重试）', false), trace };
    }
    if (r.code === 2) {
      const out = r.stdout || '';
      const err = r.stderr || '';
      // rc=2 同时是 veto 与运行错误：按 stdout 分流，不得一律当 deny。
      // gate: 行是门控侧状态/运行错误（如任务不在可调度集 not dispatchable）：非瞬时故障，即时重试不改变结果 → retryable:false。
      // R7-R6-03：判定件 stdout 的 gate: 行属上游文本，不进回执 reason；细节进日志，GATE_UNAVAILABLE code 与 retryable 保留。
      if (/^gate:/m.test(out)) {
        const gateLine = (out.match(/^gate:.*$/m) || [''])[0];
        console.error(`s1a gate: 行: ${gateLine}`);
        return { ...UNAVAILABLE('s1a 运行错误（不可即时重试）', false), trace };
      }
      // 否决标记在 stderr 同样参与否决（N3 同口径）
      if (/verdict=|veto/.test(out) || /verdict=|veto/.test(err)) {
        return { allow: false, code: 'GATE_DENY', reason: 's1a 判定否决（veto）', retryable: false, trace };
      }
      // R11：退出码不进回执；细节进日志，GATE_UNAVAILABLE code 保留
      console.error(`s1a rc=2 无 verdict / gate: 行: code=${r.code}`);
      return { ...UNAVAILABLE('s1a 判定输出残缺（fail-closed，不可重试）', false), trace };
    }
    // rc=1 / rc=3（用法错 / 崩溃族）：非瞬时故障，即时重试不改变结果 → retryable=false（与 rc=2 显式分支一致）
    // R11：退出码不进回执；细节进日志，GATE_UNAVAILABLE code 保留
    console.error(`s1a 退出码: ${r.code}（用法错按不可用处理）`);
    return { ...UNAVAILABLE('s1a 不可用（用法错按不可用处理）', false), trace };
  },
};

// ── ledger：交接落账。local 就是写 handoff_record 的那条 INSERT（同事务）─────────
const ledgerLocal = {
  name: 'local',
  /** 参数即 handoff_record 一行；SQL 只此一份，调用方不再自带一份 */
  append(db, rec) {
    db.prepare(
      `INSERT INTO handoff_record (receipt_id, seq, domain_id, task_id, object_ref,
         from_kind, from_ref, to_kind, to_ref, verdict, reason_code, summary, rule_digest,
         version_before, version_after, state_before, state_after, dispatched_at, ts, artifacts_json)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      rec.receipt_id,
      rec.seq,
      rec.domain_id,
      rec.task_id,
      rec.object_ref,
      rec.from_kind,
      rec.from_ref,
      rec.to_kind,
      rec.to_ref,
      rec.verdict,
      rec.reason_code ?? null,
      rec.summary,
      rec.rule_digest,
      rec.version_before,
      rec.version_after,
      rec.state_before,
      rec.state_after,
      rec.dispatched_at ?? null,
      rec.ts,
      rec.artifacts_json ?? null
    );
    return { ok: true, receipt_id: rec.receipt_id, seq: rec.seq };
  },

  /**
   * seal 落链：`<SEAL_BIN> record --event <json>` 把签字摘要作为一条显式事件写进 HMAC 链，
   * 前后各读一次 `trail --json`，只认「本次新增」（seq > 前读末条）的记录。
   * 不再走 `check --record`：check 只审 git diff，签字是运行时动作不产 diff，干净工作树上签字永远落不到链
   * （口径见 `changelog/v1/v1.0.0.md` §7）。record 不审 diff——有会话就落链，与工作区干净与否无关。
   * 兄弟仓只经这里被调用（lib.mjs 不直接碰 seal，换实现也不改调用方）。
   * seq 是 seal 自己账本的号，与 object_state.version 不是同一个数——不得互相冒充。
   * `record` 不产记录只可能是账本封存（rc=2）或运行错误（rc≠0），都按 SEAL_UNAVAILABLE；
   * fresh=0 的 SEAL_NO_RECORD 分支保留为兜底（rc=0 却无本事件记录，理论不该发生）。
   * 链状态以 `record --json` 回执的 `hmacSig` 为准：无钥降级链上为 null，回执 `verified_chain` 落
   * `unverifiable` 并带 `degraded:true`；trail header 的 `chain` 只在有签名时采信（它对纯降级链也判 ok）。
   * 后读按 seq + subject 双过滤：并发他签的记录 seq 也大于前读末条，不按主体过滤会把别人的签字圈进本次区间。
   * Writes the signing receipt as one explicit event via `record --event` (no `check --record`: it only
   * audits git diff, and a runtime signature never produces one). Only records newer than the
   * pre-write seq **and** carrying this event's subject count as this call's evidence; chain status
   * comes from the record receipt's `hmacSig`, never from the trail header alone.
   */
  async seal(input, opts = {}) {
    const bin = (process.env.SOFAGENT_SEAL_BIN || '').trim();
    const cwd = (process.env.SOFAGENT_SEAL_CWD || '').trim() || process.cwd();
    const timeoutMs = parseGateTimeoutMs(opts.timeoutMs ?? process.env.SOFAGENT_SEAL_TIMEOUT_MS, 5000);
    if (timeoutMs === null) {
      // R20：超时配置非法 fail-closed；原值进日志，不回显配置串（seal 回执口径无 retryable 字段）
      console.error('seal 超时配置非法: SOFAGENT_SEAL_TIMEOUT_MS=', process.env.SOFAGENT_SEAL_TIMEOUT_MS);
      return { ok: false, code: 'SEAL_UNAVAILABLE', verified_chain: 'unverifiable', reason: 'seal 超时配置非法（须为正整数）' };
    }
    if (!bin || !fs.existsSync(bin)) {
      return { ok: false, code: 'SEAL_UNAVAILABLE', verified_chain: 'unverifiable', reason: 'SOFAGENT_SEAL_BIN 未设置或不存在' };
    }
    try {
      fs.mkdirSync(cwd, { recursive: true });
    } catch {
      return { ok: false, code: 'SEAL_UNAVAILABLE', verified_chain: 'unverifiable', reason: 'seal 工作目录不可创建' };
    }
    // 子进程 env 白名单（R1-06）：与 gate.cli 路径同口径，只透传 seal 真需要的 SEAL_HMAC_KEY + PATH/HOME/LANG 等，
    // 不再 { ...process.env } 把 SOFAGENT_TOKEN_SECRET / FEISHU_APP_SECRET / FEISHU_ENCRYPT_KEY 整包递给 seal。
    // 钥的最低形状闸：`trim()` 后 `.length` < 16 码元（UTF-16 code unit，不是字节）视同未设——seal 对任何非空白串都照签并回 `verified_chain:'ok'`，
    // `abc` / `zz-not-hex!!` 这类畸形值透传出去等于让一个不是钥的东西冒充钥背书整条链。
    // 16 只是形状门槛，不是 HMAC-SHA256 的 32 字节推荐钥长；本仓不判断钥够不够随机、更不替宿主生成或改写钥，真正的钥由宿主密管。
    // 空串 / 纯空白同样视同未设（长度闸自然覆盖）。有值时传原值不传 trim 值（seal 自己 trim，主仓不替它改密钥）。
    // Minimum-shape gate, not a strength check: a trimmed SEAL_HMAC_KEY shorter than 16 code units (`.length`, UTF-16) counts as unset
    // and is not forwarded; when set, the raw value is passed through unchanged. 16 is a shape floor, not HMAC-SHA256's 32-byte
    // recommendation; the real key is owned by the host.
    const hmacKey = (process.env.SEAL_HMAC_KEY ?? '').trim();
    // 钥文件同路经 extra 递给 seal（不进共用白名单：白名单 gate.cli 也用，s1a 子进程不该知道 seal 的钥文件在哪）。
    // seal 解析序 KEY_FILE → KEY → 无（文件优先）；文件内容是否够长由 seal 读后自判，主仓不读文件、不替 seal 判钥。
    // 空串 / 纯空白视同未配（与白名单路径同口径）。
    // Key file travels the same way via `extra` (never the shared allowlist: gate.cli uses it too). seal resolves
    // KEY_FILE → KEY → none (file wins); the file's contents are seal's to judge — the host never reads it.
    const hmacKeyFile = (process.env.SEAL_HMAC_KEY_FILE ?? '').trim();
    const sealExtra = {};
    if (hmacKey.length >= 16) sealExtra.SEAL_HMAC_KEY = process.env.SEAL_HMAC_KEY;
    if (hmacKeyFile) sealExtra.SEAL_HMAC_KEY_FILE = process.env.SEAL_HMAC_KEY_FILE;
    const env = childEnv(sealExtra);
    /** seal 子进程 stderr 非空即进主进程日志（rc=0 时也打）：seal 对钥文件读取失败 / 空文件 / 回退等只在 stderr 告警，
     *  rc 仍 0——不透传等于「宿主配了钥文件，seal 读不到回退无钥」零提示。截头尾各 150 字（只截头会丢末行的回退结论），
     *  不回显钥值（钥文件路径是 seal 自己打的告警内容，原样透出；seal 从不把钥值写进 stderr）。 */
    const logSealStderr = (r, where) => {
      const err = String(r.stderr ?? '').trim();
      if (!err) return;
      const clipped = err.length > 300 ? `${err.slice(0, 150)}…（略 ${err.length - 300} 字）…${err.slice(-150)}` : err;
      console.error(`seal ${where} stderr: ${clipped}`);
    };

    /** 读一次 seal 账本（NDJSON：header + record*）；读不出来返回 null */
    const readTrail = async () => {
      const t = await runNode([bin, 'trail', '--json'], { env, cwd, timeoutMs });
      logSealStderr(t, 'trail');
      if (t.timedOut || t.code !== 0) return null;
      let header = null;
      const records = [];
      for (const l of String(t.stdout).split('\n').map((x) => x.trim()).filter(Boolean)) {
        try {
          const v = JSON.parse(l);
          if (v?.type === 'header') header = v;
          else if (v?.type === 'record' && Number.isInteger(v.seq)) records.push(v);
        } catch {
          /* trail --json 是 NDJSON；坏行跳过（不改写 seal 的账） */
        }
      }
      return { header, records };
    };

    // 前读末条 seq：只认 seq 严格大于它的记录是「本次」的——没有前读就会拿历史旧账冒充本次证据
    const before = await readTrail();
    if (!before) {
      return { ok: false, code: 'SEAL_UNAVAILABLE', verified_chain: 'unverifiable', reason: 'seal trail 读取失败（record 前）' };
    }
    const beforeLastSeq = before.records.at(-1)?.seq ?? 0;

    // 事件 = 签字回执摘要。surface/action 固定 approval/record；detail 带 approval_id / object_ref 等，
    // 末条记录据此可追溯到签的是哪张单。signer 作为 actor 入链。
    // Event = the signing receipt summary; `detail` carries the anchor fields so the trail record
    // traces back to the exact approval that was signed.
    const detail = JSON.stringify({
      approval_id: input?.approval_id ?? null,
      object_ref: input?.object_ref ?? null,
      task_id: input?.task_id ?? null,
      signer: input?.signer ?? null,
      outcome: input?.outcome ?? null,
      version: input?.version ?? null,
      evidence_digest: input?.evidence_digest ?? null,
    });
    const event = {
      surface: 'approval',
      action: 'record',
      subject: input?.approval_id ? `sign:${input.approval_id}` : `sign:${input?.task_id ?? 'unknown'}`,
      verdict: 'pass',
      detail,
      taskId: input?.task_id ?? undefined,
      actor: input?.signer ?? undefined,
    };
    // `--json` 让 record 在 stdout 末行回 NDJSON 回执（hmacSig 是链状态唯一可信来源，见下）；trail 行不写该字段
    const recorded = await runNode([bin, 'record', '--json', '--event', JSON.stringify(event)], { env, cwd, timeoutMs });
    logSealStderr(recorded, 'record');
    if (recorded.timedOut) {
      // 超时不等于没落——record 可能已写入链后才被杀，回执按「入链状态未知」说，不写「未入链」
      return { ok: false, code: 'SEAL_UNAVAILABLE', verified_chain: 'unverifiable', reason: 'seal record 超时（入链状态未知）' };
    }
    if (recorded.code !== 0) {
      // rc=2 是账本封存拒记，rc=1 是运行错误——都不是「落了链」。R12：退出码不进回执；细节进日志（stderr 已由 logSealStderr 打过），code 保留
      console.error(`seal record 退出码: ${recorded.code}`);
      return { ok: false, code: 'SEAL_UNAVAILABLE', verified_chain: 'unverifiable', reason: 'seal 记录未入链（不可用处理）' };
    }

    // 链状态以 record 回执的签名为准。`record --json` 回执 `hmacSig` 在无钥降级链上为 `null`
    // （trail 行不写该字段）；`trail --verify` 对纯降级链判 `ok`（它只验结构连续），所以只读 trail header
    // 会把「没签名」报成「链 ok」——第二条签字起就与真签名链同值，调用方无从分辨。
    // 回执解析不出来（stdout 非 JSON / 多行取末行失败）同样按降级链处理：宁报 unverifiable，不冒充已签。
    // Chain status comes from the record receipt's hmacSig, never from the trail header alone.
    let recordReceipt = null;
    try { recordReceipt = JSON.parse(String(recorded.stdout).trim().split('\n').at(-1)); } catch { recordReceipt = null; }
    const degraded = !(recordReceipt && typeof recordReceipt.hmacSig === 'string' && /^[0-9a-f]{32}$/.test(recordReceipt.hmacSig));

    const after = await readTrail();
    if (!after) {
      // record 已回 0 但后读失败——入链状态未知，不得写成「未入链」
      return { ok: false, code: 'SEAL_UNAVAILABLE', verified_chain: 'unverifiable', reason: 'seal trail 读取失败（record 后，入链状态未知）' };
    }

    // 只认「本次新增」且主体是本事件的记录：seq 严格大于前读末条，且 subject 等于本事件 subject。
    // 事件 `subject` 是 `sign:<approval_id>`，一次签字唯一；并发他签的记录 seq 也大于前读末条，
    // 不按主体过滤会把别人的签字圈进本次区间（两签 seal_link 区间互包）。
    // Filter by this event's subject as well as seq — a concurrent signature also lands above the pre-read seq.
    const fresh = after.records.filter((r) => r.seq > beforeLastSeq && r.subject === event.subject);
    if (fresh.length === 0) {
      // record 回 rc=0 却找不到本事件的记录：按主体过滤后这里也可能是「账本里有新记录但都不是本事件」——
      // 兜底不拿历史记录 / 他签记录充当本次证据。
      // 不设 reason：让调用方走通用降级口径（lib.mjs 侧以 sealed?.code 兜底）
      return {
        ok: false,
        code: 'SEAL_NO_RECORD',
        verified_chain: 'insufficient',
        note: 'seal record 回 0 但账本无本事件记录，历史记录不得充当本次证据',
        before_records: before.records.length,
        after_records: after.records.length,
      };
    }
    return {
      ok: true,
      seq_from: fresh[0].seq,
      seq_to: fresh.at(-1).seq,
      // 降级链（record 回执无签名）一律 unverifiable；有签名才读 trail header 的链读数
      verified_chain: degraded ? 'unverifiable' : (after.header?.chain ?? 'unverifiable'),
      degraded,
      record_count: after.header?.records ?? after.records.length,
      added: fresh.length,
      object_ref: input?.object_ref ?? null,
    };
  },
};

// ── ontology：本体来源。json 读调用方已装载的 export.json 产物 ──────────────────
const ontologyJson = {
  name: 'json',
  source(ontology) {
    if (!ontology) return { ok: false, code: 'ONTOLOGY_NOT_SET', reason: '本体未装载（sign 无法判收口动作）' };
    return {
      ok: true,
      source: ontology.source ?? '<inline>',
      object_types: [...ontology.objects.keys()],
      action_count: ontology.actions.size,
      schema_version: ontology.schema_version ?? 1,
    };
  },
};

const REGISTRY = {
  gate: { default: gateStub, impls: { stub: gateStub, http: gateHttp, cli: gateCli } },
  ledger: { default: ledgerLocal, impls: { local: ledgerLocal } },
  ontology: { default: ontologyJson, impls: { json: ontologyJson } },
};

const degraded = [];

function resolve(port) {
  const { default: def, impls } = REGISTRY[port];
  const requested = process.env[ENV_OF[port]];
  if (!requested) return def;
  const impl = impls[requested];
  if (Object.hasOwn(impls, requested)) return impl;

  // 拼错实现名不落回默认：gate 显式拒办（fail-closed），ledger / ontology 直接抛。
  const available = Object.keys(impls).join(' / ');
  degraded.push({ port, requested, used: null });
  if (port === 'gate') {
    return {
      name: `unknown:${requested}`,
      async check() {
        return {
          allow: false,
          code: 'GATE_UNAVAILABLE',
          reason: `未知的 gate 实现：${requested}（可用 ${available}）`,
          retryable: false,
        };
      },
    };
  }
  throw new Error(`未知的 ${port} 实现：${requested}（可用 ${available}）`);
}

/**
 * egress 端口（RP-17 M2）：业务出域面前先过 Gate 本机服务定档。
 * 单一实现：环回调 `POST /egress`；fail-closed 口径见 `egress-gate.mjs`。
 * 既有 `gate.check` 判定门控（SOFAGENT_GATE_URL 契约）与 seal record 链不变。
 */
const egressPort = {
  name: 'local',
  postEgress(input, opts = {}) {
    return egressPost(input, process.env, opts);
  },
};

/** 端口单例：实现选择发生在进程启动时一次，运行期不再变（换实现靠重启，不靠改代码） */
export const ports = {
  gate: resolve('gate'),
  ledger: resolve('ledger'),
  ontology: resolve('ontology'),
  egress: egressPort,
  /** 请求了不存在的实现名时在这里留痕（gate 走拒办，ledger / ontology 直接抛，都到不了这里继续跑） */
  degraded: () => degraded.slice(),
};

// 纯映射函数导出供仓内回归探针直调（R2-R1-04）：不依赖邻仓 s1a 即可钉死 route 值域与近形 fail-closed。
export { classifyRouteValue, parseRouteMarks };

// ── JSON Schema：input 供 MCP 壳生成工具描述；output 当前未接入 MCP tools/list 下发或运行时校验，线上出参以对账文档与实跑回包为准 ──
const S = (type, extra = {}) => ({ type, ...extra });

export const schemas = {
  gate: {
    name: 'gate.check',
    description: '交接/签收前的门控。不可达时 fail-closed（allow=false + GATE_UNAVAILABLE）。',
    input: S('object', {
      properties: {
        action_id: S('string'),
        object_ref: S('string'),
        domain_id: S('string'),
        actor_kind: S('string', { enum: ['bot', 'org'] }),
        actor_ref: S('string'),
        state: S('string'),
        verdict: S('string', { enum: ['pass', 'reject'] }),
        // 可选：s1a 的 --task 必填，故调用方多传一个（D3 放行，不进 required）
        task_id: S('string'),
        dsh_session_id: S('string'),
      },
      required: ['action_id', 'object_ref', 'domain_id', 'actor_kind', 'actor_ref', 'state'],
    }),
    output: S('object', {
      properties: {
        allow: S('boolean'),
        code: S('string'),
        reason: S('string'),
        retryable: S('boolean'),
        trace: S('object', {
          properties: { impl: S('string'), provider: S('string'), calls: S('integer') },
          required: ['impl', 'provider', 'calls'],
        }),
      },
      required: ['allow'],
    }),
  },
  ledger: {
    name: 'ledger.append',
    description: '交接落账：写 handoff_record 一行（与对象推进同事务）。',
    input: S('object', {
      properties: {
        receipt_id: S('string'),
        seq: S('integer'),
        domain_id: S('string'),
        task_id: S('string'),
        object_ref: S('string'),
        from_kind: S('string', { enum: ['bot', 'org'] }),
        from_ref: S('string'),
        to_kind: S('string', { enum: ['bot', 'org'] }),
        to_ref: S('string'),
        verdict: S('string', { enum: ['pass', 'reject'] }),
        reason_code: S('string'),
        summary: S('string'),
        rule_digest: S('string'),
        version_before: S('integer', { minimum: 0 }),
        version_after: S('integer'),
        state_before: S('string'),
        state_after: S('string'),
        dispatched_at: S('string'),
        ts: S('string'),
        artifacts_json: S('string'),
      },
      required: ['receipt_id', 'seq', 'domain_id', 'task_id', 'object_ref', 'from_kind', 'from_ref', 'to_kind', 'to_ref', 'verdict', 'summary', 'rule_digest', 'version_before', 'version_after', 'state_before', 'state_after', 'ts'],
    }),
    output: S('object', {
      properties: { ok: S('boolean'), receipt_id: S('string'), seq: S('integer') },
      required: ['ok'],
    }),
  },
  ontology: {
    name: 'ontology.source',
    description: '本体来源：返回 export.json 产物路径与已装载的对象类型。',
    input: S('object', { properties: {}, required: [] }),
    output: S('object', {
      properties: {
        ok: S('boolean'),
        source: S('string'),
        object_types: S('array', { items: S('string') }),
        action_count: S('integer'),
        schema_version: S('integer'),
      },
      required: ['ok'],
    }),
  },

  // ── MCP 工具 schema（RP-18 M3）：tools/list 只从本段读，壳内不手写第二份字段表 ──
  // input 与 /v1 入参对齐供 MCP 壳下发；output 未下发/未校验且部分块字段未校准，线上出参以 AGENTS.md §7 与实跑回包为准。身份只从 Bearer token 取。
  get_object: {
    name: 'get_object',
    description: '读对象：状态、版本、持有者与可执行动作（GET /v1/object/<object_ref>）。',
    input: S('object', {
      properties: {
        object_ref: S('string'),
      },
      required: ['object_ref'],
    }),
    output: S('object', {
      properties: {
        ok: S('boolean'),
        object_ref: S('string'),
        domain_id: S('string'),
        object_type: S('string'),
        title: S('string'),
        ontology: S('object', {
          properties: { source: S('string'), object_types: S('array', { items: S('string') }) },
        }),
        state: S('string'),
        version: S('integer'),
        holder: S('object', { properties: { kind: S('string'), ref: S('string') } }),
        holder_kind: S('string'),
        holder_ref: S('string'),
        updated_at: S('string'),
        available_actions: S('array', {
          items: S('object', {
            properties: {
              action_id: S('string'),
              to_state: S('string'),
              sign: S('boolean'),
              required_role: S('object', { properties: { domain_id: S('string'), role: S('string') } }),
              approval_id: S('string'),
            },
          }),
        }),
        allowed_handoffs: S('array', {
          items: S('object', {
            properties: {
              action_id: S('string'),
              to_state: S('string'),
              to_bots: S('array', { items: S('string') }),
              to_orgs: S('array', { items: S('string') }),
              sign: S('boolean'),
            },
          }),
        }),
      },
      required: ['ok'],
    }),
  },
  create_object: {
    name: 'create_object',
    description: '建草稿对象（POST /v1/object）：建即草稿，不发 approval、不写 handoff_record。',
    input: S('object', {
      properties: {
        object_ref: S('string'),
        domain_id: S('string'),
        object_type: S('string'),
        summary: S('string'),
      },
      required: ['object_ref', 'domain_id', 'object_type'],
    }),
    // 成功回 getObject 形状（与 get_object 出参同形）
    output: S('object', {
      properties: {
        ok: S('boolean'),
        object_ref: S('string'),
        domain_id: S('string'),
        object_type: S('string'),
        title: S('string'),
        ontology: S('object', {
          properties: { source: S('string'), object_types: S('array', { items: S('string') }) },
        }),
        state: S('string'),
        version: S('integer'),
        holder: S('object', { properties: { kind: S('string'), ref: S('string') } }),
        holder_kind: S('string'),
        holder_ref: S('string'),
        updated_at: S('string'),
        available_actions: S('array', { items: S('object', { properties: { action_id: S('string') } }) }),
        allowed_handoffs: S('array', { items: S('object', { properties: { action_id: S('string') } }) }),
      },
      required: ['ok'],
    }),
  },
  handoff: {
    name: 'handoff',
    description: '交接（POST /v1/handoff）：含退回（verdict=reject 时 to 只能是 prev）。expected_version 须为 >=0 整数，取自 get_object.version。',
    input: S('object', {
      properties: {
        object_ref: S('string'),
        action_id: S('string'),
        to: S('string'),
        summary: S('string'),
        task_id: S('string'),
        expected_version: S('integer', { minimum: 0 }),
        verdict: S('string', { enum: ['pass', 'reject'] }),
        reason_code: S('string'),
        dsh_session_id: S('string'),
      },
      required: ['object_ref', 'action_id', 'to', 'summary', 'task_id', 'expected_version', 'verdict'],
    }),
    output: S('object', {
      properties: {
        ok: S('boolean'),
        object_ref: S('string'),
        version: S('integer'),
        holder: S('object', { properties: { kind: S('string'), ref: S('string') } }),
        available_actions: S('array', { items: S('object', { properties: { action_id: S('string') } }) }),
      },
      required: ['ok'],
    }),
  },
  sign: {
    name: 'sign',
    description: '签收（POST /v1/sign）：只处理 accept；退回走 handoff(verdict=reject)。expected_version 须为 >=0 整数。',
    input: S('object', {
      properties: {
        approval_id: S('string'),
        expected_version: S('integer', { minimum: 0 }),
        outcome: S('string', { enum: ['accept'] }),
      },
      required: ['approval_id', 'expected_version'],
    }),
    output: S('object', {
      properties: {
        ok: S('boolean'),
        approval_id: S('string'),
        object_ref: S('string'),
        version: S('integer'),
        action: S('string'),
        evidence_digest: S('string'),
      },
      required: ['ok'],
    }),
  },
  reject: {
    name: 'reject',
    description: '退回（POST /v1/reject）：人只持 approval_id，由内核解析对象；reason_code 须命中本体拒因闭集。expected_version 须为 >=0 整数。',
    input: S('object', {
      properties: {
        approval_id: S('string'),
        reason_code: S('string'),
        expected_version: S('integer', { minimum: 0 }),
        summary: S('string'),
      },
      required: ['approval_id', 'reason_code', 'expected_version'],
    }),
    output: S('object', {
      properties: {
        ok: S('boolean'),
        approval_id: S('string'),
        object_ref: S('string'),
        version: S('integer'),
        reason_counted: S('boolean'),
        reason_hits: S('integer'),
      },
      required: ['ok'],
    }),
  },
  precheck: {
    name: 'precheck',
    description: '只读提示（POST /v1/precheck）：不落账；不传 action_id 为简包，带 action_id 走语义排序包。',
    input: S('object', {
      properties: {
        object_ref: S('string'),
        action_id: S('string'),
        dsh_session_id: S('string'),
        reason_code: S('string'),
      },
      required: ['object_ref'],
    }),
    output: S('object', {
      properties: {
        ok: S('boolean'),
        object_ref: S('string'),
        domain_id: S('string'),
        reason_code: S('string'),
        required: S('array', { items: S('string') }),
        judgement_lines: S('integer'),
        capacity: S('integer'),
        rank_id: S('string'),
        method: S('string'),
        skip_reason: S('string'),
        n_semantic: S('integer'),
        required_semantic: S('array', { items: S('string') }),
        required_semantic_ids: S('array', { items: S('string') }),
        required_top: S('array', { items: S('object') }),
        stale_ids: S('array', { items: S('string') }),
        required_ranked: S('array', { items: S('object') }),
      },
      required: ['ok'],
    }),
  },
  todo: {
    name: 'todo',
    description: '待我处理（GET /v1/todo）：本人待签 + 待改 + 拒因集；身份只从 token 取，不收 org/actor 等身份字段。',
    input: S('object', { properties: {}, required: [] }),
    output: S('object', {
      properties: {
        sign: S('array', { items: S('object') }),
        rework: S('array', { items: S('object') }),
        reject_reasons: S('array', { items: S('object') }),
      },
      required: [],
    }),
  },
};

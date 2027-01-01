/**
 * t3-refresh.mjs · 桥侧 t3 双票（org / bot）临期自动续期（RP28-P4）
 * 纪律：仅 STATION_BRIDGE_HTTP=1 路径由 ledger-bridge 建 provider；票临期（剩余 < 300s）才用当前票
 *   POST /v1/token/refresh 换新票（scope 不扩、TTL ≤ 3600s、服务端换发即撤旧 jti）；新票原子写回 0600 env 文件；
 *   并发文件锁单飞；刷新失败 fail-closed（不用过期票继续发请求）；off 路径零调用、零票文件读写。
 * 只依赖 node 内置模块与同目录 console-http-client.mjs 的 ConsoleHttpError / scrubToken / assertLoopbackBase；
 * 不连库、不引 server、不打印任何票值或密文。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ConsoleHttpError, scrubToken, assertLoopbackBase } from './console-http-client.mjs';

export const DEFAULT_REFRESH_THRESHOLD_MS = 300_000; // 临期阈值 300s
export const DEFAULT_REFRESH_TIMEOUT_MS = 5_000;
export const DEFAULT_REFRESH_LOCK_TIMEOUT_MS = 5_000;
export const DEFAULT_LOCK_STALE_MS = 30_000;

const TOKEN_KEYS = { org: 'SOFAGENT_T3_TOKEN', bot: 'SOFAGENT_T3_BOT_TOKEN' };
const DEFAULT_ENV_FILE = '/etc/sofagent/env';

/**
 * 解析 t3 三段式票：`t3.<base64url JSON>.<sig>`；payload 须为对象、scope 为数组、exp 为有限数字。
 * 不验签、不打印任何段；不合规回 null。
 */
export function parseT3Token(token) {
  if (typeof token !== 'string' || token.trim() === '') return null;
  const t = token.trim();
  if (!t.startsWith('t3.')) return null;
  const parts = t.split('.');
  if (parts.length !== 3 || parts.some((p) => p === '')) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.scope)) return null;
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return null;
  return payload;
}

/**
 * 票是否临期：`exp*1000 - nowMs < thresholdMs` 为 true（== 阈值口径：不刷新）。
 * 不可解析 → true（交刷新链 fail-closed；空串由调用方先判缺失，不刷新）。
 */
export function tokenNeedsRefresh(token, nowMs, thresholdMs = DEFAULT_REFRESH_THRESHOLD_MS) {
  const payload = parseT3Token(token);
  if (!payload) return true;
  return payload.exp * 1000 - nowMs < thresholdMs;
}

/**
 * 解析 env 文件中两枚 t3 键（KEY=VALUE；忽略空行与 # 注释；值剥一层成对同引号，同 preflight parseEnvFile 语义；
 * 重复键 reader 取末行，与 preflight / process.env 口径一致）。
 * 返回 `{ readable, missing, error, tokens }`：仅 ENOENT 视为缺失（missing=true）；其它读失败（EACCES/EPERM/EIO 等）
 * missing=false、error=系统码，交调用方 fail-closed，不得静默快照回落。
 */
export function readEnvFileTokens(envFile) {
  const empty = { SOFAGENT_T3_TOKEN: null, SOFAGENT_T3_BOT_TOKEN: null };
  let text;
  try {
    text = fs.readFileSync(envFile, 'utf8');
  } catch (e) {
    return { readable: false, missing: e.code === 'ENOENT', error: e.code ?? 'READ_FAILED', tokens: { ...empty } };
  }
  const tokens = { ...empty };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = rawLine.indexOf('=');
    if (eq < 0) continue;
    const key = rawLine.slice(0, eq).trim();
    if (key !== TOKEN_KEYS.org && key !== TOKEN_KEYS.bot) continue;
    let value = rawLine.slice(eq + 1).trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    tokens[key] = value;
  }
  return { readable: true, missing: false, error: null, tokens };
}

/**
 * 原子替换 env 文件中指定票键：读现行全文（仅 ENOENT 按空新建）→ 同名重复行收敛为一行（写在末行，与 reader 末行口径一致），
 * 无则末尾追加；其它所有行逐字不动（顺序/注释/其它键）；保留原文件换行风格（CRLF 不被 LF 化）；
 * 同目录临时文件（0600）→ renameSync 覆盖；原文件 0600 保持，新建也 0600；不打印。
 * 非 ENOENT 的读/stat 失败（权限/IO/竞态）一律抛错，绝不覆盖写（不清空它键与旧票行）。
 * N6（有意行为）：envFile 若为符号链接，renameSync 替换的是链接本身、不跟随写目标；部署 envFile 应为常规 0600 文件，不宜挂 symlink。
 * N1：错误 message 只含固定文案 + errno 系统码，不透传 fs 原始 message（其含 envFile/tmp 绝对路径），也不带票值。
 */
export function writeEnvFileToken(envFile, key, newToken) {
  if (key !== TOKEN_KEYS.org && key !== TOKEN_KEYS.bot) {
    throw new ConsoleHttpError('INVALID_ARG', `不允许写回的票键：${key}`);
  }
  let existingText = null;
  let existingMode = 0o600;
  try {
    existingText = fs.readFileSync(envFile, 'utf8');
    existingMode = fs.statSync(envFile).mode & 0o777;
  } catch (e) {
    if (e.code !== 'ENOENT') {
      throw new ConsoleHttpError('T3_REFRESH_PERSIST_FAILED', `env 文件读取失败（${e.code ?? 'EIO'}），拒绝覆盖写`);
    }
  }
  const text = existingText ?? '';
  const eol = /\r\n/.test(text) ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^\\s*${esc}\\s*=`);
  const matches = [];
  lines.forEach((l, i) => { if (re.test(l)) matches.push(i); });
  if (matches.length > 0) {
    const last = matches[matches.length - 1];
    lines[last] = `${key}=${newToken}`;
    for (const i of matches.slice(0, -1).reverse()) lines.splice(i, 1);
  } else {
    lines.push(`${key}=${newToken}`);
  }
  let out = lines.join(eol);
  if (!out.endsWith('\n')) out += '\n';

  const dir = path.dirname(envFile);
  const base = path.basename(envFile);
  const tmp = path.join(dir, `.${base}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
  try {
    fs.writeFileSync(tmp, out, { mode: 0o600 });
    try { fs.chmodSync(tmp, existingMode); } catch { /* 新建/权限位不可读时保持 0600 */ }
    fs.renameSync(tmp, envFile);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 清理失败不掩盖原错 */ }
    throw new ConsoleHttpError('T3_REFRESH_PERSIST_FAILED', `env 文件持久化失败（${e.code ?? 'EIO'}）`);
  }
  return { ok: true };
}

/**
 * 调 `POST /v1/token/refresh` 换新票。
 * - 非回环基址直接 ok:false（不发请求）；
 * - 旧票不可解析 → TOKEN_INVALID（不带 scope 字段，不刷新）；
 * - 显式沿用旧 scope 数组（证不扩权）；redirect manual；AbortSignal.timeout；不重试（旧 jti 换发即撤，重试会 403）；
 * - 200 且合法 t3 → 校验新票 scope ⊆ 旧票 scope，否则 T3_REFRESH_SCOPE_WIDENED；
 * - 非 2xx / 网络错 / 超时均回 ok:false（不抛），message 过 scrubToken。
 */
export async function refreshT3Token({ baseUrl, oldToken, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_REFRESH_TIMEOUT_MS, now = () => Date.now() }) {
  let origin;
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    return { ok: false, code: 'API_BASE_NOT_LOOPBACK', message: 'fail-closed：SOFAGENT_API_BASE 只许本机回环', retryable: false };
  }
  try {
    assertLoopbackBase(origin);
  } catch {
    return { ok: false, code: 'API_BASE_NOT_LOOPBACK', message: 'fail-closed：SOFAGENT_API_BASE 只许本机回环', retryable: false };
  }
  const payload = parseT3Token(oldToken);
  if (!payload) {
    return { ok: false, code: 'TOKEN_INVALID', message: '旧 t3 票不可解析，拒绝续期（fail-closed）', retryable: false };
  }

  const target = `${origin}/v1/token/refresh`;
  const headers = { authorization: `Bearer ${oldToken}`, 'content-type': 'application/json', accept: 'application/json' };
  let res;
  let text;
  try {
    res = await fetchImpl(target, {
      method: 'POST',
      headers,
      body: JSON.stringify({ scope: payload.scope }),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch {
    return { ok: false, code: 'CONSOLE_HTTP_UNAVAILABLE', message: scrubToken('Console HTTP 不可达 / 超时（fail-closed）', oldToken), retryable: false };
  }
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }

  if (res.status >= 200 && res.status < 300) {
    const newPayload = json && typeof json.token === 'string' ? parseT3Token(json.token) : null;
    if (json && json.ok === true && newPayload) {
      const widened = newPayload.scope.some((s) => !payload.scope.includes(s));
      if (widened) {
        return { ok: false, code: 'T3_REFRESH_SCOPE_WIDENED', message: '续期票 scope 超出旧票（fail-closed）', retryable: false };
      }
      // 客户端 TTL 天花板兜底：已过期 / 超 3600s（允许 ≤60s 时钟抖动）一律拒用，不落盘不返回；时钟源复用注入 now
      const nowSec = Math.floor(now() / 1000);
      if (typeof newPayload.exp !== 'number' || !Number.isFinite(newPayload.exp) || newPayload.exp <= nowSec) {
        return { ok: false, code: 'T3_REFRESH_EXPIRED', message: '续期票已过期或 exp 非法（fail-closed）', retryable: false };
      }
      if (newPayload.exp > nowSec + 3600 + 60) {
        return { ok: false, code: 'T3_REFRESH_TTL_EXCEEDED', message: '续期票 TTL 超出 3600s 上限（fail-closed）', retryable: false };
      }
      return { ok: true, token: json.token, claims: json.claims ?? null };
    }
    return { ok: false, code: 'T3_REFRESH_INVALID', message: scrubToken(String(json?.error?.message ?? '续期响应形状非法'), oldToken), retryable: false };
  }
  const code = json?.error?.code || (res.status >= 500 ? 'CONSOLE_HTTP_UNAVAILABLE' : `HTTP_${res.status}`);
  const message = scrubToken(String(json?.error?.message ?? ''), oldToken);
  return { ok: false, code, message, retryable: false };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 建 t3 票 provider：`{ async get(kind) }`，kind ∈ 'org' | 'bot'；双票互不回落。
 * 取票顺序：envFile 可读且该键非空 → 文件值；否则回落 env 快照；两者皆空 → null（不刷新、不抛）。
 * 不临期 → 原样返回（零网络、零写）；临期 → 文件锁单飞刷新，成功原子写回 envFile；失败 fail-closed 抛 ConsoleHttpError。
 */
export function createT3TokenProvider({
  env = process.env,
  envFile,
  fetchImpl,
  now = () => Date.now(),
  thresholdMs = DEFAULT_REFRESH_THRESHOLD_MS,
  timeoutMs = DEFAULT_REFRESH_TIMEOUT_MS,
  lockTimeoutMs = DEFAULT_REFRESH_LOCK_TIMEOUT_MS,
  lockPath,
  lockStaleMs = DEFAULT_LOCK_STALE_MS,
} = {}) {
  const resolvedEnvFile = typeof envFile === 'string' && envFile.trim() !== ''
    ? envFile.trim()
    : (typeof env.SOFAGENT_ENV_FILE === 'string' && env.SOFAGENT_ENV_FILE.trim() !== '' ? env.SOFAGENT_ENV_FILE.trim() : DEFAULT_ENV_FILE);
  const resolvedLockPath = typeof lockPath === 'string' && lockPath.trim() !== '' ? lockPath.trim() : `${resolvedEnvFile}.t3-refresh.lock`;

  // 锁持有者凭证：pid + 随机 nonce（非票值）；释放前读回比对，相符才 unlink，陈旧接管后原进程不得删掉新持有者的锁
  const credential = `${process.pid}:${crypto.randomBytes(12).toString('hex')}`;
  let selfCredential = null;

  const acquireLock = () => {
    try {
      const fd = fs.openSync(resolvedLockPath, 'wx', 0o600);
      fs.writeSync(fd, credential);
      fs.closeSync(fd);
      selfCredential = credential;
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') {
        // N1：锁获取 OS 错（权限/IO 等）也不透传 fs 原始 message（含路径），只给固定文案 + errno
        throw new ConsoleHttpError('T3_REFRESH_PERSIST_FAILED', `env 文件锁获取失败（${e.code ?? 'EIO'}）`);
      }
      // 陈旧锁（mtime 早于 lockStaleMs）可抢先清理一次
      try {
        const st = fs.statSync(resolvedLockPath);
        if (now() - st.mtimeMs > lockStaleMs) {
          fs.rmSync(resolvedLockPath, { force: true });
          return acquireLock();
        }
      } catch { /* 锁状态不可读时按忙处理 */ }
      return false;
    }
  };

  const releaseLock = () => {
    if (!selfCredential) return;
    try {
      const held = fs.readFileSync(resolvedLockPath, 'utf8').trim();
      if (held === selfCredential) fs.rmSync(resolvedLockPath, { force: true });
      // 持有者已变（被陈旧接管）：保留新持有者的锁，不删
    } catch { /* 锁已不存在或不可读：不强行删除 */ }
    selfCredential = null;
  };

  const provider = { get, mode: 'unknown', degradedReason: null };

  async function get(kind) {
    const key = TOKEN_KEYS[kind];
    if (!key) throw new ConsoleHttpError('INVALID_ARG', `未知票类型：${String(kind)}`);
    const nowMs = now();
    const fileResult = readEnvFileTokens(resolvedEnvFile);
    if (!fileResult.readable) {
      if (!fileResult.missing) {
        // 非 ENOENT 读失败（权限/IO）：fail-closed 报错，不静默回落快照票（即使当前无可用票也先报错）
        provider.degradedReason = fileResult.error;
        throw new ConsoleHttpError('ENV_FILE_UNREADABLE', `env 文件不可读（${fileResult.error}），fail-closed 不使用快照票`);
      }
      // 快照模式：envFile 缺失（ENOENT）→ 无续期与落盘目标，原样回落 env 快照票（不解析、不抢锁、不刷新、不落盘）
      provider.mode = 'snapshot';
      provider.degradedReason = 'ENV_FILE_MISSING';
    } else {
      provider.mode = 'file';
      provider.degradedReason = null;
    }
    const snapshot = !fileResult.readable && fileResult.missing;
    const fileTokens = fileResult.tokens;
    const fileToken = typeof fileTokens[key] === 'string' && fileTokens[key].trim() !== '' ? fileTokens[key].trim() : null;
    const envToken = typeof env[key] === 'string' && env[key].trim() !== '' ? env[key].trim() : null;
    const current = fileToken ?? envToken;
    if (current === null) return current;
    // 快照模式：envFile 缺失（ENOENT）无落盘目标，原样回落快照票，不解析、不抢锁、不刷新、不落盘
    if (snapshot) return current;

    if (!tokenNeedsRefresh(current, nowMs, thresholdMs)) return current;

    let acquired = false;
    try {
      // 抢锁：EEXIST 则每 50ms 轮询重读 envFile；文件票已换新且不临期 → 直接用之
      const deadline = nowMs + lockTimeoutMs;
      for (;;) {
        if (acquireLock()) { acquired = true; break; }
        const freshResult = readEnvFileTokens(resolvedEnvFile);
        if (!freshResult.readable && !freshResult.missing) {
          // S2-06：轮询期瞬态非 ENOENT 读失败 → fail-closed，不按「无新票」静默等待
          throw new ConsoleHttpError('ENV_FILE_UNREADABLE', `env 文件不可读（${freshResult.error}），fail-closed`);
        }
        const fresh = freshResult.tokens[key];
        if (typeof fresh === 'string' && fresh.trim() !== '' && !tokenNeedsRefresh(fresh.trim(), nowMs, thresholdMs)) {
          return fresh.trim();
        }
        if (nowMs > deadline) {
          throw new ConsoleHttpError('T3_REFRESH_BUSY', 't3 续期锁被占用，超时未得（fail-closed，不使用过期票）');
        }
        await sleep(50);
      }

      // 持锁后双检：envFile 新票不临期 → 返回之并放锁
      const recheckedResult = readEnvFileTokens(resolvedEnvFile);
      if (!recheckedResult.readable && !recheckedResult.missing) {
        // S2-06：双检瞬态非 ENOENT 读失败 → fail-closed，不回落旧票进刷新链
        throw new ConsoleHttpError('ENV_FILE_UNREADABLE', `env 文件不可读（${recheckedResult.error}），fail-closed`);
      }
      const rechecked = recheckedResult.tokens[key];
      const recheckedToken = typeof rechecked === 'string' && rechecked.trim() !== '' ? rechecked.trim() : null;
      const candidate = recheckedToken ?? current;
      if (recheckedToken && !tokenNeedsRefresh(recheckedToken, nowMs, thresholdMs)) {
        return recheckedToken;
      }

      const r = await refreshT3Token({
        baseUrl: env.SOFAGENT_API_BASE,
        oldToken: candidate,
        fetchImpl,
        timeoutMs,
        now,
      });
      if (!r.ok) {
        throw new ConsoleHttpError(r.code, scrubToken(r.message || 't3 续期失败（fail-closed）', candidate), 0, false);
      }
      writeEnvFileToken(resolvedEnvFile, key, r.token);
      return r.token;
    } finally {
      if (acquired) releaseLock();
    }
  }

  return provider;
}

export const buildT3TokenProvider = createT3TokenProvider;

/** RP28-P6：预刷票类型闭集（org 面 / bot 面）；闭集外 kind 不入 results 键、不入任何日志 */
export const DEFAULT_WARMUP_KINDS = ['org', 'bot'];

/** RP28-P6F：预刷安全错误码白名单（单一真源）；字符集不含 `.`，`t3.` 形态串必被拒 */
export const WARMUP_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * RP28-P6F：取安全错误码（单一真源；ledger-bridge 等经 import 复用，不得复制本正则）。
 * `e?.code` 为字符串且匹配白名单则取之，否则回落 `'T3_WARMUP_FAILED'`；绝不取 `e.message`、不带票值/路径。
 */
export function warmupSafeCode(e) {
  const rawCode = e?.code;
  return typeof rawCode === 'string' && WARMUP_CODE_RE.test(rawCode) ? rawCode : 'T3_WARMUP_FAILED';
}

/** 预刷 kind 闭集：仅 org / bot 合法 */
const WARMUP_VALID_KINDS = new Set(DEFAULT_WARMUP_KINDS);

/**
 * RP28-P6：对给定 provider 顺序预刷双票（org / bot）。
 * 不新建 provider、不自建 fetch、不打印；刷新 / 写回 / 文件锁 / fail-closed 全沿用既有 `get` 逻辑。
 * 单 kind 失败不中断后续 kind；本函数不抛（除调用 `get` 之外无其他副作用）。
 * kind 闭集：仅 `'org' | 'bot'` 合法；闭集外项丢弃、不入 `results` 键、不入任何日志，计入 `rejectedKinds`；
 * 重复合法项去重保序；`kinds` 非数组按 `DEFAULT_WARMUP_KINDS`。
 * 返回 `{ ok, results, rejectedKinds }`：`get` 返回非空字符串 → `{state:'ok'}`；返回 null/空 → `{state:'missing'}` 且 ok=false；
 * 抛错 → `{state:'error', code}`（code 经 `warmupSafeCode` 白名单，否则回落 `'T3_WARMUP_FAILED'`；
 * 绝不取 `e.message`、不带票值）。`ok=false` 当任一 missing/error 或 `rejectedKinds>0`。
 */
export async function warmupT3Tokens(provider, { kinds = DEFAULT_WARMUP_KINDS } = {}) {
  const list = Array.isArray(kinds) ? kinds : DEFAULT_WARMUP_KINDS;
  const validKinds = [];
  const seen = new Set();
  let rejectedKinds = 0;
  for (const kind of list) {
    if (!WARMUP_VALID_KINDS.has(kind)) { rejectedKinds += 1; continue; }
    if (seen.has(kind)) continue;
    seen.add(kind);
    validKinds.push(kind);
  }
  const results = {};
  let ok = rejectedKinds === 0;
  for (const kind of validKinds) {
    try {
      const token = await provider.get(kind);
      if (typeof token === 'string' && token.trim() !== '') {
        results[kind] = { state: 'ok' };
      } else {
        results[kind] = { state: 'missing' };
        ok = false;
      }
    } catch (e) {
      results[kind] = { state: 'error', code: warmupSafeCode(e) };
      ok = false;
    }
  }
  return { ok, results, rejectedKinds };
}

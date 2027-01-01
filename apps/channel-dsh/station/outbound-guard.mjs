/**
 * outbound-guard.mjs · 数据主权脱敏、EGRESS 外发闸门、飞书异常通知与发布合规扫描
 * 单向依赖：import gate-v2.mjs（纯底层扫描）与 bridge/src/egress-gate.mjs（无副作用客户端）。
 */
import { postEgress } from '../../bridge/src/egress-gate.mjs';
import { buildSelfContainmentRegex, scanSecrets } from './gate-v2.mjs';

const clampInt = (v, min, max, dflt) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : dflt;
};
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 内网与宿主机绝对路径前缀正则（分段拼接避免源码自身出现禁用绝对路径字面量）
const INTERNAL_PATH_SRC = '/root(?:/[^\\s\'"`)]+)?|/etc/sofagent(?:/[^\\s\'"`)]+)?'
  + '|/var/lib/sofagent(?:/[^\\s\'"`)]+)?|/opt/sofagent(?:/[^\\s\'"`)]+)?'
  + '|/Us' + 'ers/[^\\s\'"`)]+';
const INTERNAL_PATH_RE = new RegExp(INTERNAL_PATH_SRC, 'g');

/** 合并 opts.extraTokens 与 envLike.STATION_FORBIDDEN_TOKENS（按 : , \n 分隔，长度 ≥4） */
function resolveExtraTokens(opts, envLike) {
  const out = new Set();
  const add = (t) => {
    if (typeof t !== 'string') return;
    const s = t.trim();
    if (s.length >= 4) out.add(s);
  };
  if (Array.isArray(opts?.extraTokens)) for (const t of opts.extraTokens) add(t);
  if (typeof envLike?.STATION_FORBIDDEN_TOKENS === 'string') {
    for (const t of envLike.STATION_FORBIDDEN_TOKENS.split(/[:,\n]/u)) add(t);
  }
  return [...out];
}

/**
 * 确定性同步脱敏纯函数：密钥/私钥/KV 秘密、内网路径、合法 IPv4、额外禁用词、代码围栏与 @ 提及。
 * dsh-superagent HTML 注释 marker 原样保留；返回值不含 \x00 且按码点截断。
 */
export function sanitizeOutboundText(input, opts = {}) {
  let text = String(input ?? '');
  let redactions = 0;
  const maxChars = clampInt(opts?.maxChars, 50, 8000, 1800);

  // 1. ANSI CSI 与 C0 控制字符清理（保留 \n \t，不计 redactions）
  text = text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');

  // 保护 dsh-superagent marker，最后恢复，确保 100% 原样
  const markers = [];
  text = text.replace(/<!--\s*dsh-superagent:[A-Za-z0-9_-]+\s*-->/g, (m) => {
    const idx = markers.push(m) - 1;
    return `\uE000SOFA${idx}MK\uE001`;
  });

  const replaceCount = (re, repl) => {
    text = text.replace(re, (...args) => {
      if (typeof repl === 'function') {
        const r = repl(...args);
        if (r === null || r === undefined) return args[0];
        redactions += 1;
        return r;
      }
      redactions += 1;
      // 支持 $1 分组占位
      const groups = args.slice(1, -2);
      let out = String(repl);
      groups.forEach((g, i) => { out = out.split(`$${i + 1}`).join(g ?? ''); });
      return out;
    });
  };

  // 2. PEM / OpenSSH / PGP 私钥（含未闭合兜底，兼容 PRIVATE KEY 与 PRIVATE KEY BLOCK）
  replaceCount(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g, '[REDACTED_KEY]');
  replaceCount(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*$/g, '[REDACTED_KEY]');

  // 3. 常见 token 前缀
  replaceCount(/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, '[REDACTED_TOKEN]');

  // 4. KEY=VALUE 与 JSON "key":"value" 秘密赋值（保留键名抹值）
  replaceCount(/(\b[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_KEY)[A-Za-z0-9_]*\s*=\s*)(?:'[^']*'|"[^"]*"|[^\s'"]{6,})/gi, '$1[REDACTED]');
  replaceCount(/((?:["']?[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_KEY)[A-Za-z0-9_]*["']?)\s*:\s*["'])([^"']{4,})(["'])/gi, '$1[REDACTED]$3');

  // 5. 内网与宿主机绝对路径
  replaceCount(INTERNAL_PATH_RE, '<internal-path>');

  // 6. IPv4（校验四段 0..255，避免误伤版本号；非法段不替换也不计 redaction）
  replaceCount(/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g, (m) => {
    const parts = m.split('.');
    return parts.every((p) => Number(p) >= 0 && Number(p) <= 255) ? '<ip>' : null;
  });

  // 7. extraTokens 字面量（不区分大小写）
  const extraTokens = Array.isArray(opts?.extraTokens) ? opts.extraTokens : [];
  for (const tok of extraTokens) {
    if (typeof tok !== 'string' || tok.length < 4) continue;
    replaceCount(new RegExp(escapeRegExp(tok), 'gi'), '[REDACTED]');
  }

  // 8. 三连及以上反引号围栏逃逸
  replaceCount(new RegExp('`{3,}', 'g'), '···');

  // 9. 防 @ 提及轰炸（邮箱内 @ 前非空白不动）
  replaceCount(/(^|[\s(（])@(?=[A-Za-z0-9_-])/gm, (m, p1) => `${p1}@\u200b`);

  // 恢复受保护 marker，再按码点截断
  text = text.replace(/\uE000SOFA(\d+)MK\uE001/g, (m, idxStr) => {
    const idx = Number(idxStr);
    return Number.isInteger(idx) && markers[idx] !== undefined ? markers[idx] : m;
  });
  text = [...text].slice(0, maxChars).join('').replace(/\x00/g, '');
  return { text, redactions };
}

const safeTraceId = (r) => {
  if (!r || typeof r.trace_id !== 'string') return null;
  const clean = r.trace_id.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 80);
  return clean || null;
};

/** EGRESS 外发闸门：确定性脱敏 → postEgress → ok 且非 block（local 洁净/strip/summarize）才放行并二次脱敏 */
export async function guardOutboundText(input, opts = {}) {
  const envLike = opts?.envLike || process.env;
  const maxChars = clampInt(opts?.maxChars, 50, 8000, 1800);
  const extraTokens = resolveExtraTokens(opts, envLike);
  const s1 = sanitizeOutboundText(input, { maxChars, extraTokens });
  if (s1.text.trim() === '') {
    return { ok: false, text: '', band: 'block', code: 'EMPTY_PAYLOAD', traceId: null, redactions: s1.redactions };
  }
  const egressFn = typeof opts.egressFn === 'function' ? opts.egressFn : ((payloadInput, env) => postEgress(payloadInput, env));
  let r;
  try {
    r = await egressFn({
      tenant: String(envLike.STATION_ALERT_TENANT || envLike.SOFAGENT_TENANT_ID || 't-default').trim() || 't-default',
      payload: s1.text,
      target: String(opts.target || 'station-outbound').slice(0, 200) || 'station-outbound',
      purpose: String(opts.purpose || 'station_notify').slice(0, 100) || 'station_notify',
    }, envLike);
  } catch {
    r = { ok: false, band: 'block', code: 'EGRESS_ERROR' };
  }
  if (!r || typeof r !== 'object') r = { ok: false, band: 'block', code: 'EGRESS_ERROR' };

  // local 为洁净放行档（与主仓 card.mjs 一致保留脱敏原文）；strip/summarize 用 Gate 回写文本；其余一律拦截
  const isPassBand = r.band === 'local' || r.band === 'strip' || r.band === 'summarize';
  const pass = r.ok === true && isPassBand
    && (r.band === 'local' || (typeof r.text === 'string' && r.text.trim() !== ''));
  if (!pass) {
    const code = r.code === 'EGRESS_ERROR'
      ? 'EGRESS_ERROR'
      : String(r.code || (r.band === 'block' ? 'EGRESS_BLOCKED' : 'EGRESS_FAIL_CLOSED')).slice(0, 80);
    return {
      ok: false,
      text: '',
      band: typeof r.band === 'string' ? r.band : 'block',
      code: code || 'EGRESS_FAIL_CLOSED',
      traceId: safeTraceId(r),
      redactions: s1.redactions,
    };
  }
  const baseText = r.band === 'local' ? s1.text : r.text;
  const s2 = sanitizeOutboundText(baseText, { maxChars, extraTokens });
  if (s2.text.trim() === '') {
    return { ok: false, text: '', band: r.band, code: 'EGRESS_EMPTY_AFTER_SANITIZE', traceId: safeTraceId(r), redactions: s1.redactions + s2.redactions };
  }
  return { ok: true, text: s2.text, band: r.band, code: 'OK', traceId: safeTraceId(r), redactions: s1.redactions + s2.redactions };
}

const tokenCache = new Map();

/** 飞书文本告警：chatId 白名单 → EGRESS → 凭证检查 → tenant token（内存缓存）→ 发消息（manual redirect ≤10s） */
export async function sendFeishuTextAlert(text, opts = {}) {
  const chatId = typeof opts.chatId === 'string' ? opts.chatId.trim() : '';
  if (!/^oc_[A-Za-z0-9]{4,64}$/.test(chatId)) return { ok: false, code: 'ALERT_CHAT_INVALID' };
  const envLike = opts.envLike || process.env;
  const g = await guardOutboundText(text, {
    envLike,
    egressFn: opts.egressFn,
    target: 'feishu',
    purpose: 'station_alert',
    maxChars: 1500,
    extraTokens: opts.extraTokens,
  });
  if (!g.ok) return { ok: false, code: g.code || 'EGRESS_BLOCKED', stage: 'egress' };

  const appId = envLike.FEISHU_APP_ID;
  const appSecret = envLike.FEISHU_APP_SECRET;
  if (typeof appId !== 'string' || !appId.trim() || typeof appSecret !== 'string' || !appSecret.trim()) {
    return { ok: false, code: 'FEISHU_CRED_MISSING' };
  }
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();

  try {
    let token = null;
    const cached = tokenCache.get(appId);
    if (cached && nowMs + 60000 < cached.expMs) {
      token = cached.token;
    } else {
      const res = await fetchImpl('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
        redirect: 'manual',
        signal: AbortSignal.timeout(10000),
      });
      if (res && ((res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect')) return { ok: false, code: 'FEISHU_REDIRECT' };
      if (!res || !res.ok) return { ok: false, code: 'FEISHU_TOKEN_HTTP_' + (Number.isInteger(res?.status) ? res.status : 0) };
      const j = await res.json().catch(() => null);
      if (!j || j.code !== 0 || typeof j.tenant_access_token !== 'string' || !j.tenant_access_token.length) {
        return { ok: false, code: 'FEISHU_TOKEN_BAD_REPLY' };
      }
      token = j.tenant_access_token;
      const expSec = Math.min(Math.max(Number(j.expire) || 7200, 120), 7200);
      tokenCache.set(appId, { token, expMs: nowMs + expSec * 1000 });
    }

    const mres = await fetchImpl('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text: g.text }) }),
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
    });
    if (mres && ((mres.status >= 300 && mres.status < 400) || mres.type === 'opaqueredirect')) return { ok: false, code: 'FEISHU_REDIRECT' };
    if (!mres || !mres.ok) return { ok: false, code: 'FEISHU_MSG_HTTP_' + (Number.isInteger(mres?.status) ? mres.status : 0) };
    const mj = await mres.json().catch(() => null);
    if (!mj || mj.code !== 0) {
      const rawCode = mj && mj.code !== undefined ? String(mj.code).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 30) : 'BAD';
      return { ok: false, code: 'FEISHU_MSG_CODE_' + (rawCode || 'UNKNOWN') };
    }
    return {
      ok: true,
      code: 'OK',
      messageId: mj.data && typeof mj.data.message_id === 'string' ? mj.data.message_id.slice(0, 80) : null,
      redactions: g.redactions,
    };
  } catch (e) {
    return { ok: false, code: 'FEISHU_SEND_ERROR', reason: sanitizeOutboundText(e?.message || '', { maxChars: 120 }).text };
  }
}

/** 告警限频与去重（原地更新 alertState，调用方负责持久化） */
export function shouldEmitAlert(alertState, key, nowMs, opts = {}) {
  if (!isPlainObject(alertState)) return { send: false, reason: 'bad_state', suppressed: 0 };
  if (!isPlainObject(alertState.byKey)) alertState.byKey = {};
  if (!Array.isArray(alertState.times)) alertState.times = [];
  if (!Number.isInteger(alertState.suppressed) || alertState.suppressed < 0) alertState.suppressed = 0;

  const cooldownMs = clampInt(opts.cooldownMs, 1000, 86400000, 30 * 60 * 1000);
  const windowMs = 10 * 60 * 1000;
  const maxPerWindow = clampInt(opts.maxPerWindow, 1, 50, 8);
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const k = String(key ?? '').slice(0, 200);

  for (const bk of Object.keys(alertState.byKey)) {
    const ts = alertState.byKey[bk];
    if (typeof ts !== 'number' || now - ts > 24 * 3600 * 1000 || now - ts < 0) delete alertState.byKey[bk];
  }
  alertState.times = alertState.times.filter((t) => typeof t === 'number' && now - t >= 0 && now - t < windowMs);

  if (typeof alertState.byKey[k] === 'number' && now - alertState.byKey[k] < cooldownMs) {
    return { send: false, reason: 'dedup_cooldown', suppressed: alertState.suppressed };
  }
  if (alertState.times.length >= maxPerWindow) {
    alertState.suppressed += 1;
    return { send: false, reason: 'rate_limited', suppressed: alertState.suppressed };
  }
  alertState.byKey[k] = now;
  alertState.times.push(now);
  const overflow = alertState.suppressed;
  alertState.suppressed = 0;
  return { send: true, suppressedOverflow: overflow };
}

// 告警标题：三档风格、人读得懂、不带机器后缀（「未送审」「被拦截」等由 hint 说清要做什么）
const ALERT_TITLES = {
  gate_blocked: '门禁未过',
  worker_failed: 'Worker 执行失败',
  pr_publish_failed: 'PR 发布失败',
  pr_publish_blocked: 'PR 发布被拦',
  identity_unmapped: '票身份未映射',
  state_corrupt: '桥游标已自愈',
  daemon_error: '桥轮询异常',
  http_task_404: '桥读不到任务',
  chat_reply_superseded: '闲聊回复被取代',
};
// 按 kind 的一句可执行动作（替代原固定尾巴「bot 未代签…」；只在该 kind 有时出现，没 hint 的 kind 不出现该行）
const ALERT_HINTS = {
  gate_blocked: '需人到 PR 看失败检查并修复后重推。',
  worker_failed: '需人到工单目录看 worker 日志。',
  pr_publish_failed: '需人到 PR 处理。',
  pr_publish_blocked: '需人到 PR 处理。',
  identity_unmapped: '需管理员在 identity 表登记该 IM 用户。',
  state_corrupt: '桥已自动恢复，无需处理；若反复出现查 /var/lib/sofagent/station-bridge/state.json。',
  daemon_error: '桥下一轮自动重试；连续出现需看 journalctl -u station-ledger-bridge。',
  http_task_404: '桥已冷却 30 分钟后自动重试，无需处理。',
};
const cleanTokenField = (v, dflt) => {
  const s = String(v ?? '').replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 64);
  return s || dflt;
};

/**
 * 构造固定结构中文告警文案（≤1400 码点，不含密钥原文与绝对路径）。
 * 第一行 `【标题】工单号(前 12 位) · 仓`，其后：失败检查（只 name rc=）· 详情（320 字截断）· 该 kind 的可执行动作。
 * 无固定尾巴、无「建议原因码」「阶段」机器行。
 */
export function buildAlertText(info = {}) {
  const kind = typeof info.kind === 'string' ? info.kind : '';
  const title = ALERT_TITLES[kind] || 'Station 异常通知';
  const ticketShort = cleanTokenField(info.ticketId, 'unknown').slice(0, 12);
  const lines = [
    `【${title}】${ticketShort} · ${cleanTokenField(info.repo, 'unknown')}`,
  ];
  const checks = Array.isArray(info.checks) ? info.checks.filter((c) => c && c.ok === false).slice(0, 4) : [];
  if (checks.length) {
    lines.push('失败检查：' + checks.map((c) => {
      // 保留 #（检查名形如 sofagent-core-v2#1，# 后是序号）；非 ASCII 字符仍剥
      const nm = String(c.name || 'check').replace(/[^A-Za-z0-9._#-]/g, '').slice(0, 50) || 'check';
      const rc = Number.isInteger(c.rc) ? c.rc : -1;
      return `${nm} rc=${rc}`;
    }).join('；'));
  }
  const detailParts = [];
  if (info.detail) detailParts.push(sanitizeOutboundText(info.detail, { maxChars: 320 }).text);
  for (const c of checks.slice(0, 2)) {
    if (c.tail) detailParts.push(sanitizeOutboundText(c.tail, { maxChars: 320 }).text);
  }
  if (detailParts.length) lines.push('详情：' + detailParts.join(' ｜ '));
  const ov = Number.isInteger(info.suppressedOverflow) && info.suppressedOverflow > 0 ? info.suppressedOverflow : 0;
  if (ov > 0) lines.push(`另有 ${ov} 条限流告警已合并`);
  // hint 优先取 info.hint（调用方按分支给的专属动作），无则回落 ALERT_HINTS[kind]；
  // 两者都是仓内常量、不含外部输入，不脱敏直接拼（外发前 sendFeishuTextAlert 还会整体过一遍 guardOutboundText）
  const hint = typeof info.hint === 'string' && info.hint ? info.hint : ALERT_HINTS[kind];
  if (hint) lines.push(hint);
  return [...lines.join('\n')].slice(0, 1400).join('');
}

const lineOfIndex = (text, idx) => text.slice(0, idx).split('\n').length;

/** 发布前/门禁合规扫描纯函数：路径、自包含、extraTokens、密钥、package.json 版本纪律 */
export function releaseComplianceScan(files, opts = {}) {
  const findings = [];
  const extraTokens = resolveExtraTokens(opts, opts.envLike || null);
  const reSource = buildSelfContainmentRegex().source;

  for (const item of Array.isArray(files) ? files : []) {
    if (item?.deleted === true) continue; // 删除项不读正文
    const rel = typeof item?.path === 'string' ? item.path : '';
    if (!rel || rel.startsWith('/') || rel.includes('\0') || rel.split('/').includes('..')) {
      findings.push({ path: rel.slice(0, 120) || 'invalid', rule: 'path_invalid' });
      continue;
    }
    if (typeof item?.content !== 'string') {
      findings.push({ path: rel, rule: 'unreadable_content' });
      continue;
    }
    const content = item.content;
    if (content !== '') {
      const re = new RegExp(reSource, 'g');
      let m;
      const seenLine = new Set();
      while ((m = re.exec(content)) !== null) {
        const line = lineOfIndex(content, m.index);
        if (!seenLine.has(line)) {
          seenLine.add(line);
          findings.push({ path: rel, rule: 'self_containment', line });
        }
        if (m.index === re.lastIndex) re.lastIndex += 1;
      }
      for (const tok of extraTokens) {
        const idx = content.indexOf(tok);
        if (idx >= 0) findings.push({ path: rel, rule: 'extra_token', line: lineOfIndex(content, idx) });
      }
      if (opts.scanSecrets !== false) {
        const sec = scanSecrets(content);
        for (const f of sec.findings) findings.push({ path: rel, rule: 'secret:' + f.type, line: f.line });
      }
    }
    if (rel === 'package.json' && isPlainObject(opts.baseVersions) && Object.prototype.hasOwnProperty.call(opts.baseVersions, 'package.json')) {
      let version = null;
      try {
        const j = JSON.parse(content || '');
        if (j && typeof j.version === 'string') version = j.version;
      } catch { version = null; }
      const baseV = opts.baseVersions['package.json'];
      if (typeof baseV === 'string') {
        if (version !== baseV && opts.allowVersionChange !== true) findings.push({ path: rel, rule: 'version_change' });
      } else if (version !== '1.0.0') {
        findings.push({ path: rel, rule: 'initial_version_not_1.0.0' });
      }
    }
  }
  const totalOk = findings.length === 0;
  return { ok: totalOk, findings: findings.slice(0, 100) };
}

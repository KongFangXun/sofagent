// apps/bridge/src/egress-gate.mjs · Gate 本机服务 egress 客户端（RP-17 M2）
//
// 环回调用 Gate 窄接口 `POST /egress`：入参 `{tenant, payload, target, purpose}`，
// 出参 `{band, text, trace_id, seal, ...}`。fail-closed 口径：未配置 / 不可达 / 非 2xx /
// 坏回执 / 档位非法 ⇒ `{ok:false, band:'block', code}`，调用方不得放行、不得裸出。
//
// 地址解析：`SOFAGENT_EGRESS_GATE_URL` 优先；缺省回 `http://127.0.0.1:${SOFAGENT_GATE_PORT}`；
// 两者皆空 ⇒ 未配置（GATE_UNCONFIGURED）。既有 `SOFAGENT_GATE_URL` 判定门控契约不变。

const BANDS = ['local', 'strip', 'summarize', 'block'];

/** 解析服务基址 / resolve the service base URL */
function baseUrl(env = process.env) {
  const fromUrl = String(env.SOFAGENT_EGRESS_GATE_URL || '').trim();
  if (fromUrl !== '') return fromUrl;
  const port = String(env.SOFAGENT_GATE_PORT || '').trim();
  if (port !== '') return `http://127.0.0.1:${port}`;
  return '';
}

/** 超时毫秒 / resolve timeout */
function timeoutMs(env, opts = {}) {
  const n = Number(opts.timeoutMs ?? env.SOFAGENT_EGRESS_GATE_TIMEOUT_MS ?? 3000);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), 30000) : 3000;
}

/**
 * 调一次 Gate 定档。
 * @param {{tenant:string, payload:string, target:string, purpose:string}} input
 * @param {object} env
 * @param {{baseUrl?:string, timeoutMs?:number}} opts
 * @returns {Promise<{ok:boolean, band:string, text:string, trace_id:(string|null), seal:object, code:string, reasons:array}>}
 */
export async function postEgress(input, env = process.env, opts = {}) {
  const base = opts.baseUrl || baseUrl(env);
  if (base === '') {
    return {
      ok: false, band: 'block', code: 'GATE_UNCONFIGURED', text: '', trace_id: null,
      seal: { recorded: false, code: 'UNCONFIGURED' }, reasons: [],
    };
  }
  const body = JSON.stringify(input);
  let res;
  try {
    res = await fetch(`${base.replace(/\/+$/, '')}/egress`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs(env, opts)),
    });
  } catch (e) {
    return {
      ok: false, band: 'block', code: 'GATE_UNREACHABLE',
      reason: String(e?.message || e), text: '', trace_id: null,
      seal: { recorded: false, code: 'UNREACHABLE' }, reasons: [],
    };
  }
  if (!res.ok) {
    return {
      ok: false, band: 'block', code: `GATE_HTTP_${res.status}`, text: '', trace_id: null,
      seal: { recorded: false, code: `HTTP_${res.status}` }, reasons: [],
    };
  }
  let v;
  try {
    v = await res.json();
  } catch {
    return {
      ok: false, band: 'block', code: 'GATE_BAD_REPLY', text: '', trace_id: null,
      seal: { recorded: false, code: 'BAD_REPLY' }, reasons: [],
    };
  }
  if (!v || typeof v !== 'object' || !BANDS.includes(v.band)) {
    return {
      ok: false, band: 'block', code: 'GATE_BAD_REPLY', text: '', trace_id: null,
      seal: { recorded: false, code: 'BAD_REPLY' }, reasons: [],
    };
  }
  return {
    ok: true,
    band: v.band,
    text: typeof v.text === 'string' ? v.text : '',
    trace_id: v.trace_id ?? null,
    seal: v.seal || { recorded: false, code: 'NO_SEAL_BLOCK' },
    reasons: Array.isArray(v.reasons) ? v.reasons : [],
  };
}

export { baseUrl };

'use strict';

/**
 * 网关审计两处落点（均不记 prompt 正文）：
 *  ① Langfuse GENERATION span：直 POST `<LANGFUSE_BASE_URL>/api/public/ingestion`，
 *     不经 buildBridgeSpans；span 只带 name / model / usage / metadata(trace_id, provider, redacted)，
 *     无 input / output / egressBody。
 *  ② seal `record --event`：契约键闭集（surface/action/subject/verdict/detail），
 *     detail 仅契约字段的 JSON 串，不含 prompt/completion 正文。
 * 任一落点缺配置或失败都不阻断代理主流程，结果回传调用方。
 */

import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const INGESTION_PATH = '/api/public/ingestion';
const SEAL_EVENT_KEYS = ['surface', 'action', 'subject', 'verdict', 'detail'];

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/** traceId：env SOFAGENT_TRACE_ID 非空取之，否则 sha256('gw-trace:' + reqId) 前 32 hex */
export function resolveTraceId(reqId, env = process.env) {
  const explicit = typeof env.SOFAGENT_TRACE_ID === 'string' ? env.SOFAGENT_TRACE_ID.trim() : '';
  if (explicit) return explicit;
  return sha256Hex(`gw-trace:${reqId}`).slice(0, 32);
}

/** 组装 Langfuse ingestion batch（trace-create + generation-create，无正文字段） */
function buildBatch({ traceId, provider, model, usage, redacted }) {
  const metadata = { trace_id: traceId, provider, redacted };
  const traceItemId = sha256Hex(`lf-trace:${traceId}`).slice(0, 32);
  const generationItemId = `obs-${traceId}`;
  return {
    batch: [
      {
        id: traceItemId,
        type: 'trace-create',
        body: { id: traceId, name: 'model-gateway', metadata },
      },
      {
        id: generationItemId,
        type: 'generation-create',
        body: {
          id: generationItemId,
          traceId,
          name: 'model_call',
          model,
          usage: { prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens },
          metadata,
        },
      },
    ],
  };
}

/**
 * recordAudit({ provider, model, usage, redacted, reqId, env, fetchImpl, sealBin, sealCwd, execFileImpl })
 * → { langfuse: { ok, skipped? }, seal: { ok, skipped? } }。
 */
export async function recordAudit(options = {}) {
  const {
    provider, model, usage = {}, redacted = 0, reqId,
    env = process.env, fetchImpl, sealBin, sealCwd, execFileImpl,
  } = options;
  const traceId = resolveTraceId(reqId, env);
  const result = { langfuse: { ok: false }, seal: { ok: false } };

  // ① Langfuse ingestion：base 空则跳过并 warn
  const baseUrl = typeof env.LANGFUSE_BASE_URL === 'string' ? env.LANGFUSE_BASE_URL.trim() : '';
  if (!baseUrl) {
    result.langfuse = { ok: true, skipped: true, reason: 'LANGFUSE_BASE_URL 缺省空，跳过 Langfuse 审计' };
    console.warn('[model-gateway] LANGFUSE_BASE_URL 未配置，Langfuse span 跳过');
  } else {
    const pk = typeof env.LANGFUSE_PUBLIC_KEY === 'string' ? env.LANGFUSE_PUBLIC_KEY.trim() : '';
    const sk = typeof env.LANGFUSE_SECRET_KEY === 'string' ? env.LANGFUSE_SECRET_KEY.trim() : '';
    if (!pk || !sk) {
      result.langfuse = { ok: true, skipped: true, reason: 'LANGFUSE_PUBLIC_KEY/SECRET_KEY 缺省空，跳过 Langfuse 审计' };
      console.warn('[model-gateway] LANGFUSE_PUBLIC_KEY/SECRET_KEY 未配置，Langfuse span 跳过');
    } else {
      try {
        const fetch = fetchImpl || globalThis.fetch;
        const { batch } = buildBatch({ traceId, provider, model, usage, redacted });
        const authorization = `Basic ${Buffer.from(`${pk}:${sk}`).toString('base64')}`;
        const res = await fetch(`${baseUrl.replace(/\/$/, '')}${INGESTION_PATH}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization },
          body: JSON.stringify({ batch }),
          redirect: 'manual',
        });
        result.langfuse = res && res.ok ? { ok: true } : { ok: false, reason: `Langfuse 回包非 2xx：${String(res && res.status)}` };
      } catch (err) {
        result.langfuse = { ok: false, reason: String(err && err.message) };
      }
    }
  }

  // ② seal record：bin 缺则跳过并 warn，不阻断
  const bin = typeof sealBin === 'string' ? sealBin.trim() : '';
  if (!bin) {
    result.seal = { ok: true, skipped: true, reason: 'SOFAGENT_SEAL_BIN 缺省空，跳过 seal 审计' };
    console.warn('[model-gateway] SOFAGENT_SEAL_BIN 未配置，seal 留痕跳过');
  } else {
    const event = {
      surface: 'network',
      action: 'record',
      subject: 'model_call',
      verdict: 'pass',
      detail: JSON.stringify({
        provider, model,
        prompt_tokens: Number(usage.prompt_tokens) || 0,
        completion_tokens: Number(usage.completion_tokens) || 0,
        redacted,
        trace_id: traceId,
      }),
    };
    try {
      const exec = execFileImpl || promisify(execFile);
      // 透传环境：env -i / 最小环境下 seal CLI 仍可见 SEAL_HMAC_KEY / SEAL_HMAC_KEY_FILE 等签名键；
      // process.env 兜底 PATH/HOME 等运行所需键，调用方 env 覆盖同名键（键名以 seal CLI 实际读取为准）。
      const sealEnv = { ...process.env, ...env };
      await exec(bin, ['record', '--event', JSON.stringify(event)], sealCwd ? { cwd: sealCwd, env: sealEnv } : { env: sealEnv });
      result.seal = { ok: true };
    } catch (err) {
      result.seal = { ok: false, reason: String(err && err.message) };
    }
  }

  return result;
}

export { SEAL_EVENT_KEYS };

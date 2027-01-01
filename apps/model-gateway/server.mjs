'use strict';

/**
 * 模型网关回环 HTTP 服务：127.0.0.1:13099，POST /v1/* 统一入口。
 * 管线：限流 → 脱敏 → provider 调用 → 审计两处落点 → 回包 JSON。
 * openai 形入站 stream:true 时走 SSE 流式透传分支（不缓冲整包，tool_calls delta 原样转发）；
 * 其余请求保持既有一次性 JSON 代理路径。配置非法即 fail-closed 拒启（退出码 2）；
 * provider 不可达且配了 fallback 才降级，否则 503。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

import { createLimiter } from './limit.mjs';
import { redactMessages, redactObject } from './redact.mjs';
import { callProvider, callProviderStream, protocolOf, isStreamRequest, OPENAI_PASSTHROUGH_KEYS } from './providers.mjs';
import { recordAudit } from './audit.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.join(HERE, 'config.schema.json');
const DEFAULT_PORT = 13099;
const BIND_HOST = '127.0.0.1';

/** 读取并校验配置；非法即抛错（主流程据此 fail-closed 退出 2） */
export function loadConfig(configPath, env = process.env) {
  const p = typeof configPath === 'string' && configPath.trim() ? configPath.trim() : String(env.MODEL_GATEWAY_CONFIG || '').trim();
  if (!p) throw Object.assign(new Error('网关配置路径缺失（--config 与 MODEL_GATEWAY_CONFIG 皆空），fail-closed'), { code: 'CONFIG_MISSING' });
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (err) {
    throw Object.assign(new Error(`网关配置文件不可读：${String(err && err.message)}`), { code: 'CONFIG_UNREADABLE' });
  }
  let config;
  try {
    config = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('网关配置非 JSON，fail-closed'), { code: 'CONFIG_BAD_JSON' });
  }
  validateConfig(config);
  return config;
}

function isObject(v) { return v != null && typeof v === 'object' && !Array.isArray(v); }

// 允许集取自 config.schema.json 现文：顶层 properties（含必要的 $schema）+ provider 属性集合
const SCHEMA = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));
const TOP_LEVEL_KEYS = new Set([...Object.keys(SCHEMA.properties), '$schema']);
const PROVIDER_KEYS = new Set(Object.keys(SCHEMA.properties.providers.additionalProperties.properties));
const RATELIMIT_KEYS = new Set(Object.keys(SCHEMA.properties.providers.additionalProperties.properties.rateLimit.properties));
const ALLOWED_URL_SCHEMES = ['http:', 'https:'];

/** 对照 config.schema.json 做闭集与跨字段校验；非法即抛错 */
export function validateConfig(config) {
  if (!isObject(config)) throw new Error('网关配置须为对象，fail-closed');
  for (const key of Object.keys(config)) {
    if (!TOP_LEVEL_KEYS.has(key)) throw new Error(`配置含未知顶层键：${String(key)}，fail-closed`);
  }
  if (typeof config.default !== 'string' || config.default.trim() === '') throw new Error('配置 default 缺失，fail-closed');
  if (!isObject(config.providers) || Object.keys(config.providers).length === 0) {
    throw new Error('配置 providers 须为非空对象，fail-closed');
  }
  const knownKinds = ['openai-compat', 'local-s1m', 'local-http'];
  for (const [id, provider] of Object.entries(config.providers)) {
    if (!isObject(provider)) throw new Error(`provider ${id} 须为对象，fail-closed`);
    for (const key of Object.keys(provider)) {
      if (!PROVIDER_KEYS.has(key)) throw new Error(`provider ${id} 含未知属性：${String(key)}，fail-closed`);
    }
    if (!knownKinds.includes(provider.kind)) throw new Error(`provider ${id} kind 闭集外：${String(provider.kind)}`);
    if (provider.protocol !== undefined && !['openai', 'systemone'].includes(provider.protocol)) {
      throw new Error(`provider ${id} protocol 闭集外：${String(provider.protocol)}，fail-closed`);
    }
    if (typeof provider.baseUrl !== 'string' || provider.baseUrl.trim() === '') throw new Error(`provider ${id} baseUrl 缺失，fail-closed`);
    let baseUrlParsed;
    try {
      baseUrlParsed = new URL(provider.baseUrl);
    } catch {
      throw new Error(`provider ${id} baseUrl 非法 URL，fail-closed`);
    }
    if (!ALLOWED_URL_SCHEMES.includes(baseUrlParsed.protocol)) {
      throw new Error(`provider ${id} baseUrl scheme 不允许：${baseUrlParsed.protocol}，fail-closed`);
    }
    if (typeof provider.model !== 'string' || provider.model.trim() === '') throw new Error(`provider ${id} model 缺失，fail-closed`);
    if (!isObject(provider.rateLimit)) throw new Error(`provider ${id} rateLimit 须为对象，fail-closed`);
    for (const k of Object.keys(provider.rateLimit)) {
      if (!RATELIMIT_KEYS.has(k)) throw new Error(`provider ${id} rateLimit 未知键：${String(k)}，fail-closed`);
    }
    for (const k of ['rpm', 'concurrency']) {
      const n = Number(provider.rateLimit[k]);
      if (!Number.isInteger(n) || n < 1) throw new Error(`provider ${id} rateLimit.${k} 须为正整数，fail-closed`);
    }
  }
  if (!Object.prototype.hasOwnProperty.call(config.providers, config.default)) {
    throw new Error(`default 不在 providers 内：${config.default}，fail-closed`);
  }
  if (config.fallback !== undefined) {
    if (typeof config.fallback !== 'string' || config.fallback.trim() === '') throw new Error('fallback 须为非空字符串，fail-closed');
    if (!Object.prototype.hasOwnProperty.call(config.providers, config.fallback)) {
      throw new Error(`fallback 不在 providers 内：${config.fallback}，fail-closed`);
    }
    if (config.fallback === config.default) throw new Error('fallback 不得等于 default，fail-closed');
  }
  return config;
}

function sendJson(res, status, payload, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('请求体非 JSON')); }
    });
    req.on('error', reject);
  });
}

/** 仅「不可达」或「上游 5xx」才降级；429/401/所有 4xx 不降级、透传原状态 */
function isDegradableErr(err) {
  return err.kind === 'unreachable' ||
    (err.kind === 'http' && err.status >= 500 && err.status <= 599);
}

/**
 * createGateway({ config, port, env, fetchImpl, sealBin, sealCwd }) → { httpServer, port, close }。
 * port 传 0 由操作系统分配临时端口；env / fetchImpl / sealBin / sealCwd 均可注入测试桩。
 */
export function createGateway({ config, port = 0, env = process.env, fetchImpl, sealBin, sealCwd } = {}) {
  validateConfig(config);
  const limiters = new Map();

  function limiterFor(providerId, provider) {
    let limiter = limiters.get(providerId);
    if (!limiter) {
      limiter = createLimiter(provider.rateLimit);
      limiters.set(providerId, limiter);
    }
    return limiter;
  }

  /** 按 provider 协议形态脱敏并装配上行体：openai 脱敏 messages + 白名单键原样带出；systemone 深度脱敏 state/questions */
  function prepareBody(provider, rawBody) {
    if (protocolOf(provider) === 'systemone') {
      const { redacted, count } = redactObject({ state: rawBody.state, questions: rawBody.questions });
      return { protocol: 'systemone', count, callBody: { state: redacted.state, questions: redacted.questions } };
    }
    const { redacted, count } = redactMessages(Array.isArray(rawBody.messages) ? rawBody.messages : []);
    const callBody = { messages: redacted };
    for (const key of OPENAI_PASSTHROUGH_KEYS) {
      if (rawBody[key] !== undefined) callBody[key] = rawBody[key];
    }
    return { protocol: 'openai', count, callBody };
  }

  /** fallback 候选：配了且存在且不等于主 provider 才返回，否则 null */
  function fallbackOf(providerId) {
    const fbId = config.fallback;
    if (fbId && config.providers[fbId] && fbId !== providerId) return { fbId, provider: config.providers[fbId] };
    return null;
  }

  /** 4xx 透传既有错误信封；其余非降级错误回 502 */
  function sendNonDegradable(res, primaryErr, providerId) {
    if (primaryErr.kind === 'http' && primaryErr.status >= 400 && primaryErr.status <= 499) {
      const headers = {};
      if (primaryErr.status === 429 && primaryErr.retryAfter) headers['Retry-After'] = primaryErr.retryAfter;
      return sendJson(res, primaryErr.status, {
        ok: false, code: 'PROVIDER_REJECTED', provider: providerId, status: primaryErr.status,
      }, headers);
    }
    return sendJson(res, 502, { error: 'GATEWAY_ERROR', message: String(primaryErr && primaryErr.message) });
  }

  /** 可降级错误但未配 fallback：回 503 PROVIDER_UNAVAILABLE（与既有口径一致） */
  function sendUnavailable(res, providerId) {
    return sendJson(res, 503, { ok: false, code: 'PROVIDER_UNAVAILABLE', provider: providerId });
  }

  /** 流式分支：上游 2xx 后按行原样转发 SSE；usage 取流末 chunk；客户端断开中止上游；审计照落（不落正文） */
  async function handleStream({ req, res, body, prep, provider, providerId, reqId }) {
    const abortController = new AbortController();
    const abortUpstream = () => {
      if (!res.writableEnded) abortController.abort();
    };
    req.on('close', abortUpstream);
    res.on('close', abortUpstream);

    let usedProvider = providerId;
    let degradedFrom = null;
    let curPrep = prep;
    let handle;
    try {
      try {
        handle = await callProviderStream(provider, curPrep.callBody, { env, fetchImpl, signal: abortController.signal });
      } catch (primaryErr) {
        const fb = fallbackOf(providerId);
        if (isDegradableErr(primaryErr) && fb) {
          curPrep = prepareBody(fb.provider, body);
          handle = await callProviderStream(fb.provider, curPrep.callBody, { env, fetchImpl, signal: abortController.signal });
          usedProvider = fb.fbId;
          degradedFrom = providerId;
        } else if (isDegradableErr(primaryErr)) {
          return sendUnavailable(res, providerId);
        } else {
          return sendNonDegradable(res, primaryErr, providerId);
        }
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
        'connection': 'keep-alive',
      });

      const usage = { prompt_tokens: 0, completion_tokens: 0 };
      let buffer = '';
      const decoder = new TextDecoder();
      const reader = handle.body && typeof handle.body.getReader === 'function' ? handle.body.getReader() : null;
      let upstreamDone = false;
      try {
        while (reader && !upstreamDone) {
          const { value, done: readerDone } = await reader.read();
          if (readerDone) break;
          handle.heartbeat();
          if (value) {
            res.write(value);
            buffer += decoder.decode(value, { stream: true });
            let nl;
            while ((nl = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, nl).replace(/\r$/, '');
              buffer = buffer.slice(nl + 1);
              const trimmed = line.trim();
              if (!trimmed.startsWith('data:')) continue;
              const payload = trimmed.slice(5).trim();
              if (payload === '[DONE]') { upstreamDone = true; continue; }
              let chunk;
              try { chunk = JSON.parse(payload); } catch { continue; }
              const u = chunk.usage || chunk.choices?.[0]?.usage;
              if (u && typeof u === 'object') {
                usage.prompt_tokens = Number(u.prompt_tokens) || 0;
                usage.completion_tokens = Number(u.completion_tokens) || 0;
              }
            }
          }
          if (res.destroyed || res.writableEnded) break;
        }
      } catch {
        // 流中段错（上游断开 / 客户端中止）：按中止收口，不再改状态码
      } finally {
        if (reader) { try { reader.releaseLock(); } catch { /* ignore */ } }
        handle.dispose();
      }

      await recordAudit({
        provider: usedProvider, model: handle.model, usage,
        redacted: curPrep.count, reqId, env, fetchImpl, sealBin, sealCwd, degradedFrom,
      });
      res.end();
    } catch (err) {
      if (!res.headersSent) return sendJson(res, 502, { error: 'GATEWAY_ERROR', message: String(err && err.message) });
      try { res.end(); } catch { /* ignore */ }
    }
  }

  async function handle(req, res) {
    const reqId = randomUUID();
    const url = new URL(req.url, `http://${BIND_HOST}`);
    if (!url.pathname.startsWith('/v1/')) return sendJson(res, 404, { error: 'NOT_FOUND' });
    const segments = url.pathname.slice('/v1/'.length).split('/').filter(Boolean);
    const routeId = segments[0];
    const providerId = Object.prototype.hasOwnProperty.call(config.providers, routeId) ? routeId : config.default;
    const provider = config.providers[providerId];
    const limiter = limiterFor(providerId, provider);

    const slot = limiter.acquire();
    if (!slot.ok) {
      return sendJson(res, 429, { error: 'RATE_LIMITED', retryAfterSec: slot.retryAfterSec },
        { 'Retry-After': String(slot.retryAfterSec) });
    }
    try {
      const body = await readBody(req);
      const wantStream = protocolOf(provider) === 'openai' && isStreamRequest(body);
      if (wantStream) {
        return await handleStream({ req, res, body, prep: prepareBody(provider, body), provider, providerId, reqId });
      }

      let usedProvider = providerId;
      let degradedFrom = null;
      let prep = prepareBody(provider, body);
      let outcome;
      try {
        outcome = await callProvider(provider, prep.callBody, { env, fetchImpl });
      } catch (primaryErr) {
        const fb = fallbackOf(providerId);
        if (isDegradableErr(primaryErr) && fb) {
          prep = prepareBody(fb.provider, body);
          outcome = await callProvider(fb.provider, prep.callBody, { env, fetchImpl });
          usedProvider = fb.fbId;
          degradedFrom = providerId;
        } else if (isDegradableErr(primaryErr)) {
          return sendUnavailable(res, providerId);
        } else {
          return sendNonDegradable(res, primaryErr, providerId);
        }
      }

      await recordAudit({
        provider: usedProvider, model: outcome.model, usage: outcome.usage,
        redacted: prep.count, reqId, env, fetchImpl, sealBin, sealCwd, degradedFrom,
      });
      const envelope = {
        provider: usedProvider, model: outcome.model, content: outcome.content,
        usage: outcome.usage, redacted: prep.count,
        ...(degradedFrom ? { degraded_from: degradedFrom } : {}),
      };
      // openai 形：message（含 tool_calls）/finish_reason/choices 原结构随回包透传，不剥离；
      // systemone 形：上游正文字段（answers/dist/energy/preview）随回包透传
      if (outcome.protocol === 'openai') {
        if (outcome.message) envelope.message = outcome.message;
        if (outcome.finishReason !== undefined) envelope.finish_reason = outcome.finishReason;
        if (outcome.choices) envelope.choices = outcome.choices;
      } else if (outcome.reply && typeof outcome.reply === 'object') {
        for (const key of ['answers', 'dist', 'energy', 'preview']) {
          if (Object.prototype.hasOwnProperty.call(outcome.reply, key)) envelope[key] = outcome.reply[key];
        }
      }
      return sendJson(res, 200, envelope);
    } catch (err) {
      return sendJson(res, 502, { error: 'GATEWAY_ERROR', message: String(err && err.message) });
    } finally {
      limiter.release();
    }
  }

  const httpServer = http.createServer((req, res) => {
    handle(req, res).catch((err) => sendJson(res, 500, { error: 'INTERNAL', message: String(err && err.message) }));
  });

  return {
    httpServer,
    port,
    listen() { return new Promise((resolve) => httpServer.listen(port, BIND_HOST, () => resolve(httpServer.address().port))); },
    close() {
      return new Promise((resolve) => {
        httpServer.closeAllConnections?.();
        httpServer.close(resolve);
      });
    },
  };
}

function main() {
  const argv = process.argv.slice(2);
  let configPath = '';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--config' && argv[i + 1] !== undefined) configPath = argv[i + 1];
  }
  let config;
  try {
    config = loadConfig(configPath);
  } catch (err) {
    console.error(`[model-gateway] ${String(err && err.message)}`);
    process.exit(2);
  }
  const sealBin = process.env.SOFAGENT_SEAL_BIN || '';
  const gateway = createGateway({ config, port: DEFAULT_PORT, sealBin });
  gateway.listen().then((actualPort) => {
    console.log(`[model-gateway] listening on ${BIND_HOST}:${actualPort}`);
  }).catch((err) => {
    console.error(`[model-gateway] 监听失败：${String(err && err.message)}`);
    process.exit(2);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(HERE, 'server.mjs')) {
  main();
}

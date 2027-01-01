/**
 * agent-http · 外部 Agent 原生入站 Source 插件（DSH SourceKind 插件，ESM）
 *
 * 外部 Agent（WorkBuddy / Codex / 豆包工作等）持绑定固定 actorId 的 Bearer Token，
 * 在本机回环 127.0.0.1 调 POST /trigger，插件构造原生 Trigger 并调用 SourceContext.receive，
 * 由上游 Intake、Scope 与 Policy 准入（policy.sources['agent-http'].allowed + addressed 判 explicit）。
 */
import http from 'node:http'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { buildVerifiedExperienceBlock } from '../src/verified-experience.mjs'
import { searchVerified } from '../src/verified-retrieval.mjs'

export const SOURCE_KIND = 'agent-http'
export const HEALTH_ENTRY = 'agentHttp'
export const MAX_BODY_BYTES = 32 * 1024
export const name = 'agent-http-source'
export const inject = ['orchestrator']

const DEDUPE_MEMORY_MAX = 10_000
const REQUEST_ID_RE = /^[\s\S]{1,80}$/
const EXP_ID_RESERVE = 120

async function loadZod() {
  try {
    const mod = await import('zod')
    return mod.z ?? mod.default?.z ?? mod.default ?? mod
  } catch {
    // Plugin mounted by absolute path outside a package tree: resolve zod from host profile instead.
  }
  const req = createRequire(import.meta.url)
  const unwrap = (mod) => mod?.z ?? mod?.default?.z ?? mod?.default ?? mod
  if (process.env.AGENT_HTTP_ZOD_PATH) {
    try { return unwrap(req(process.env.AGENT_HTTP_ZOD_PATH)) } catch { /* fall through */ }
  }
  const bases = [
    process.env.DSH_PROFILE_DIR ? join(process.env.DSH_PROFILE_DIR, 'package.json') : '',
    process.env.DSH_HOME ? join(process.env.DSH_HOME, 'profiles', 'superagent', 'package.json') : '',
    join(homedir(), '.dsh', 'profiles', 'superagent', 'package.json'),
    '/opt/dsh-superagent/package.json',
  ].filter(Boolean)
  for (const base of bases) {
    try { return unwrap(createRequire(base)('zod')) } catch { /* try next candidate */ }
  }
  throw new Error('agent-http: cannot resolve zod; install zod or set AGENT_HTTP_ZOD_PATH to the zod package directory')
}

const z = await loadZod()

const TokenEntrySchema = z.object({
  actorId: z.string().trim().min(1).max(200),
  tokenEnv: z.string().trim().min(1).max(200).optional(),
  token: z.string().min(16).max(512).optional(),
  name: z.string().max(100).optional(),
}).strict().refine(entry => Boolean(entry.token || entry.tokenEnv), {
  message: 'either tokenEnv (recommended) or token is required',
})

export const AgentHttpConfigSchema = z.object({
  port: z.number().int().min(0).max(65535).default(13091),
  tokens: z.array(TokenEntrySchema).default([]),
}).strict()

const AgentHttpPolicySchema = z.object({
  allowed: z.array(z.object({
    id: z.string().trim().min(1).max(200),
    name: z.string().max(100).optional(),
  }).strict()).default([]),
}).strict()

const textField = (key, zh, en, optional = false, extra = {}) => ({
  key,
  type: 'text',
  optional: optional || undefined,
  label: { zh, en },
  ...extra,
})

export const agentHttpKind = {
  kind: SOURCE_KIND,
  title: { zh: '外部 Agent HTTP 派活', en: 'External Agent HTTP' },
  description: {
    zh: '在本机回环 127.0.0.1 接收外部 Agent 的 Bearer 认证派活请求，按令牌绑定 actorId 生成原生 Trigger。',
    en: 'Loopback HTTP ingress for external agents; binds each Bearer token to a fixed actorId and emits native Triggers.',
  },
  schema: AgentHttpConfigSchema,
  fields: [
    {
      key: 'port',
      type: 'number',
      min: 1,
      max: 65535,
      advanced: true,
      label: { zh: '监听端口（仅绑 127.0.0.1）', en: 'Listen port (loopback only)' },
      hint: { zh: '默认 13091；修改端口需重载插件生效', en: 'Default 13091; reload the plugin after changing' },
    },
    {
      key: 'tokens',
      type: 'rows',
      label: { zh: '令牌与 actorId 绑定', en: 'Token to actorId bindings' },
      columns: [
        textField('actorId', '绑定主体 actorId', 'Bound actor ID'),
        textField('tokenEnv', '令牌环境变量名', 'Token env variable', true),
        textField('token', '直传令牌（仅本地测试）', 'Literal token (local test only)', true),
        textField('name', '显示名称', 'Display name', true),
      ],
    },
  ],
  health: [HEALTH_ENTRY],
  scope() {
    return { listened: true, observed: false }
  },
  threadContext: {
    messageId(trigger) {
      return String(trigger.meta?.messageId ?? trigger.id)
    },
    async read(_commands, trigger, part, cursor) {
      const body = {
        text: trigger.text,
        requestId: trigger.meta?.requestId ?? '',
        ...(trigger.meta?.title !== undefined ? { title: trigger.meta.title } : {}),
        ...(trigger.meta?.contextNote !== undefined ? { contextNote: trigger.meta.contextNote } : {}),
      }
      if (part === 'parent' || cursor !== undefined) return { messages: [], body }
      return {
        messages: [{ id: agentHttpKind.threadContext.messageId(trigger), from: trigger.actor.id, at: trigger.at, text: trigger.text }],
        body,
      }
    },
  },
  policy: {
    schema: AgentHttpPolicySchema,
    fields: [{
      key: 'allowed',
      type: 'rows',
      label: { zh: '允许派活的外部主体（actorId）', en: 'Allowed actor IDs' },
      columns: [
        textField('id', '主体 actorId', 'Actor ID'),
        textField('name', '名称', 'Name', true),
      ],
    }],
    explicit: {
      zh: '持绑定该 actorId 的有效令牌调用 POST /trigger 显式派活',
      en: 'POST /trigger authenticated by a token bound to this actorId',
    },
  },
}

/** Validate and normalize the JSON request body. Pure; never throws. */
export function parseBody(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, code: 'INVALID_BODY', message: 'request body must be a JSON object' }
  }
  const text = input.text
  if (typeof text !== 'string' || text.trim().length < 1 || [...text].length > 4000) {
    return { ok: false, code: 'INVALID_BODY', message: 'text must be a string of 1..4000 characters' }
  }
  const requestId = input.request_id
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId) || requestId.trim().length < 1) {
    return { ok: false, code: 'INVALID_BODY', message: 'request_id must be a non-empty string of 1..80 characters' }
  }
  const title = input.title
  if (title !== undefined && (typeof title !== 'string' || [...title].length > 120)) {
    return { ok: false, code: 'INVALID_BODY', message: 'title must be a string of at most 120 characters' }
  }
  const contextNote = input.context_note
  if (contextNote !== undefined && (typeof contextNote !== 'string' || [...contextNote].length > 1000)) {
    return { ok: false, code: 'INVALID_BODY', message: 'context_note must be a string of at most 1000 characters' }
  }
  return {
    ok: true,
    value: {
      text,
      request_id: requestId,
      ...(title !== undefined ? { title } : {}),
      ...(contextNote !== undefined ? { context_note: contextNote } : {}),
    },
  }
}

/** Build an upstream-compatible Trigger for an authenticated actor. Pure. */
export function buildTrigger({ body, actorId, source = SOURCE_KIND, now } = {}) {
  if (!body || typeof body.text !== 'string' || !body.request_id) throw new Error('buildTrigger requires validated body and actorId')
  if (!actorId || typeof actorId !== 'string') throw new Error('buildTrigger requires actorId')
  const digest = crypto.createHash('sha256').update(`${actorId}\n${body.request_id}`, 'utf8').digest('hex')
  const at = new Date(now ? now() : Date.now()).toISOString()
  return {
    id: `agent-http:${digest.slice(0, 32)}`,
    source,
    threads: [{ source, id: `task:${digest.slice(32, 56)}` }],
    actor: { source, id: actorId },
    human: true,
    addressed: 'mention',
    at,
    text: body.text,
    meta: {
      requestId: body.request_id,
      messageId: `agent-http:${digest.slice(0, 32)}`,
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.context_note !== undefined ? { contextNote: body.context_note } : {}),
    },
  }
}

/**
 * 给已审经验参考块的每个条目行加 `exp_id:<16hex> ` 前缀（纯函数）。
 * 只改块内以 "- " 开头的条目行，边界标签与提示行逐字不动；条目行正文即 verified text（清洗后），以其为 q 检索可命中自身并取得派生 id，
 * 命中 snippet 与行正文逐字相等才打标（防误标）；同一 id 只标一次。返回 { block, ids }。
 */
export function tagVerifiedBlock(block, _queryText, { dir, limit = 20, budgetChars = 4000 } = {}) {
  const ids = []
  const lines = String(block).split('\n').map((line) => {
    if (!line.startsWith('- ')) return line
    const body = line.slice(2)
    if ([...body].length > 200) return line
    let hit
    try { hit = searchVerified(dir, { q: body, limit, budgetChars }).items.find((it) => it.snippet === body) } catch { return line }
    if (!hit || ids.includes(hit.id)) return line
    ids.push(hit.id)
    return `- exp_id:${hit.id} ${body}`
  })
  return { block: lines.join('\n'), ids }
}

function resolveToken(entry, env) {
  if (entry.tokenEnv) {
    const fromEnv = env?.[entry.tokenEnv]
    return typeof fromEnv === 'string' && fromEnv.length >= 16 ? fromEnv : undefined
  }
  return typeof entry.token === 'string' && entry.token.length >= 16 ? entry.token : undefined
}

/**
 * Constant-time Bearer token authenticator; each token is bound to one actorId.
 * Accepts a static `tokens` array or a `getTokens` provider evaluated per request.
 */
export function createTokenAuth(options = {}) {
  const env = options.env ?? process.env
  const staticTokens = Array.isArray(options.tokens) ? options.tokens : []
  const getTokens = typeof options.getTokens === 'function' ? options.getTokens : () => staticTokens
  return function authenticate(headerValue) {
    if (typeof headerValue !== 'string' || !/^Bearer\s+\S+$/i.test(headerValue)) {
      return { ok: false, code: 'UNAUTHORIZED' }
    }
    const presented = headerValue.replace(/^Bearer\s+/i, '').trim()
    const presentedDigest = crypto.createHash('sha256').update(presented, 'utf8').digest()
    let entries
    try { entries = getTokens() } catch { return { ok: false, code: 'UNAUTHORIZED' } }
    if (!Array.isArray(entries) || entries.length === 0) return { ok: false, code: 'UNAUTHORIZED' }
    let matched
    for (const entry of entries) {
      const secret = entry ? resolveToken(entry, env) : undefined
      const expected = secret ? crypto.createHash('sha256').update(secret, 'utf8').digest() : crypto.createHash('sha256').update('').digest()
      const equal = crypto.timingSafeEqual(presentedDigest, expected)
      if (equal && secret && !matched) matched = entry
    }
    if (!matched) return { ok: false, code: 'UNAUTHORIZED' }
    return { ok: true, actorId: matched.actorId, ...(matched.name ? { name: matched.name } : {}) }
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] ?? 0)
    if (Number.isFinite(declared) && declared > maxBytes) {
      reject(Object.assign(new Error('request body exceeds 32KB limit'), { code: 'PAYLOAD_TOO_LARGE' }))
      req.resume()
      return
    }
    const chunks = []
    let total = 0
    let failed = false
    req.on('data', chunk => {
      if (failed) return
      total += chunk.length
      if (total > maxBytes) {
        failed = true
        reject(Object.assign(new Error('request body exceeds 32KB limit'), { code: 'PAYLOAD_TOO_LARGE' }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (failed) return
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
      catch { reject(Object.assign(new Error('request body is not valid JSON'), { code: 'INVALID_JSON' })) }
    })
    req.on('error', error => { if (!failed) reject(error) })
  })
}

/**
 * Start the loopback HTTP server. Refuses non-loopback `host` synchronously.
 * Returns a Promise resolving to `{ server, port, host, close }`; `port: 0` picks a free OS port.
 */
export function startAgentHttpServer(options = {}) {
  const host = options.host === undefined ? '127.0.0.1' : options.host
  if (host !== '127.0.0.1') throw new Error('agent-http refuses non-loopback host; must be 127.0.0.1')
  const port = options.port === undefined ? 13091 : options.port
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('agent-http port must be an integer in 0..65535')
  const receive = options.receive
  if (typeof receive !== 'function') throw new Error('agent-http requires a receive(trigger) function')
  const sourceKind = options.sourceKind ?? SOURCE_KIND
  const now = options.now
  const authenticate = options.auth ?? createTokenAuth({
    getTokens: options.getTokens ?? (() => options.tokens ?? []),
    env: options.env,
  })
  const kvState = options.state
  const done = new Map()
  const inflight = new Map()

  const kvKey = (actorId, requestId) =>
    'agent-http:req:' + crypto.createHash('sha256').update(`${actorId}\n${requestId}`, 'utf8').digest('hex').slice(0, 40)

  const readStored = (key, stateKey) => {
    if (done.has(key)) return done.get(key)
    if (kvState && typeof kvState.get === 'function') {
      try {
        const saved = kvState.get(stateKey)
        if (saved && typeof saved.triggerId === 'string') {
          const record = {
            ok: true,
            triggerId: saved.triggerId,
            ticketId: saved.ticketId ?? null,
            accepted: saved.accepted !== false,
            actorId: saved.actorId,
            receiveResult: saved.receiveResult ?? 'stored',
            duplicate: false,
          }
          done.set(key, record)
          return record
        }
      } catch { /* KV cursor read failed; memory dedupe still applies */ }
    }
    return undefined
  }

  const handleTrigger = async (req, res) => {
    const identity = authenticate(req.headers.authorization)
    if (!identity.ok) { sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED' }); return }
    const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
    if (contentType !== 'application/json') {
      sendJson(res, 415, { ok: false, code: 'UNSUPPORTED_MEDIA_TYPE' }); return
    }
    let rawBody
    try { rawBody = await readJsonBody(req, MAX_BODY_BYTES) }
    catch (error) {
      if (error?.code === 'PAYLOAD_TOO_LARGE') sendJson(res, 413, { ok: false, code: 'PAYLOAD_TOO_LARGE' })
      else sendJson(res, 400, { ok: false, code: 'INVALID_JSON', message: String(error?.message ?? error) })
      return
    }
    if (rawBody && typeof rawBody === 'object' && rawBody.actor_id !== undefined && rawBody.actor_id !== identity.actorId) {
      sendJson(res, 403, { ok: false, code: 'ACTOR_MISMATCH' }); return
    }
    const parsed = parseBody(rawBody)
    if (!parsed.ok) { sendJson(res, 400, { ok: false, code: parsed.code, message: parsed.message }); return }

    const body = parsed.value
    const key = `${sourceKind}:${identity.actorId}\n${body.request_id}`
    const existing = readStored(key, kvKey(identity.actorId, body.request_id))
    if (existing) { sendJson(res, 200, { ...existing, duplicate: true }); return }
    if (inflight.has(key)) {
      const result = await inflight.get(key)
      sendJson(res, result.status, result.status === 200 ? { ...result.body, duplicate: true } : result.body)
      return
    }

    const task = (async () => {
      // 已审组织经验参考块（默认关）：仅在非重复请求通过去重闸后、buildTrigger 前拼装进 trigger.text；
      // 原 body.text 逐字保留在最前，按 UTF-16 长度 ≤4000（对齐下游截断窗口）控制块预算，放不下的块整块跳过。
      // trigger.id 只由 actorId + request_id 决定，不受附加块影响；读取异常静默降级为原文，绝不阻塞派活。
      const verifiedSwitchOn = options.verifiedContextEnabled === true || process.env.STATION_VERIFIED_CONTEXT_ENABLED === '1'
      let triggerBody = body
      let expIds = []
      if (verifiedSwitchOn) {
        try {
          const baseUtf16 = body.text.length
          const budget = Math.min(1600, 4000 - baseUtf16 - 1)
          // 每条 exp_id 标记前缀最多占 25 个 UTF-16 单元（"- exp_id:" + 16hex + " "，替换原 "- " 2 单元净增 23），最多 5 条 → 预留 120
          if (budget >= 120) {
            const block = buildVerifiedExperienceBlock(body.text, {
              enabled: true,
              maxChars: Math.max(120, budget - EXP_ID_RESERVE),
              dir: options.verifiedDir || process.env.STATION_VERIFIED_DIR || undefined,
            })
            if (block && baseUtf16 + 1 + block.length <= 4000) {
              // 复用采纳回执：按派生 id 给块内命中行打 exp_id 标记（只记 id 不记正文）；标记后仍须 ≤4000，放不下的标记不打
              const marked = tagVerifiedBlock(block, body.text, { dir: options.verifiedDir || process.env.STATION_VERIFIED_DIR || undefined })
              expIds = marked.ids
              const markedBlock = baseUtf16 + 1 + marked.block.length <= 4000 ? marked.block : block
              if (markedBlock === block) expIds = []
              triggerBody = { ...body, text: `${body.text}\n${markedBlock}` }
            }
          }
        } catch {
          console.error('agent-http: verified experience reference skipped')
        }
      }
      const trigger = buildTrigger({ body: triggerBody, actorId: identity.actorId, source: sourceKind, now })
      let result
      try {
        result = await receive(trigger)
      } catch (error) {
        return { status: 502, body: { ok: false, code: 'RECEIVE_ERROR', message: String(error?.message ?? error).slice(0, 300) } }
      }
      const receiveResult = typeof result === 'string'
        ? result
        : (result && typeof result === 'object' && typeof result.result === 'string' ? result.result : 'stored')
      if (receiveResult === 'filtered') {
        return {
          status: 400,
          body: { ok: false, code: 'TRIGGER_FILTERED', message: 'trigger was filtered by source scope', triggerId: trigger.id, actorId: identity.actorId },
        }
      }
      const ticketId = result && typeof result === 'object' && typeof result.ticketId === 'string' ? result.ticketId : null
      const accepted = receiveResult === 'stored' || receiveResult === 'duplicate'
      const responseBody = { ok: true, triggerId: trigger.id, ticketId, accepted, actorId: identity.actorId, duplicate: false, receiveResult, exp_ids: expIds }
      if (receiveResult === 'stored' || receiveResult === 'duplicate') {
        done.set(key, responseBody)
        while (done.size > DEDUPE_MEMORY_MAX) done.delete(done.keys().next().value)
        if (kvState && typeof kvState.set === 'function') {
          try { kvState.set(kvKey(identity.actorId, body.request_id), { triggerId: trigger.id, ticketId, accepted, actorId: identity.actorId, receiveResult, at: trigger.at }) }
          catch { /* persistence best-effort; trigger is already stored by Engine */ }
        }
      }
      return { status: 200, body: responseBody }
    })()
    inflight.set(key, task)
    try {
      const result = await task
      sendJson(res, result.status, result.body)
    } finally {
      inflight.delete(key)
    }
  }

  // POST /experience-search：worker 回合内主动检索已审经验（与 /trigger 同口径 Bearer 校验；只读，不走 receive）
  const handleExperienceSearch = async (req, res) => {
    const identity = authenticate(req.headers.authorization)
    if (!identity.ok) { sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED' }); return }
    const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
    if (contentType !== 'application/json') { sendJson(res, 415, { ok: false, code: 'UNSUPPORTED_MEDIA_TYPE' }); return }
    let rawBody
    try { rawBody = await readJsonBody(req, MAX_BODY_BYTES) }
    catch (error) {
      if (error?.code === 'PAYLOAD_TOO_LARGE') sendJson(res, 413, { ok: false, code: 'PAYLOAD_TOO_LARGE' })
      else sendJson(res, 400, { ok: false, code: 'INVALID_JSON', message: String(error?.message ?? error) })
      return
    }
    const q = rawBody?.q
    if (typeof q !== 'string' || q.trim().length === 0 || [...q].length > 200) {
      sendJson(res, 400, { ok: false, code: 'INVALID_ARG', message: 'q must be a non-empty string of at most 200 characters' }); return
    }
    const limit = rawBody.limit === undefined ? undefined : Number(rawBody.limit)
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 20)) {
      sendJson(res, 400, { ok: false, code: 'INVALID_ARG', message: 'limit must be an integer in 1..20' }); return
    }
    try {
      const dir = options.verifiedDir || process.env.STATION_VERIFIED_DIR
      if (!dir) { sendJson(res, 200, { ok: true, items: [], truncated: false }); return }
      sendJson(res, 200, searchVerified(dir, { q, limit }))
    } catch (error) {
      sendJson(res, 400, { ok: false, code: 'INVALID_ARG', message: String(error?.message ?? error).slice(0, 200) })
    }
  }

  const server = http.createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0]
    if (req.method === 'GET' && pathname === '/healthz') { sendJson(res, 200, { ok: true }); return }
    if (pathname !== '/trigger' && pathname !== '/experience-search') { sendJson(res, 404, { ok: false, code: 'NOT_FOUND' }); return }
    if (req.method !== 'POST') { sendJson(res, 404, { ok: false, code: 'NOT_FOUND' }); return }
    const handler = pathname === '/trigger' ? handleTrigger : handleExperienceSearch
    handler(req, res).catch(error => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, code: 'INTERNAL_ERROR', message: String(error?.message ?? error).slice(0, 200) })
      else res.end()
    })
  })

  return new Promise((resolve, reject) => {
    const onStartupError = (error) => reject(error)
    server.once('error', onStartupError)
    server.listen(port, host, () => {
      server.off('error', onStartupError)
      server.on('error', error => options.logger?.error?.('agent-http server error: %s', String(error?.message ?? error)))
      const address = server.address()
      resolve({
        server,
        port: typeof address === 'object' && address ? address.port : port,
        host,
        close: () => new Promise(doneClose => {
          server.close(() => doneClose())
          server.closeAllConnections?.()
        }),
      })
    })
  })
}

/** Cordis ESM plugin entry; registers SourceKind and owns the HTTP server lifecycle. */
export function apply(ctx, cordisConfig = {}) {
  const orchestrator = ctx.orchestrator
  if (!orchestrator?.sources || typeof orchestrator.context !== 'function') {
    throw new Error('agent-http requires orchestrator service (inject = ["orchestrator"])')
  }
  const bootstrap = AgentHttpConfigSchema.partial().parse(cordisConfig ?? {})
  ctx.effect(() => orchestrator.sources.register(agentHttpKind), 'agent-http: source kind')
  ctx.effect(() => {
    const source = orchestrator.context(agentHttpKind)
    const liveConfig = () => {
      try { return source.config(SOURCE_KIND) } catch { return undefined }
    }
    const port = liveConfig()?.port ?? bootstrap.port ?? 13091
    const getTokens = () => {
      const current = liveConfig()
      if (current === undefined) return []
      if (Array.isArray(current.tokens) && current.tokens.length > 0) return current.tokens
      return bootstrap.tokens ?? []
    }
    const opening = startAgentHttpServer({
      port,
      getTokens,
      receive: trigger => source.receive(trigger),
      state: source.state,
      logger: ctx.logger,
    })
    opening.then(handle => {
      try {
        source.report(HEALTH_ENTRY, { state: 'ready', detail: `listening on 127.0.0.1:${handle.port}`, at: new Date().toISOString() })
      } catch { /* registration may already have ended */ }
    }).catch(error => {
      ctx.logger?.error?.('agent-http listen failed: %s', String(error?.message ?? error))
      try {
        source.report(HEALTH_ENTRY, { state: 'error', detail: `listen failed: ${String(error?.message ?? error).slice(0, 200)}`, at: new Date().toISOString() })
      } catch { /* registration may already have ended */ }
    })
    return async () => {
      const handle = await opening.catch(() => undefined)
      if (handle) await handle.close()
    }
  }, 'agent-http: loopback http server')
}

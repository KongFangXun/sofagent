import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  SOURCE_KIND,
  agentHttpKind,
  buildTrigger,
  parseBody,
  createTokenAuth,
  startAgentHttpServer,
} from '../source-agent/index.mjs'
import { scanSecrets, scanSelfContainment } from '../station/gate-v2.mjs'

const SAMPLE_CRED_A = 'tok-alpha-0123456789abcdef'
const SAMPLE_CRED_B = 'tok-beta-9876543210fedcba'
const TOKENS = [
  { actorId: 'agent-alpha', token: SAMPLE_CRED_A, name: 'Alpha' },
  { actorId: 'agent-beta', tokenEnv: 'TEST_AGENT_SOURCE_TOKEN_B' },
]

async function launch(overrides = {}) {
  const calls = []
  const env = { TEST_AGENT_SOURCE_TOKEN_B: SAMPLE_CRED_B }
  const handle = await startAgentHttpServer({
    port: 0,
    tokens: TOKENS,
    env,
    receive: async trigger => { calls.push(trigger); return 'stored' },
    ...overrides,
  })
  return { base: `http://127.0.0.1:${handle.port}`, handle, calls, close: handle.close }
}

function post(base, body, token, headers = {}) {
  const authToken = arguments.length >= 3 ? token : SAMPLE_CRED_A
  return fetch(`${base}/trigger`, {
    method: 'POST',
    headers: {
      ...(authToken != null ? { authorization: `Bearer ${authToken}` } : {}),
      'content-type': 'application/json',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

test('合法 token 派活：receive 调 1 次且 Trigger 字段符合上游结构，响应 ok:true', async (t) => {
  const ctx = await launch()
  t.after(ctx.close)
  const health = await fetch(`${ctx.base}/healthz`)
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { ok: true })

  const res = await post(ctx.base, { text: '修复登录按钮文案', request_id: 'req-ok-1', title: '文案修复', context_note: '背景说明' })
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.ok, true)
  assert.equal(json.accepted, true)
  assert.equal(json.duplicate, false)
  assert.equal(json.actorId, 'agent-alpha')
  assert.equal(json.ticketId, null)
  assert.ok(json.triggerId.startsWith('agent-http:'))
  assert.equal(ctx.calls.length, 1)

  const trigger = ctx.calls[0]
  assert.equal(trigger.id, json.triggerId)
  assert.equal(trigger.source, SOURCE_KIND)
  assert.ok(Array.isArray(trigger.threads) && trigger.threads.length === 1)
  assert.deepEqual(trigger.threads[0], { source: SOURCE_KIND, id: trigger.threads[0].id })
  assert.deepEqual(trigger.actor, { source: SOURCE_KIND, id: 'agent-alpha' })
  assert.equal(trigger.human, true)
  assert.ok(['mention', 'direct'].includes(trigger.addressed))
  assert.ok(Number.isFinite(Date.parse(trigger.at)))
  assert.equal(new Date(trigger.at).toISOString(), trigger.at)
  assert.equal(trigger.text, '修复登录按钮文案')
  assert.equal(trigger.meta.requestId, 'req-ok-1')
  assert.equal(trigger.meta.title, '文案修复')
  assert.equal(trigger.meta.contextNote, '背景说明')
  assert.equal(typeof trigger.meta, 'object')
})

test('tokenEnv 动态读环境变量；错误 token / 无 Bearer / 短环境密钥一律 401 且 receive 0 次', async (t) => {
  const ctx = await launch()
  t.after(ctx.close)

  for (const token of ['wrong-token-0000000000', null, undefined]) {
    const res = await post(ctx.base, { text: '测试', request_id: 'req-unauth' }, token)
    assert.equal(res.status, 401)
    assert.deepEqual(await res.json(), { ok: false, code: 'UNAUTHORIZED' })
  }
  assert.equal(ctx.calls.length, 0)

  const viaEnv = await post(ctx.base, { text: 'beta 任务', request_id: 'req-beta-1' }, SAMPLE_CRED_B)
  assert.equal(viaEnv.status, 200)
  assert.equal((await viaEnv.json()).actorId, 'agent-beta')
  assert.equal(ctx.calls.length, 1)

  // Short secret (<16 chars) resolved from env must never authenticate.
  const weakCtx = await launch({ tokens: [{ actorId: 'weak', tokenEnv: 'SHORT_TOKEN' }], env: { SHORT_TOKEN: 'short' } })
  t.after(weakCtx.close)
  const weakRes = await post(weakCtx.base, { text: 'x', request_id: 'req-weak' }, 'short')
  assert.equal(weakRes.status, 401)
  assert.equal(weakCtx.calls.length, 0)
})

test('body 自报 actor_id 与 token 绑定不符 → 403 ACTOR_MISMATCH 且 receive 0 次；一致则放行', async (t) => {
  const ctx = await launch()
  t.after(ctx.close)
  const mismatch = await post(ctx.base, { text: '冒名任务', request_id: 'req-spoof', actor_id: 'agent-beta' }, SAMPLE_CRED_A)
  assert.equal(mismatch.status, 403)
  assert.deepEqual(await mismatch.json(), { ok: false, code: 'ACTOR_MISMATCH' })
  assert.equal(ctx.calls.length, 0)

  const same = await post(ctx.base, { text: '本人任务', request_id: 'req-self', actor_id: 'agent-alpha' }, SAMPLE_CRED_A)
  assert.equal(same.status, 200)
  assert.equal(ctx.calls.length, 1)
})

test('同 token 同 request_id 连发 3 次（含并发）→ receive 只调 1 次，后两次 duplicate:true', async (t) => {
  const ctx = await launch()
  t.after(ctx.close)
  const payload = { text: '幂等任务', request_id: 'req-dedupe-1' }
  const first = await (await post(ctx.base, payload)).json()
  const second = await (await post(ctx.base, payload)).json()
  const third = await (await post(ctx.base, payload)).json()
  assert.equal(first.duplicate, false)
  assert.equal(second.duplicate, true)
  assert.equal(third.duplicate, true)
  assert.equal(first.triggerId, second.triggerId)
  assert.equal(second.triggerId, third.triggerId)
  assert.equal(ctx.calls.length, 1)

  const burst = await Promise.all(Array.from({ length: 6 }, () => post(ctx.base, { text: '并发幂等', request_id: 'req-burst' }).then(r => r.json())))
  assert.equal(ctx.calls.length, 2)
  assert.equal(burst.filter(item => !item.duplicate).length, 1)
  assert.equal(burst.filter(item => item.duplicate).length, 5)

  // Different actor with same request_id is an independent idempotency scope.
  const otherActor = await (await post(ctx.base, payload, SAMPLE_CRED_B)).json()
  assert.equal(otherActor.actorId, 'agent-beta')
  assert.equal(ctx.calls.length, 3)
})

test('持久 state KV 去重：跨 server 实例重启不重复 receive', async () => {
  const kv = new Map()
  const state = { get: k => kv.get(k), set: (k, v) => { kv.set(k, v) } }
  const first = await launch({ state })
  await (await post(first.base, { text: '重启持久化', request_id: 'req-kv-1' })).json()
  await first.close()
  assert.equal(first.calls.length, 1)
  assert.equal(kv.size, 1)
  assert.ok([...kv.keys()][0].startsWith('agent-http:req:'))

  const second = await launch({ state })
  const dup = await (await post(second.base, { text: '重启持久化', request_id: 'req-kv-1' })).json()
  assert.equal(dup.duplicate, true)
  assert.equal(second.calls.length, 0)
  await second.close()
})

test('非回环绑定直接抛错拒启动', () => {
  assert.throws(() => startAgentHttpServer({ host: '0.0.0.0', port: 0, receive: () => 'stored' }), /non-loopback/)
  assert.throws(() => startAgentHttpServer({ host: '::', port: 0, receive: () => 'stored' }), /non-loopback/)
})

test('超限与非法规整拒绝：>32KB 413、缺 text/request_id 400、非 JSON 415、未知路由 404', async (t) => {
  const ctx = await launch()
  t.after(ctx.close)

  const big = await post(ctx.base, { text: '字'.repeat(11 * 1024), request_id: 'req-big' })
  assert.equal(big.status, 413)
  assert.equal((await big.json()).code, 'PAYLOAD_TOO_LARGE')

  const noText = await post(ctx.base, { request_id: 'req-notext' })
  assert.equal(noText.status, 400)
  const noReq = await post(ctx.base, { text: '正文' })
  assert.equal(noReq.status, 400)
  const longText = await post(ctx.base, { text: 'x'.repeat(4001), request_id: 'req-long' })
  assert.equal(longText.status, 400)
  const badJson = await post(ctx.base, '{broken', SAMPLE_CRED_A)
  assert.equal(badJson.status, 400)
  assert.equal((await badJson.json()).code, 'INVALID_JSON')

  const wrongType = await post(ctx.base, JSON.stringify({ text: 'a', request_id: 'r-ct' }), SAMPLE_CRED_A, { 'content-type': 'text/plain' })
  assert.equal(wrongType.status, 415)

  const notFound = await fetch(`${ctx.base}/other`, { method: 'POST' })
  assert.equal(notFound.status, 404)
  const putTrigger = await fetch(`${ctx.base}/trigger`, { method: 'PUT' })
  assert.equal(putTrigger.status, 404)
  assert.equal(ctx.calls.length, 0)
})

test('receive 返回 filtered 或抛错时不谎称成功', async (t) => {
  const filtered = await launch({ receive: async () => 'filtered' })
  t.after(filtered.close)
  const resF = await post(filtered.base, { text: '被过滤', request_id: 'req-f1' })
  assert.equal(resF.status, 400)
  assert.equal((await resF.json()).ok, false)

  const throwing = await launch({ receive: async () => { throw new Error('engine closed') } })
  t.after(throwing.close)
  const resE = await post(throwing.base, { text: '异常', request_id: 'req-e1' })
  assert.equal(resE.status, 502)
  assert.deepEqual(await resE.json(), { ok: false, code: 'RECEIVE_ERROR', message: 'engine closed' })
})

test('threadContext.read 与 messageId 返回合法 ContextPart；kind/schema/policy 契约自洽', async () => {
  const body = parseBody({ text: '上下文正文', request_id: 'req-ctx', title: '标题', context_note: '备注' }).value
  const trigger = buildTrigger({ body, actorId: 'agent-alpha' })
  assert.equal(agentHttpKind.kind, 'agent-http')
  assert.ok(agentHttpKind.title.zh && agentHttpKind.title.en)
  assert.ok(agentHttpKind.description.zh && agentHttpKind.description.en)
  assert.ok(Array.isArray(agentHttpKind.health) && agentHttpKind.health.length > 0)
  assert.deepEqual(agentHttpKind.schema.parse({}), { port: 13091, tokens: [] })
  assert.throws(() => agentHttpKind.schema.parse({ host: '0.0.0.0' }))
  assert.throws(() => agentHttpKind.schema.parse({ tokens: [{ actorId: 'a', token: 'short' }] }))

  const policy = agentHttpKind.policy.schema.parse({ allowed: [{ id: 'agent-alpha' }] })
  assert.deepEqual(policy, { allowed: [{ id: 'agent-alpha' }] })
  assert.ok(agentHttpKind.policy.explicit.zh)

  const id = agentHttpKind.threadContext.messageId(trigger)
  assert.ok(typeof id === 'string' && id.length > 0)
  for (const part of ['thread', 'root', 'parent']) {
    const page = await agentHttpKind.threadContext.read(undefined, trigger, part, undefined, {})
    assert.ok(Array.isArray(page.messages))
    assert.ok(page.body && typeof page.body === 'object' && !Array.isArray(page.body))
    if (part !== 'parent') {
      assert.equal(page.messages.length, 1)
      assert.equal(page.messages[0].id, id)
      assert.equal(page.messages[0].from, 'agent-alpha')
      assert.equal(page.messages[0].at, trigger.at)
      assert.equal(page.messages[0].text, trigger.text)
    } else {
      assert.equal(page.messages.length, 0)
    }
  }

  const auth = createTokenAuth({ tokens: TOKENS, env: {} })
  assert.equal(auth(`Bearer ${SAMPLE_CRED_A}`).actorId, 'agent-alpha')
  assert.equal(auth(`bearer ${SAMPLE_CRED_A}`).ok, true)
  assert.equal(auth('Bearer ').ok, false)
  assert.equal(auth(undefined).ok, false)
})

test('本包三文件官方 scanSecrets 与 14 条自包含规则自扫 0 命中（含阳性对照）', () => {
  const rels = [
    'apps/channel-dsh/source-agent/index.mjs',
    'apps/channel-dsh/source-agent/README.md',
    'apps/channel-dsh/test/agent-source.test.mjs',
  ]
  for (const rel of rels) {
    const relToTest = rel.replace('apps/channel-dsh/', '../')
    const content = readFileSync(new URL(relToTest, import.meta.url), 'utf8')
    const sec = scanSecrets(content)
    const self = scanSelfContainment(rel, content)
    assert.deepEqual(sec, { ok: true, findings: [] }, `secret scan failed for ${rel}`)
    assert.deepEqual(self, { ok: true, findings: [] }, `self-containment scan failed for ${rel}`)
  }
  const kvProbe = ['TOK', 'EN_PROD', ' = "', 'AbCdEf1234567890', 'AbCdEf1234', '"'].join('')
  assert.equal(scanSecrets(kvProbe).ok, false)
  assert.equal(scanSelfContainment('probe.mjs', 'PLA' + 'N/ x').ok, false)
})

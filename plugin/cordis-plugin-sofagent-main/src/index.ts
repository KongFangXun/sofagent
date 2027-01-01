// cordis-plugin-sofagent-main · src/index.ts（纯 JS 子集 · 零依赖 · 不订阅宿主事件）
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'

const PLUGIN_NAME = 'sofagent-main'
const TIMEOUT_MS = 10_000
const TOOL_NAMES = ['get_object', 'create_object', 'handoff', 'precheck', 'todo']

// 子进程 env 白名单最小集：仅基础运行时变量 + 本仓前缀变量（不透传 NODE_OPTIONS 等加载器注入变量与全量 process.env）。
const ENV_BASE = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ']
const ENV_PREFIXES = ['SOFAGENT_']

function buildEnv() {
  const env = {}
  for (const k of ENV_BASE) if (process.env[k] !== undefined) env[k] = process.env[k]
  for (const k of Object.keys(process.env)) {
    if (ENV_PREFIXES.some((p) => k.startsWith(p))) env[k] = process.env[k]
  }
  return env
}

// 仓根解析：src/ 与 dist/ 同深，各自上溯三级到仓根（plugin/<pkg>/<src|dist>/index.js）。
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
// MCP 壳入口：stdio JSON-RPC，tools/call 转发到主仓工具路由。
const mcpShell = join(repoRoot, 'apps', 'mcp', 'server.mjs')

// 单次调用：起一条 stdio 会话，先 initialize 握手，再 tools/call；回执不做本体对错判定。
function callShell(toolName, args) {
  return new Promise((resolve) => {
    if (!TOOL_NAMES.includes(toolName)) {
      resolve({ ok: false, code: 'BAD_TOOL', reason: `仅支持：${TOOL_NAMES.join(' / ')}` })
      return
    }
    let child
    try {
      child = spawn(process.execPath, [mcpShell], { cwd: repoRoot, env: buildEnv() })
    } catch (e) {
      const reason = String((e && e.message) || e)
      console.error(`[${PLUGIN_NAME}] 下游不可达：${reason}（未审）`)
      resolve({ ok: false, code: 'DOWNSTREAM_UNAVAILABLE', reason })
      return
    }

    let buf = ''
    let err = ''
    let settled = false
    const done = (envelope) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child.kill() } catch { /* 忽略终止异常 */ }
      resolve(envelope)
    }
    const timer = setTimeout(() => {
      const reason = `下游子进程被超时终止（${TIMEOUT_MS}ms），不记成功（未审）`
      console.error(`[${PLUGIN_NAME}] 下游超时：${reason}`)
      done({ ok: false, code: 'DOWNSTREAM_UNAVAILABLE', reason })
    }, TIMEOUT_MS)

    const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n')

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buf += chunk
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const raw = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!raw) continue
        let msg
        try { msg = JSON.parse(raw) } catch { continue }
        if (msg.id === 1) {
          if (msg.error) {
            done({ ok: false, code: 'DOWNSTREAM_UNAVAILABLE', reason: String(msg.error.message || msg.error) })
            return
          }
          send({ jsonrpc: '2.0', method: 'notifications/initialized' })
          send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: args } })
        } else if (msg.id === 2) {
          if (msg.error) {
            done({ ok: false, code: 'JSONRPC_ERROR', reason: String(msg.error.message || msg.error) })
            return
          }
          const content = msg?.result?.content ?? []
          const text = Array.isArray(content) && content[0]?.text ? String(content[0].text) : JSON.stringify(msg?.result ?? null)
          let parsed = text
          try { parsed = JSON.parse(text) } catch { /* 保留原文回执 */ }
          if (msg?.result?.isError === true) {
            done({ ok: false, code: 'DOWNSTREAM_REJECTED', reason: text })
          } else {
            done({ ok: true, code: 'ok', result: parsed })
          }
        }
      }
    })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', (e) => {
      const reason = String((e && e.message) || e)
      console.error(`[${PLUGIN_NAME}] 下游不可达：${reason}（未审）`)
      done({ ok: false, code: 'DOWNSTREAM_UNAVAILABLE', reason })
    })
    child.on('close', (code, signal) => {
      if (!settled) {
        const reason = `下游子进程退出（code=${code}，signal=${signal || '无'}，stderr=${err.trim()}），不记成功（未审）`
        done({ ok: false, code: 'DOWNSTREAM_UNAVAILABLE', reason })
      }
    })

    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  })
}

export const pluginMeta = {
  id: PLUGIN_NAME,
  version: '1.0.0',
  description: '主仓工具集转发（seam: non-seam:tool-set）——桥接 MCP 5 个工具入口（不含审批签署/退回）',
  seam: 'non-seam:tool-set',
}

export default {
  name: PLUGIN_NAME,
  apply(ctx) {
    const api = {
      tools: [...TOOL_NAMES],
      async invoke(tool, args = {}) {
        if (!TOOL_NAMES.includes(tool)) {
          return { ok: false, code: 'BAD_TOOL', reason: `仅支持：${TOOL_NAMES.join(' / ')}` }
        }
        const params = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {}
        try {
          return await callShell(tool, params)
        } catch (e) {
          const reason = String((e && e.message) || e)
          console.error(`[${PLUGIN_NAME}] 调用异常：${reason}（未审）`)
          return { ok: false, code: 'DOWNSTREAM_ERROR', reason }
        }
      },
    }
    if (ctx && typeof ctx.provide === 'function') ctx.provide('sofagent.main', api)
    else if (ctx) ctx.sofagent = { ...(ctx.sofagent || {}), main: api }
    return undefined
  },
}

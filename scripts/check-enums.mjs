#!/usr/bin/env node
// check-enums.mjs · 枚举清单与实树 / 代码常量的机械一致性门
// 用法：node scripts/check-enums.mjs [--root DIR] [--selftest] [--version] [--help]
// 退出码：0 通过 · 1 不通过 · 2 工具自身失败（口径不可得 · 扫描面为空 · 解析为空 · 未捕获异常）
//
// 判据表（每条 → 事故 → 用户怎么修）：
//   E1 onboarding:101 toolCount:N == TOOL_NAMES.length        → R1 轮 B2：文档 7 · 代码 11，读者按 7 验误判「配置失败」 → 改文档数字
//   E2 onboarding §6 scope 闭集 == ALLOWED_AGENT_SCOPES      → R1 轮 B1：doc 7 · code 10（后上游补齐） → 改文档清单
//   E3 SECURITY:3 括号内子包集 == ls apps                     → R1 轮 B5：漏 channel-dsh · model-gateway，读者不知往哪报 → 改文档括号
//   E4 CONTRIBUTING:22 落点反引号串 ⊆ 实树顶层目录            → R1 轮 B4：漏 handbook/，contributor 以为不合法 → 改文档清单
//   E5 AGENTS §3 硬线 4 顶层目录集 == 实树 · apps/ 集 == ls apps → OWN-1：漏 scripts/ · model-gateway，CI 目录门恒红 → 同批改判据与实树
//   E6 onboarding:300「N 个工具名」== TOOL_NAMES.length       → 同 E1 的另一处写法，一处改一处漏 → 改文档数字
//   E7 AGENTS §3 硬线 4「MCP 壳 N 工具」== TOOL_NAMES.length   → 同 E1 的第三处写法 → 改判据数字
// 纪律：零第三方依赖；只读；不豁免（任一条红即退 1，不设 ignore）；解析为空一律退 2（不许空对空判绿）。
// 自证：node scripts/check-enums.mjs --selftest

import { readFileSync, readdirSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const VERSION = '0.1.0'
const KNOWN_FLAGS = ['--root', '--selftest', '--version', '--help']

/** 顶层目录职责表（AGENTS.md §3 硬线 4「顶层目录只有 …」）。 */
// CI 检出的邻仓目录（actions/checkout 的 path: 落在本仓工作树内）不是本仓目录，与 selfcheck.yml「目录有职责」步的 -not -path 同口径排除
const IGNORED_TOP = new Set(['.git', '.github', '.sofagent', '.workbuddy', '.fdeing', '.seal', 'sofagent-seal', 'sofagent-fdeing', 'sofagent-s1a'])

function readLines(root, rel) {
  const p = join(root, rel)
  if (!existsSync(p)) throw new Error(`口径文件缺失：${rel}（文档被删或改名须同批改本门）`)
  return readFileSync(p, 'utf8').split('\n')
}

function listDirs(p) {
  if (!existsSync(p)) throw new Error(`目录不存在：${p}`)
  return readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
}

/** 顶层实树目录（忽略 CI 门同样排除的点目录与 .ratchet-* 工作间）。 */
function topDirs(root) {
  return listDirs(root).filter((n) => !IGNORED_TOP.has(n) && !n.startsWith('.ratchet-')).sort()
}

function splitDots(s) {
  return s.split('·').map((t) => t.trim().replace(/`/g, '')).filter(Boolean).sort()
}

/** 「（a/b/c）」括号内按 / 或 · 分割（R1b 前旧写法 `bridge · console · …`，R1b 后 `bridge/channel/…`；两种都认，否则基线报文失真）。 */
function splitSlashParen(line) {
  const m = line.match(/（([^（）]*)）/)
  return m ? m[1].split(/[\/·]/).map((t) => t.trim()).filter(Boolean).sort() : []
}

function sameSet(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

function diffSets(a, b) {
  return { onlyA: a.filter((x) => !b.includes(x)), onlyB: b.filter((x) => !a.includes(x)) }
}

/**
 * 读代码常量——对源码做静态正则解析，不 import 产品件（import 会执行模块顶层：开 sqlite / 读 stdin，进程挂起不退出）。
 *   TOOL_NAMES ← apps/mcp/server.mjs 的 `const ROUTES = { … };` 一级键（工具名即路由键）。
 *   ALLOWED_AGENT_SCOPES ← apps/bridge/src/identity.mjs 的 `export const ALLOWED_AGENT_SCOPES = Object.freeze([ … ]);` 字面量项。
 * 写法变（重构改常量形态）须同批改本门：解析为空一律抛（退 2），不许空对空判绿。
 */
function loadConstants(root) {
  const src = readFileSync(join(root, 'apps/mcp/server.mjs'), 'utf8')
  const rm = src.match(/^const ROUTES = \{([\s\S]*?)^\};/m)
  const TOOL_NAMES = rm ? [...rm[1].matchAll(/^  ([a-z_]+): \{$/gm)].map((x) => x[1]) : []
  const id = readFileSync(join(root, 'apps/bridge/src/identity.mjs'), 'utf8')
  const sm = id.match(/export const ALLOWED_AGENT_SCOPES = Object\.freeze\(\[([\s\S]*?)\]\);/)
  const ALLOWED_AGENT_SCOPES = sm ? [...sm[1].matchAll(/^\s*'([a-z]+:[a-z]+)'/mg)].map((x) => x[1]) : []
  if (TOOL_NAMES.length === 0) throw new Error('TOOL_NAMES 解析为空（apps/mcp/server.mjs 的 ROUTES 写法变须同批改本门）')
  if (ALLOWED_AGENT_SCOPES.length === 0) throw new Error('ALLOWED_AGENT_SCOPES 解析为空（apps/bridge/src/identity.mjs 写法变须同批改本门）')
  return { TOOL_NAMES, ALLOWED_AGENT_SCOPES }
}

/** 单条检查结果。 */
function checkAll(root) {
  const problems = []
  const add = (id, msg) => problems.push({ id, msg })
  const { TOOL_NAMES, ALLOWED_AGENT_SCOPES } = loadConstants(root)
  const on = readLines(root, 'handbook/mcp-client-onboarding.md')
  const sec = readLines(root, 'SECURITY.md')
  const ct = readLines(root, 'CONTRIBUTING.md')
  const ag = readLines(root, 'AGENTS.md')
  const apps = listDirs(join(root, 'apps'))
  const top = topDirs(root)

  // E1 onboarding:101 toolCount:N == TOOL_NAMES.length
  {
    const line = on[100] ?? ''
    const m = line.match(/toolCount:(\d+)/)
    if (!m) add('E1', 'handbook/mcp-client-onboarding.md:101 无 toolCount:N（行漂或写法变须同批改本门）')
    else if (Number(m[1]) !== TOOL_NAMES.length) add('E1', `handbook/mcp-client-onboarding.md:101 toolCount:${m[1]} != TOOL_NAMES.length=${TOOL_NAMES.length}`)
  }

  // E2 onboarding §6「`scope` 闭集 N 项」声明段（反引号 scope 串集合）== ALLOWED_AGENT_SCOPES
  //   只取声明段（从含「闭集」且含「scope」的行起，到下一个以「- 」起头的条目止），不扫全节：
  //   §6 其他条目里有 `retryable:false` 等非 scope 串，也会按用途重列 scope 子集，全节扫必误报。
  {
    const i0 = on.findIndex((l) => /闭集/.test(l) && /scope/.test(l))
    if (i0 < 0) add('E2', 'handbook/mcp-client-onboarding.md §6 无「scope 闭集」声明段（写法变须同批改本门）')
    else {
      let i1 = i0 + 1
      while (i1 < on.length && !/^- /.test(on[i1]) && !/^## /.test(on[i1])) i1++
      const block = on.slice(i0, i1).join('\n')
      const toks = [...new Set([...block.matchAll(/`([a-z]+:[a-z]+)`/g)].map((x) => x[1]))].sort()
      const code = [...ALLOWED_AGENT_SCOPES].sort()
      const nDecl = (block.match(/闭集 (\d+) 项/) || [])[1]
      if (toks.length === 0) add('E2', 'onboarding §6 闭集声明段反引号 scope 串解析为空（写法变须同批改本门）')
      else if (!sameSet(toks, code)) {
        const d = diffSets(toks, code)
        add('E2', `onboarding §6 scope 闭集 != ALLOWED_AGENT_SCOPES（doc=${toks.length} code=${code.length}）doc 多=[${d.onlyA.join(',')}] doc 缺=[${d.onlyB.join(',')}]`)
      } else if (nDecl !== undefined && Number(nDecl) !== code.length) {
        add('E2', `onboarding §6 闭集自述「${nDecl} 项」!= ALLOWED_AGENT_SCOPES.length=${code.length}`)
      }
    }
  }

  // E3 SECURITY:3 括号内子包集 == ls apps
  {
    const line = sec[2] ?? ''
    const named = splitSlashParen(line)
    if (named.length === 0) add('E3', 'SECURITY.md:3 无「（a/b/c）」括号清单（写法变须同批改本门）')
    else if (!sameSet(named, apps)) {
      const d = diffSets(named, apps)
      add('E3', `SECURITY.md:3 子包集 != ls apps（doc=${named.length} apps=${apps.length}）多=[${d.onlyA.join(',')}] 缺=[${d.onlyB.join(',')}]`)
    }
  }

  // E4 CONTRIBUTING:22 落点反引号串 ⊆ 实树顶层目录
  {
    const line = ct[21] ?? ''
    const dirs = [...line.matchAll(/`([a-z][a-z-]*\/)`/g)].map((x) => x[1].replace(/\/$/, '')).filter((x) => x !== 'apps')
    if (dirs.length === 0) add('E4', 'CONTRIBUTING.md:22 无落点反引号串（写法变须同批改本门）')
    else {
      const miss = dirs.filter((d) => !top.includes(d))
      if (miss.length > 0) add('E4', `CONTRIBUTING.md:22 落点清单含实树不存在的目录：[${miss.join(',')}]`)
    }
  }

  // E5 AGENTS §3 硬线 4：顶层目录集 == 实树顶层；apps/ 集 == ls apps
  {
    const line = ag.find((l) => /^\| 4 \| 目录有职责 \|/.test(l)) ?? ''
    const mTop = line.match(/顶层目录只有([^（]*)/)
    const mApps = line.match(/`apps\/` 下只有([^；]*)/)
    if (!line || !mTop || !mApps) add('E5', 'AGENTS.md §3 硬线 4 行解析失败（行漂或写法变须同批改本门）')
    else {
      const dTop = splitDots(mTop[1])
      const dApps = splitDots(mApps[1])
      if (!sameSet(dTop, top)) { const d = diffSets(dTop, top); add('E5', `AGENTS 硬线 4 顶层目录集 != 实树（doc=${dTop.length} 实树=${top.length}）多=[${d.onlyA.join(',')}] 缺=[${d.onlyB.join(',')}]`) }
      if (!sameSet(dApps, apps)) { const d = diffSets(dApps, apps); add('E5', `AGENTS 硬线 4 apps/ 集 != ls apps（doc=${dApps.length} apps=${apps.length}）多=[${d.onlyA.join(',')}] 缺=[${d.onlyB.join(',')}]`) }
    }
  }

  // E6 onboarding「N 个工具名」== TOOL_NAMES.length
  {
    const hits = on.map((l, i) => ({ l, i: i + 1 })).filter((x) => /个工具名/.test(x.l))
    const bad = hits.filter((x) => { const m = x.l.match(/(\d+) 个工具名/); return !m || Number(m[1]) !== TOOL_NAMES.length })
    if (hits.length === 0) add('E6', 'onboarding 无「N 个工具名」写法（写法变须同批改本门）')
    else for (const x of bad) add('E6', `handbook/mcp-client-onboarding.md:${x.i} 工具数 != TOOL_NAMES.length=${TOOL_NAMES.length}：「${x.l.trim().slice(0, 60)}」`)
  }

  // E7 AGENTS 硬线 4「MCP 壳 N 工具」== TOOL_NAMES.length
  {
    const line = ag.find((l) => /^\| 4 \| 目录有职责 \|/.test(l)) ?? ''
    const m = line.match(/MCP 壳 (\d+) 工具/)
    if (!m) add('E7', 'AGENTS 硬线 4 无「MCP 壳 N 工具」写法（写法变须同批改本门）')
    else if (Number(m[1]) !== TOOL_NAMES.length) add('E7', `AGENTS 硬线 4 MCP 壳 ${m[1]} 工具 != TOOL_NAMES.length=${TOOL_NAMES.length}`)
  }

  return { problems, stats: { tools: TOOL_NAMES.length, scopes: ALLOWED_AGENT_SCOPES.length, apps: apps.length, top: top.length } }
}

function report(r) {
  if (r.problems.length === 0) {
    console.log(`OK 7 条枚举对照 · MCP 工具 ${r.stats.tools} · scope ${r.stats.scopes} · apps ${r.stats.apps} · 顶层 ${r.stats.top}`)
    return 0
  }
  console.log(`FAIL ${r.problems.length} 项`)
  for (const p of r.problems) console.log(`${p.id}  ${p.msg}`)
  return 1
}

// ---------- --selftest：每条至少一个必违规样本 + 一个正样本；空解析须退 2 ----------
function selftest() {
  const fail = (m) => { console.error(`--selftest FAILED：${m}`); return 2 }
  const stdDir = dirname(fileURLToPath(import.meta.url))
  const repo = resolve(stdDir, '..')
  try {
    // 正样本：本仓自身
    const good = checkAll(repo)
    if (good.problems.length > 0) return fail(`本仓自身未过门：${good.problems.map((p) => p.id + ' ' + p.msg).join(' | ')}`)
    if (good.stats.tools === 0 || good.stats.apps === 0 || good.stats.top === 0) return fail('读数解析为空却判绿（T2 失灵）')

    // 违规样本：mktemp 复制骨架，逐条改坏。骨架 = 真仓的**目录骨架**（顶层与 apps/ 一级目录全 mkdir，不复制文件）
    // + 四文档原文 + 两份常量源码件原文（静态解析读的就是源码），保证骨架先过门再变异（E3/E5 对 ls apps 比集合，骨架目录须与真仓同形）。
    const dir = mkdtempSync(join(tmpdir(), 'check-enums-'))
    try {
      const CONST_FILES = ['apps/mcp/server.mjs', 'apps/bridge/src/identity.mjs']
      const DOC_FILES = ['handbook/mcp-client-onboarding.md', 'SECURITY.md', 'CONTRIBUTING.md', 'AGENTS.md']
      const mk = (mutate) => {
        const R = join(dir, 'r' + Math.random().toString(36).slice(2))
        mkdirSync(R, { recursive: true })
        for (const d of topDirs(repo)) mkdirSync(join(R, d))   // 含 apps 本身
        for (const d of listDirs(join(repo, 'apps'))) mkdirSync(join(R, 'apps', d))
        for (const rel of [...CONST_FILES, ...DOC_FILES]) {
          const dst = join(R, rel)
          mkdirSync(dirname(dst), { recursive: true })
          writeFileSync(dst, readFileSync(join(repo, rel)))
        }
        const before = checkAll(R)
        if (before.problems.length > 0) return { err: `骨架未过门：${before.problems.map((p) => p.id + ' ' + p.msg).join(' | ')}` }
        if (mutate) mutate(R)
        let after
        try { after = checkAll(R) } catch (e) { return { R, threw: true, err: e.message } }
        return { R, ...after }
      }
      const cases = [
        ['E1', (R) => { const p = join(R, 'handbook/mcp-client-onboarding.md'); const L = readFileSync(p, 'utf8').split('\n'); L[100] = L[100].replace(/toolCount:\d+/, 'toolCount:7'); writeFileSync(p, L.join('\n')) }],
        // E2 样本：全文替换一个 scope 串（scope 串均首现于 §2 工具表，段外；E2 只看 §6 闭集段，全文替换保证段内必变）
        ['E2', (R) => { const p = join(R, 'handbook/mcp-client-onboarding.md'); writeFileSync(p, readFileSync(p, 'utf8').replaceAll('`object:read`', '`object:reed`')) }],
        ['E2', (R) => { const p = join(R, 'handbook/mcp-client-onboarding.md'); writeFileSync(p, readFileSync(p, 'utf8').replace(/闭集 \d+ 项/, '闭集 7 项')) }],
        ['E3', (R) => { const p = join(R, 'SECURITY.md'); const L = readFileSync(p, 'utf8').split('\n'); L[2] = L[2].replace('/model-gateway', ''); writeFileSync(p, L.join('\n')) }],
        ['E4', (R) => { const p = join(R, 'CONTRIBUTING.md'); const L = readFileSync(p, 'utf8').split('\n'); L[21] = L[21].replace('`skill/`', '`skill/` · `rogue-doc/`'); writeFileSync(p, L.join('\n')) }],
        ['E5', (R) => { mkdirSync(join(R, 'rogue-top')) }],
        ['E5b', (R) => { mkdirSync(join(R, 'apps/rogue-app')) }],
        ['E6', (R) => { const p = join(R, 'handbook/mcp-client-onboarding.md'); writeFileSync(p, readFileSync(p, 'utf8').replace(/(\d+) 个工具名/, '7 个工具名')) }],
        ['E7', (R) => { const p = join(R, 'AGENTS.md'); const L = readFileSync(p, 'utf8').split('\n'); const i = L.findIndex((l) => /^\| 4 \| 目录有职责 \|/.test(l)); L[i] = L[i].replace(/MCP 壳 \d+ 工具/, 'MCP 壳 7 工具'); writeFileSync(p, L.join('\n')) }],
      ]
      for (const [id, mut] of cases) {
        const r = mk(mut)
        if (r.err) return fail(`${id} 样本：${r.err}`)
        if (!r.problems.some((p) => p.id === id.replace(/b$/, ''))) return fail(`${id} 未被检出（${r.problems.map((p) => p.id).join(',') || '无红'}）`)
      }
      // T2-a：常量源码件缺失 / 常量块被删（解析为空）须抛（退 2），不得判绿
      for (const [name, del] of [
        ['常量件缺失', (R) => rmSync(join(R, 'apps/mcp/server.mjs'))],
        ['ROUTES 块被删', (R) => writeFileSync(join(R, 'apps/mcp/server.mjs'), 'export {}\n')],
        ['SCOPES 块被删', (R) => writeFileSync(join(R, 'apps/bridge/src/identity.mjs'), 'export {}\n')],
      ]) {
        const r = mk(del)
        if (r.err && !r.threw) return fail(`${name} 样本：${r.err}`)
        if (!r.threw) return fail(`${name}：解析为空未抛错（T2 失灵可见）`)
      }
      // T2-b：文档口径文件缺失须抛（退 2），不得判绿
      const R2 = join(dir, 'nofile')
      for (const rel of CONST_FILES) {
        const dst = join(R2, rel)
        mkdirSync(dirname(dst), { recursive: true })
        writeFileSync(dst, readFileSync(join(repo, rel)))
      }
      let threw = false
      try { checkAll(R2) } catch { threw = true }
      if (!threw) return fail('口径文件缺失未抛错（T2 失灵可见）')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    console.log(`--selftest OK · 本仓 7 条全绿 + 9 个违规样本各真红（E1 · E2×2 · E3 · E4 · E5×2 · E6 · E7）+ 4 条 T2 失灵样本`); rmSync(join(dir, 'nofile'), { recursive: true, force: true })
    return 0
  } catch (e) {
    console.error(`--selftest 错误：${e.message}`)
    return 2
  }
}

// ---------- 入口 ----------
const die = (m) => { console.error(`错误：${m}`); process.exit(2) }
const argv = process.argv.slice(2)
const flags = new Set()
const roots = []
for (let k = 0; k < argv.length; k++) {
  const a = argv[k]
  if (a === '--root') {
    const v = argv[k + 1]
    if (!v || !v.trim() || v.startsWith('-')) die('--root 缺路径')
    roots.push(v)
    k++
  } else if (KNOWN_FLAGS.includes(a)) flags.add(a)
  else die(`未知参数 ${a}`)
}
if (roots.length > 1) die('--root 只能出现一次')
if (flags.size > 1 || (flags.size > 0 && roots.length > 0)) die('--selftest / --version / --help 不可与其他参数混用')
if (flags.has('--version')) { console.log(`check-enums ${VERSION}`); process.exit(0) }
if (flags.has('--help')) { console.log('用法：node scripts/check-enums.mjs [--root DIR] [--selftest] [--version]；退出码 0 通过 · 1 不通过 · 2 工具失败'); process.exit(0) }

if (flags.has('--selftest')) process.exit(selftest())
try {
  const r = checkAll(roots[0] || process.cwd())
  process.exit(report(r))
} catch (e) {
  die(e.message)
}

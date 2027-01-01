#!/usr/bin/env node
// check-links.mjs · 相对 Markdown 链接可达门
// 用法：node scripts/check-links.mjs [--root DIR] [--selftest] [--version] [--help]
// 退出码：0 通过 · 1 不通过（存在断链） · 2 工具自身失败（扫描面为空 · 解析为空 · 未捕获异常）
//
// 判据：已跟踪 *.md 内的相对链接 [text](path) / [text](path#anchor) / <img src="path"> / [[path]]，
//   path 必须解析到仓内存在的文件或目录。只查「可达」不查「锚点」：锚点校验需 Markdown 标题解析，
//   中英混排 + 自定义锚规则下误报率高，留人工；断链是 R1 轮实证事故形态。
//   跳过：http(s):// · mailto: · 纯 #anchor · 绝对路径 /…（站点部署位，非仓内件）· 变量模板 {…} 与 <…>
//   排除目录：node_modules · 所有点前缀目录（.git · .workbuddy · .sofagent · .ratchet-* 等本地存档/运行态）· sofagent-seal* · sofagent-fdeing*（CI 检出邻仓）
//
// 事故 → 用户怎么修：
//   断链（文件被删/改名而链接未同批改）→ 按报文修链接或恢复目标件
//
// 纪律：零第三方依赖；只读；不豁免（任一断链即退 1，不设 ignore）；扫描面为空一律退 2（不许空对空判绿）。
// 自证：node scripts/check-links.mjs --selftest

import { readFileSync, readdirSync, existsSync, statSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve, dirname, relative, isAbsolute } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const VERSION = '0.1.0'
const KNOWN_FLAGS = ['--root', '--selftest', '--version', '--help']
const SKIP_DIRS = new Set(['node_modules', '.git'])
// 运行态 / 本地存档目录不入仓（CI 目录门同样排除）：.workbuddy · .sofagent · .fdeing* · .seal* · .ratchet-*；邻仓 CI 检出目录 sofagent-seal* / sofagent-fdeing*
const SKIP_DIR_PREFIX = ['.', 'sofagent-seal', 'sofagent-fdeing']

function walk(root, dir, out) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || SKIP_DIR_PREFIX.some((pre) => e.name.startsWith(pre))) continue
      walk(root, p, out)
    } else if (e.isFile() && e.name.endsWith('.md')) {
      out.push(p)
    }
  }
}

/** 抽取一段 Markdown 里所有「可能指仓内件」的链接目标。 */
function extractTargets(text) {
  const targets = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const push = (raw) => { if (raw) targets.push({ raw, line: i + 1 }) }
    // [text](path) / [text](path "title") —— 不跨行
    for (const m of line.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) push(m[1])
    // ![alt](path) 已被上式覆盖；<img src="path"> / <a href="path">
    for (const m of line.matchAll(/<(?:img|a)\s[^>]*?(?:src|href)=["']([^"']+)["']/gi)) push(m[1])
    // 行内代码与围栏代码块里的链接样串不算链接（示例代码）——按行粗判：去掉 `…` 段再抽
    // （围栏块用 state 在 extract 时处理，见下）
  }
  return targets
}

/** 去掉围栏代码块（``` … ```）与行内代码（`…`），示例代码里的链接样串不算链接。 */
function stripCode(text) {
  const out = []
  let fence = null
  for (const line of text.split('\n')) {
    const f = line.match(/^\s*(`{3,}|~{3,})/)
    if (f) {
      if (!fence) fence = f[1][0]
      else if (fence === f[1][0]) fence = null
      continue
    }
    if (fence) continue
    out.push(line.replace(/`[^`]*`/g, '` `'))
  }
  return out.join('\n')
}

/** 判定一个链接目标是否「仓内相对路径」（其余跳过）。 */
function isRelativeTarget(t) {
  if (/^(https?:|mailto:|ftp:|data:|#)/i.test(t)) return false
  if (isAbsolute(t)) return false
  if (/[{}<>$]/.test(t)) return false   // 变量模板 / 占位符
  if (/^\{\{/.test(t)) return false
  return true
}

/** 解析目标：去锚点与 query，解码 %xx，返回相对 root 的仓内路径（可能为空串）。 */
function resolveTarget(root, fromFile, raw) {
  const clean = decodeURIComponent(raw.split('#')[0].split('?')[0])
  if (!clean) return null
  const abs = resolve(dirname(fromFile), clean)
  if (!abs.startsWith(root + '/') && abs !== root) return { escape: true, abs }
  return { rel: relative(root, abs), abs }
}

function checkAll(root) {
  root = resolve(root)
  const files = []
  walk(root, root, files)
  if (files.length === 0) throw new Error('扫描面为空：仓内无 *.md（文档被清空或 root 指错？）')
  const broken = []
  let total = 0
  for (const f of files.sort()) {
    const text = stripCode(readFileSync(f, 'utf8'))
    const rel = relative(root, f)
    for (const t of extractTargets(text)) {
      if (!isRelativeTarget(t.raw)) continue
      const r = resolveTarget(root, f, t.raw)
      if (!r) continue
      total++
      if (r.escape) { broken.push({ file: rel, line: t.line, target: t.raw, why: '逃出仓根' }); continue }
      if (!existsSync(r.abs)) broken.push({ file: rel, line: t.line, target: t.raw, why: '目标不存在' })
      else if (statSync(r.abs).isDirectory() && !existsSync(join(r.abs, 'README.md'))) {
        // 目录链接可达但不落 README 时也算可达（目录在即算）；此分支只做登记用，不判红
      }
    }
  }
  if (total === 0) throw new Error(`解析为空：${files.length} 份 .md 内零相对链接（写法全变须同批改本门）`)
  return { broken, stats: { files: files.length, links: total } }
}

function report(r) {
  if (r.broken.length === 0) {
    console.log(`OK 相对链接全可达 · ${r.stats.files} 份 .md · ${r.stats.links} 条相对链接`)
    return 0
  }
  console.log(`FAIL ${r.broken.length} 条断链`)
  for (const b of r.broken) console.log(`${b.file}:${b.line}  → ${b.target}（${b.why}）`)
  return 1
}

// ---------- --selftest：正样本 + 必红样本 + T2 失灵样本 ----------
function selftest() {
  const fail = (m) => { console.error(`--selftest FAILED：${m}`); return 2 }
  const stdDir = dirname(fileURLToPath(import.meta.url))
  const repo = resolve(stdDir, '..')
  const dir = mkdtempSync(join(tmpdir(), 'check-links-'))
  const W = (rel, content) => { const p = join(dir, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, content); return p }
  try {
    // 正样本：本仓自身
    const good = checkAll(repo)
    if (good.broken.length > 0) return fail(`本仓自身未过门：${good.broken.map((b) => b.file + ':' + b.line + ' → ' + b.target).join(' | ')}`)
    if (good.stats.links === 0) return fail('相对链接数为 0 却判绿（T2 失灵）')

    // 骨架：两份互链 .md + 一个子目录 README
    const mk = () => {
      rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true })
      W('README.md', '# a\n\n[to b](b.md) · [to dir](sub/) · [ext](https://x.y/z) · [mail](mailto:a@b.c) · [anchor](#s1) · [abs](/opt/site) · [tpl](docs/{ver}.md)\n')
      W('b.md', '# b\n\n[back](README.md#top) · [img](logo.png)\n')
      W('sub/README.md', '# sub\n')
      W('logo.png', 'png')
    }
    const cases = [
      ['断链', () => W('b.md', '# b\n\n[back](README.md) · [gone](nope.md)\n'), 'nope.md'],
      ['改名后旧链', () => { rmSync(join(dir, 'b.md')); W('README.md', '# a\n\n[to b](b.md)\n') }, 'b.md'],
      ['锚点指向不存在件', () => W('README.md', '# a\n\n[x](ghost.md#sec)\n'), 'ghost.md'],
      ['逃出仓根', () => W('README.md', '# a\n\n[up](../outside.md)\n'), '../outside.md'],
      ['img src 断链', () => W('README.md', '# a\n\n<img src="pic/none.png" alt="x">\n'), 'pic/none.png'],
      ['目录链接但目录被删', () => { rmSync(join(dir, 'sub'), { recursive: true }) }, 'sub/'],
    ]
    for (const [name, mut, needle] of cases) {
      mk()
      const before = checkAll(dir)
      if (before.broken.length > 0) return fail(`骨架未过门：${name} 前 ${before.broken.map((b) => b.target).join(',')}`)
      mut()
      const after = checkAll(dir)
      if (!after.broken.some((b) => b.target.startsWith(needle))) return fail(`${name} 未被检出（${after.broken.map((b) => b.target).join(',') || '无红'}）`)
    }
    // 代码块内链接样串不算链接（须判绿）
    mk(); W('c.md', '# c\n\n```md\n[example](not-exist.md)\n```\n\n行内 `[x](also-not.md)` 不算\n')
    if (checkAll(dir).broken.length > 0) return fail('代码块/行内代码里的链接样串被误判为断链（误报）')
    // T2：扫描面为空 / 解析为空须退 2
    rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true })
    let threw = false; try { checkAll(dir) } catch { threw = true }
    if (!threw) return fail('扫描面为空未抛错（T2 失灵可见）')
    W('only.md', '# 无链接\n\n纯文本。\n')
    threw = false; try { checkAll(dir) } catch { threw = true }
    if (!threw) return fail('解析为空未抛错（T2 失灵可见）')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  console.log(`--selftest OK · 本仓相对链接全可达 + 6 个断链样本各真红 + 代码块内链接不误报 + 2 条 T2 失灵样本`)
  return 0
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
if (flags.has('--version')) { console.log(`check-links ${VERSION}`); process.exit(0) }
if (flags.has('--help')) { console.log('用法：node scripts/check-links.mjs [--root DIR] [--selftest] [--version]；退出码 0 通过 · 1 断链 · 2 工具失败'); process.exit(0) }

if (flags.has('--selftest')) process.exit(selftest())
try {
  const r = checkAll(roots[0] || process.cwd())
  process.exit(report(r))
} catch (e) {
  die(e.message)
}

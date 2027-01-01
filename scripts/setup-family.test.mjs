#!/usr/bin/env node
// scripts/setup-family.test.mjs — setup-family.mjs 参数与 dry-run 行为锁（零第三方依赖、不连网）。
// 覆盖（I-7 / S-4 回修）：--root 缺参、后跟旗标、--root= 空值、--root= 以 - 开头均退 2 且不建目录；
// 正常 --dry-run 恒 0 且不 clone；--help 退 0。
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, 'setup-family.mjs')
const cases = []
function check(name, fn) { cases.push([name, fn]) }

function runIn(cwd, args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8', timeout: 15000 })
  return { rc: r.status, out: `${r.stdout}${r.stderr}` }
}

function withTmp(fn) {
  const d = mkdtempSync(join(tmpdir(), 'setup-family-test-'))
  try { return fn(d) } finally { rmSync(d, { recursive: true, force: true }) }
}

check('--root 缺参（无后续值）退 2，且不建任何目录', () => {
  withTmp((d) => {
    const r = runIn(d, ['--root'])
    if (r.rc !== 2) throw new Error(`期望 rc=2，实得 ${r.rc}：${r.out}`)
    const entries = readdirSync(d)
    if (entries.length !== 0) throw new Error(`缺参却建了目录：${entries.join(',')}`)
  })
})

for (const [label, argv] of [
  ['后跟旗标 --root --dry-run', ['--root', '--dry-run']],
  ['--root= 空值', ['--root=']],
  ['--root= 以 - 开头', ['--root=--dry-run']],
]) {
  check(`${label} 退 2，且不建任何目录`, () => {
    withTmp((d) => {
      const r = runIn(d, argv)
      if (r.rc !== 2) throw new Error(`期望 rc=2，实得 ${r.rc}：${r.out}`)
      const entries = readdirSync(d)
      if (entries.length !== 0) throw new Error(`被拒参数却建了目录：${entries.join(',')}`)
    })
  })
}

check('--dry-run 恒 0 且不 clone（落盘零新目录）', () => {
  withTmp((d) => {
    const r = runIn(d, ['--root', join(d, 'fam'), '--dry-run'])
    if (r.rc !== 0) throw new Error(`期望 dry-run rc=0，实得 ${r.rc}：${r.out}`)
    const entries = readdirSync(d)
    if (entries.length !== 0) throw new Error(`dry-run 落盘了：${entries.join(',')}`)
    if (!r.out.includes('setup-family 完成（dry-run）')) throw new Error(`末行不对：${r.out.split('\n').filter(Boolean).at(-1)}`)
  })
})

check('--help 退 0 且含用法', () => {
  const r = runIn(HERE, ['--help'])
  if (r.rc !== 0 || !r.out.includes('setup-family.mjs')) throw new Error(`--help 异常 rc=${r.rc}：${r.out.slice(0, 200)}`)
})

let pass = 0
let fail = 0
for (const [name, fn] of cases) {
  try { fn(); pass += 1; console.log(`  ✓ ${name}`) }
  catch (e) { fail += 1; console.log(`  ✗ ${name}\n      ${e.message}`) }
}
console.log(`setup-family test: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)

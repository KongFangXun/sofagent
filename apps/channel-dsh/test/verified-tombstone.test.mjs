import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { searchVerified } from '../src/verified-retrieval.mjs'

const REVIEW_PATH = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'station', 'context-collector', 'review.mjs')
const expId = (batchHash, text) => crypto.createHash('sha256').update(`${batchHash}\n${text}`, 'utf8').digest('hex').slice(0, 16)
const tempDirs = []
test.after(() => { for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })

function mkDataDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vtomb-'))
  tempDirs.push(d)
  return d
}
const row = (text, extra = {}) => ({ verified_at: '2026-12-30T00:00:00.000Z', reviewer: 'boss', batch_hash: 'b1', text, meta: {}, session_id: 's1', data_type: 'context', ...extra })
function seedVerified(dataDir, rows) {
  const vd = path.join(dataDir, 'verified')
  fs.mkdirSync(vd, { recursive: true, mode: 0o700 })
  const file = path.join(vd, 'verified-items-20261230.jsonl')
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 })
  return { vd, file }
}
function runReview(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [REVIEW_PATH, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d.toString('utf8') })
    child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}
const linesOf = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)

test('C1 核心判据：预埋墓碑 id=X，verified 含 id 为 X 的行 → searchVerified 结果不含 X', () => {
  const dir = mkDataDir()
  fs.writeFileSync(path.join(dir, 'verified-items-20261230.jsonl'), [
    JSON.stringify(row('部署 keep', { batch_hash: 'k1' })),
    JSON.stringify(row('部署 kill', { batch_hash: 'k2' })),
    JSON.stringify(row('部署 keep2', { batch_hash: 'k3' })),
  ].join('\n') + '\n')
  const x = expId('k2', '部署 kill')
  fs.writeFileSync(path.join(dir, 'tombstones.jsonl'), JSON.stringify({ id: x, deleted_at: '2026-12-31T00:00:00.000Z', deleted_by: 'alice' }) + '\n')
  const r = searchVerified(dir, { q: '部署' })
  assert.equal(r.items.length, 2)
  assert.equal(r.items.some((i) => i.id === x), false)
  assert.deepEqual(r.items.map((i) => i.snippet), ['部署 keep', '部署 keep2'])
})

test('C2 tombstones.jsonl 不存在 → 视为空，不抛；坏行墓碑跳过', () => {
  const dir = mkDataDir()
  fs.writeFileSync(path.join(dir, 'verified-items-20261230.jsonl'), JSON.stringify(row('部署 one')) + '\n')
  const r = searchVerified(dir, { q: '部署' })
  assert.equal(r.ok, true)
  assert.equal(r.items.length, 1)
  fs.writeFileSync(path.join(dir, 'tombstones.jsonl'), '{bad json}\n' + JSON.stringify({ nope: 1 }) + '\n')
  assert.equal(searchVerified(dir, { q: '部署' }).items.length, 1)
})

test('C3+C4 review.mjs delete --id <id> --reviewer alice：rc=0，墓碑追加 1 行 { id, deleted_at, deleted_by }，原行原位多出 "deleted":true、行数不变、其余行逐字相等', async () => {
  const dataDir = mkDataDir()
  const { vd, file } = seedVerified(dataDir, [row('部署 first', { batch_hash: 'h1' }), row('部署 target', { batch_hash: 'h2' }), row('部署 last', { batch_hash: 'h3' })])
  const before = linesOf(file)
  const id = expId('h2', '部署 target')
  const r = await runReview(['--data-dir', dataDir, 'delete', '--id', id, '--reviewer', 'alice'])
  assert.equal(r.code, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  assert.equal(out.ok, true)
  assert.equal(out.command, 'delete')
  assert.equal(out.id, id)
  assert.equal(out.deleted_by, 'alice')

  const tomb = linesOf(path.join(vd, 'tombstones.jsonl'))
  assert.equal(tomb.length, 1)
  const t = JSON.parse(tomb[0])
  assert.deepEqual(Object.keys(t).sort(), ['deleted_at', 'deleted_by', 'id'])
  assert.equal(t.id, id)
  assert.equal(t.deleted_by, 'alice')
  assert.ok(Number.isFinite(Date.parse(t.deleted_at)))

  const after = linesOf(file)
  assert.equal(after.length, before.length)
  assert.equal(after[0], before[0])
  assert.equal(after[2], before[2])
  assert.equal(after[1], JSON.stringify({ ...JSON.parse(before[1]), deleted: true }))
  assert.equal(JSON.parse(after[1]).deleted, true)
  // searchVerified 不再出该行
  const s = searchVerified(vd, { q: '部署' })
  assert.deepEqual(s.items.map((i) => i.snippet), ['部署 first', '部署 last'])
})

test('C5 原子性：改写经临时文件 + rename（inode 变化证明非直接写原文件），且不留 .tmp 残留', async () => {
  const dataDir = mkDataDir()
  const { vd, file } = seedVerified(dataDir, [row('部署 target', { batch_hash: 'a1' })])
  const id = expId('a1', '部署 target')
  const inoBefore = fs.statSync(file).ino
  const r = await runReview(['--data-dir', dataDir, 'delete', '--id', id, '--reviewer', 'bob'])
  assert.equal(r.code, 0, r.stderr)
  const inoAfter = fs.statSync(file).ino
  assert.notEqual(inoAfter, inoBefore, '原文件 inode 未变 → 疑似直接写原文件而非 rename')
  assert.equal(fs.readdirSync(vd).filter((n) => n.includes('.tmp')).length, 0)
  assert.equal((fs.statSync(file).mode & 0o777), 0o600)
  // 并发观察：改写过程中任一时刻原文件要么是旧内容要么是新内容（同步 CLI 下以最终态 + inode 切换为证）
  assert.equal(JSON.parse(linesOf(file)[0]).deleted, true)
})

test('C6 --id 不存在：rc≠0，stderr 含 NOT_FOUND，不写墓碑，文件不动', async () => {
  const dataDir = mkDataDir()
  const { vd, file } = seedVerified(dataDir, [row('部署 keep', { batch_hash: 'n1' })])
  const before = fs.readFileSync(file, 'utf8')
  const r = await runReview(['--data-dir', dataDir, 'delete', '--id', '0123456789abcdef', '--reviewer', 'alice'])
  assert.notEqual(r.code, 0)
  assert.ok(/NOT_FOUND/.test(r.stdout + r.stderr), `stdout=${r.stdout} stderr=${r.stderr}`)
  assert.equal(fs.existsSync(path.join(vd, 'tombstones.jsonl')), false)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  // 非法 id 格式同样拒
  const bad = await runReview(['--data-dir', dataDir, 'delete', '--id', 'zzz', '--reviewer', 'alice'])
  assert.notEqual(bad.code, 0)
  assert.equal(fs.existsSync(path.join(vd, 'tombstones.jsonl')), false)
})

test('C7 缺 --reviewer：rc≠0，不动文件；缺 --id 同样拒', async () => {
  const dataDir = mkDataDir()
  const { vd, file } = seedVerified(dataDir, [row('部署 keep', { batch_hash: 'r1' })])
  const before = fs.readFileSync(file, 'utf8')
  const id = expId('r1', '部署 keep')
  const r = await runReview(['--data-dir', dataDir, 'delete', '--id', id])
  assert.notEqual(r.code, 0)
  assert.ok(/reviewer/.test(r.stderr))
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  assert.equal(fs.existsSync(path.join(vd, 'tombstones.jsonl')), false)
  const r2 = await runReview(['--data-dir', dataDir, 'delete', '--reviewer', 'alice'])
  assert.notEqual(r2.code, 0)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
})

test('C8 searchVerified 跳过 "deleted":true 行：即便无墓碑文件，带 "deleted":true 的行也不出', () => {
  const dir = mkDataDir()
  fs.writeFileSync(path.join(dir, 'verified-items-20261230.jsonl'), [
    JSON.stringify(row('部署 alive', { batch_hash: 'd1' })),
    JSON.stringify(row('部署 dead', { batch_hash: 'd2', deleted: true })),
    JSON.stringify(row('部署 alive2', { batch_hash: 'd3' })),
  ].join('\n') + '\n')
  assert.equal(fs.existsSync(path.join(dir, 'tombstones.jsonl')), false)
  const r = searchVerified(dir, { q: '部署' })
  assert.deepEqual(r.items.map((i) => i.snippet), ['部署 alive', '部署 alive2'])
})

test('C9 既有子命令不受影响：parseReviewArgs 对 list/approve/reject 行为不变，未知参数仍拒', async () => {
  const { parseReviewArgs } = await import(REVIEW_PATH)
  assert.equal(parseReviewArgs(['--data-dir', '/tmp/x', 'list']).command, 'list')
  assert.equal(parseReviewArgs(['--data-dir', '/tmp/x', 'approve', '--batch', 'a'.repeat(64)]).command, 'approve')
  assert.equal(parseReviewArgs(['--data-dir', '/tmp/x', 'reject', '--batches', 'b'.repeat(64)]).command, 'reject')
  assert.throws(() => parseReviewArgs(['--data-dir', '/tmp/x', 'list', '--limit', '0']))
  assert.throws(() => parseReviewArgs(['--data-dir', '/tmp/x', 'nonsense']), /未知参数/)
  assert.throws(() => parseReviewArgs(['--data-dir', '/tmp/x', 'list', '--unknown-flag', 'v']), /未知参数/)
  assert.throws(() => parseReviewArgs(['--data-dir', 'relative', 'list']))
})

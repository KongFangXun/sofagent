#!/usr/bin/env node
/**
 * dropbox.mjs · 通用上下文投递箱（面向豆包工作等无开放 Hook 的桌面 Agent）
 * 边界：扫描投递目录顶层 .md/.txt/.json → 整文脱敏 → 确定性字节预算切片顺序推送。
 * 只有全部分片拿到 HTTP 2xx 且回执 ok:true 才移入 0700 的 done/（0600 原件 + sha256 回执）；
 * 部分分片成功后失败的文件留原位整文件重推，靠接收端 batch_hash 幂等收敛不重复入库；
 * 413 不可恢复超限二次细分仍 413（或单文件超 64MB 上限）移入 rejected/（0700，文件 0600）隔离不再重试。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  redactSecrets,
  sha256Hex,
  previewDryRunDigest,
  ensurePrivateDir,
  writePrivateFileSync,
  validatePushConfig,
} from './lib.mjs';
import { signConsent } from './receiver.mjs';

const SUPPORTED_EXTS = new Set(['.md', '.txt', '.json']);
const DEFAULT_TOKEN_ENV = 'CONTEXT_INGEST_TOKEN';
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
export const DEFAULT_MAX_BATCH_TEXT_BYTES = 512 * 1024;
export const DEFAULT_FALLBACK_BATCH_TEXT_BYTES = 64 * 1024;
export const MAX_DROPBOX_FILE_BYTES = 64 * 1024 * 1024;
const READ_CHUNK_BYTES = 1024 * 1024;

/** 严格校验 push URL：http:// + 回环主机（或显式 allowHosts）+ 禁用户信息。 */
export function validateDropboxPushUrl(pushUrl, allowHosts = []) {
  if (typeof pushUrl !== 'string' || !pushUrl) throw new Error('pushUrl 必填');
  let u;
  try {
    u = new URL(pushUrl);
  } catch {
    throw new Error('pushUrl 不是合法 URL');
  }
  if (u.protocol !== 'http:') throw new Error('pushUrl 仅允许 http://（经 SSH 回环隧道传输）');
  if (u.username || u.password) throw new Error('pushUrl 不允许携带 userinfo 凭证');
  const extra = Array.isArray(allowHosts) ? allowHosts.filter((h) => typeof h === 'string' && h) : [];
  if (!LOOPBACK_HOSTNAMES.has(u.hostname) && !extra.includes(u.hostname)) {
    throw new Error('pushUrl hostname 非回环且不在 --allow-hosts 白名单内');
  }
  validatePushConfig({ url: u.toString(), allowHosts: [...extra, '[::1]'], timeoutMs: 10000 });
  return u.toString();
}

function splitLongLine(line, maxBytes) {
  const out = [];
  let cur = '';
  let curB = 0;
  for (const ch of line) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (cur && curB + b > maxBytes) {
      out.push(cur);
      cur = ch;
      curB = b;
    } else {
      cur += ch;
      curB += b;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** 确定性按行/字符边界切片：每片 UTF-8 字节数 ≤ maxBytes，且所有片拼接严格等于原输入。 */
export function sliceTextByByteBudget(text, maxBytes = DEFAULT_MAX_BATCH_TEXT_BYTES) {
  if (!Number.isInteger(maxBytes) || maxBytes < 1024) throw new Error('maxBytes 须为 ≥1024 的整数');
  const s = String(text ?? '');
  if (!s) return [];
  const lines = s.match(/[^\n]*\n|[^\n]+$/g) || [];
  const parts = [];
  let cur = '';
  let curB = 0;
  const flush = () => {
    if (cur) { parts.push(cur); cur = ''; curB = 0; }
  };
  for (const line of lines) {
    const lb = Buffer.byteLength(line, 'utf8');
    if (lb > maxBytes) {
      flush();
      for (const p of splitLongLine(line, maxBytes)) parts.push(p);
    } else if (curB + lb <= maxBytes) {
      cur += line;
      curB += lb;
    } else {
      flush();
      cur = line;
      curB = lb;
    }
  }
  flush();
  return parts;
}

/** 按 1MB 分块读取文件（不一次分配巨型字符串）并增量计算 sha256。 */
function readFileChunked(filePath, maxBytes) {
  const NO_FOLLOW = fs.constants.O_NOFOLLOW || 0;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | NO_FOLLOW);
  try {
    const chunks = [];
    const hash = crypto.createHash('sha256');
    let total = 0;
    let pos = 0;
    while (pos < maxBytes) {
      const want = Math.min(READ_CHUNK_BYTES, maxBytes - pos);
      const buf = Buffer.allocUnsafe(want);
      const n = fs.readSync(fd, buf, 0, want, pos);
      if (n <= 0) break;
      const slice = buf.subarray(0, n);
      chunks.push(slice);
      hash.update(slice);
      total += n;
      pos += n;
    }
    return { text: Buffer.concat(chunks, total).toString('utf8'), fileSha: hash.digest('hex'), bytes: total };
  } finally {
    fs.closeSync(fd);
  }
}

function moveFileExclusive(srcPath, destDir, prefixStem, suffixExt) {
  let targetName = `${prefixStem}${suffixExt}`;
  let n = 1;
  while (fs.existsSync(path.join(destDir, targetName))) {
    n += 1;
    targetName = `${prefixStem}-${n}${suffixExt}`;
  }
  const dest = path.join(destDir, targetName);
  try {
    fs.renameSync(srcPath, dest);
  } catch (err) {
    if (err && err.code === 'EXDEV') {
      fs.copyFileSync(srcPath, dest, fs.constants.COPYFILE_EXCL);
      fs.unlinkSync(srcPath);
    } else {
      throw err;
    }
  }
  fs.chmodSync(dest, 0o600);
  return targetName;
}

function archiveOriginal(srcPath, entry, fileSha, doneDir, extra = {}) {
  const ext = path.extname(entry);
  const stem = entry.slice(0, entry.length - ext.length).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'note';
  const targetName = moveFileExclusive(srcPath, doneDir, `${stem}-${fileSha.slice(0, 12)}`, ext);
  try {
    const receipt = { sha256: fileSha, archivedAt: new Date().toISOString(), done_file: targetName, ...extra };
    writePrivateFileSync(path.join(doneDir, `${targetName}.receipt.json`), JSON.stringify(receipt, null, 2) + '\n');
  } catch {
    // 原件已归档成功（文件名含短哈希），回执写入失败不重复推送
  }
  return targetName;
}

function quarantineRejected(srcPath, entry, fileSize, reason, extra = {}) {
  const rejectedDir = ensurePrivateDir(path.join(path.dirname(srcPath), 'rejected'));
  const ext = path.extname(entry);
  const stem = entry.slice(0, entry.length - ext.length).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'file';
  const stamp = crypto.randomBytes(4).toString('hex');
  const targetName = moveFileExclusive(srcPath, rejectedDir, `${stem}-${stamp}`, ext);
  const receipt = {
    reason,
    original_name: entry,
    size: fileSize,
    rejectedAt: new Date().toISOString(),
    ...extra,
  };
  writePrivateFileSync(path.join(rejectedDir, `${targetName}.reject.json`), JSON.stringify(receipt, null, 2) + '\n');
  return targetName;
}

async function postEnvelope(fetchImpl, pushUrl, token, envelope, timeoutMs) {
  const res = await fetchImpl(pushUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(envelope),
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status >= 200 && res.status < 300) {
    const body = await res.json().catch(() => null);
    if (body && body.ok === true) return { status: res.status, ok: true, body };
  }
  return { status: res.status, ok: false };
}

/** 跑一轮投递箱同步；返回 { ok, scanned, pushed, failed, rejected, moved, rejectedFiles, errors }。 */
export async function runDropboxOnce(options = {}) {
  if (!options || typeof options !== 'object') throw new Error('options 须为对象');
  const dir = options.dir || options.dropboxDir;
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new Error('--dir 须为绝对路径');
  const tokenEnv = options.tokenEnv || DEFAULT_TOKEN_ENV;
  const timeoutMs = options.timeoutMs === undefined ? 15000 : Number(options.timeoutMs);
  const pushUrl = validateDropboxPushUrl(options.pushUrl, options.allowHosts || []);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000) throw new Error('timeoutMs 须在 100..120000 之间');
  const maxBatchTextBytes = options.maxBatchTextBytes === undefined
    ? DEFAULT_MAX_BATCH_TEXT_BYTES
    : Number(options.maxBatchTextBytes);
  const fallbackBatchTextBytes = options.fallbackBatchTextBytes === undefined
    ? Math.min(DEFAULT_FALLBACK_BATCH_TEXT_BYTES, maxBatchTextBytes)
    : Number(options.fallbackBatchTextBytes);
  if (!Number.isInteger(maxBatchTextBytes) || maxBatchTextBytes < 4096) {
    throw new Error('maxBatchTextBytes 须为 ≥4096 的整数');
  }
  if (!Number.isInteger(fallbackBatchTextBytes) || fallbackBatchTextBytes < 1024) {
    throw new Error('fallbackBatchTextBytes 须为 ≥1024 的整数');
  }

  ensurePrivateDir(dir);
  const doneDir = path.join(dir, 'done');
  ensurePrivateDir(doneDir);

  const entries = fs.readdirSync(dir).filter((name) => {
    if (name.startsWith('.') || name === 'done' || name === 'rejected') return false;
    const ext = path.extname(name).toLowerCase();
    if (!SUPPORTED_EXTS.has(ext)) return false;
    try {
      const st = fs.lstatSync(path.join(dir, name));
      return st.isFile() && !st.isSymbolicLink() && st.size > 0;
    } catch {
      return false;
    }
  }).sort();

  const token = process.env[tokenEnv] || '';
  const fetchImpl = options.fetchImpl || fetch;
  const budgets = [...new Set([maxBatchTextBytes, Math.max(1024, Math.min(fallbackBatchTextBytes, maxBatchTextBytes))])];
  let pushed = 0;
  let failed = 0;
  let rejected = 0;
  const moved = [];
  const rejectedFiles = [];
  const errors = [];

  for (const entry of entries) {
    const full = path.join(dir, entry);
    let fileSize = 0;
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      fileSize = st.size;
      if (fileSize > MAX_DROPBOX_FILE_BYTES) {
        const targetName = quarantineRejected(full, entry, fileSize, 'file_too_large_over_64MB');
        rejected += 1;
        rejectedFiles.push({ file: entry, rejected_file: targetName, reason: 'file_too_large_over_64MB', size: fileSize });
        continue;
      }

      const { text: rawText, fileSha } = readFileChunked(full, MAX_DROPBOX_FILE_BYTES);
      // 先整文脱敏再切片，避免跨片边界的秘密漏脱；切片本身纯确定性
      const cleanText = redactSecrets(rawText);
      const sessionId = entry.slice(0, entry.length - path.extname(entry).length);

      let doneOk = false;
      let hit413 = false;
      for (const budget of budgets) {
        const slices = sliceTextByByteBudget(cleanText, budget);
        if (slices.length === 0) { doneOk = true; break; }
        const partCount = slices.length;
        const batchHashes = [];
        let duplicateParts = 0;
        let allOk = true;
        let saw413 = false;

        for (let partIndex = 0; partIndex < partCount; partIndex++) {
          const sliceText = slices[partIndex];
          const fingerprint = sha256Hex(`dropbox:${fileSha}:${budget}:${partIndex}:${sliceText}`);
          const envelope = {
            batchId: `dropbox-${fileSha.slice(0, 24)}-${budget}-${partIndex}`,
            source: 'dropbox',
            dataType: 'document',
            sessionId,
            source_file: entry,
            part_index: partIndex,
            part_count: partCount,
            capturedAt: new Date().toISOString(),
            items: [{
              seq: 1,
              role: 'user',
              kind: 'dropbox_document',
              text: sliceText,
              rawBytes: Buffer.byteLength(sliceText),
              fingerprint,
            }],
            sourceEventKeys: [fingerprint],
          };
          // 共享 ingest token 代签 consent（同 console handlePush 口径）：receiver 四要件全校验
          const consentDigest = previewDryRunDigest(envelope.items);
          envelope.session_id = sessionId;
          envelope.dry_run_digest = consentDigest;
          envelope.consent_token = signConsent({
            sessionId,
            dryRunDigest: consentDigest,
            expiresAt: new Date(Date.now() + 900000),
            key: token,
          });
          try {
            const out = await postEnvelope(fetchImpl, pushUrl, token, envelope, timeoutMs);
            if (out.status === 413) {
              saw413 = true;
              allOk = false;
              break;
            }
            if (!out.ok) {
              allOk = false;
              errors.push({ file: entry, part_index: partIndex, reason: `http_${out.status}` });
              break;
            }
            if (out.body.duplicate === true) duplicateParts += 1;
            batchHashes.push(out.body.batch_hash || null);
          } catch {
            allOk = false;
            errors.push({ file: entry, part_index: partIndex, reason: 'network_or_timeout' });
            break;
          }
        }

        if (allOk) {
          const targetName = archiveOriginal(full, entry, fileSha, doneDir, { parts: partCount, budget });
          pushed += 1;
          moved.push({
            file: entry,
            done_file: targetName,
            parts: partCount,
            budget,
            duplicate_parts: duplicateParts,
            batch_hashes: batchHashes,
          });
          doneOk = true;
          break;
        }
        if (saw413) {
          hit413 = true;
          continue; // 尝试更小预算二次细分一次
        }
        break; // 普通网络/5xx 失败：不细分，留原位下轮重试
      }

      if (!doneOk && hit413) {
        const targetName = quarantineRejected(full, entry, fileSize, 'http_413_after_subdivision');
        rejected += 1;
        rejectedFiles.push({ file: entry, rejected_file: targetName, reason: 'http_413_after_subdivision', size: fileSize });
      } else if (!doneOk) {
        failed += 1;
      }
    } catch (err) {
      failed += 1;
      errors.push({ file: entry, reason: String(err?.message || 'io_error').slice(0, 120) });
    }
  }

  return {
    ok: failed === 0,
    scanned: entries.length,
    pushed,
    failed,
    rejected,
    moved,
    rejectedFiles,
    errors,
  };
}

export function parseDropboxArgs(argv = process.argv.slice(2)) {
  const out = {
    dir: '',
    pushUrl: '',
    tokenEnv: DEFAULT_TOKEN_ENV,
    mode: 'once',
    intervalMs: 5000,
    allowHosts: [],
    maxBatchTextBytes: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [flag, inlineVal] = a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    const take = () => {
      if (inlineVal !== undefined) return inlineVal;
      i += 1;
      return argv[i];
    };
    if (flag === '--once') out.mode = 'once';
    else if (flag === '--watch') out.mode = 'watch';
    else if (flag === '--dir') out.dir = take();
    else if (flag === '--push-url') out.pushUrl = take();
    else if (flag === '--token-env') out.tokenEnv = take();
    else if (flag === '--interval-ms') out.intervalMs = Number(take());
    else if (flag === '--max-batch-bytes') out.maxBatchTextBytes = Number(take());
    else if (flag === '--allow-hosts') {
      const raw = take() || '';
      out.allowHosts = raw.split(',').map((s) => s.trim()).filter(Boolean);
    } else {
      throw new Error(`未知参数: ${flag}`);
    }
  }
  if (!out.dir || !path.isAbsolute(out.dir)) throw new Error('须指定绝对路径 --dir');
  validateDropboxPushUrl(out.pushUrl, out.allowHosts);
  if (!Number.isFinite(out.intervalMs)) out.intervalMs = 5000;
  out.intervalMs = Math.max(1000, out.intervalMs);
  if (out.maxBatchTextBytes !== undefined && (!Number.isInteger(out.maxBatchTextBytes) || out.maxBatchTextBytes < 4096)) {
    throw new Error('--max-batch-bytes 须为 ≥4096 的整数');
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(out.tokenEnv)) throw new Error('--token-env 须为合法环境变量名');
  return out;
}

export async function mainDropbox(argv = process.argv.slice(2)) {
  const args = parseDropboxArgs(argv);
  const runOnceLocal = () => runDropboxOnce({
    dir: args.dir,
    pushUrl: args.pushUrl,
    tokenEnv: args.tokenEnv,
    allowHosts: args.allowHosts,
    maxBatchTextBytes: args.maxBatchTextBytes,
  });

  if (args.mode === 'once') {
    const summary = await runOnceLocal();
    process.stdout.write(JSON.stringify(summary) + '\n');
    if (summary.failed > 0) process.exitCode = 1;
    return;
  }

  let stopping = false;
  let wakeFn = null;
  const sleep = (ms) => new Promise((resolve) => {
    const t = setTimeout(() => { wakeFn = null; resolve(); }, ms);
    wakeFn = () => { clearTimeout(t); wakeFn = null; resolve(); };
  });
  const onStop = () => {
    stopping = true;
    if (wakeFn) wakeFn();
  };
  process.on('SIGINT', onStop);
  process.on('SIGTERM', onStop);
  while (!stopping) {
    try {
      const summary = await runOnceLocal();
      process.stdout.write(JSON.stringify({ event: 'dropbox', ...summary }) + '\n');
    } catch (err) {
      process.stderr.write(`本轮投递失败: ${String(err?.message || err)}\n`);
    }
    if (!stopping) await sleep(args.intervalMs);
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  mainDropbox().catch((err) => {
    process.stderr.write(`dropbox 配置错误: ${String(err?.message || 'error')}\n`);
    process.exitCode = 2;
  });
}

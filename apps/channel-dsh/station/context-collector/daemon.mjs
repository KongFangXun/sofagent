#!/usr/bin/env node
/**
 * daemon.mjs · 个人上下文采集守护进程 / 单次同步 CLI
 * 用法：node daemon.mjs --once --config <path>
 *       node daemon.mjs push --session <id> --config <path> [--dry-run]
 * 输出纪律：批次先落本机 stagingDir/outbox/，只有推送拿到 HTTP 2xx 且回执 ok:true 才移入 outbox-sent/。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_CONFIG,
  FINGERPRINT_KEEP,
  validateConfig,
  validatePushConfig,
  filterByWhitelist,
  isWithinAllowedRoots,
  relativeInside,
  extractSessionMessages,
  extractSessionId,
  redactSecrets,
  itemFingerprint,
  sha256Hex,
  previewDryRunDigest,
  runPassThroughGate,
  ensurePrivateDir,
  ensureStagingPermissions,
  writePrivateFileSync,
} from './lib.mjs';
import { signConsent } from './receiver.mjs';

function defaultState() {
  return { version: 1, cursors: {}, fingerprints: {} };
}

export function loadCursorState(cursorPath) {
  try {
    const raw = fs.readFileSync(cursorPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.cursors !== 'object') return defaultState();
    parsed.fingerprints = parsed.fingerprints && typeof parsed.fingerprints === 'object' ? parsed.fingerprints : {};
    return parsed;
  } catch (err) {
    if (err && err.code !== 'ENOENT' && fs.existsSync(cursorPath)) {
      try {
        fs.renameSync(cursorPath, `${cursorPath}.corrupt-${Date.now()}`);
      } catch {
        // 备份失败不阻断采集
      }
    }
    return defaultState();
  }
}

export function saveCursorState(cursorPath, state) {
  ensurePrivateDir(path.dirname(cursorPath));
  const tmp = `${cursorPath}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  writePrivateFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, cursorPath);
}

function writeBatchFile(outboxDir, envelope) {
  ensurePrivateDir(outboxDir);
  const rand = crypto.randomBytes(4).toString('hex');
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const name = `batch-${ts}-${process.pid}-${rand}.json`;
  const full = path.join(outboxDir, name);
  const tmp = `${full}.tmp`;
  writePrivateFileSync(tmp, JSON.stringify(envelope, null, 2) + '\n');
  fs.renameSync(tmp, full);
  return full;
}

/** 递归收集指定扩展名文件；不跟随越出白名单的目录软链。 */
function walkFiles(root, exts, allowedRoots, depth = 0, out = [], visited = new Set()) {
  if (depth > 12) return out;
  let realRoot;
  try {
    realRoot = fs.realpathSync(root);
    if (visited.has(realRoot)) return out;
    visited.add(realRoot);
  } catch {
    return out;
  }
  let entries;
  try {
    entries = fs.readdirSync(realRoot, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(realRoot, e.name);
    if (e.isDirectory()) {
      walkFiles(p, exts, allowedRoots, depth + 1, out, visited);
    } else if (e.isFile() || e.isSymbolicLink()) {
      const ext = path.extname(e.name).toLowerCase();
      if (exts.has(ext)) out.push(p);
      else if (e.isSymbolicLink()) {
        try {
          if (fs.statSync(p).isDirectory()) walkFiles(p, exts, allowedRoots, depth + 1, out, visited);
        } catch {
          // 断链忽略
        }
      }
    }
  }
  return out;
}

function getFingerprintSet(state, sessionKey) {
  const arr = Array.isArray(state.fingerprints[sessionKey]) ? state.fingerprints[sessionKey] : [];
  state.fingerprints[sessionKey] = arr;
  return { arr, set: new Set(arr) };
}

function rememberFingerprints(holder, newFps) {
  for (const fp of newFps) {
    if (!holder.set.has(fp)) {
      holder.set.add(fp);
      holder.arr.push(fp);
    }
  }
  if (holder.arr.length > FINGERPRINT_KEEP) {
    holder.arr.splice(0, holder.arr.length - FINGERPRINT_KEEP);
  }
}

function buildEnvelope({ config, realFile, sessionId, items, reason, dataType }) {
  const envelope = {
    batchId: crypto.randomUUID(),
    source: config.source || 'workbuddy',
    dataType: dataType || 'session',
    sessionId,
    originPathHash: sha256Hex(realFile).slice(0, 16),
    capturedAt: new Date().toISOString(),
    privacy_scope: 'project',
    items: items.map((it, idx) => {
      const fp = itemFingerprint(sessionId, it);
      const item = { seq: idx + 1, role: it.role, kind: it.kind, text: it.text, rawBytes: it.rawBytes, fingerprint: fp };
      if (it.toolName) item.toolName = it.toolName;
      return item;
    }),
    sourceEventKeys: items.map((it) => itemFingerprint(sessionId, it)),
  };
  if (reason) envelope.reason = reason;
  return envelope;
}

/** 从增量字节中导出脱敏且去重后的新 items；不完整尾行留到下轮游标再读。 */
function fingerprintOf(sessionId, item, isMemory) {
  if (isMemory) return sha256Hex(`memory:${sessionId}:${item.text}`);
  return itemFingerprint(sessionId, item);
}

function processSessionBuffer(buf, sessionId, fpHolder, isMemory) {
  const text = buf.toString('utf8');
  let rawItems;
  if (isMemory) {
    const trimmed = text.trim();
    rawItems = trimmed ? [{ role: 'memory', kind: 'memory', text, rawBytes: buf.length }] : [];
  } else {
    rawItems = extractSessionMessages(text).messages;
  }
  const fresh = [];
  const batchSeen = new Set();
  for (const it of rawItems) {
    const redacted = { ...it, text: redactSecrets(it.text) };
    if (!redacted.text.trim()) continue;
    const fp = fingerprintOf(sessionId, redacted, isMemory);
    if (fpHolder.set.has(fp) || batchSeen.has(fp)) continue;
    batchSeen.add(fp);
    fresh.push(redacted);
  }
  return fresh;
}

function resolvePartMeta(inboxDir, partName) {
  const primary = path.join(inboxDir, partName.replace(/\.part$/, '.meta.json'));
  if (fs.existsSync(primary)) return primary;
  const alt = path.join(inboxDir, partName.replace(/\.jsonl\.part$/, '.meta.json'));
  if (fs.existsSync(alt)) return alt;
  const alt2 = path.join(inboxDir, partName + '.meta.json');
  if (fs.existsSync(alt2)) return alt2;
  return null;
}

function isWhitelistedSessionPath(filePath, allowedRoots) {
  if (typeof filePath !== 'string' || !filePath) return false;
  if (fs.existsSync(filePath)) return isWithinAllowedRoots(filePath, allowedRoots);
  const abs = path.resolve(filePath);
  return allowedRoots.some((r) => {
    let realRoot = r;
    try { realRoot = fs.realpathSync(r); } catch { /* 用原路径 */ }
    return relativeInside(realRoot, abs) !== null;
  });
}

function readHookEventSessionFiles(inboxDir) {
  const files = [];
  let names = [];
  try {
    names = fs.readdirSync(inboxDir).filter((n) => /^events-\d{8}\.jsonl$/.test(n));
  } catch {
    return files;
  }
  for (const n of names) {
    try {
      const lines = fs.readFileSync(path.join(inboxDir, n), 'utf8').split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (ev && typeof ev.sessionFile === 'string') files.push(ev.sessionFile);
        } catch {
          // 坏行跳过
        }
      }
    } catch {
      // 读取失败忽略
    }
  }
  return files;
}

/**
 * 推送 outbox 队列到 Team Bot 接收端；仅 2xx 且回执 ok:true 才移入 outbox-sent/。
 * 失败不抛错、不删本地批次、不回退游标。
 */
export async function pushOutbox(config, options = {}) {
  const push = validatePushConfig(config.push);
  if (!push) return { pushed: 0, pushFailed: 0, gateBlocked: 0, skipped: true };
  const outboxDir = path.join(config.stagingDir, 'outbox');
  const sentDir = path.join(config.stagingDir, 'outbox-sent');
  ensurePrivateDir(outboxDir);
  ensurePrivateDir(sentDir);
  const files = fs.readdirSync(outboxDir).filter((f) => f.endsWith('.json')).sort();
  let pushed = 0;
  let pushFailed = 0;
  let gateBlocked = 0;
  const token = process.env[push.tokenEnv] || '';

  for (const f of files) {
    const full = path.join(outboxDir, f);
    if (!fs.existsSync(full)) continue;
    const raw = fs.readFileSync(full, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      pushFailed++;
      continue;
    }
    const gate = await runPassThroughGate(parsed, options.passThroughGate);
    if (!gate.ok) {
      gateBlocked++;
      continue;
    }
    // 共享 ingest token 代签 consent（同 console handlePush 口径）：receiver 四要件全校验
    const legacySessionId = parsed.sessionId || 'unknown-session';
    const legacyDigest = previewDryRunDigest(parsed.items || []);
    parsed.session_id = legacySessionId;
    parsed.dry_run_digest = legacyDigest;
    parsed.consent_token = signConsent({
      sessionId: legacySessionId,
      dryRunDigest: legacyDigest,
      expiresAt: new Date(Date.now() + 900000),
      key: token,
    });
    try {
      const res = await fetch(push.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(parsed),
        redirect: 'manual',
        signal: AbortSignal.timeout(push.timeoutMs),
      });
      if (res.status >= 200 && res.status < 300) {
        const body = await res.json().catch(() => null);
        if (body && body.ok === true) {
          fs.renameSync(full, path.join(sentDir, f));
          pushed++;
          continue;
        }
      }
      pushFailed++;
    } catch {
      pushFailed++;
    }
  }
  const remaining = fs.readdirSync(outboxDir).filter((f) => f.endsWith('.json')).length;
  return { pushed, pushFailed, gateBlocked, remaining };
}

/** 执行一轮采集同步；本地批次落盘成功后才推进游标。 */
export async function runOnce(rawConfig, options = {}) {
  const config = validateConfig(rawConfig);
  if (config.push) validatePushConfig(config.push);

  const stagingDir = config.stagingDir;
  ensureStagingPermissions(stagingDir);
  const inboxDir = path.join(stagingDir, 'inbox');
  const doneDir = path.join(stagingDir, 'done');
  const outboxDir = path.join(stagingDir, 'outbox');

  const state = options.state && typeof options.state === 'object' ? options.state : loadCursorState(config.cursorPath);
  const candidates = [];
  for (const root of config.sessionRoots) {
    for (const f of walkFiles(root, new Set(['.jsonl']), config.allowedRoots)) candidates.push(f);
  }
  for (const entry of config.memoryRoots) {
    try {
      const real = fs.realpathSync(entry);
      if (fs.statSync(real).isDirectory()) walkFiles(real, new Set(['.md']), config.allowedRoots, 0, candidates);
      else if (entry.endsWith('.md')) candidates.push(real);
    } catch {
      // memory 路径不存在跳过
    }
  }
  for (const f of readHookEventSessionFiles(inboxDir)) {
    if (f.endsWith('.jsonl')) candidates.push(f);
  }

  const { allowed, rejected } = filterByWhitelist(candidates, config.allowedRoots);
  let scanned = 0;
  let exportedBatches = 0;
  let exportedItems = 0;

  for (const real of allowed) {
    try {
      const stat = fs.statSync(real);
      if (!stat.isFile()) continue;
      const isMemory = real.endsWith('.md');
      const cur = state.cursors[real];
      let startOffset = 0;
      let reason;
      if (cur && cur.inode === stat.ino && stat.size >= cur.offset) {
        startOffset = cur.offset;
      } else if (cur) {
        reason = 'rewritten_or_rotated';
      }
      const remaining = Math.max(0, stat.size - startOffset);
      const toRead = Math.min(remaining, config.maxChunkBytes);
      let slice = Buffer.alloc(0);
      if (toRead > 0) {
        const fd = fs.openSync(real, 'r');
        try {
          slice = Buffer.allocUnsafe(toRead);
          const n = fs.readSync(fd, slice, 0, toRead, startOffset);
          slice = slice.subarray(0, n);
        } finally {
          fs.closeSync(fd);
        }
      }
      let effectiveBytes = slice.length;
      if (!isMemory && slice.length > 0) {
        const lastNl = slice.lastIndexOf(0x0a);
        effectiveBytes = lastNl >= 0 ? lastNl + 1 : 0;
        slice = slice.subarray(0, effectiveBytes);
      }
      const sessionId = path.basename(real, path.extname(real));
      const fpHolder = getFingerprintSet(state, real);
      const fresh = processSessionBuffer(slice, sessionId, fpHolder, isMemory);
      scanned++;

      // 有内容或文件大小变化时写本地批次（仅在有新条目时落批次文件）
      if (fresh.length > 0) {
        const envelope = buildEnvelope({
          config, realFile: real, sessionId, items: fresh, reason, dataType: isMemory ? 'memory' : 'session',
        });
        if (isMemory) {
          for (const item of envelope.items) item.fingerprint = sha256Hex(`memory:${sessionId}:${item.text}`);
          envelope.sourceEventKeys = envelope.items.map((it) => it.fingerprint);
        }
        writeBatchFile(outboxDir, envelope);
        rememberFingerprints(fpHolder, fresh.map((it) => fingerprintOf(sessionId, it, isMemory)));
        exportedBatches++;
        exportedItems += fresh.length;
      }

      const newOffset = Math.min(stat.size, startOffset + effectiveBytes);
      state.cursors[real] = { inode: stat.ino, offset: newOffset, size: stat.size };
      saveCursorState(config.cursorPath, state);
    } catch (err) {
      if (options.logger) options.logger(`session 处理失败: ${String(err?.message || err)}`);
    }
  }

  // 合并消费 PreCompact 快照分片：成功落本地批次后删除原始 .part，done/ 只留脱敏元数据回执
  let consumedParts = 0;
  let partBatches = 0;
  const partFiles = fs.readdirSync(inboxDir).filter((f) => f.endsWith('.jsonl.part')).sort();
  for (const partFile of partFiles) {
    const partPath = path.join(inboxDir, partFile);
    try {
      if (fs.lstatSync(partPath).isSymbolicLink()) continue; // 不跟随预置软链分片
      const metaPath = resolvePartMeta(inboxDir, partFile);
      if (!metaPath) continue; // 元数据尚未写完（或缺失），下轮再试
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const originSession = meta.sessionFile || '';
      if (!isWhitelistedSessionPath(originSession, config.allowedRoots)) continue; // 白名单外不读内容

      let sessionKey = path.resolve(originSession);
      try { sessionKey = fs.realpathSync(originSession); } catch { /* 原文件已被替换时沿用解析路径 */ }
      const baseName = path.basename(originSession, '.jsonl');
      const fpHolder = getFingerprintSet(state, sessionKey);

      const buf = fs.readFileSync(partPath);
      const partDigest = sha256Hex(buf);
      const fresh = processSessionBuffer(buf, baseName, fpHolder, false);
      if (fresh.length > 0) {
        const envelope = buildEnvelope({
          config,
          realFile: sessionKey,
          sessionId: baseName,
          items: fresh,
          reason: 'precompact_snapshot',
          dataType: 'session',
        });
        envelope.originOffsetRange = [meta.offsetStart ?? 0, meta.offsetEnd ?? 0];
        writeBatchFile(outboxDir, envelope);
        rememberFingerprints(fpHolder, fresh.map((it) => itemFingerprint(baseName, it)));
        exportedBatches++;
        partBatches++;
        exportedItems += fresh.length;
      }
      // 批次已落盘（或全部幂等命中）才删除原始分片与临时 meta，done/ 仅写哈希计数回执（0600）
      if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
      const receiptName = partFile.replace(/\.jsonl\.part$/, '') + '.receipt.json';
      const receipt = { sha256: partDigest, count: fresh.length, consumedAt: new Date().toISOString() };
      writePrivateFileSync(path.join(doneDir, receiptName), JSON.stringify(receipt, null, 2) + '\n');
      saveCursorState(config.cursorPath, state);
      consumedParts++;
    } catch (err) {
      if (options.logger) options.logger(`.part 消费失败: ${String(err?.message || err)}`);
    }
  }
  saveCursorState(config.cursorPath, state);

  const pushResult = config.push
    ? await pushOutbox(config, options)
    : { pushed: 0, pushFailed: 0, gateBlocked: 0, remaining: fs.readdirSync(outboxDir).filter((f) => f.endsWith('.json')).length };

  return {
    ok: true,
    scanned,
    exportedBatches,
    exportedItems,
    consumedParts,
    partBatches,
    rejectedOutsideWhitelist: rejected.length,
    ...pushResult,
  };
}

export function parseDaemonArgs(argv) {
  const out = { mode: 'once', configPath: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--once') out.mode = 'once';
    else if (a === '--config') { out.configPath = argv[i + 1] || ''; i++; }
    else if (a.startsWith('--config=')) out.configPath = a.slice(9);
  }
  return out;
}

export function parsePushArgs(argv) {
  const out = { configPath: '', sessionId: '', consent: '', dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--session') { out.sessionId = argv[i + 1] || ''; i++; }
    else if (a.startsWith('--session=')) out.sessionId = a.slice(10);
    else if (a === '--consent') { out.consent = argv[i + 1] || ''; i++; }
    else if (a.startsWith('--consent=')) out.consent = a.slice(10);
    else if (a === '--config') { out.configPath = argv[i + 1] || ''; i++; }
    else if (a.startsWith('--config=')) out.configPath = a.slice(9);
  }
  return out;
}

function findSessionFile(config, sessionId) {
  for (const root of config.sessionRoots) {
    const files = walkFiles(root, new Set(['.jsonl']), config.allowedRoots);
    const hit = files.find((f) => f.includes(sessionId) && isWhitelistedSessionPath(f, config.allowedRoots));
    if (hit) return hit;
  }
  return null;
}

/** push 子命令：dry-run 只展示条目与 DRY_RUN_DIGEST；真推须带 --consent，请求体带 consent 三键。 */
async function runPush(config, args, options = {}) {
  const sessionFile = findSessionFile(config, args.sessionId);
  if (!sessionFile) {
    process.stderr.write(`未在 sessionRoots 白名单内找到会话文件: ${args.sessionId}\n`);
    process.exitCode = 2;
    return;
  }
  const rawText = fs.readFileSync(sessionFile, 'utf8');
  const messages = extractSessionMessages(rawText).messages;
  const items = messages.map((m, idx) => {
    const text = redactSecrets(m.text);
    return {
      text,
      role: m.role,
      kind: m.kind,
      seq: idx + 1,
      fingerprint: itemFingerprint(args.sessionId, { ...m, text }),
    };
  }).filter((it) => it.text.trim().length > 0);
  const previewLines = items.map((it) => `${Buffer.byteLength(it.text, 'utf8')} chars | ${it.text.slice(0, 80)}`);
  const dryRunDigest = previewDryRunDigest(items);

  if (args.dryRun) {
    for (const line of previewLines) process.stdout.write(line + '\n');
    process.stdout.write(`DRY_RUN_DIGEST=${dryRunDigest}\n`);
    return;
  }
  if (!args.consent) {
    process.stderr.write('非 dry-run 推送须带 --consent <consentToken>\n');
    process.exitCode = 2;
    return;
  }
  const push = validatePushConfig(config.push);
  if (!push) {
    process.stderr.write('config.push 未配置\n');
    process.exitCode = 2;
    return;
  }
  const body = {
    session_id: args.sessionId,
    dry_run_digest: dryRunDigest,
    consent_token: args.consent,
    session_path: sessionFile,
    source_kind: 'daemon',
    items,
  };
  const gate = await runPassThroughGate(body, options.passThroughGate);
  if (!gate.ok) {
    process.stderr.write(`推送被过闸拦截: ${String(gate.reason || '')}\n`);
    process.exitCode = 2;
    return;
  }
  const token = process.env[push.tokenEnv] || '';
  try {
    const res = await fetch(push.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(push.timeoutMs),
    });
    const resp = await res.json().catch(() => null);
    if (res.status >= 200 && res.status < 300 && resp && resp.ok === true) {
      process.stdout.write(JSON.stringify({ ok: true, accepted: items.length, batch_hash: resp.batch_hash || null }) + '\n');
    } else {
      process.stderr.write(`推送失败: HTTP ${res.status}\n`);
      process.exitCode = 2;
    }
  } catch (err) {
    process.stderr.write(`推送失败: ${String(err?.message || err)}\n`);
    process.exitCode = 2;
  }
}

export async function mainDaemon(argv = process.argv.slice(2)) {
  if (argv[0] === 'push') {
    const pushArgs = parsePushArgs(argv.slice(1));
    const pushConfigPath = pushArgs.configPath || process.env.CONTEXT_COLLECTOR_CONFIG || '';
    if (!pushConfigPath) {
      process.stderr.write('用法: node daemon.mjs push --session <id> --config <config.json> [--dry-run]\n');
      process.exitCode = 2;
      return;
    }
    let pushCfg;
    try {
      pushCfg = { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(pushConfigPath, 'utf8')) };
      validateConfig(pushCfg);
    } catch (err) {
      process.stderr.write(`配置无效: ${String(err?.message || err)}\n`);
      process.exitCode = 2;
      return;
    }
    await runPush(pushCfg, pushArgs, {});
    return;
  }

  const args = parseDaemonArgs(argv);
  const configPath = args.configPath || process.env.CONTEXT_COLLECTOR_CONFIG || '';
  if (!configPath) {
    process.stderr.write('用法: node daemon.mjs --once --config <config.json> ｜ node daemon.mjs push --session <id> --config <config.json> [--dry-run]\n');
    process.exitCode = 2;
    return;
  }
  let rawCfg;
  try {
    rawCfg = { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(configPath, 'utf8')) };
    validateConfig(rawCfg);
  } catch (err) {
    process.stderr.write(`配置无效: ${String(err?.message || err)}\n`);
    process.exitCode = 2;
    return;
  }

  const summary = await runOnce(rawCfg);
  process.stdout.write(JSON.stringify(summary) + '\n');
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isDirectRun()) {
  mainDaemon().catch((err) => {
    process.stderr.write(`daemon 致命错误: ${String(err?.message || err)}\n`);
    process.exit(1);
  });
}

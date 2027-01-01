#!/usr/bin/env node
/**
 * hook.mjs · WorkBuddy Hook 本地入口
 * 用法：node hook.mjs SessionStart|UserPromptSubmit|PostToolUse|PreCompact|SessionEnd [--config <cfgPath>]
 * 纪律：只做同步本地 I/O；绝不发网络请求、绝不调模型；任何异常都 exit 0，永不阻断会话。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  appendPreCompactSnapshot,
  isWithinAllowedRoots,
  ensurePrivateDir,
  appendPrivateLineSync,
} from './lib.mjs';

export const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PreCompact', 'SessionEnd'];

export function parseHookArgs(argv) {
  const out = { eventKind: '', configPath: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config') {
      out.configPath = argv[i + 1] || '';
      i++;
    } else if (a.startsWith('--config=')) {
      out.configPath = a.slice('--config='.length);
    } else if (!out.eventKind && !a.startsWith('--')) {
      out.eventKind = a;
    }
  }
  return out;
}

function loadHookConfig(configPath) {
  const fromEnv = process.env.CONTEXT_COLLECTOR_CONFIG || process.env.CONTEXT_COLLECTOR_CONFIG_JSON || '';
  const target = configPath || (fromEnv.startsWith('{') ? '' : fromEnv);
  let rawCfg = null;
  if (target) {
    rawCfg = JSON.parse(fs.readFileSync(target, 'utf8'));
  } else if (fromEnv.startsWith('{')) {
    rawCfg = JSON.parse(fromEnv);
  }
  const cfg = rawCfg && typeof rawCfg === 'object' ? rawCfg : {};
  if (!cfg.stagingDir && process.env.CONTEXT_COLLECTOR_STAGING_DIR) {
    cfg.stagingDir = process.env.CONTEXT_COLLECTOR_STAGING_DIR;
  }
  return cfg;
}

function readStdinJson() {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    return {};
  }
  if (!raw || !raw.trim()) return {};
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed === 'object' ? parsed : {};
}

function resolveSessionFile(j) {
  return (
    j.transcript_path || j.transcriptPath || j.session_file || j.sessionFile ||
    j.session_path || j.sessionPath ||
    process.env.WORKBUDDY_TRANSCRIPT_PATH || process.env.CLAUDE_TRANSCRIPT_PATH || ''
  );
}

function loadCursorState(cursorPath) {
  if (!cursorPath || !path.isAbsolute(cursorPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(cursorPath, 'utf8'));
  } catch {
    return null;
  }
}

/** 执行一次 Hook 本地逻辑（同步）；返回诊断对象供调用方/测试检查。 */
export function runHook(eventKind, input, cfg) {
  const stagingDir = cfg && cfg.stagingDir;
  if (typeof stagingDir !== 'string' || !path.isAbsolute(stagingDir)) {
    throw new Error('缺少有效的绝对路径 stagingDir 配置');
  }
  const j = input && typeof input === 'object' ? input : {};
  const sessionFile = resolveSessionFile(j);
  const rawAllowed = cfg.allowedRoots;
  const allowedRootsValid = Array.isArray(rawAllowed) && rawAllowed.length > 0 &&
    rawAllowed.every((r) => typeof r === 'string' && path.isAbsolute(r));
  const allowedRoots = allowedRootsValid ? rawAllowed.map((r) => path.resolve(r)) : [];
  const fileWhitelisted = sessionFile ? allowedRoots.length > 0 && isWithinAllowedRoots(sessionFile, allowedRoots) : true;

  const now = new Date();
  // 目录级软链防护：stagingDir 或 inbox 为软链时直接抛错（由 mainHook 写一行 stderr 并 exit 0）
  ensurePrivateDir(stagingDir);
  const inboxDir = path.join(stagingDir, 'inbox');
  ensurePrivateDir(inboxDir);
  let size = null;
  let mtimeMs = null;
  if (sessionFile) {
    try {
      const st = fs.statSync(sessionFile);
      size = st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      // 会话文件可能尚未落盘；通知里保留 null
    }
  }
  const eventLine = JSON.stringify({
    ts: now.toISOString(),
    eventKind: String(eventKind || ''),
    sessionId: j.session_id || j.sessionId || null,
    sessionFile: sessionFile || null,
    mtimeMs,
    size,
  }) + '\n';
  const dateTag = now.toISOString().slice(0, 10).replace(/-/g, '');
  const eventQueueFile = path.join(inboxDir, `events-${dateTag}.jsonl`);
  let eventWritten = false;
  if (fileWhitelisted) {
    appendPrivateLineSync(eventQueueFile, eventLine);
    eventWritten = true;
  }

  let snapshot = null;
  if (eventKind === 'PreCompact' && sessionFile) {
    if (allowedRoots.length === 0) {
      snapshot = { ok: false, skipped: true, reason: 'no_allowed_roots' };
    } else if (!fileWhitelisted) {
      snapshot = { ok: false, skipped: true, reason: 'outside_whitelist' };
    } else if (fs.existsSync(sessionFile)) {
      const state = loadCursorState(cfg.cursorPath);
      snapshot = appendPreCompactSnapshot({
        sessionFile,
        state,
        stagingDir,
        now,
        allowedRoots,
      });
    }
  }
  return { ok: true, eventQueueFile: eventWritten ? eventQueueFile : null, eventWritten, snapshot };
}

export function mainHook(argv = process.argv.slice(2)) {
  try {
    const { eventKind, configPath } = parseHookArgs(argv);
    const cfg = loadHookConfig(configPath);
    const input = readStdinJson();
    runHook(eventKind || input.hook_event_name || 'Unknown', input, cfg);
  } catch (err) {
    try {
      process.stderr.write(`[context-collector hook] ${String(err?.message || err).slice(0, 200)}\n`);
    } catch {
      // 忽略 stderr 写入失败
    }
  }
  process.exit(0);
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
  mainHook();
}

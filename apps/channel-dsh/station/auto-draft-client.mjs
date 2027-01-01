/**
 * auto-draft-client —— 桥侧 `deps.onBlocked` 唯一实装（RP26-K03 §3.1）：只调 `s1a workshop auto-draft`
 * 子进程（execFile 异步、超时 5,000ms），`--evidence` 写临时文件后传路径、用后 unlink；非 0 退码记 warn 不抛，
 * 不阻断桥主流程。不直接连 s1a 数据库、不走车间手工建草子命令。
 * Bridge-side onBlocked: spawns `s1a workshop auto-draft`; non-zero exit → `{ ok:false, code }`, never throws.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const AUTO_DRAFT_TIMEOUT_MS = 5000;
const warn = (m) => { if (typeof console.warn === 'function') console.warn(`[auto-draft-client] ${m}`); };
const lastLine = (s) => String(s || '').trim().split('\n').filter(Boolean).pop() || '';

/** 脱敏事实摘要（只拼可公开字串，≤2,000 字符） */
export function buildEvidenceText(input) {
  return [`task=${input?.taskId ?? ''}`, `ticket=${input?.ticketId ?? ''}`,
    `reason_code=${input?.suggestedCode ?? ''}`, `reason=${input?.blockReason ?? ''}`].join(' | ').slice(0, 2000);
}

/**
 * 调 `s1a workshop auto-draft`。返回 `{ ok:true, draft_id }` / `{ ok:false, code }`，任何异常都折成后者。
 * deps: `{ s1aBin, env, execFileImpl, timeoutMs, tmpDir }`（测试可注入）。
 */
export async function requestAutoDraft(input, deps = {}) {
  const exec = deps.execFileImpl || execFile;
  const timeoutMs = Number.isFinite(deps.timeoutMs) ? deps.timeoutMs : AUTO_DRAFT_TIMEOUT_MS;
  const tmpDir = deps.tmpDir || fs.mkdtempSync(path.join(os.tmpdir(), 'auto-draft-ev-'));
  const evFile = path.join(tmpDir, `ev-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(evFile, JSON.stringify({ evidence: buildEvidenceText(input) }), 'utf8');
  try {
    return await new Promise((resolve) => {
      exec(deps.s1aBin, ['workshop', 'auto-draft', '--task', String(input.taskId), '--ticket', String(input.ticketId),
        '--reason-code', String(input.suggestedCode), '--reason-text', String(input.blockReason ?? ''), '--evidence', evFile],
      { env: { ...(deps.env || process.env) }, timeout: timeoutMs }, (err, stdout, stderr) => {
        if (err && (err.killed || err.signal === 'SIGTERM')) { warn(`timeout ${timeoutMs}ms task=${input.taskId}`); resolve({ ok: false, code: 'TIMEOUT' }); return; }
        const out = lastLine(err ? (stderr || stdout) : stdout);
        try {
          const parsed = JSON.parse(out);
          if (err && parsed?.ok === false && typeof parsed.code === 'string') { warn(`rc=${err.code ?? '?'} task=${input.taskId} code=${parsed.code}`); resolve({ ok: false, code: parsed.code }); return; }
          if (!err && parsed?.ok === true && typeof parsed.draft_id === 'string') { resolve({ ok: true, draft_id: parsed.draft_id }); return; }
        } catch { /* 非 JSON 退码按 SPAWN_FAILED 记 */ }
        warn(`bad exit rc=${err?.code ?? 0} task=${input.taskId}`); resolve({ ok: false, code: err ? 'SPAWN_FAILED' : 'BAD_OUTPUT' });
      });
    });
  } finally {
    try { fs.unlinkSync(evFile); } catch { /* 清理失败不影响主流程 */ }
  }
}

/** 桥 `deps.onBlocked` 适配器：`{ taskId, ticketId, reason, suggestedCode, blockReason, env }` → 子进程；未配 s1aBin → NOT_CONFIGURED */
export function makeOnBlocked(deps = {}) {
  return async (ev) => (!deps.s1aBin ? { ok: false, code: 'NOT_CONFIGURED' }
    : requestAutoDraft({ taskId: ev?.taskId, ticketId: ev?.ticketId, suggestedCode: ev?.suggestedCode, blockReason: ev?.blockReason },
      { ...deps, env: { ...(deps.env || {}), ...(ev?.env || {}) } }));
}

/**
 * 启动路径装配（RP26-K03 / O-15 G-1）：从 envLike 解析 s1aBin（`SOFAGENT_S1A_BIN`，与门控 CLI 同一入口；
 * deps.s1aBin 可覆盖），返回桥 `deps.onBlocked` 适配器；未配 bin 时适配器回 `NOT_CONFIGURED`（不抛、不阻断主流程）。
 */
export function makeOnBlockedFromEnv(envLike = process.env, deps = {}) {
  const s1aBin = deps.s1aBin || (envLike?.SOFAGENT_S1A_BIN || '').trim() || undefined;
  return makeOnBlocked({ ...deps, s1aBin, env: deps.env || envLike });
}

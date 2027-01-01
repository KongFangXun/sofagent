/**
 * seal-event.mjs · 桥侧 seal 事件上链薄封装：execFile 调 seal bin record，成功后记 .seal-expect 清单。
 * 纪律：永不抛，所有失败返回 { ok:false, code }；detail 只放 id/hash/码，禁放 prompt/正文/state 原文。
 */
import { execFile } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * 落一条 seal 事件。
 * @param {object} p
 * @param {string} p.subject 事件主体（非空）
 * @param {object} [p.detail] 摘要明细，序列化后入链，只放 id/hash/码
 * @param {string} [p.verdict] pass/fail/warn/blocked，默认 pass
 * @param {string} [p.taskId] dsh_session_id（空则 NO_SESSION 不落链）
 * @param {Record<string,string|undefined>} [p.env] 环境变量，默认 process.env
 * @param {string} [p.cwd] 账本所在目录，缺省 env.SOFAGENT_SEAL_CWD 或 process.cwd()
 * @returns {Promise<{ok:true, seq:number} | {ok:false, code:string}>}
 */
export async function recordSealEvent({ subject, detail = {}, verdict = 'pass', taskId, env = process.env, cwd } = {}) {
  if (typeof subject !== 'string' || !subject.trim()) return { ok: false, code: 'INVALID' };
  if (typeof taskId !== 'string' || !taskId.trim()) return { ok: false, code: 'NO_SESSION' };
  const bin = env.SOFAGENT_SEAL_BIN;
  if (!bin) return { ok: false, code: 'SEAL_UNAVAILABLE' };

  const event = { surface: 'delegate', action: 'record', subject, verdict, detail: JSON.stringify(detail), taskId };
  const workdir = cwd || env.SOFAGENT_SEAL_CWD || process.cwd();
  let seq;
  try {
    const { stdout } = await new Promise((resolve, reject) => {
      execFile(bin, ['record', '--json', '--event', JSON.stringify(event), '--cwd', workdir], { timeout: 5000 }, (err, out, stderr) => {
        if (err) reject(err); else resolve({ stdout: String(out), stderr: String(stderr) });
      });
    });
    const line = stdout.split('\n').find((l) => l.trim().startsWith('{'));
    let parsed = null;
    if (line) { try { parsed = JSON.parse(line); } catch { parsed = null; } }
    if (!parsed || parsed.ok !== true || typeof parsed.seq !== 'number') return { ok: false, code: 'SEAL_NACK' };
    seq = parsed.seq;
  } catch {
    return { ok: false, code: 'SEAL_EXEC' };
  }

  try {
    const expectDir = env.SOFAGENT_SEAL_EXPECT_DIR || path.join(repoRoot, 'apps/channel-dsh/station/.seal-expect');
    mkdirSync(expectDir, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    appendFileSync(path.join(expectDir, `${day}.jsonl`), `${JSON.stringify({ subject, seq })}\n`);
  } catch { /* 清单写失败吞掉，不影响上链结论 */ }
  return { ok: true, seq };
}

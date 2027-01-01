'use strict';

/**
 * 网关限流闸：rpm 按 60s 滑动窗计数，并发按在途数计数。
 * 超限 acquire() 返回 { ok:false, retryAfterSec }，retryAfterSec 为整数秒 ≥1；
 * 未超限返回 { ok:true }。release() 在请求结束后归还并发槽。
 */

const WINDOW_MS = 60_000;
const MIN_RETRY_SEC = 1;

function positiveInt(value, name) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`限流参数 ${name} 须为正整数，fail-closed`);
  return n;
}

/**
 * createLimiter({ rpm, concurrency, now, windowMs }) → { acquire, release }。
 * rpm：窗口内最大请求数；concurrency：在途并发上限；now / windowMs 供测试注入时钟。
 */
export function createLimiter({ rpm, concurrency, now = Date.now, windowMs = WINDOW_MS } = {}) {
  const maxRpm = positiveInt(rpm, 'rpm');
  const maxConcurrency = positiveInt(concurrency, 'concurrency');
  const stamps = [];
  let inFlight = 0;

  function prune(nowMs) {
    const cutoff = nowMs - windowMs;
    while (stamps.length > 0 && stamps[0] <= cutoff) stamps.shift();
  }

  function acquire() {
    const nowMs = now();
    prune(nowMs);
    if (stamps.length >= maxRpm) {
      const retryAfterSec = Math.max(MIN_RETRY_SEC, Math.ceil((stamps[0] + windowMs - nowMs) / 1000));
      return { ok: false, retryAfterSec };
    }
    if (inFlight >= maxConcurrency) {
      return { ok: false, retryAfterSec: MIN_RETRY_SEC };
    }
    stamps.push(nowMs);
    inFlight += 1;
    return { ok: true };
  }

  function release() {
    if (inFlight > 0) inFlight -= 1;
  }

  return { acquire, release };
}

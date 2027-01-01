// apps/model-gateway/test/limit.test.mjs · 限流闸 rpm 滑动窗 + 并发上限复验
import test from 'node:test';
import assert from 'node:assert/strict';

import { createLimiter } from '../limit.mjs';

test('1. rpm 窗口内请求放行', () => {
  const limiter = createLimiter({ rpm: 3, concurrency: 5 });
  for (let i = 0; i < 3; i += 1) assert.equal(limiter.acquire().ok, true);
  limiter.release(); limiter.release(); limiter.release();
});

test('2. 超 rpm 拒并给 retryAfterSec ≥1', () => {
  const limiter = createLimiter({ rpm: 2, concurrency: 5 });
  assert.equal(limiter.acquire().ok, true);
  assert.equal(limiter.acquire().ok, true);
  const rejected = limiter.acquire();
  assert.equal(rejected.ok, false);
  assert.ok(Number.isInteger(rejected.retryAfterSec));
  assert.ok(rejected.retryAfterSec >= 1);
  limiter.release(); limiter.release();
});

test('3. 窗口滑过之后计数恢复，可再次放行', () => {
  let t = 1_000;
  const limiter = createLimiter({ rpm: 2, concurrency: 5, now: () => t, windowMs: 1_000 });
  assert.equal(limiter.acquire().ok, true);
  assert.equal(limiter.acquire().ok, true);
  assert.equal(limiter.acquire().ok, false);
  t += 1_001;
  assert.equal(limiter.acquire().ok, true);
  limiter.release(); limiter.release(); limiter.release();
});

test('4. 并发上限拒：在途数达上限后新请求被拒', () => {
  const limiter = createLimiter({ rpm: 10, concurrency: 2 });
  assert.equal(limiter.acquire().ok, true);
  assert.equal(limiter.acquire().ok, true);
  const rejected = limiter.acquire();
  assert.equal(rejected.ok, false);
  assert.ok(rejected.retryAfterSec >= 1);
  limiter.release(); limiter.release();
});

test('5. release 归还并发槽后可再次放行', () => {
  const limiter = createLimiter({ rpm: 10, concurrency: 1 });
  assert.equal(limiter.acquire().ok, true);
  assert.equal(limiter.acquire().ok, false);
  limiter.release();
  assert.equal(limiter.acquire().ok, true);
  limiter.release();
});

test('6. 参数非法抛错：rpm / concurrency 非正整数 fail-closed', () => {
  assert.throws(() => createLimiter({ rpm: 0, concurrency: 2 }), /正整数/);
  assert.throws(() => createLimiter({ rpm: 3, concurrency: -1 }), /正整数/);
  assert.throws(() => createLimiter({ rpm: 'x', concurrency: 2 }), /正整数/);
});

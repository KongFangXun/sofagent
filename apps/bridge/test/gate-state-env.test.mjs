// apps/bridge/test/gate-state-env.test.mjs · gateCli 子进程显式白名单透传 S1A_GATE_STATE_ENABLED 开关
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function makeFakeS1a(dir, outLog) {
  const bin = path.join(dir, 'fake-s1a.js');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const out = ${JSON.stringify(outLog)};
if (process.argv.includes('--version')) { process.stdout.write('0.0.0-test\\n'); process.exit(0); }
fs.appendFileSync(out, JSON.stringify({ argv: process.argv.slice(2, 4), flag: process.env.S1A_GATE_STATE_ENABLED ?? null }) + '\\n');
if (process.argv.includes('ensure')) {
  process.stdout.write(JSON.stringify({ id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', inserted: true }) + '\\n');
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });
  fs.chmodSync(bin, 0o755);
  return bin;
}

process.env.SOFAGENT_GATE_IMPL = 'cli';
const { ports } = await import('../src/ports.mjs');
const gateCli = ports.gate;

test('gateCli 在宿主设置 S1A_GATE_STATE_ENABLED=1 时把开关传给 s1a 子进程，未设置时不传', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-flag-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outLog = path.join(dir, 'env-seen.jsonl');
  const bin = makeFakeS1a(dir, outLog);
  const saved = { bin: process.env.SOFAGENT_S1A_BIN, home: process.env.SOFAGENT_S1A_HOME, crit: process.env.SOFAGENT_S1A_CRITERIA, prov: process.env.S1A_GATE_PROVIDER, flag: process.env.S1A_GATE_STATE_ENABLED };
  t.after(() => {
    for (const [k, key] of [['bin','SOFAGENT_S1A_BIN'],['home','SOFAGENT_S1A_HOME'],['crit','SOFAGENT_S1A_CRITERIA'],['prov','S1A_GATE_PROVIDER'],['flag','S1A_GATE_STATE_ENABLED']]) {
      if (saved[k] === undefined) delete process.env[key]; else process.env[key] = saved[k];
    }
  });
  process.env.SOFAGENT_S1A_BIN = bin;
  process.env.SOFAGENT_S1A_HOME = dir;
  process.env.SOFAGENT_S1A_CRITERIA = dir;
  process.env.S1A_GATE_PROVIDER = 'moark';

  delete process.env.S1A_GATE_STATE_ENABLED;
  await gateCli.check({ task_id: 't-unset', domain_id: 'd1', action_id: 'submit' }, { timeoutMs: 3000 });
  process.env.S1A_GATE_STATE_ENABLED = '1';
  await gateCli.check({ task_id: 't-on', domain_id: 'd1', action_id: 'submit' }, { timeoutMs: 3000 });
  // probe 缓存只跑一次 --version，但 task ensure 每次都会跑，看 ensure 行的子进程 env
  const rows = fs.readFileSync(outLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.argv[0] === 'task');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].flag, null, '未设置开关时子进程不应收到该键');
  assert.equal(rows[1].flag, '1', '宿主设 1 时子进程应收到 1');
});

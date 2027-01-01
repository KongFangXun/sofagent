// apps/mcp/test/setup-client.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { mergeWorkBuddyConfig, mergeCodexToml } from '../setup-client.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(HERE, '../setup-client.mjs');
const NODE = process.execPath;

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'setup-client-test-'));
}

function runCli(args, envExtra = {}) {
  return new Promise((resolve) => {
    execFile(NODE, [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, ...envExtra }, timeout: 20_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ code, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

test('纯合并幂等：WorkBuddy 保留其它条目并清除目标 disabled，Codex 标记段与无标记段去重', () => {
  const wb0 = { mcpServers: { other: { command: 'x' }, 'sofagent-team-bot': { type: 'streamableHttp', disabled: true } }, custom: 1 };
  const wb1 = mergeWorkBuddyConfig(wb0, { name: 'sofagent-team-bot', url: 'http://127.0.0.1:13094/mcp', token: 'tok-1234567890abcd' });
  assert.deepEqual(wb1.mcpServers.other, { command: 'x' });
  assert.equal(wb1.custom, 1);
  assert.equal(wb1.mcpServers['sofagent-team-bot'].disabled, undefined);
  assert.equal(wb1.mcpServers['sofagent-team-bot'].headers.Authorization, 'Bearer tok-1234567890abcd');
  const wb2 = mergeWorkBuddyConfig(wb1, { name: 'sofagent-team-bot', url: 'http://127.0.0.1:13094/mcp', token: 'tok-9876543210abcd' });
  assert.equal(wb2.mcpServers['sofagent-team-bot'].headers.Authorization, 'Bearer tok-9876543210abcd');
  assert.deepEqual(Object.keys(wb2.mcpServers).sort(), ['other', 'sofagent-team-bot']);

  const base = 'model = "deepseek-chat"\n\n[mcp_servers.other]\nurl = "http://127.0.0.1:9/mcp"\n';
  const c1 = mergeCodexToml(base, { name: 'sofagent-team-bot', url: 'http://127.0.0.1:13094/mcp', token: 'tok-1234567890abcd' });
  assert.ok(c1.startsWith('model = "deepseek-chat"'));
  assert.ok(c1.includes('[mcp_servers.other]'));
  const c2 = mergeCodexToml(c1, { name: 'sofagent-team-bot', url: 'http://127.0.0.1:13094/mcp', token: 'tok-9876543210abcd' });
  assert.equal(c2.split('[mcp_servers.sofagent-team-bot]').length - 1, 1);
  assert.equal(c2.includes('tok-1234567890abcd'), false);
  assert.equal(c2.includes('tok-9876543210abcd'), true);

  const manual = '[mcp_servers.sofagent-team-bot]\nurl = "http://old/mcp"\n[mcp_servers.sofagent-team-bot.headers]\nX = "1"\n[mcp_servers.keep]\nurl = "http://keep/mcp"\n';
  const c3 = mergeCodexToml(manual, { name: 'sofagent-team-bot', url: 'http://127.0.0.1:13094/mcp', token: 'tok-new123456789abc' });
  assert.equal(c3.split('[mcp_servers.sofagent-team-bot]').length - 1, 1);
  assert.equal(c3.includes('mcp_servers.sofagent-team-bot.headers'), false);
  assert.equal(c3.includes('http://old/mcp'), false);
  assert.equal(c3.includes('[mcp_servers.keep]'), true);
});

test('CLI 真机合并+自检验证：0600 权限、0700 备份、幂等更新、令牌不出现在 stdout/stderr', async (t) => {
  const seenAuth = [];
  const srv = http.createServer(async (req, res) => {
    seenAuth.push(req.headers.authorization);
    let body = '';
    for await (const ch of req) body += ch;
    const j = JSON.parse(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (j.method === 'initialize') {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }));
    } else {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result: { tools: [{ name: 'context_push' }] } }));
    }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const url = `http://127.0.0.1:${srv.address().port}/mcp`;
  const tok = 'SecretTokenLiveCheck1234567890';
  const tmp = mkTmp();
  const tokFile = path.join(tmp, 'token.txt');
  fs.writeFileSync(tokFile, tok + '\n', { mode: 0o600 });
  const bkp = path.join(tmp, 'backups');

  const wbp = path.join(tmp, 'wb', 'mcp.json');
  const wbInit = JSON.stringify({ mcpServers: { keepme: { command: '/bin/true', disabled: true } } });
  fs.mkdirSync(path.dirname(wbp), { recursive: true });
  fs.writeFileSync(wbp, wbInit);

  const r1 = await runCli(['--client', 'workbuddy', '--url', url, '--token-file', tokFile, '--config', wbp, '--backup-dir', bkp]);
  assert.equal(r1.code, 0, r1.stderr + r1.stdout);
  assert.equal(r1.stdout.includes(tok) || r1.stderr.includes(tok), false, '令牌不得打印');
  assert.equal(JSON.parse(r1.stdout).toolCount, 1);
  assert.equal(fs.statSync(wbp).mode & 0o777, 0o600);
  assert.equal(fs.statSync(bkp).mode & 0o777, 0o700);
  const backups1 = fs.readdirSync(bkp);
  assert.equal(backups1.length, 1);
  assert.equal(fs.statSync(path.join(bkp, backups1[0])).mode & 0o777, 0o600);

  const r2 = await runCli(['--client', 'workbuddy', '--url', url, '--token-file', tokFile, '--config', wbp, '--backup-dir', bkp]);
  assert.equal(r2.code, 0);
  const parsed = JSON.parse(fs.readFileSync(wbp, 'utf8'));
  assert.deepEqual(parsed.mcpServers.keepme, { command: '/bin/true', disabled: true });
  assert.equal(parsed.mcpServers['sofagent-team-bot'].headers.Authorization, `Bearer ${tok}`);
  assert.ok(seenAuth.every((h) => h === `Bearer ${tok}`));

  // Codex via --token-env
  const cxp = path.join(tmp, 'cx', 'config.toml');
  fs.mkdirSync(path.dirname(cxp), { recursive: true });
  fs.writeFileSync(cxp, 'model = "deepseek-chat"\n');
  const c1 = await runCli(['--client', 'codex', '--url', url, '--token-env', 'MY_CTX_TOKEN', '--config', cxp, '--backup-dir', bkp], { MY_CTX_TOKEN: tok });
  assert.equal(c1.code, 0, c1.stderr + c1.stdout);
  assert.equal(c1.stdout.includes(tok), false);
  assert.equal(fs.statSync(cxp).mode & 0o777, 0o600);
  assert.ok(fs.readFileSync(cxp, 'utf8').includes(`Bearer ${tok}`));

  // 失败路径：--token 明文禁入
  const bad1 = await runCli(['--client', 'codex', '--url', url, '--token', tok, '--config', cxp, '--backup-dir', bkp]);
  assert.notEqual(bad1.code, 0);
  assert.equal(bad1.stderr.includes(tok), false, '错误输出也必须洗掉令牌');

  // 失败路径：URL userinfo / 非 http / 双 token 来源同时给
  for (const args of [
    ['--client', 'codex', '--url', 'http://u:p@127.0.0.1:1/mcp', '--token-file', tokFile, '--config', cxp],
    ['--client', 'codex', '--url', 'file:///etc/passwd', '--token-file', tokFile, '--config', cxp],
    ['--client', 'codex', '--url', url, '--token-file', tokFile, '--token-env', 'X', '--config', cxp],
  ]) {
    assert.notEqual(await runCli(args, { X: tok }).code, 0);
  }

  // 现有 WorkBuddy JSON 损坏：拒写且原文件字节不变
  fs.writeFileSync(wbp, '{broken json');
  const badJson = await runCli(['--client', 'workbuddy', '--url', url, '--token-file', tokFile, '--config', wbp, '--backup-dir', bkp]);
  assert.notEqual(badJson.code, 0);
  assert.equal(fs.readFileSync(wbp, 'utf8'), '{broken json');

  // 401 自检失败：rc=1 且回包标 configWritten:true，stdout 无 token
  const srv401 = http.createServer((req, res) => { res.writeHead(401); res.end('{}'); });
  await new Promise((r) => srv401.listen(0, '127.0.0.1', r));
  t.after(() => srv401.close());
  const u401 = `http://127.0.0.1:${srv401.address().port}/mcp`;
  const r401 = await runCli(['--client', 'workbuddy', '--url', u401, '--token-file', tokFile, '--config', path.join(tmp, 'wb2.json'), '--backup-dir', bkp]);
  assert.equal(r401.code, 1);
  assert.equal(JSON.parse(r401.stdout).configWritten, true);
  assert.equal(r401.stdout.includes(tok), false);
});


test('S2 反例回归：TOML 4 类破坏样例合并后结构完整，且 --token= 连写零泄漏、query 尾斜杠保留', async () => {
  const cases = [
    'model = "gpt"\n[mcp_servers."sofagent-team-bot"]\nurl = "http://old/mcp"\n',
    '[mcp_servers.sofagent-team-bot] # my existing bot\nurl = "http://old/mcp"\n',
    'prompt = """\n# >>> sofagent-team-bot\ninstruction stays here\n"""\n[mcp_servers.other]\nurl = "http://keep-me/mcp"\n# <<< sofagent-team-bot\n[mcp_servers.keep2]\nurl = "http://keep2/mcp"\n',
    '[mcp_servers.sofagent-team-bot]\nmatrix = [\n[1, 2],\n]\nurl = "http://old-leftover"\n[mcp_servers.keep]\nurl = "http://keep/mcp"\n',
  ];
  const opts = { name: 'sofagent-team-bot', url: 'http://127.0.0.1:13094/mcp', token: 'NewTok1234567890abcd' };
  for (let i = 0; i < cases.length; i++) {
    const out = mergeCodexToml(cases[i], opts);
    assert.equal(out.split('[mcp_servers.sofagent-team-bot]').length - 1, 1, `case ${i} 目标表头唯一`);
    assert.equal(out.includes('old-leftover'), false);
    assert.equal(out.includes('http://old/mcp'), false);
  }
  // 关键段绝不误删
  const out3 = mergeCodexToml(cases[2], opts);
  assert.ok(out3.includes('http://keep-me/mcp'), 'other 连接器段必须保留');
  assert.ok(out3.includes('http://keep2/mcp'), 'keep2 连接器段必须保留');
  assert.ok(out3.includes('instruction stays here'), '字符串内文本必须保留');

  // 用 python3 tomllib 做真实语法解析（有 python3 时强制解析，缺失时跳过）
  const probe = spawnSync('python3', ['-c', 'import sys,tomllib; tomllib.loads(sys.stdin.read())'], { input: 'x=1\n' });
  if (probe.status === 0 || probe.error === undefined) {
    for (const c of [...cases, '[mcp_servers.sofagent-team-bot] # inline\nurl="http://x/1"\n']) {
      const out = mergeCodexToml(c, opts);
      const chk = spawnSync('python3', ['-c', 'import sys,tomllib; d=tomllib.loads(sys.stdin.read()); assert len(d["mcp_servers"]["sofagent-team-bot"]["url"])>0'], { input: out, encoding: 'utf8' });
      assert.equal(chk.status, 0, `tomllib 解析失败: ${chk.stderr}`);
    }
  }

  // --token= 连写与任意 --flag=secret 都不回显
  const tmp = mkTmp();
  const eqTok = 'PlainEqTokenSecret999888777';
  const rEqAwait = await runCli(['--client', 'workbuddy', `--token=${eqTok}`, '--config', path.join(tmp, 'a.json')]);
  assert.notEqual(rEqAwait.code, 0);
  assert.equal(rEqAwait.stdout.includes(eqTok) || rEqAwait.stderr.includes(eqTok), false, `stderr 不得含 token: ${rEqAwait.stderr}`);
  const rOtherEq = await runCli(['--weird=SuperSecretVal999888', '--client', 'codex']);
  assert.equal(rOtherEq.stdout.includes('SuperSecretVal999888') || rOtherEq.stderr.includes('SuperSecretVal999888'), false);

  // query 末尾斜杠保留
  const u = mergeWorkBuddyConfig({}, { name: 'n', url: 'http://127.0.0.1:13094/mcp?tenant=x/', token: '1234567890abcdef' }).mcpServers.n.url;
  assert.ok(u.endsWith('?tenant=x/'), u);
});

test('S2 R2 反例 R1/R2/R3：表头尾注释内含 ] 时目标段精确替换且非目标段绝不误删', async () => {
  const cases = [
    '[mcp_servers.sofagent-team-bot] # see [other]\nurl = "http://old-target-1"\n[mcp_servers.keep]\nurl = "http://keep1"\n',
    '[mcp_servers.sofagent-team-bot]\nurl = "http://old-target-2"\n[mcp_servers.keep2] # [doc](https://example.com)\nurl = "http://keep2-doc"\n',
    '[mcp_servers.keep3] # ref [1] footnote\nurl = "http://keep3-ref"\n[mcp_servers.sofagent-team-bot]\nurl = "old-x"\n',
  ];
  const opts = { name: 'sofagent-team-bot', url: 'http://127.0.0.1:13094/mcp', token: 'TokR2Valid1234567890' };
  const probe = spawnSync('python3', ['-c', 'import sys,tomllib; tomllib.loads(sys.stdin.read())'], { input: 'x=1\n' });
  for (const c of cases) {
    const out = mergeCodexToml(c, opts);
    assert.equal(out.includes('old-target'), false);
    assert.equal(out.includes('"old-x"'), false);
    const chk = spawnSync('python3', ['-c', 'import sys,tomllib,json; print(json.dumps(tomllib.loads(sys.stdin.read())))'], { input: out, encoding: 'utf8' });
    assert.equal(chk.status, 0, `tomllib 解析失败: ${chk.stderr}\n${out}`);
    if (probe.status === 0) {
      const d = JSON.parse(chk.stdout);
      assert.equal(d.mcp_servers["sofagent-team-bot"].url, 'http://127.0.0.1:13094/mcp');
      if (c.includes('http://keep1')) assert.equal(d.mcp_servers.keep.url, 'http://keep1');
      if (c.includes('http://keep2-doc')) assert.equal(d.mcp_servers.keep2.url, 'http://keep2-doc');
      if (c.includes('http://keep3-ref')) assert.equal(d.mcp_servers.keep3.url, 'http://keep3-ref');
    }
  }
});

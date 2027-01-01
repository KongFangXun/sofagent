import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  validateConfig,
  filterByWhitelist,
  isWithinAllowedRoots,
  extractSessionMessages,
  redactSecrets,
  previewDryRunDigest,
} from '../station/context-collector/lib.mjs';
import { runOnce, parseDaemonArgs, parsePushArgs } from '../station/context-collector/daemon.mjs';
import { runHook } from '../station/context-collector/hook.mjs';
import { scanSelfContainment, buildSelfContainmentRegex, scanSecrets } from '../station/gate-v2.mjs';
import { releaseComplianceScan } from '../station/outbound-guard.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const COLLECTOR_DIR = path.resolve(TEST_DIR, '..', 'station', 'context-collector');
const HOOK_PATH = path.join(COLLECTOR_DIR, 'hook.mjs');
const DAEMON_PATH = path.join(COLLECTOR_DIR, 'daemon.mjs');
const INSTALL_PATH = path.join(COLLECTOR_DIR, 'install-helper.mjs');

function tmpDir(prefix = 'ctx-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWorkspace(t) {
  const base = tmpDir();
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rootA = path.join(base, 'rootA');
  const rootB = path.join(base, 'rootB');
  const stagingDir = path.join(base, 'staging');
  for (const d of [rootA, rootB, stagingDir]) fs.mkdirSync(d, { recursive: true });
  return { base, rootA, rootB, stagingDir, cursorPath: path.join(stagingDir, 'cursors', 'cursor.json') };
}

function line(role, content, extra = {}) {
  return JSON.stringify({ role, content, ...extra }) + '\n';
}

function readJsonFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
    .map((f) => ({ file: f, path: path.join(dir, f), data: JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) }));
}

function allOutboxItems(stagingDir) {
  return readJsonFiles(path.join(stagingDir, 'outbox')).flatMap((b) => b.data.items);
}

function makeConfig(ws, extra = {}) {
  return {
    allowedRoots: [ws.rootA],
    sessionRoots: [ws.rootA],
    memoryRoots: [],
    stagingDir: ws.stagingDir,
    cursorPath: ws.cursorPath,
    ...extra,
  };
}

function writeConfig(ws, cfg) {
  const p = path.join(ws.base, 'collector-config.json');
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2));
  return p;
}

function runHookCli(args, inputObj, env = {}) {
  return spawnSync(process.execPath, [HOOK_PATH, ...args], {
    input: JSON.stringify(inputObj ?? {}),
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, ...env },
  });
}

function runDaemonCli(args, env = {}) {
  return spawnSync(process.execPath, [DAEMON_PATH, ...args], {
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, ...env },
  });
}

test('白名单拦截：allowedRoots 外的文件、../ 逃逸与 symlink 越界一律拒读', async (t) => {
  const ws = makeWorkspace(t);
  const secretFile = path.join(ws.rootB, 'private.jsonl');
  const fixtureMarker = 'NON_WHITELIST_SENTINEL_CONTENT_9911';
  fs.writeFileSync(secretFile, line('user', fixtureMarker));
  const traversalPath = path.join(ws.rootA, '..', 'rootB', 'private.jsonl');
  const linkInsideA = path.join(ws.rootA, 'link-to-b.jsonl');
  fs.symlinkSync(secretFile, linkInsideA);

  assert.equal(isWithinAllowedRoots(secretFile, [ws.rootA]), false);
  assert.equal(isWithinAllowedRoots(traversalPath, [ws.rootA]), false);
  assert.equal(isWithinAllowedRoots(linkInsideA, [ws.rootA]), false);
  const fw = filterByWhitelist([secretFile, traversalPath, linkInsideA], [ws.rootA]);
  assert.equal(fw.allowed.length, 0);
  assert.equal(fw.rejected.length, 3);

  // 配置 sessionRoots 故意混入 rootB：daemon 与 Hook 均严格按 allowedRoots 拒读，不产快照
  const cfg = makeConfig(ws, { sessionRoots: [ws.rootB], memoryRoots: [ws.rootB] });
  const cfgPath = writeConfig(ws, cfg);
  const hookRes = runHookCli(['PreCompact', '--config', cfgPath], { transcript_path: secretFile });
  assert.equal(hookRes.status, 0);
  assert.equal(fs.readdirSync(path.join(ws.stagingDir, 'inbox')).filter((f) => f.endsWith('.part')).length, 0);

  const r = await runOnce(cfg);
  assert.equal(r.exportedItems, 0);
  assert.ok(r.rejectedOutsideWhitelist >= 1);
  assert.deepEqual(allOutboxItems(ws.stagingDir), []);

  assert.throws(() => validateConfig({ ...cfg, allowedRoots: [] }), /allowedRoots/);
  assert.throws(() => validateConfig({ ...cfg, allowedRoots: ['relative/path'] }), /绝对路径/);
  const defaultCfg = validateConfig(cfg);
  assert.deepEqual(defaultCfg.sessionRoots, cfg.sessionRoots.map((p) => path.resolve(p)));
  const emptyRootsCfg = validateConfig({ allowedRoots: [ws.rootA], stagingDir: ws.stagingDir });
  assert.deepEqual(emptyRootsCfg.sessionRoots, []);
});

test('extractSessionMessages：多结构 content、tool_use/tool_result、坏行计数与 base64 剔除', () => {
  const bigB64 = 'QUJDRA=='.repeat(80);
  const input = [
    line('user', '第一条用户消息'),
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '块文本' }, { type: 'image', source: { type: 'base64', data: bigB64 } }] } }),
    JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: '调工具' }, { type: 'tool_use', id: 't1', name: 'ReadFile', input: { path: 'a.txt', blob: bigB64 } }] }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '工具输出文本' }] } }),
    '{bad json line 1',
    '{"incomplete": ',
    '',
    '   ',
  ].join('\n');
  const { messages, badLines } = extractSessionMessages(input);
  assert.equal(badLines, 2);
  assert.ok(messages.length >= 5);
  for (let i = 0; i < messages.length; i++) assert.equal(messages[i].seq, i + 1);
  assert.ok(messages.some((m) => m.kind === 'message' && m.text.includes('第一条用户消息')));
  const tu = messages.find((m) => m.kind === 'tool_use');
  assert.ok(tu && tu.toolName === 'ReadFile' && tu.text.includes('a.txt'));
  assert.ok(messages.some((m) => m.kind === 'tool_result' && m.text.includes('工具输出文本')));
  assert.ok(messages.some((m) => m.text.includes('[attachment omitted]')));
  const allText = JSON.stringify(messages);
  assert.ok(!allText.includes(bigB64.slice(0, 80)));
  assert.ok(messages.every((m) => typeof m.rawBytes === 'number' && m.rawBytes > 0));
});

test('redactSecrets：私钥块、令牌、KEY=VALUE 与内网绝对路径全部抹除', () => {
  const pem = ['-----BEGIN ' + 'PRIVATE KEY-----', 'FAKEKEYMATERIAL1234567890ABCDEF', '-----END ' + 'PRIVATE KEY-----'].join('\n');
  const pgp = ['-----BEGIN PGP ' + 'PRIVATE KEY BLOCK-----', 'PGPFAKEMATERIAL987654', '-----END PGP ' + 'PRIVATE KEY BLOCK-----'].join('\n');
  const ghp = 'ghp_' + 'a1b2c3d4e5f6g7h8i9j0';
  const pat = 'github_pat_' + '11aa22bb33cc44dd55ee';
  const sk = 'sk-' + 'live9876543210abcdefXYZ';
  const internalMac = '/' + 'Users' + '/someone/work/private/repo-file.mjs';
  const internalRoot = '/' + 'root' + '/svc/env.conf';
  const text = [
    pem, pgp, `token=${ghp} github=${pat} api=${sk}`,
    `API_KEY=${ghp.slice(0, 12)}ab SECRET=mySecretVal123 PASSWORD="p@ssw0rd!"`,
    internalMac, internalRoot, '/etc/nginx/nginx.conf',
  ].join('\n');
  const out = redactSecrets(text);
  for (const forbidden of ['FAKEKEYMATERIAL1234567890ABCDEF', 'PGPFAKEMATERIAL987654', ghp, pat, sk, 'mySecretVal123', 'p@ssw0rd!', 'PRIVATE KEY-----', internalMac, internalRoot]) {
    assert.ok(!out.includes(forbidden), `脱敏结果不得包含: ${forbidden.slice(0, 30)}`);
  }
  assert.ok(!new RegExp('/' + 'Users' + '/').test(out));
  assert.ok(out.includes('API_KEY='));
  assert.ok(out.includes('private/repo-file.mjs'));
  assert.ok(out.includes('repo-file.mjs') || out.includes('<path>'));
  assert.ok(redactSecrets('普通文本不变') === '普通文本不变');
});

test('Hook → daemon 端到端：本地通知、增量游标推进与 CLI 离线运行', (t) => {
  const ws = makeWorkspace(t);
  const s1 = path.join(ws.rootA, 's1.jsonl');
  fs.writeFileSync(s1, line('user', '消息一号') + line('assistant', '回复二号'));
  const cfgPath = writeConfig(ws, makeConfig(ws));

  const h = runHookCli(['PostToolUse', '--config', cfgPath], { session_id: 's1', transcript_path: s1 });
  assert.equal(h.status, 0);
  assert.equal(h.stdout, '');
  const inboxFiles = fs.readdirSync(path.join(ws.stagingDir, 'inbox'));
  const evFile = inboxFiles.find((f) => /^events-\d{8}\.jsonl$/.test(f));
  assert.ok(evFile, '应生成本地 events-YYYYMMDD.jsonl 通知队列');
  const evLines = fs.readFileSync(path.join(ws.stagingDir, 'inbox', evFile), 'utf8').trim().split('\n');
  assert.equal(evLines.length, 1);
  assert.equal(JSON.parse(evLines[0]).eventKind, 'PostToolUse');

  // 无网环境（指向不存在代理端口亦不影响本地模式）直接跑 CLI
  const d1 = runDaemonCli(['--once', '--config', cfgPath], { HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1' });
  assert.equal(d1.status, 0, d1.stderr);
  assert.equal(JSON.parse(d1.stdout).exportedItems, 2);
  const batches1 = readJsonFiles(path.join(ws.stagingDir, 'outbox'));
  assert.equal(batches1.length, 1);
  assert.equal(batches1[0].data.privacy_scope, 'project');
  assert.match(batches1[0].data.originPathHash, /^[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(batches1[0].data).includes(s1), '批次 envelope 不含会话绝对路径明文');
  assert.equal(batches1[0].data.items.length, 2);

  fs.appendFileSync(s1, line('user', '追加第三号消息'));
  const d2 = runDaemonCli(['--once', '--config', cfgPath]);
  assert.equal(d2.status, 0, d2.stderr);
  assert.equal(JSON.parse(d2.stdout).exportedItems, 1);
  const allItems = allOutboxItems(ws.stagingDir);
  assert.equal(allItems.length, 3);
  assert.equal(allItems.filter((it) => it.text === '追加第三号消息').length, 1);
  const st = JSON.parse(fs.readFileSync(ws.cursorPath, 'utf8'));
  assert.equal(st.cursors[fs.realpathSync(s1)].offset, fs.statSync(s1).size);

  // Hook 异常输入永不非零退出
  const bad = spawnSync(process.execPath, [HOOK_PATH, 'PostToolUse', '--config', cfgPath], { input: 'not-json', encoding: 'utf8', timeout: 5000 });
  assert.equal(bad.status, 0);
  const noCfg = spawnSync(process.execPath, [HOOK_PATH, 'SessionEnd'], { input: '{}', encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH } });
  assert.equal(noCfg.status, 0);
});

test('PreCompact 原地重写竞态（头号验收）：快照保住未读尾部且与摘要合并去重', (t) => {
  const ws = makeWorkspace(t);
  const s1 = path.join(ws.rootA, 'race.jsonl');
  const originals = ['PRE_COMPACT_ORIGINAL_ALPHA_1', 'PRE_COMPACT_ORIGINAL_BETA_2', 'PRE_COMPACT_ORIGINAL_GAMMA_3'];
  fs.writeFileSync(s1, originals.map((txt, i) => line('user', txt, { session_id: 'race-s', seqHint: i })).join(''));
  const cfg = makeConfig(ws);
  const cfgPath = writeConfig(ws, cfg);

  // 未先跑 daemon：主游标 offset 仍为 0
  const h = runHookCli(['PreCompact', '--config', cfgPath], { session_id: 'race-s', transcript_path: s1 });
  assert.equal(h.status, 0, h.stderr);
  const inboxDir = path.join(ws.stagingDir, 'inbox');
  const parts = fs.readdirSync(inboxDir).filter((f) => f.endsWith('.jsonl.part'));
  assert.equal(parts.length, 1);
  const metaName = parts[0].replace(/\.part$/, '.meta.json');
  assert.ok(fs.existsSync(path.join(inboxDir, metaName)));
  const meta = JSON.parse(fs.readFileSync(path.join(inboxDir, metaName), 'utf8'));
  assert.equal(meta.offsetStart, 0);
  assert.equal(meta.offsetEnd, fs.statSync(s1).size);
  assert.equal(meta.cursorOffsetPreserved, 0, 'PreCompact 不得推进已读主游标');

  // 模拟宿主原地截断重写为只剩 1 行摘要
  fs.writeFileSync(s1, JSON.stringify({ type: 'summary', summary: 'COMPACTED_SUMMARY_LINE_ONLY', session_id: 'race-s' }) + '\n');
  assert.ok(fs.statSync(s1).size !== meta.offsetEnd);

  const d = runDaemonCli(['--once', '--config', cfgPath]);
  assert.equal(d.status, 0, d.stderr);
  const texts = allOutboxItems(ws.stagingDir).map((it) => it.text);
  for (const orig of originals) {
    assert.equal(texts.filter((t) => t.includes(orig)).length, 1, `压缩前消息须恰好保留一次: ${orig}`);
  }
  assert.equal(texts.filter((t) => t.includes('COMPACTED_SUMMARY_LINE_ONLY')).length, 1, '摘要合并入池且不重复');
  assert.equal(fs.readdirSync(inboxDir).filter((f) => f.endsWith('.part')).length, 0);
  const doneFiles = fs.readdirSync(path.join(ws.stagingDir, 'done'));
  assert.ok(!doneFiles.some((f) => f.endsWith('.part')), 'done/ 下不得保留原始 .part 分片');
  assert.ok(!doneFiles.includes(metaName));
  const receipts = doneFiles.filter((f) => f.endsWith('.receipt.json'));
  assert.equal(receipts.length, 1);
  const receipt = JSON.parse(fs.readFileSync(path.join(ws.stagingDir, 'done', receipts[0]), 'utf8'));
  assert.deepEqual(Object.keys(receipt).sort(), ['consumedAt', 'count', 'sha256']);
  assert.equal(receipt.count, originals.length);
  // 原始 .part 专属字段 seqHint 不得残留在 stagingDir 任何落盘文件中（证明原字节未留在磁盘）
  const residual = walkAllFiles(ws.stagingDir).filter((f) => fs.readFileSync(f).includes(Buffer.from('seqHint')));
  assert.deepEqual(residual, [], '原始快照字节不得残留在 inbox/done/outbox 任何位置');

  // 再跑一轮确认幂等不重复入库
  const dAgain = runDaemonCli(['--once', '--config', cfgPath]);
  assert.equal(JSON.parse(dAgain.stdout).exportedItems, 0);
  assert.equal(allOutboxItems(ws.stagingDir).length, originals.length + 1);
});

test('PreCompact 部分已读后重写：只补未读尾部且历史消息不重复', async (t) => {
  const ws = makeWorkspace(t);
  const s1 = path.join(ws.rootA, 'partial.jsonl');
  fs.writeFileSync(s1, line('user', 'HEAD_MSG_1') + line('user', 'HEAD_MSG_2'));
  const cfg = makeConfig(ws);
  await runOnce(cfg);

  fs.appendFileSync(s1, line('assistant', 'UNREAD_TAIL_MSG_3'));
  runHookCli(['PreCompact', '--config', writeConfig(ws, cfg)], { transcript_path: s1 });
  fs.writeFileSync(s1, line('assistant', 'SUMMARY_AFTER_PARTIAL'));

  await runOnce(cfg);
  const texts = allOutboxItems(ws.stagingDir).map((it) => it.text);
  for (const expected of ['HEAD_MSG_1', 'HEAD_MSG_2', 'UNREAD_TAIL_MSG_3', 'SUMMARY_AFTER_PARTIAL']) {
    assert.equal(texts.filter((t) => t === expected).length, 1, `去重后各出现一次: ${expected}`);
  }
});

test('原地重写标记 rewritten_or_rotated 与 memoryRoots 同步', async (t) => {
  const ws = makeWorkspace(t);
  const s1 = path.join(ws.rootA, 'rot.jsonl');
  fs.writeFileSync(s1, line('user', 'OLD_VERSION_LONG_MESSAGE_PADDING_A') + line('user', 'OLD_VERSION_LONG_MESSAGE_PADDING_B'));
  const memDir = path.join(ws.rootA, 'mem');
  fs.mkdirSync(memDir, { recursive: true });
  const memFile = path.join(memDir, 'notes.md');
  fs.writeFileSync(memFile, '# 项目记忆\n第一版经验记录。\n');
  const cfg = makeConfig(ws, { memoryRoots: [memDir] });

  await runOnce(cfg);
  fs.writeFileSync(s1, line('user', 'SHORT_REWRITE'));
  await runOnce(cfg);
  const batches = readJsonFiles(path.join(ws.stagingDir, 'outbox')).map((b) => b.data);
  assert.ok(batches.some((b) => b.reason === 'rewritten_or_rotated'));
  assert.ok(allOutboxItems(ws.stagingDir).some((it) => it.text.includes('SHORT_REWRITE')));
  assert.ok(allOutboxItems(ws.stagingDir).some((it) => it.kind === 'memory' && it.text.includes('第一版经验记录')));
});

test('push.url 非回环拒绝；500/非 ok:true 不归档，下轮 200 ok:true 才移入 outbox-sent', async (t) => {
  const ws = makeWorkspace(t);
  for (const badUrl of ['http://203.0.113.10:9999/push', 'http://192.168.1.50/push', 'https://127.0.0.1/push']) {
    assert.throws(() => validateConfig(makeConfig(ws, { push: { url: badUrl } })), /push\.url|hostname/);
    await assert.rejects(runOnce(makeConfig(ws, { push: { url: badUrl } })));
  }
  assert.ok(validateConfig(makeConfig(ws, { push: { url: 'http://10.1.2.3/push', allowHosts: ['10.1.2.3'] } })));

  let mode = '500';
  let authSeen = '';
  const hits = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      hits.push(body);
      authSeen = req.headers.authorization || '';
      if (mode === '302') {
        res.writeHead(302, { location: '/elsewhere' });
        res.end();
      } else if (mode === '500') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
      } else if (mode === '200-not-ok') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const port = server.address().port;
  const tokenEnvName = 'PUSH_TOKEN_ENV';
  process.env[tokenEnvName] = 'test-bearer-token-123';
  t.after(() => { delete process.env[tokenEnvName]; });

  fs.writeFileSync(path.join(ws.rootA, 'push.jsonl'), line('user', 'PUSH_ME_CONTENT_ONE'));
  const cfg = makeConfig(ws, {
    push: { url: `http://127.0.0.1:${port}/push`, tokenEnv: tokenEnvName, timeoutMs: 3000 },
  });

  const r1 = await runOnce(cfg);
  assert.equal(r1.pushed, 0);
  assert.equal(r1.pushFailed, 1);
  assert.equal(authSeen, `Bearer ${process.env[tokenEnvName]}`);
  assert.equal(readJsonFiles(path.join(ws.stagingDir, 'outbox')).length, 1);
  assert.equal(readJsonFiles(path.join(ws.stagingDir, 'outbox-sent')).length, 0);

  mode = '200-not-ok';
  const r2 = await runOnce(cfg);
  assert.equal(r2.pushed, 0);
  assert.equal(readJsonFiles(path.join(ws.stagingDir, 'outbox')).length, 1);

  mode = '302';
  const rRedirect = await runOnce(cfg);
  assert.equal(rRedirect.pushed, 0);
  assert.equal(readJsonFiles(path.join(ws.stagingDir, 'outbox')).length, 1);

  mode = 'ok';
  const r3 = await runOnce(cfg);
  assert.equal(r3.pushed, 1);
  assert.equal(r3.remaining, 0);
  assert.equal(readJsonFiles(path.join(ws.stagingDir, 'outbox')).length, 0);
  assert.equal(readJsonFiles(path.join(ws.stagingDir, 'outbox-sent')).length, 1);
  assert.ok(hits.length >= 4, '失败批次被保留并在后续轮次重试');
});

test('install-helper：默认 dry-run 零写入；--apply 只写 --out，PreCompact 无 matcher，不碰 HOME', (t) => {
  const ws = makeWorkspace(t);
  const fakeHome = path.join(ws.base, 'fake-home');
  fs.mkdirSync(fakeHome, { recursive: true });
  const outDir = path.join(ws.base, 'rendered-plugin');

  const dry = spawnSync(process.execPath, [INSTALL_PATH, '--out', outDir, '--collector-dir', COLLECTOR_DIR], {
    encoding: 'utf8', timeout: 5000, env: { ...process.env, HOME: fakeHome },
  });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).dryRun, true);
  assert.equal(fs.existsSync(outDir), false, 'dry-run 不得创建输出目录');
  assert.deepEqual(fs.readdirSync(fakeHome), [], 'dry-run 不得触碰 HOME');

  const apply = spawnSync(process.execPath, [
    INSTALL_PATH, '--apply', '--out', outDir, '--collector-dir', COLLECTOR_DIR,
  ], {
    encoding: 'utf8', timeout: 5000, env: { ...process.env, HOME: fakeHome },
  });
  assert.equal(apply.status, 0, apply.stderr);
  const hooks = JSON.parse(fs.readFileSync(path.join(outDir, 'hooks.json'), 'utf8'));
  const events = Object.keys(hooks.hooks);
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PreCompact', 'SessionEnd']) {
    assert.ok(events.includes(ev), `hooks.json 包含 ${ev}`);
  }
  assert.equal('matcher' in hooks.hooks.PreCompact[0], false, 'PreCompact 不带 matcher 字段');
  assert.ok('matcher' in hooks.hooks.PostToolUse[0]);
  const cmd = hooks.hooks.PreCompact[0].hooks[0].command;
  assert.ok(cmd.includes(COLLECTOR_DIR) && cmd.includes('hook.mjs') && cmd.includes('PreCompact') && cmd.includes('--config'));
  assert.ok(!cmd.includes('{{'));

  const mcp = JSON.parse(fs.readFileSync(path.join(outDir, 'mcp.json'), 'utf8'));
  assert.equal(mcp.mcpServers.sofagent.command, 'node');
  assert.ok(mcp.mcpServers.sofagent.args[0].endsWith('/apps/mcp/server.mjs'));
  assert.ok(!JSON.stringify(mcp).includes('{{'));

  const skill = fs.readFileSync(path.join(outDir, 'skills', 'context-guide', 'SKILL.md'), 'utf8');
  assert.ok(skill.startsWith('---\nname: context-guide\n'));
  for (const kw of ['description:', 'get_object', 'precheck', 'todo', '背景', '判断', '依据', '结果']) {
    assert.ok(skill.includes(kw), `SKILL.md 包含 ${kw}`);
  }
  assert.deepEqual(fs.readdirSync(fakeHome), [], '--apply 未授权写 HOME 时 fakeHome 保持空');

  const refuse = spawnSync(process.execPath, [
    INSTALL_PATH, '--apply', '--out', fakeHome, '--collector-dir', COLLECTOR_DIR,
  ], {
    encoding: 'utf8', timeout: 5000, env: { ...process.env, HOME: fakeHome },
  });
  assert.notEqual(refuse.status, 0, '拒绝把用户家目录作为 --out');
});

test('daemon 参数解析：once 模式与 push 子命令参数', () => {
  const a = parseDaemonArgs(['--once', '--config', '/tmp/c.json']);
  assert.equal(a.mode, 'once');
  assert.equal(a.configPath, '/tmp/c.json');
  const p = parsePushArgs(['--session', 'sess-1', '--consent', 'tok-123', '--config', '/tmp/c.json', '--dry-run']);
  assert.equal(p.sessionId, 'sess-1');
  assert.equal(p.consent, 'tok-123');
  assert.equal(p.configPath, '/tmp/c.json');
  assert.equal(p.dryRun, true);
});

test('push --dry-run：DRY_RUN_DIGEST 与 previewDryRunDigest(items) 同式，零网络', () => {
  const base = tmpDir();
  const sessionsDir = path.join(base, 'sessions');
  const stagingDir = path.join(base, 'staging');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(stagingDir, { recursive: true });
  const sessionFile = path.join(sessionsDir, 'sess-dry.jsonl');
  fs.writeFileSync(sessionFile, JSON.stringify({ role: 'user', content: '第一条待推条目' }) + '\n');

  const config = {
    allowedRoots: [sessionsDir],
    sessionRoots: [sessionsDir],
    memoryRoots: [],
    stagingDir,
    push: { url: 'http://127.0.0.1:1/v1/context/ingest', tokenEnv: 'PUSH_TOKEN_ENV', timeoutMs: 2000 },
  };
  const configPath = path.join(base, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config));

  const run = spawnSync(process.execPath, [DAEMON_PATH, 'push', '--session', 'sess-dry', '--config', configPath, '--dry-run'], {
    encoding: 'utf8', timeout: 5000, env: process.env,
  });
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.trim().split('\n');
  const digestLine = lines[lines.length - 1];
  assert.ok(digestLine.startsWith('DRY_RUN_DIGEST='));

  const rawText = fs.readFileSync(sessionFile, 'utf8');
  const items = extractSessionMessages(rawText).messages
    .map((m) => ({ text: redactSecrets(m.text) }))
    .filter((it) => it.text.trim().length > 0);
  // ③ runPush dry-run 末行 digest 须与 previewDryRunDigest(items) 相等
  assert.equal(digestLine.slice('DRY_RUN_DIGEST='.length), previewDryRunDigest(items));
});

test('官方 gate-v2 与 releaseComplianceScan 合规自扫：9 文件 0 命中', () => {
  const rels = [
    'apps/channel-dsh/station/context-collector/lib.mjs',
    'apps/channel-dsh/station/context-collector/hook.mjs',
    'apps/channel-dsh/station/context-collector/daemon.mjs',
    'apps/channel-dsh/station/context-collector/install-helper.mjs',
    'apps/channel-dsh/station/context-collector/README.md',
    'apps/channel-dsh/station/context-collector/plugin/manifest.json',
    'apps/channel-dsh/station/context-collector/plugin/hooks.json',
    'apps/channel-dsh/station/context-collector/plugin/mcp.json',
    'apps/channel-dsh/test/context-collector.test.mjs',
  ];
  const repoRoot = path.resolve(TEST_DIR, '..', '..', '..');
  const items = rels.map((rel) => ({ path: rel, content: fs.readFileSync(path.join(repoRoot, rel), 'utf8') }));
  const officialRe = buildSelfContainmentRegex();
  for (const it of items) {
    assert.equal(officialRe.test(it.content), false, `buildSelfContainmentRegex 不得命中 ${it.path}`);
    assert.equal(scanSelfContainment(it.path, it.content).ok, true, `scanSelfContainment 不得命中 ${it.path}`);
    assert.deepEqual(scanSecrets(it.content), { ok: true, findings: [] }, `scanSecrets 不得命中 ${it.path}`);
  }
  const relScan = releaseComplianceScan(items);
  assert.deepEqual(relScan.findings, []);
  assert.equal(relScan.ok, true);
  assert.ok(crypto.randomBytes(4).toString('hex').length === 8);
});

test('P2-4 redactSecrets 冒号式、转义 JSON 与 Cookie：runOnce 后 outbox 零泄漏', async (t) => {
  const ws = makeWorkspace(t);
  const nestedDoc = JSON.stringify({ text: JSON.stringify({ api_key: 'escapedsecret12345678' }) });
  const escapedRaw = String.raw`{\"api_key\":\"escapedsecret12345678\"}`;
  const plainSamples = [
    'api_key: plainsecretvalue999999',
    nestedDoc,
    escapedRaw,
    'password: abcdef12345',
    'Cookie: a=1; csrftoken=zzzz9999',
  ];
  for (const sample of plainSamples) {
    const redacted = redactSecrets(sample);
    for (const needle of ['plainsecretvalue999999', 'escapedsecret12345678', 'abcdef12345', 'zzzz9999']) {
      assert.ok(!redacted.includes(needle), `脱敏结果泄漏 ${needle}: ${redacted}`);
    }
    assert.ok(redacted.includes('[REDACTED]'));
  }

  const sessionFile = path.join(ws.rootA, 'leaks.jsonl');
  fs.writeFileSync(sessionFile, plainSamples.map((s) => line('user', s)).join(''));
  const r = await runOnce(makeConfig(ws));
  assert.equal(r.exportedItems, plainSamples.length);
  const outboxFiles = readJsonFiles(path.join(ws.stagingDir, 'outbox')).map((b) => b.path);
  assert.ok(outboxFiles.length > 0);
  for (const f of outboxFiles) {
    const raw = fs.readFileSync(f, 'utf8');
    for (const needle of ['plainsecretvalue999999', 'escapedsecret12345678', 'abcdef12345', 'zzzz9999']) {
      assert.ok(!raw.includes(needle), `outbox 文件 ${f} 不得包含 ${needle}`);
    }
  }
});

test('P2-5 PreCompact 空白名单 fail-closed 与 staging 0700/文件 0600 权限模型', async (t) => {
  const ws = makeWorkspace(t);
  const pemBody = 'PEMPRIVATEBODY_FAKE_778899';
  const victimPem = path.join(ws.rootA, 'victim-key.pem');
  fs.writeFileSync(victimPem, `-----BEGIN ${'PRIVATE KEY'}-----\n${pemBody}\n-----END ${'PRIVATE KEY'}-----\n`);

  // allowedRoots 缺失与空数组两种 fail-closed（进程内 + CLI）
  for (const badCfg of [{ stagingDir: ws.stagingDir }, { stagingDir: ws.stagingDir, allowedRoots: [] }]) {
    const res = runHook('PreCompact', { transcript_path: victimPem }, badCfg);
    assert.equal(res.snapshot.skipped, true);
    assert.equal(res.snapshot.reason, 'no_allowed_roots');
  }
  const cfgNoRootsPath = writeConfig(ws, { stagingDir: ws.stagingDir });
  const cliNoRoots = runHookCli(['PreCompact', '--config', cfgNoRootsPath], { transcript_path: victimPem });
  assert.equal(cliNoRoots.status, 0);
  assert.equal(cliNoRoots.stdout, '');
  assert.ok(!walkAllFiles(ws.stagingDir).some((f) => f.endsWith('.part')));
  for (const f of walkAllFiles(ws.stagingDir)) {
    assert.ok(!fs.readFileSync(f).includes(Buffer.from(pemBody)), '白名单外 PEM 内容不得被复制进 staging');
  }

  // 权限模型：制造宽松权限后由 daemon 每轮收紧到目录 0700、常规文件 0600
  const s1 = path.join(ws.rootA, 'perm.jsonl');
  fs.writeFileSync(s1, line('user', 'PERM_TEST_MESSAGE'));
  const cfg = makeConfig(ws);
  runHookCli(['PreCompact', '--config', writeConfig(ws, cfg)], { transcript_path: s1 });
  await runOnce(cfg);
  fs.chmodSync(ws.stagingDir, 0o755);
  fs.chmodSync(path.join(ws.stagingDir, 'inbox'), 0o755);
  const someOutbox = readJsonFiles(path.join(ws.stagingDir, 'outbox'))[0].path;
  fs.chmodSync(someOutbox, 0o644);
  await runOnce(cfg);

  for (const sub of ['', 'inbox', 'outbox', 'outbox-sent', 'done', 'cursors']) {
    const d = sub ? path.join(ws.stagingDir, sub) : ws.stagingDir;
    assert.equal(fs.statSync(d).mode & 0o777, 0o700, `目录 ${d} 须为 0700`);
  }
  const files = walkAllFiles(ws.stagingDir);
  assert.ok(files.length > 0);
  for (const f of files) {
    assert.equal(fs.statSync(f).mode & 0o777, 0o600, `文件 ${f} 须为 0600`);
    assert.equal(fs.lstatSync(f).isSymbolicLink(), false);
  }
});

test('P2-6 inbox 目录软链与事件文件软链拒写：受害者零改动且 Hook exit 0', (t) => {
  const victimDir = tmpDir('victim-dir-');
  const victimEvDir = tmpDir('victim-ev-');
  t.after(() => {
    fs.rmSync(victimDir, { recursive: true, force: true });
    fs.rmSync(victimEvDir, { recursive: true, force: true });
  });
  const victimEvents = path.join(victimEvDir, 'victim-events.txt');
  fs.writeFileSync(victimEvents, 'ORIGINAL_LINE\n');

  // 情形 A：staging/inbox 是软链指向外部 victimDir
  const wsA = makeWorkspace(t);
  const sA = path.join(wsA.rootA, 'a.jsonl');
  fs.writeFileSync(sA, line('user', 'hi-a'));
  const cfgAPath = writeConfig(wsA, makeConfig(wsA));
  fs.mkdirSync(wsA.stagingDir, { recursive: true, mode: 0o700 });
  fs.symlinkSync(victimDir, path.join(wsA.stagingDir, 'inbox'));
  const hA = runHookCli(['PostToolUse', '--config', cfgAPath], { transcript_path: sA });
  assert.equal(hA.status, 0);
  assert.equal(hA.stdout, '');
  assert.ok(hA.stderr.split('\n').filter(Boolean).length === 1, '软链拒绝只写一行 stderr');
  assert.deepEqual(fs.readdirSync(victimDir), [], 'victimDir 不得被写入任何文件');

  // 情形 B：inbox 为真目录，但 events-YYYYMMDD.jsonl 预置为指向 victimEvents 的软链
  const wsB = makeWorkspace(t);
  const sB = path.join(wsB.rootA, 'b.jsonl');
  fs.writeFileSync(sB, line('user', 'hi-b'));
  const cfgBPath = writeConfig(wsB, makeConfig(wsB));
  const first = runHookCli(['PostToolUse', '--config', cfgBPath], { transcript_path: sB });
  assert.equal(first.status, 0);
  const inboxB = path.join(wsB.stagingDir, 'inbox');
  const evName = fs.readdirSync(inboxB).find((f) => /^events-\d{8}\.jsonl$/.test(f));
  assert.ok(evName);
  fs.unlinkSync(path.join(inboxB, evName));
  fs.symlinkSync(victimEvents, path.join(inboxB, evName));
  const hB = runHookCli(['PostToolUse', '--config', cfgBPath], { transcript_path: sB });
  assert.equal(hB.status, 0);
  assert.equal(hB.stdout, '');
  assert.ok(hB.stderr.split('\n').filter(Boolean).length === 1);
  assert.equal(fs.readFileSync(victimEvents, 'utf8'), 'ORIGINAL_LINE\n', '受害者文件必须逐字节不变');
  assert.deepEqual(fs.readdirSync(victimDir), []);
});

test('P2-7 指纹按完整文本：同 200 字前缀不同尾部都导出，完全重复行只导出一次', async (t) => {
  const ws = makeWorkspace(t);
  const f1 = path.join(ws.rootA, 'long.jsonl');
  const commonPrefix = 'X'.repeat(200);
  fs.writeFileSync(f1, line('user', commonPrefix + '-FIRST-TAIL'));
  const cfg = makeConfig(ws);
  const r1 = await runOnce(cfg);
  assert.equal(r1.exportedItems, 1);

  fs.appendFileSync(f1, line('user', commonPrefix + '-SECOND-DIFFERENT-TAIL'));
  fs.appendFileSync(f1, line('user', commonPrefix + '-FIRST-TAIL')); // 完全相同的重复追加应被指纹去重
  const r2 = await runOnce(cfg);
  assert.equal(r2.exportedItems, 1, '同前缀新尾部必须导出，且旧消息不重复导出');
  const texts = allOutboxItems(ws.stagingDir).map((it) => it.text);
  assert.equal(texts.filter((t) => t.endsWith('-FIRST-TAIL')).length, 1);
  assert.equal(texts.filter((t) => t.endsWith('-SECOND-DIFFERENT-TAIL')).length, 1);

  const f2 = path.join(ws.rootA, 'dup.jsonl');
  fs.writeFileSync(f2, line('user', 'IDENTICAL_DUP_LINE') + line('user', 'IDENTICAL_DUP_LINE'));
  const r3 = await runOnce(cfg);
  assert.equal(r3.exportedItems, 1, '批次内完全相同重复行只导出一次');
});

test('P2-2 isMain 经软链接入口调用：hook、daemon、install-helper 均真实执行', (t) => {
  const ws = makeWorkspace(t);
  const s1 = path.join(ws.rootA, 'sym.jsonl');
  fs.writeFileSync(s1, line('user', 'VIA_SYMLINK_ENTRY'));
  const cfgPath = writeConfig(ws, makeConfig(ws));
  const linkDir = path.join(ws.base, 'links');
  fs.mkdirSync(linkDir, { recursive: true });
  const hookLink = path.join(linkDir, 'hook-link.mjs');
  const daemonLink = path.join(linkDir, 'daemon-link.mjs');
  const installLink = path.join(linkDir, 'install-link.mjs');
  fs.symlinkSync(HOOK_PATH, hookLink);
  fs.symlinkSync(DAEMON_PATH, daemonLink);
  fs.symlinkSync(INSTALL_PATH, installLink);

  const h = spawnSync(process.execPath, [hookLink, 'PostToolUse', '--config', cfgPath], {
    input: JSON.stringify({ transcript_path: s1 }), encoding: 'utf8', timeout: 5000,
  });
  assert.equal(h.status, 0, h.stderr);
  assert.ok(fs.readdirSync(path.join(ws.stagingDir, 'inbox')).some((f) => f.startsWith('events-')), '软链入口 hook 真写入事件');

  const d = spawnSync(process.execPath, [daemonLink, '--once', '--config', cfgPath], { encoding: 'utf8', timeout: 10000 });
  assert.equal(d.status, 0, d.stderr);
  assert.equal(JSON.parse(d.stdout).exportedItems, 1, '软链入口 daemon 真消费导出');

  const outDir = path.join(ws.base, 'dry-out');
  const i = spawnSync(process.execPath, [installLink, '--out', outDir, '--collector-dir', COLLECTOR_DIR], { encoding: 'utf8', timeout: 5000 });
  assert.equal(i.status, 0, i.stderr);
  assert.ok(i.stdout.length > 0 && JSON.parse(i.stdout).dryRun === true, '软链入口 install-helper 真输出 dry-run');
  assert.equal(fs.existsSync(outDir), false);
});

function walkAllFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) out.push(...walkAllFiles(p));
    else if (st.isFile()) out.push(p);
  }
  return out;
}

test('Bearer/Basic/JWT 顺序脱敏回归：直接片段与端到端 push POST body 三 canary 零泄漏', async (t) => {
  const canaryA = 'MK_OPAQUE_TOKEN_42424242xyz';
  const canaryB = 'dXNlcjpwYXNzd29yZA==';
  const canaryC = [
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    'eyJzdWIiOiJDTkFSSVItSldULVBST0RFXzEyMzQ1NjcifQ',
    'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
  ].join('.');
  const canaries = [canaryA, canaryB, canaryC];

  // 1. 直接片段断言（含 JSON 包裹形态）
  assert.ok(!redactSecrets(`Authorization: Bearer ${canaryA}`).includes(canaryA));
  assert.ok(!redactSecrets(`Authorization: Basic ${canaryB}`).includes(canaryB));
  assert.ok(!redactSecrets(`Authorization: Bearer ${canaryA}`).includes('Bearer ' + canaryA));
  assert.ok(!redactSecrets(JSON.stringify({ Authorization: `Bearer ${canaryC}` })).includes(canaryC));

  // 2. 端到端：session 写入三种凭证行 + 普通对照正文，runOnce 经回环 push 全部 200 ok:true 归档
  const ws = makeWorkspace(t);
  const receivedBodies = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      receivedBodies.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const controlText = 'NORMAL_CONTROL_TEXT_KEEP_ME_2026';
  const sessionFile = path.join(ws.rootA, 'auth-cases.jsonl');
  const lines = [
    `Authorization: Bearer ${canaryA}`,
    `Authorization: Basic ${canaryB}`,
    `Authorization: Bearer ${canaryC}`,
    `token-field check: ${JSON.stringify({ authorization: `Basic ${canaryB}` })}`,
    controlText,
  ];
  fs.writeFileSync(sessionFile, lines.map((c) => line('user', c)).join(''));
  const cfg = makeConfig(ws, {
    push: { url: `http://127.0.0.1:${server.address().port}/ingest`, timeoutMs: 3000 },
  });
  const r = await runOnce(cfg);
  assert.equal(r.pushed, 1, 'mock 回执 ok:true 批次应全部归档到 outbox-sent');
  assert.equal(r.pushFailed, 0);
  assert.ok(receivedBodies.length >= 1);

  // 检索 staging 全部落盘文件（inbox/done/outbox/outbox-sent/cursors）与 mock server 收到的完整 POST body
  const stagingTexts = walkAllFiles(ws.stagingDir).map((f) => fs.readFileSync(f, 'utf8')).join('\n---\n');
  for (const canary of canaries) {
    assert.ok(!stagingTexts.includes(canary), `staging 落盘文件不得包含 canary 子串 ${canary.slice(0, 16)}`);
    for (const body of receivedBodies) {
      assert.ok(!body.includes(canary), `push POST body 不得包含 canary 子串 ${canary.slice(0, 16)}`);
    }
  }
  assert.ok(receivedBodies.join('\n').includes(controlText), '普通对照正文应原样保留并推送');
});

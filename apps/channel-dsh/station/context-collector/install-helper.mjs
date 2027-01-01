#!/usr/bin/env node
/**
 * install-helper.mjs · 本地采集器插件包渲染与安装助手
 * 默认 dry-run（零写入）；只有显式 --apply 才写 --out 目录。
 * 绝不默认写用户真实配置目录；只有显式 --write-workbuddy-config --workbuddy-config <绝对路径> --apply
 * 才会合并 mcpServers，且先备份原文件为 .bak-<ts>。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..', '..');

export const SKILL_MD_TEMPLATE = `---
name: context-guide
description: 开工查组织对象与待办、收工沉淀经验候选的上下文协作指引；会话后台采集已由 Collector 自动完成。
---

# 上下文协作指引

本页说明开工查组织对象、经验候选四段总结与后台自动采集的分工和用法边界。

## 1. 开工先查组织对象

- 开工时先通过现有 MCP 工具查组织上下文：用 get_object 查目标对象详情与 available_actions，用 precheck 查必填字段与判据要求，用 todo 查本人当前待办。
- 只读查询按需进行；涉及交接或签字等写操作时，仍按原门控与人工确认流程执行，不代签、不跳审。

## 2. 经验候选四段总结

- 当用户明确纠正了方向、口径或做法，或做出重要决策后，主动补一段结构化总结，供人审后沉淀为经验。
- 总结固定四段：背景（当时任务与约束）/ 判断（最终选了什么结论或改法）/ 依据（用户纠正点、证据或裁决来源）/ 结果（落地动作与后续注意事项）。
- 这段总结标记为「经验候选」交给人审；它不替代正式判据与本体裁决，不自动写入不可训判据。

## 3. 自动采集已在后台完成

- 会话转录与项目 memory 的上下文采集由本机 Collector（Hook + daemon）在后台持续完成，并带本地脱敏、白名单与幂等去重。
- 因此不依赖 Agent 手动把会话全文贴进消息或工具参数；Agent 只需专注当前任务与上述经验候选总结。
`;

export function parseInstallArgs(argv) {
  const out = {
    out: '',
    collectorDir: SCRIPT_DIR,
    configPath: '',
    repoRoot: DEFAULT_REPO_ROOT,
    mcpApiBase: 'http://127.0.0.1:8787',
    apply: false,
    writeWorkbuddyConfig: false,
    workbuddyConfig: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { const v = argv[i + 1] || ''; i++; return v; };
    if (a === '--apply') out.apply = true;
    else if (a === '--write-workbuddy-config') out.writeWorkbuddyConfig = true;
    else if (a === '--out') out.out = next();
    else if (a.startsWith('--out=')) out.out = a.slice(6);
    else if (a === '--collector-dir') out.collectorDir = next();
    else if (a.startsWith('--collector-dir=')) out.collectorDir = a.slice(16);
    else if (a === '--config-path') out.configPath = next();
    else if (a.startsWith('--config-path=')) out.configPath = a.slice(14);
    else if (a === '--repo-root') out.repoRoot = next();
    else if (a.startsWith('--repo-root=')) out.repoRoot = a.slice(12);
    else if (a === '--mcp-api-base') out.mcpApiBase = next();
    else if (a.startsWith('--mcp-api-base=')) out.mcpApiBase = a.slice(15);
    else if (a === '--workbuddy-config') out.workbuddyConfig = next();
    else if (a.startsWith('--workbuddy-config=')) out.workbuddyConfig = a.slice(18);
  }
  return out;
}

function replaceAll(str, token, value) {
  return str.split(token).join(value);
}

/** 渲染模板内容（纯函数，不触盘写）。 */
export function renderPluginBundle(opts) {
  const collectorDir = path.resolve(opts.collectorDir || SCRIPT_DIR);
  const repoRoot = path.resolve(opts.repoRoot || DEFAULT_REPO_ROOT);
  const configPath = path.resolve(opts.configPath || path.join(collectorDir, 'collector.config.json'));
  const apiBase = opts.mcpApiBase || 'http://127.0.0.1:8787';

  const readTpl = (name) => fs.readFileSync(path.join(SCRIPT_DIR, 'plugin', name), 'utf8');
  const renderJson = (name) => {
    let s = readTpl(name);
    s = replaceAll(s, '{{COLLECTOR_DIR}}', collectorDir);
    s = replaceAll(s, '{{CONFIG_PATH}}', configPath);
    s = replaceAll(s, '{{REPO_ROOT}}', repoRoot);
    s = replaceAll(s, '{{SOFAGENT_API_BASE}}', apiBase);
    return JSON.stringify(JSON.parse(s), null, 2) + '\n';
  };

  const manifest = renderJson('manifest.json');
  const hooks = renderJson('hooks.json');
  const mcp = renderJson('mcp.json');
  const skill = SKILL_MD_TEMPLATE;
  const files = {
    'manifest.json': manifest,
    'hooks.json': hooks,
    'mcp.json': mcp,
    'skills/context-guide/SKILL.md': skill,
  };
  const mcpMergeSnippet = {
    mcpServers: JSON.parse(mcp).mcpServers,
  };
  return { files, mcpMergeSnippet, resolved: { collectorDir, configPath, repoRoot, apiBase } };
}

function assertSafeOutDir(outAbs) {
  const home = path.resolve(os.homedir());
  const wbDir = path.join(home, '.workbuddy');
  if (outAbs === home || outAbs === wbDir || outAbs === path.parse(outAbs).root) {
    throw new Error(`拒绝把用户家目录或配置根目录作为插件输出目录: ${outAbs}`);
  }
}

export function runInstallHelper(opts) {
  const bundle = renderPluginBundle(opts);
  const outDir = path.resolve(opts.out || path.join(process.cwd(), 'context-collector-plugin-preview'));
  const outFiles = Object.keys(bundle.files).map((rel) => path.join(outDir, rel));
  const report = {
    dryRun: !opts.apply,
    outDir,
    files: outFiles,
    mcpMergeSnippet: bundle.mcpMergeSnippet,
    instructions: [
      `审阅输出后如需落盘，重跑时加 --apply --out "${outDir}"`,
      '落盘后可在 WorkBuddy 插件/连接器管理中选择该目录安装并信任 hooks 与 MCP（外部修改需在面板审核后生效）。',
      '首次使用前请先复制并编辑采集配置（allowedRoots/sessionRoots/memoryRoots/stagingDir/cursorPath 全为白名单绝对路径），启动 daemon --watch。',
      'mcpMergeSnippet 仅作手工合并建议；默认不修改用户 settings.json 或 mcp.json。',
    ],
  };

  if (!opts.apply) return report;
  assertSafeOutDir(outDir);
  const written = [];
  for (const [rel, content] of Object.entries(bundle.files)) {
    const dest = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, 'utf8');
    written.push(dest);
  }
  report.written = written;

  if (opts.writeWorkbuddyConfig) {
    const target = opts.workbuddyConfig;
    if (!target || !path.isAbsolute(target)) {
      throw new Error('--write-workbuddy-config 必须同时显式给出 --workbuddy-config <绝对路径>');
    }
    mkdirp(path.dirname(target));
    let existing = {};
    if (fs.existsSync(target)) {
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      fs.copyFileSync(target, `${target}.bak-${ts}`);
      existing = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (!existing || typeof existing !== 'object') existing = {};
    }
    const merged = {
      ...existing,
      mcpServers: {
        ...(existing.mcpServers || {}),
        ...bundle.mcpMergeSnippet.mcpServers,
      },
    };
    fs.writeFileSync(target, JSON.stringify(merged, null, 2) + '\n', 'utf8');
    report.workbuddyConfigMerged = target;
  }
  return report;
}

function mkdirp(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function mainInstall(argv = process.argv.slice(2)) {
  try {
    const opts = parseInstallArgs(argv);
    if (opts.apply && !opts.out) throw new Error('--apply 必须显式指定 --out <目录>');
    if (opts.writeWorkbuddyConfig && (!opts.apply || !opts.workbuddyConfig || !path.isAbsolute(opts.workbuddyConfig))) {
      throw new Error('--write-workbuddy-config 须与 --apply 及绝对路径 --workbuddy-config 同用');
    }
    const report = runInstallHelper(opts);
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exitCode = 0;
  } catch (err) {
    process.stderr.write(`install-helper 错误: ${String(err?.message || err)}\n`);
    process.exitCode = 2;
  }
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
  mainInstall();
}

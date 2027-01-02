/**
 * ledger-bridge.mjs · DSH Ticket → 主仓四账桥接器（Station 侧自建件，不改 DSH / 不改主仓已有文件）
 *
 * 映射口径：会话锚 worker-<ticket.id>；actor 映射 identity 未命中即拒；object_ref 取 execution.directory。
 * 写出口纪律（不裸 INSERT）：
 *   · s1a tasks 只经 s1a/src/task-writer.js（createTask / transition / setResult）——库 trigger 校验 s1a_writer_permit()。
 *   · 主仓 handoff_record / task_link / approval 只经 bridge/lib.mjs 的 createObject / handoff——
 *     handoff 内含 CAS、本体动作校验、ports.gate.check（cli 档 = s1a 门控子进程）与同事务落账。
 *   · 不代签：submit 到 org 后停 pending_sign + 未决 approval，等人经主仓 sign（卡片/口令）落 seal 链。
 *   · 人停（ticket.ended.by === 'person'）：s1a transition → cancelled（不伪造 approval.outcome；seal 无 revoke 命令）。
 *   · 身份：ticket.mandate.actor{source,id} 查 identity(im_source=source, im_userid=id, retired_at IS NULL)
 *     并联查 org_node 未退役，未命中即拒。个人微信：闭集不含 'wechat'（'wecom' 是企业微信，不混映射），
 *     未精确命中时仅查管理员预登记的 im_source='manual' 且 im_userid='wechat:'+actor.id 行；桥只读不自动登记 identity。
 *   · 租户：STATION_TENANT_MODE='org'（默认）按发起人 org_id 作 tenant_id；'fixed' 用固定租户。
 *     门控子进程 gateCli 另按 SOFAGENT_S1A_TENANT 建 owner='sofagent' 的门控 task 并以其 ULID 跑 gate run，
 *     与业务 task（owner=org_id）主键与幂等三元组均不冲突，业务 tenant_id 不影响门控装载阈值。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { createObject, getObject, handoff, openDb as openMainDb } from '../../bridge/src/lib.mjs';
import { INSTANCE_ID_RE, isValidInstanceId, ENV_BRIDGE_INSTANCE, ENV_BRIDGE_DOMAIN } from '../../bridge/src/instance-id.mjs';
import { loadOntology } from '../../bridge/src/ontology.mjs';
import { rolesOf, issueToken } from '../../bridge/src/identity.mjs';
import { createGateHold } from '../../bridge/src/gate-hold.mjs';
import { createHoldCardSender } from '../../bridge/src/gate-hold-card.mjs';
import { askHoldEnabled } from '../../bridge/src/collab-schema.mjs';
import {
  collectChangedFiles, collectCommittedChanges, checkIndexHiddenFlags,
  classifyChanges, touchesExecutedTests, scanSelfContainment,
  scanSecrets, extractConflictLines, selectModuleCommands, DOC_ONLY_SAFE_EXTS,
} from '../station/gate-v2.mjs';
import {
  readRepoBindings, resolveTargetRepo, branchForName, DEFAULT_GITHUB_OWNER, GIT_SAFE_SPAWN_PREFIX,
  cleanupEndedWorktree,
} from '../station/workspace-git.mjs';
import { publishPullRequest } from '../station/pr-loop.mjs';
import {
  shouldEmitAlert, buildAlertText, sendFeishuTextAlert, sanitizeOutboundText,
} from '../station/outbound-guard.mjs';
import {
  buildBridgeSpans, sendLangfuseBatch, SENT_KEYS_LIMIT, OUTBOX_LIMIT,
} from '../station/langfuse-bridge.mjs';
import { recordSealEvent } from '../station/seal-event.mjs';
import { makeOnBlockedFromEnv } from '../station/auto-draft-client.mjs';
import { extractSplit } from './split-protocol.mjs';
import { spawnFromSplit, SPLIT_LIMITS } from '../station/subtask-spawner.mjs';
import { createConsoleHttpClient } from './console-http-client.mjs';
import { createT3TokenProvider, warmupT3Tokens, warmupSafeCode } from './t3-refresh.mjs';
import { readOntologyMeta, ontologyMetaMatches } from '../../console/src/ontology-meta.mjs';

const require = createRequire(import.meta.url);
// s1a task-writer 路径可由 env 覆盖（默认站点部署位）
const S1A_WRITER_FALLBACK = '/opt/sofagent-s1a/src/task-writer.js';
let _tw = null;
/** 懒加载 s1a task-writer（路径读 env S1A_WRITER_PATH），避免纯函数与单测依赖部署机绝对路径 */
function getTaskWriter() {
  if (!_tw) _tw = require(process.env.S1A_WRITER_PATH || S1A_WRITER_FALLBACK);
  return _tw;
}

export const DEFAULTS = {
  dshDb: process.env.DSH_DB_PATH || '/root/.dsh/state/superagent/orchestrator.sqlite',
  consoleDb: process.env.CONSOLE_DB_PATH || '/opt/sofagent/.sofagent/console.db',
  ontology: process.env.ONTOLOGY_PATH || '/opt/sofagent/ontology/export.json',
  domainId: process.env[ENV_BRIDGE_DOMAIN] || 'd1',
  mainBot: process.env.STATION_BRIDGE_BOT || 'b.triage',
  pollMs: Number(process.env.STATION_BRIDGE_POLL_MS || 10000),
  statePath: process.env.STATION_BRIDGE_STATE || '/var/lib/sofagent/station-bridge/state.json',
  // RP-30 P1 实例标识：env STATION_BRIDGE_INSTANCE，缺省 '' = 单实例遗留模式（行为逐字不变）
  instanceId: process.env[ENV_BRIDGE_INSTANCE] || '',
};

const TERMINAL_S1A = new Set(['done', 'failed', 'cancelled']);
/** RP27-P6 G-2：挂起单已知状态闭集（HTTP-on gate_held 读口用；闭集外 state 视同不可用→保持 gate_held，不落 expired 终态） */
const KNOWN_HOLD_STATES = new Set(['pending', 'approved', 'rejected', 'expired', 'consumed']);
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
// RP-30 P1：实例标识字符集闸（fail-closed：非法即抛，不拼路径）——正则单源见 ../../bridge/src/instance-id.mjs（R1-07）
const DEFAULT_STATE_DIR = '/var/lib/sofagent/station-bridge';

/** RP-30 P1 R1-05：域标记取值闸——只认非空白字符串（trim 后返回）；非字符串 / 空串 / 空白一律回落 null（调用方回落 cfg.domainId） */
function validDomainMark(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

/** RP-30 P1：工单归属域——显式域标记（ticket.domain / meta.domainId / mandate.basis.scope.domainId）最先合格者；无标记回落 null（调用方回落 cfg.domainId） */
export function ticketDomain(ticket) {
  const marks = [ticket?.domain, ticket?.meta?.domainId, ticket?.mandate?.basis?.scope?.domainId];
  for (const m of marks) {
    const v = validDomainMark(m);
    if (v) return v;
  }
  return null;
}

/** RP-30 P1：归一化桥配置。instanceId 过字符集闸（非法即抛）；statePath 按实例隔离派生（显式 env / 显式 cfg 优先）。 */
export function normalizeCfg(raw, envLike = process.env) {
  const cfg = { ...DEFAULTS, ...(raw || {}) };
  cfg.instanceId = nonEmpty(cfg.instanceId) ? String(cfg.instanceId) : String(envLike[ENV_BRIDGE_INSTANCE] || '');
  if (cfg.instanceId && !isValidInstanceId(cfg.instanceId)) {
    throw new Error(`invalid instanceId "${cfg.instanceId}": must match /${INSTANCE_ID_RE.source}/`);
  }
  const envState = nonEmpty(envLike?.STATION_BRIDGE_STATE) ? envLike.STATION_BRIDGE_STATE : null;
  // R1-02：显式 statePath 以 hasOwnProperty + 非空判定——显式传默认串也算显式给值（识别为显式，不被派生路径误覆盖）；缺省省略才派生。
  const explicitCfgState = Object.prototype.hasOwnProperty.call(raw ?? {}, 'statePath') && nonEmpty(raw.statePath) ? raw.statePath : null;
  if (envState) cfg.statePath = envState;
  else if (explicitCfgState) cfg.statePath = explicitCfgState;
  else if (cfg.instanceId) cfg.statePath = `${DEFAULT_STATE_DIR}/state.${cfg.instanceId}.json`;
  else cfg.statePath = DEFAULTS.statePath;
  // R1-03：分区实例模式下解析出的 statePath 恰为遗留共享默认游标路径 → fail-closed 抛错
  // （不拼派生路径；消息含 shared legacy state path 与实例名）。该共享路径在实例模式下不可共用。
  if (cfg.instanceId && cfg.statePath === DEFAULTS.statePath) {
    throw new Error(`instance "${cfg.instanceId}": shared legacy state path "${DEFAULTS.statePath}" 不得在分区实例模式共用（须为该实例配置独立 statePath）`);
  }
  return cfg;
}
const GATE_REASON_CODES = new Set(['TESTS_FAIL', 'REVIEW_FAIL', 'DOC_DRIFT', 'SCOPE_OUT', 'WIRING_UNREG', 'ONTO_CONFLICT', 'NEED_PROOF', 'SIGNER_REJECTED']);
const DROP_MODES = new Set(['off', 'auto', 'strict']);

// 游标损坏与未建 rec 前的身份类告警使用独立内存限频状态（不往 st.tickets 塞空 rec）；daemon 告警独立状态
const volatileAlertState = { alerts: { byKey: {}, times: [], suppressed: 0 } };
const daemonAlertState = { byKey: {}, times: [], suppressed: 0 };

/**
 * 产物指针：execution.directory 为主锚；PR 号从 follows[].thread（形如 github:<n>）解析。
 * 可送审报告判据：report.state 闭集实测为 ready（成功）/ failed / blocked；
 * 只有 ready / completed 属成功产物，failed/blocked 的错误文本不得送人去签。
 */
export function isGoodReport(report) {
  return Boolean(report) && (report.state === 'ready' || report.state === 'completed') && nonEmpty(report.summary);
}

/** 从 ticket 取飞书来源群 chat_id（oc_ 开头），取不到返回 null（发个人） */
export function feishuChatId(ticket) {
  const c = ticket?.mandate?.basis?.scope?.chatId || ticket?.meta?.chatId;
  return typeof c === 'string' && c.startsWith('oc_') ? c : null;
}

export function productInfo(ticket) {
  const dir = nonEmpty(ticket?.execution?.directory) ? ticket.execution.directory.trim() : '';
  const follow = Array.isArray(ticket?.follows) ? ticket.follows.find((f) => nonEmpty(f?.thread) && f.thread.startsWith('github:')) : null;
  const pr = follow ? follow.thread : null;
  return { dir, pr, objectRef: dir || `dsh-ticket:${ticket.id}` };
}

/** 人工登记个人微信映射的 im_userid 前缀约定：im_source='manual', im_userid='wechat:'+微信 actor.id */
export const WECHAT_MANUAL_PREFIX = 'wechat:';

/** 外部 Agent Source 人工登记映射前缀：im_source='manual', im_userid='agent-http:'+actor.id（管理员显式预登记） */
export const AGENT_HTTP_MANUAL_PREFIX = 'agent-http:';

// ── OPC 对象类型与送审前硬门禁（SOFA 六仓研发本体） ─────────────────────────
export const OPC_OBJECT_TYPES = ['tech-dev', 'dev-task', 'release-batch', 'rule-change'];

/**
 * 按标题强制前缀或受信环境变量分配 object_type（纯函数）：
 *   标题前缀 [发版]/[Release]（不分大小写）→ release-batch、[判据]/[规则] → rule-change 最优先；
 *   不采信 ticket 自带的 object_type/meta.object_type（worker/ticket 不可自降类型）；
 *   仅受信环境变量 STATION_OBJECT_TYPE（须 ∈ OPC_OBJECT_TYPES，优先取 envLike 入参）或默认 dev-task。
 */
export function resolveObjectType(ticket, envLike = process.env) {
  const title = typeof ticket?.title === 'string' ? ticket.title.trim() : '';
  if (/^\[发版\]/u.test(title) || /^\[release\]/iu.test(title)) return 'release-batch';
  if (/^\[判据\]/u.test(title) || /^\[规则\]/u.test(title)) return 'rule-change';
  const envType = envLike?.STATION_OBJECT_TYPE;
  if (OPC_OBJECT_TYPES.includes(envType)) return envType;
  return 'dev-task';
}

export const GATE_PROFILES = {
  timeoutMs: 90000,
  maxTailChars: 500,
  managedRoots: ['/root/src/work', '/root/src', '/opt/sofagent', '/opt/station-mirror'],
  // 规则形状：{ name, match: '目录子串或绝对前缀' | string[], titlePrefix?: string[], objectTypes?: string[], commands: [['node','x.mjs'], ...] }
  rules: [],
  checkOntologyBin: null,
};

const clampInt = (v, min, max, dflt) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : dflt;
};
const safeRealpath = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
function isInsideAny(childReal, roots) {
  if (!childReal) return false;
  for (const r of roots || []) {
    const rr = safeRealpath(r) || (nonEmpty(r) ? path.resolve(r) : null);
    if (rr && (childReal === rr || childReal.startsWith(rr.endsWith(path.sep) ? rr : rr + path.sep))) return true;
  }
  return false;
}

/** 读取 STATION_GATE_PROFILE_PATH JSON 覆盖（纯读文件不执行；managedRoots 不接受配置文件扩权） */
export function loadGateProfiles(envLike = process.env) {
  const base = { ...GATE_PROFILES, rules: [], managedRoots: [...GATE_PROFILES.managedRoots] };
  if (Array.isArray(envLike?.STATION_MANAGED_ROOTS) ) base.managedRoots = envLike.STATION_MANAGED_ROOTS;
  else if (nonEmpty(envLike?.STATION_MANAGED_ROOTS)) base.managedRoots = envLike.STATION_MANAGED_ROOTS.split(':').map((s) => s.trim()).filter(Boolean);
  const file = envLike?.STATION_GATE_PROFILE_PATH;
  if (!nonEmpty(file)) return base;
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('门禁 profile 根须为 JSON 对象');
  const out = { ...base };
  if (j.timeoutMs !== undefined) out.timeoutMs = clampInt(j.timeoutMs, 1000, 300000, GATE_PROFILES.timeoutMs);
  if (j.checkOntologyBin !== undefined) out.checkOntologyBin = nonEmpty(j.checkOntologyBin) ? j.checkOntologyBin : null;
  if (j.rules !== undefined) {
    if (!Array.isArray(j.rules)) throw new Error('门禁 profile.rules 须为数组');
    out.rules = j.rules.map((r, i) => {
      if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error(`profile.rules[${i}] 须为对象`);
      if (r.repo !== undefined && r.repo !== null && (typeof r.repo !== 'string' || (r.repo !== '' && !/^[a-z0-9-]+$/.test(r.repo)))) {
        throw new Error(`profile.rules[${i}].repo 非法`);
      }
      const hasRepo = nonEmpty(r.repo);
      if (!hasRepo && !nonEmpty(r.match) && !Array.isArray(r.match) && !Array.isArray(r.titlePrefix)) {
        throw new Error(`profile.rules[${i}] 缺 match/titlePrefix/repo`);
      }
      if (r.moduleTests !== undefined) {
        if (!isPlainObj(r.moduleTests) || !Object.values(r.moduleTests).every((v) => Array.isArray(v) && v.every((c) => Array.isArray(c)))) {
          throw new Error(`profile.rules[${i}].moduleTests 非法`);
        }
      }
      if (r.fullCommands !== undefined) {
        if (!Array.isArray(r.fullCommands) || !r.fullCommands.length || !r.fullCommands.every((c) => Array.isArray(c))) {
          throw new Error(`profile.rules[${i}].fullCommands 非法`);
        }
      }
      return r;
    });
  }
  return out;
}

function matchDirOrTitle(rule, realDir, ticket) {
  if (Array.isArray(rule.titlePrefix) && rule.titlePrefix.some((p) => nonEmpty(p) && String(ticket?.title || '').trim().startsWith(p))) return true;
  const ms = Array.isArray(rule.match) ? rule.match : (nonEmpty(rule.match) ? [rule.match] : []);
  return ms.some((m) => {
    if (!nonEmpty(m)) return false;
    if (m.startsWith('/')) { const rr = safeRealpath(m) || m; return realDir === rr || realDir.startsWith(rr.endsWith(path.sep) ? rr : rr + path.sep); }
    return realDir.includes(m);
  });
}

function ruleMatches(rule, realDir, objectType, ticket, detectedRepo = null) {
  if (Array.isArray(rule.objectTypes) && rule.objectTypes.length && !rule.objectTypes.includes(objectType)) return false;
  if (nonEmpty(rule.repo)) {
    if (detectedRepo !== rule.repo) return false;
    const hasMatch = Array.isArray(rule.match) ? rule.match.some((m) => nonEmpty(m)) : nonEmpty(rule.match);
    const hasTitlePrefix = Array.isArray(rule.titlePrefix) && rule.titlePrefix.some((p) => nonEmpty(p));
    if (!hasMatch && !hasTitlePrefix) return true;
    return matchDirOrTitle(rule, realDir, ticket);
  }
  return matchDirOrTitle(rule, realDir, ticket);
}

// 子进程最小环境白名单：绝不透传宿主 SECRET/TOKEN/KEY 或桥配置给测试/git 子进程（防 worker 读 SOFAGENT_TOKEN_SECRET 伪造 token）
const CHILD_ENV_BASE_KEYS = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL', 'NPM_CONFIG_CACHE', 'npm_config_cache'];

export function buildChildEnv(sourceEnv = process.env) {
  const src = sourceEnv || {};
  const env = {
    PATH: nonEmpty(src.PATH) ? src.PATH : '/usr/local/bin:/usr/bin:/bin',
    HOME: nonEmpty(src.HOME) ? src.HOME : '/root',
  };
  for (const k of CHILD_ENV_BASE_KEYS) {
    if (k !== 'PATH' && k !== 'HOME' && typeof src[k] === 'string' && src[k] !== '') env[k] = src[k];
  }
  return env;
}

function gitSafeEnv(baseEnv) {
  return { ...baseEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
}

function runGitReadOnly(args, cwd, timeoutMs = 10000) {
  const r = spawnSync('git', [...GIT_SAFE_SPAWN_PREFIX, ...args], {
    cwd, encoding: 'utf8', shell: false, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
    env: gitSafeEnv(buildChildEnv(process.env)),
  });
  return { ok: !r.error && !r.signal && r.status === 0, out: String(r.stdout || '').trim() };
}

function detectRepoName(realDir) {
  if (!realDir) return null;
  const r = runGitReadOnly(['config', '--get', 'remote.origin.url'], realDir);
  if (!r.ok || !r.out) return null;
  const tail = r.out.replace(/[\\/]+$/u, '').split(/[\\/]/).pop() || '';
  return tail.replace(/\.git$/iu, '') || null;
}

/**
 * 门禁仓名判据（PR 模式前置 / 2026-01-01 事故修复）
 * Gate repo-name resolution.
 *
 * 调用方传入的 repoName 来自票面 targetRepo（无标签票默认 sofagent），只是「意图」；
 * 工作区真实 git 探测名（remote.origin.url 尾段）才是「事实」。
 * - git 探测到仓名（含六仓之外的 DSH-SuperAgent 等 fork 仓）→ 一律以事实为准，绝不冒充票面默认的 sofagent；
 *   profile.rules[].repo 已由 loadGateProfiles 限定为小写仓名，非六仓探测名自然不命中任何 repo 规则。
 * - git 探测不到（裸镜像 worktree 无 origin）→ 回落票面 repoName（既有行为保持）。
 * The caller's repoName is only intent (untagged tickets default to sofagent); the git-detected
 * name is the fact and always wins when present (a DSH fork worktree detected as DSH-SuperAgent
 * must never be treated as sofagent). Only when nothing is detected do we fall back to repoName.
 */
function resolveDetectedRepo(optsRepoName, gitDetected) {
  const hinted = nonEmpty(optsRepoName) ? optsRepoName.trim() : null;
  const detected = nonEmpty(gitDetected) ? String(gitDetected).trim() : null;
  return detected || hinted;
}

function defaultLocalGitRunner(args, cwd, extraEnv = {}, timeoutMs = 15000, encoding) {
  const asBuffer = encoding === 'buffer';
  const r = spawnSync('git', [...GIT_SAFE_SPAWN_PREFIX, ...args], {
    cwd, encoding: asBuffer ? 'buffer' : 'utf8', shell: false,
    timeout: Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15000,
    killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024,
    env: gitSafeEnv({ ...buildChildEnv(process.env), ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}) }),
  });
  return {
    rc: typeof r.status === 'number' ? r.status : -1,
    stdout: asBuffer ? (Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(r.stdout || '')) : String(r.stdout || ''),
    stderr: Buffer.isBuffer(r.stderr) ? r.stderr.toString('utf8') : String(r.stderr || ''),
  };
}

/** 票据开始时间戳（ms）：优先 createdAt，回落 startedAt / 首个 input.at / 首个 assignment 开始时间 */
function ticketStartMs(ticket) {
  const cand = [
    ticket?.createdAt, ticket?.startedAt, ticket?.origin?.createdAt,
    (Array.isArray(ticket?.inputs) ? ticket.inputs.find((i) => i?.at)?.at : null),
    ticket?.assignments?.[0]?.startedAt || ticket?.assignments?.[0]?.createdAt,
  ].find((v) => nonEmpty(v));
  const ms = cand ? Date.parse(cand) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

/** 纯文档/媒体交付白名单后缀：只有这些后缀的改动才不算代码/配置改动；其余一切文件（Makefile/.yaml/无扩展名等）全算改动 */
const DOC_ONLY_EXTS = new Set([
  '.md', '.markdown', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.png', '.jpg', '.jpeg', '.gif', '.webp',
]);

/** 检出代码/配置改动：解析 git status --porcelain -z -uall；非纯文档后缀的 tracked 改动与 ?? 未跟踪一律算代码/配置改动 */
function detectSourceChange(realDir) {
  const r = runGitReadOnly(['status', '--porcelain', '-z', '-uall'], realDir);
  if (!r.ok) return { changed: true, detail: 'git status 读取失败，保守按源码改动处理' };
  const entries = r.out.split('\0').filter((s) => s.length > 0);
  for (let i = 0; i < entries.length; i++) {
    const s = entries[i];
    if (s.length < 4) continue;
    const xy = s.slice(0, 2);
    const p = s.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      i++; // 跳过 rename/copy 原路径 token
      return { changed: true, detail: `文件重命名/复制改动：${p}` };
    }
    const dot = p.lastIndexOf('.');
    const ext = dot >= 0 ? p.slice(dot).toLowerCase() : '';
    if (!DOC_ONLY_EXTS.has(ext)) {
      return { changed: true, detail: `${xy === '??' ? '新增未跟踪' : '已跟踪'}代码/配置文件改动：${p}` };
    }
  }
  return { changed: false, detail: '' };
}

export function decideCodeGate(objectType, ticket, dir, profiles, gateCtx = {}) {
  if (objectType === 'release-batch' || objectType === 'rule-change') {
    return { run: true, mandatory: true, reason: `${objectType} 不允许只读免检，必须执行硬门禁` };
  }
  if (!nonEmpty(dir)) return { run: false, reason: '无 execution.directory（纯问答/无目录票），免代码测试门禁' };
  const realDir = safeRealpath(dir);
  if (!realDir || !fs.statSync(realDir).isDirectory()) return { run: false, reason: 'execution.directory 不存在或不是目录，免代码测试门禁' };
  if (!isInsideAny(realDir, profiles.managedRoots)) return { run: false, reason: '目录不在受管代码仓范围内，免代码测试门禁' };
  // 仓名判据：git 探测名 ∈ SOFA_REPOS 优先，否则回落 gateCtx.repoName（见 resolveDetectedRepo）
  const detectedRepo = resolveDetectedRepo(gateCtx.repoName, detectRepoName(realDir));
  const matchedRule = (profiles.rules || []).find((r) => ruleMatches(r, realDir, objectType, ticket, detectedRepo));
  if (matchedRule) return { run: true, matchedRule, reason: `命中门禁规则 ${matchedRule.name || '(未命名规则)'}` };
  const inside = runGitReadOnly(['rev-parse', '--is-inside-work-tree'], realDir);
  if (!inside.ok || inside.out !== 'true') return { run: false, reason: '目录非 git 工作区且无匹配测试映射，按只读任务处理' };

  const head = runGitReadOnly(['rev-parse', 'HEAD'], realDir);
  const headSha = head.ok && head.out ? head.out : null;
  const baseSha = nonEmpty(gateCtx.baseHeadSha) ? gateCtx.baseHeadSha.trim() : null;
  const hasSourceChange = detectSourceChange(realDir);

  // 1) 存在可信游标基线 baseHeadSha 且当前 HEAD 可读：基线以来 HEAD 未变且无源码改动即只读（绝不查 origin/main 历史领先）
  if (baseSha && gateCtx.baseHeadTrusted !== false && headSha) {
    if (baseSha === headSha && !hasSourceChange.changed) {
      const stPorc = runGitReadOnly(['status', '--porcelain'], realDir);
      if (stPorc.ok && stPorc.out) {
        return { run: true, docOnlyHint: true, matchedRule, reason: '基线 HEAD 未变但存在纯文档/媒体改动（执行 L0 静态门禁）' };
      }
      return { run: false, reason: '基线 HEAD 未变且未检出源码文件改动' };
    }
    return {
      run: true,
      matchedRule: null,
      changedCommit: baseSha !== headSha,
      reason: baseSha !== headSha
        ? `git HEAD 相对桥基线 baseHeadSha 发生变更${hasSourceChange.changed ? '且检出源码改动' : '（存在新 commit）'}`
        : `基线 HEAD 未变但检出源码改动（${hasSourceChange.detail}）`,
    };
  }

  // 2) 无可信 baseHeadSha（游标丢失或首次同步）：先看工作区源码改动，再看 HEAD 提交时间（含 60s 安全余量）
  if (hasSourceChange.changed) {
    return { run: true, matchedRule: null, reason: `无可信基线但检出源码改动（${hasSourceChange.detail}），执行测试门禁` };
  }
  const startMs = ticketStartMs(ticket);
  const ctRes = runGitReadOnly(['log', '-1', '--format=%ct', 'HEAD'], realDir);
  const commitMs = ctRes.ok && /^\d+$/.test(ctRes.out) ? Number(ctRes.out) * 1000 : null;
  const provenOldHead = startMs !== null && commitMs !== null && commitMs < startMs - 60000;
  if (provenOldHead) {
    return { run: false, reason: 'HEAD 提交早于票时间且未检出源码改动' };
  }
  return {
    run: true,
    matchedRule: null,
    unprovenClean: true,
    reason: gateCtx.cursorLost
      ? '游标基线 baseHeadSha 缺失且 HEAD 提交未早于票时间 60 秒以上，无法证明只读（保守执行门禁）'
      : '缺可信 baseHeadSha 且 HEAD 提交未早于票时间 60 秒以上（或票时间缺失），无法证明只读（保守执行门禁）',
  };
}

/** K-14：非空交付信号保守口径——非空数组、非空普通对象、非空 Set/Map、非空白字符串均算有交付；undefined/null/false/''/[]/{} 算无 */
function hasNonEmptySignal(v) {
  if (v === undefined || v === null || v === false) return false;
  if (typeof v === 'string') return v.trim() !== '';
  if (Array.isArray(v)) return v.length > 0;
  if (v instanceof Set || v instanceof Map) return v.size > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return Boolean(v);
}

/** K-14：多层交付信号检查（ticket/lastReport/lastAssignment/report.result 四层 artifacts + ticket.delivery + product.pr + ticket.follows） */
function hasAnyDeliverySignal({ ticket, lastReport = null, lastAssignment = null, productPr = null } = {}) {
  return Boolean(
    hasNonEmptySignal(ticket?.artifacts)
    || hasNonEmptySignal(ticket?.delivery)
    || hasNonEmptySignal(lastReport?.artifacts)
    || hasNonEmptySignal(lastAssignment?.artifacts)
    || hasNonEmptySignal(lastReport?.result?.artifacts)
    || hasNonEmptySignal(productPr)
    || hasNonEmptySignal(ticket?.product?.pr)
    || hasNonEmptySignal(ticket?.follows),
  );
}

/**
 * K-14 独立保守对话票（闲聊）纯判定（同步、只读，不改全局 decideCodeGate 门禁语义）：
 * 四条必要条件同时满足才返回 { chat:true, cls:'A'|'B'|'C', reason }；任一不满足/读取失败均返回 { chat:false, reason }，
 * 调用方据此继续走原 runHardGate → submit 基线路径。
 */
const CHAT_ALLOWED_OBJECT_TYPES = ['dev-task', 'tech-dev'];

export function decideChatTicket(opts = {}) {
  const {
    ticket, envLike = {}, curObjectType = null, cfgObjectType = null, dir,
    lastReport = null, lastAssignment = null, productPr = null,
    chatBaselineHeadSha = null, baseHeadTrusted,
    managedRoots = [], gitRunner,
  } = opts || {};

  // 1) 类型白名单：意图、主仓本体类型、配置 cfg.objectType 归一后均须 ∈ {dev-task, tech-dev}（防大小写/空白变体与旧本体回落绕过）
  const intentType = String(resolveObjectType(ticket, envLike) ?? '').trim().toLowerCase();
  if (!CHAT_ALLOWED_OBJECT_TYPES.includes(intentType)) {
    return { chat: false, reason: `意图类型 ${intentType} 非 dev-task/tech-dev，不判闲聊` };
  }
  const curTypeNorm = String(curObjectType ?? '').trim().toLowerCase();
  if (!curTypeNorm || !CHAT_ALLOWED_OBJECT_TYPES.includes(curTypeNorm)) {
    return { chat: false, reason: `主仓对象类型 ${curTypeNorm || '(空)'} 不在 dev-task/tech-dev 白名单，不判闲聊` };
  }
  if (nonEmpty(cfgObjectType)) {
    const cfgTypeNorm = String(cfgObjectType).trim().toLowerCase();
    if (!CHAT_ALLOWED_OBJECT_TYPES.includes(cfgTypeNorm)) {
      return { chat: false, reason: `配置对象类型 ${cfgTypeNorm} 不在 dev-task/tech-dev 白名单，不判闲聊` };
    }
  }

  // 2) 报告状态：精确 ready
  if (!lastReport || String(lastReport.state).trim() !== 'ready') {
    return { chat: false, reason: '最新报告非 ready，不判闲聊' };
  }

  // 3) 无任何交付信号（宁多勿漏）
  if (hasAnyDeliverySignal({ ticket, lastReport, lastAssignment, productPr })) {
    return { chat: false, reason: '存在 artifacts / product.pr / follows 交付信号，不判闲聊' };
  }

  // 4) 目录白名单 A/B/C（其他一律非闲聊）
  if (!nonEmpty(dir)) return { chat: true, cls: 'A', reason: '无 execution.directory 且无交付信号（A 类）' };
  const realDir = safeRealpath(String(dir).trim());
  if (!realDir) return { chat: false, reason: '执行目录路径不存在，不判闲聊' };
  let dirOk = false;
  try { dirOk = fs.statSync(realDir).isDirectory(); } catch { dirOk = false; }
  if (!dirOk) return { chat: false, reason: '执行路径不是目录，不判闲聊' };

  const gitRun = (args) => {
    try {
      const r = typeof gitRunner === 'function' ? gitRunner(args, realDir) : runGitReadOnly(args, realDir);
      if (!r) return { ok: false, out: '' };
      const ok = typeof r.ok === 'boolean' ? r.ok : r.rc === 0;
      const out = String(r.out ?? r.stdout ?? '').trim();
      return { ok, out };
    } catch { return { ok: false, out: '' }; }
  };
  const inside = gitRun(['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.out !== 'true') {
    // B 类：非 git 且 readdirSync 完全为空
    let entries = null;
    try { entries = fs.readdirSync(realDir); } catch { entries = null; }
    if (entries && entries.length === 0) return { chat: true, cls: 'B', reason: '非 git 完全空目录（B 类）' };
    return { chat: false, reason: '非 git 目录非空（含任意文件）或不可读，不判闲聊' };
  }

  // C 类：受管根内干净 git 仓且 HEAD 严格等于首跳固化 chatBaselineHeadSha（绝不使用通用 baseHeadSha 或 provenOldHead）
  if (!isInsideAny(realDir, Array.isArray(managedRoots) ? managedRoots : [])) {
    return { chat: false, reason: 'git 目录不在受管代码仓范围内，不判闲聊' };
  }
  const base = typeof chatBaselineHeadSha === 'string' ? chatBaselineHeadSha.trim() : '';
  if (!/^[0-9a-f]{40}$/i.test(base) || baseHeadTrusted === false) {
    return { chat: false, reason: '缺有效 chatBaselineHeadSha（首跳固化基线缺失/非 40hex）或 baseHeadTrusted=false，不判闲聊' };
  }
  const head = gitRun(['rev-parse', 'HEAD']);
  if (!head.ok || !/^[0-9a-f]{40}$/i.test(head.out) || head.out !== base) {
    return { chat: false, reason: 'git rev-parse HEAD 失败或不严格等于 chatBaselineHeadSha，不判闲聊' };
  }
  // 时间锚（R4 重要 1）：chatBaselineHeadSha 对应 commit 必须严格早于票开始时间 60s 以上，
  // 防 worker 先交付 commit、桥首跳后才记录到含交付的新 HEAD 导致误判闲聊（ticketStartMs 缺失/不可读一律否决 C 类）
  const startMs = ticketStartMs(ticket);
  const ct = gitRun(['log', '-1', '--format=%ct', base]);
  const commitSec = ct.ok && /^\d+$/.test(ct.out) ? Number(ct.out) : NaN;
  const commitMs = Number.isFinite(commitSec) ? commitSec * 1000 : null;
  if (!(typeof startMs === 'number' && Number.isFinite(startMs) && commitMs !== null && Number.isFinite(commitMs) && commitMs < startMs - 60_000)) {
    return { chat: false, reason: 'chatBaselineHeadSha 提交时间未严格早于票开始时间 60s 以上（或时间不可读），不判闲聊' };
  }
  const porc = gitRun(['status', '--porcelain', '--untracked-files=all']);
  if (!porc.ok || porc.out !== '') {
    return { chat: false, reason: 'git status --porcelain --untracked-files=all 非空或读取失败，不判闲聊' };
  }
  // ignored 文件检查：仅白名单顶层 node_modules（或 node_modules/ 下文件），其余 ignored（output.pdf/dist/.env/子目录 node_modules 等）一律否决
  const ignored = gitRun(['ls-files', '--others', '--ignored', '--exclude-standard']);
  if (!ignored.ok) {
    return { chat: false, reason: 'git ls-files --others --ignored 读取失败，不判闲聊' };
  }
  const ignoredLines = ignored.out.split('\n').filter((line) => line.trim() !== '');
  const hasNodeModulesIgnored = ignoredLines.some((line) => line === 'node_modules' || line.startsWith('node_modules/'));
  // R4 建议 3：顶层 node_modules 白名单必须是真实目录且非软链（普通文件冒充或 symlink 指向外部目录均否决）
  let nodeModulesDirOk = false;
  if (hasNodeModulesIgnored) {
    try {
      const nmLst = fs.lstatSync(path.join(realDir, 'node_modules'));
      nodeModulesDirOk = nmLst.isDirectory() && !nmLst.isSymbolicLink();
    } catch { nodeModulesDirOk = false; }
  }
  const badIgnored = ignoredLines.find((line) => (line === 'node_modules' || line.startsWith('node_modules/')) ? !nodeModulesDirOk : true);
  if (badIgnored !== undefined) {
    return { chat: false, reason: `存在顶层 node_modules（非真实目录/软链）以外的 ignored 文件（${badIgnored.slice(0, 80)}），不判闲聊` };
  }
  return { chat: true, cls: 'C', reason: '受管根内干净 git 仓（无未跟踪/非白名单 ignored 文件）且 HEAD 严格等于首跳固化 chatBaselineHeadSha（C 类）' };
}

/** 纯判定是否执行代码门禁（只读 true/false；特殊对象恒 true，不返回 skipped 免检） */
export function shouldRunCodeGate(ticket, dir, profiles = GATE_PROFILES) {
  const merged = { ...GATE_PROFILES, ...profiles, managedRoots: profiles?.managedRoots || GATE_PROFILES.managedRoots, rules: profiles?.rules || [] };
  const b = nonEmpty(profiles?.baseHeadSha) ? profiles.baseHeadSha : null;
  return decideCodeGate(resolveObjectType(ticket, {}), ticket, dir, merged, { baseHeadSha: b, baseHeadTrusted: Boolean(b), cursorLost: false }).run;
}

/**
 * profile 来源命令安全策略：数组参数、禁 shell 拼接、只允许 node/npm（git 仅允许 git diff --check）、
 * 禁 -e/-c/--eval 等内联执行旗标、禁绝对参数与 .. 目录逃逸，执行 cwd 经 realpath 限定。
 */
export function validateProfileCommand(cmd) {
  if (!Array.isArray(cmd) || cmd.length < 2 || !cmd.every((x) => typeof x === 'string' && x.length > 0 && !x.includes('\0'))) {
    return 'cmd 须为非空字符串参数数组（至少含命令与一个参数）';
  }
  const [bin, ...args] = cmd;
  const nodeBins = new Set(['node', path.basename(process.execPath), process.execPath]);
  if (bin === 'git') return JSON.stringify(cmd) === JSON.stringify(['git', 'diff', '--check']) ? null : 'git 仅允许固定只读校验 [git, diff, --check]';
  if (bin === 'python3') {
    const pyFlags = new Set(['--selftest', '--check', '--dry-run']);
    let pyScripts = 0;
    for (const a of args) {
      if (a.startsWith('/') || a.startsWith('~')) return `禁止绝对参数或家目录参数：${a}`;
      if (/(^|[/\\])\.\.([/\\]|$)/.test(a)) return `禁止 .. 路径逃逸：${a}`;
      if (a.startsWith('-')) {
        if (a.includes('=') || !pyFlags.has(a)) return `python3 门禁禁止旗标：${a}`;
      } else {
        if (!/\.py$/iu.test(a)) return `python3 门禁仅允许相对 .py 脚本路径：${a}`;
        pyScripts += 1;
      }
    }
    return pyScripts >= 1 ? null : 'python3 门禁须至少一个 .py 脚本路径参数';
  }
  if (!nodeBins.has(bin) && bin !== 'npm') return `解释器不在白名单：${bin}`;
  const badFlags = new Set(['-c', '--command', '-e', '--eval', '-p', '--print', '-r', '--require', '--import', '--loader', '--experimental-loader', '--prefix']);
  for (const a of args) {
    if (badFlags.has(a.split('=')[0])) return `禁止旗标：${a}`;
    if (a.startsWith('/') || a.startsWith('~')) return `禁止绝对参数或家目录参数：${a}`;
    if (/(^|[/\\])\.\.([/\\]|$)/.test(a)) return `禁止 .. 路径逃逸：${a}`;
  }
  if (nodeBins.has(bin) || bin === 'node') {
    // Node 只解析首个脚本路径之前的解释器旗标；脚本路径之后是传给脚本的 argv（如自测 --selftest）
    let seenScript = false;
    for (const a of args) {
      if (!seenScript && a === '--test') continue;
      if (!seenScript && a.startsWith('-')) return `node 门禁仅允许 --test 旗标，禁止其他解释器旗标：${a}`;
      if (!seenScript) {
        if (!/\.(mjs|js|cjs|ts)$/iu.test(a)) return `node 门禁仅允许相对 .mjs/.js/.cjs/.ts 脚本路径：${a}`;
        seenScript = true;
        continue;
      }
      if (a === '--selftest' || a === '--check' || a === '--dry-run') continue;
      return `脚本参数不在安全白名单：${a}`;
    }
    if (!seenScript) {
      return 'node 门禁须指向仓内脚本文件（或 --test 测试文件）';
    }
  } else if (bin === 'npm' && !(args.length === 1 && args[0] === 'test')) {
    return 'npm 门禁仅允许 npm test';
  }
  return null;
}

function tailOf(text, maxChars) {
  const clean = String(text || '').replace(/\x1b\[[0-9;]*m/g, '');
  return [...clean].slice(-maxChars).join('');
}

function execCheckOne(spec, cwd, timeoutMs, maxTailChars, fromProfile, dropCtx = null) {
  const cmdArr = spec.cmd;
  const label = spec.name || cmdArr[0];
  const shownCmd = cmdArr.join(' ').slice(0, 200);
  if (fromProfile) {
    const bad = validateProfileCommand(cmdArr);
    if (bad) return { name: label, cmd: shownCmd, rc: -1, ok: false, tail: `命令安全策略拒绝：${bad}` };
  }
  const spawnFn = dropCtx && typeof dropCtx.spawnImpl === 'function' ? dropCtx.spawnImpl : spawnSync;
  const activeDrop = Boolean(dropCtx && dropCtx.mode && dropCtx.mode !== 'off');
  const isGitCmd = cmdArr[0] === 'git';
  const gitArgs = isGitCmd ? [...GIT_SAFE_SPAWN_PREFIX, ...cmdArr.slice(1)] : cmdArr.slice(1);
  if (activeDrop) {
    const canDrop = Boolean(dropCtx.canDrop(cwd));
    if (canDrop) {
      const th = nonEmpty(dropCtx.tempHome) ? dropCtx.tempHome : os.tmpdir();
      const env = {
        ...buildChildEnv(process.env),
        HOME: th,
        TMPDIR: th,
        npm_config_cache: path.join(th, '.npm'),
        NPM_CONFIG_CACHE: path.join(th, '.npm'),
        PYTHONDONTWRITEBYTECODE: '1',
        USER: dropCtx.user,
        LOGNAME: dropCtx.user,
      };
      const r = spawnFn(dropCtx.runuserBin, ['-u', dropCtx.user, '--', cmdArr[0], ...(isGitCmd ? gitArgs : cmdArr.slice(1))], {
        cwd, encoding: 'utf8', shell: false, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024,
        env: isGitCmd ? gitSafeEnv(env) : env,
      });
      const combined = `${r?.stdout || ''}${r?.stderr || ''}${r?.error ? `\n[spawn-error] ${r.error.code || r.error.message}` : ''}${r?.signal ? `\n[signal] ${r.signal} (timeout or killed)` : ''}`;
      const rc = r && typeof r.status === 'number' ? r.status : -1;
      return { name: label, cmd: shownCmd, rc, ok: rc === 0 && !r?.error && !r?.signal, tail: tailOf(combined, maxTailChars), dropped: true };
    }
    if (dropCtx.mode === 'strict') {
      return {
        name: label, cmd: shownCmd, rc: -1, ok: false,
        tail: '非 root 降权环境不可用（strict 模式 fail-closed 拒绝以 root 跑测试）',
        code: 'DROP_PRIV_REQUIRED', dropped: false,
      };
    }
  }
  const r = spawnFn(cmdArr[0], gitArgs, {
    cwd, encoding: 'utf8', shell: false, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024,
    env: isGitCmd ? gitSafeEnv(buildChildEnv(process.env)) : buildChildEnv(process.env),
  });
  const combined = `${r?.stdout || ''}${r?.stderr || ''}${r?.error ? `\n[spawn-error] ${r.error.code || r.error.message}` : ''}${r?.signal ? `\n[signal] ${r.signal} (timeout or killed)` : ''}`;
  const rc = r && typeof r.status === 'number' ? r.status : -1;
  const ok = rc === 0 && !r?.error && !r?.signal;
  return { name: label, cmd: shownCmd, rc, ok, tail: tailOf(combined, maxTailChars), ...(activeDrop ? { dropped: false } : {}) };
}

function defaultCheckOntologyScript() {
  const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../sofagent-fdeing/tools/check-ontology.mjs');
  for (const p of [process.env.STATION_CHECK_ONTOLOGY_BIN, '/opt/station-mirror/sofagent-fdeing/tools/check-ontology.mjs', here]) {
    if (nonEmpty(p) && fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return null;
}

function hasNpmTest(realDir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(realDir, 'package.json'), 'utf8'));
    const s = pkg && pkg.scripts && typeof pkg.scripts.test === 'string' ? pkg.scripts.test.trim() : '';
    return s !== '' && !/no test specified/iu.test(s);
  } catch { return false; }
}

const BINARY_SKIP_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

/** 构造测试子进程降权上下文（tempHome 生命周期与 ownsTempHome 标记由 runHardGate finally 管理） */
function buildDropContext(opts, envLike) {
  const probe = isPlainObj(opts.dropProbe) ? opts.dropProbe : null;
  const envMode = String(envLike.STATION_GATE_DROP_MODE || 'off').trim();
  let mode = DROP_MODES.has(opts.dropMode) ? opts.dropMode : (DROP_MODES.has(envMode) ? envMode : 'off');
  if (probe && DROP_MODES.has(probe.mode)) mode = probe.mode;

  const userRaw = (probe && nonEmpty(probe.user)) ? probe.user : (nonEmpty(opts.runAsUser) ? opts.runAsUser : (nonEmpty(envLike.STATION_GATE_RUN_AS_USER) ? envLike.STATION_GATE_RUN_AS_USER : 'sofa-worker'));
  const userValid = /^[a-z_][a-z0-9_-]{0,31}$/.test(userRaw);
  if (!userValid && mode !== 'off') mode = 'strict'; // 非法用户名按 strict 不可用 fail-closed
  const user = userValid ? userRaw : 'sofa-worker';

  const runuserBin = nonEmpty(opts.runuserBin) ? opts.runuserBin : (nonEmpty(probe?.runuserBin) ? probe.runuserBin : (fs.existsSync('/usr/sbin/runuser') ? '/usr/sbin/runuser' : '/usr/bin/runuser'));
  const isLinuxRoot = process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0;
  const queryId = (flag) => {
    try {
      const r = spawnSync('/usr/bin/id', [flag, user], { encoding: 'utf8', shell: false, timeout: 5000, env: buildChildEnv(process.env) });
      if (r.status !== 0) return null;
      const n = Number(String(r.stdout || '').trim());
      return Number.isInteger(n) && n >= 0 ? n : null;
    } catch { return null; }
  };

  let tempHome = null;
  let ownsTempHome = false;
  let uid = null;
  let gid = null;
  if (probe && nonEmpty(probe.tempHome)) {
    tempHome = probe.tempHome; // 外部注入 tempHome 绝不 rmSync
  } else if (mode !== 'off' && (isLinuxRoot || opts.forceTempHome === true)) {
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'station-gate-home-'));
    ownsTempHome = true;
    uid = queryId('-u');
    gid = queryId('-g');
    try { fs.chmodSync(tempHome, 0o700); } catch { /* 尽力 chmod */ }
    if (uid !== null && gid !== null) {
      try { fs.chownSync(tempHome, uid, gid); } catch { /* 非 root 沙箱无 chown 权限时忽略 */ }
    }
  }

  const defaultCanDrop = (cwd) => {
    if (mode === 'off' || !userValid || !isLinuxRoot || !tempHome) return false;
    if (!fs.existsSync(runuserBin)) return false;
    if (queryId('-u') === null) return false;
    try {
      const r = spawnSync(runuserBin, ['-u', user, '--', '/usr/bin/test', '-r', cwd], {
        encoding: 'utf8', shell: false, timeout: 5000, env: buildChildEnv(process.env),
      });
      return r.status === 0;
    } catch { return false; }
  };
  const canDrop = probe && typeof probe.canDrop === 'function' ? (cwd) => Boolean(probe.canDrop(cwd)) : defaultCanDrop;
  const ctx = { mode, user, runuserBin, tempHome, canDrop, spawnImpl: typeof opts.spawnImpl === 'function' ? opts.spawnImpl : spawnSync };
  return { ctx, ownsTempHome, uid, gid };
}

/** 计算工作区状态行 + 全量字节 sha256/权限位双快照（防同大小改写预脏文件且 status 行不变） */
export function computeWorkspaceSnapshot(realDir, gitRunner) {
  const runG = typeof gitRunner === 'function' ? gitRunner : defaultLocalGitRunner;
  const st = runG(['status', '--porcelain=v1', '--untracked-files=all'], realDir);
  const statusText = st && st.rc === 0 ? String(st.stdout || '') : null;
  const cmds = [
    ['ls-files', '--others', '--exclude-standard', '-z'],
    ['diff', '--name-only', '-z'],
    ['diff', '--cached', '--name-only', '-z'],
  ];
  const pathSet = new Set();
  for (const args of cmds) {
    const r = runG(args, realDir);
    if (!r || r.rc !== 0) return { ok: false, statusText, contentHash: null };
    const rawOut = Buffer.isBuffer(r.stdout) ? r.stdout.toString('utf8') : String(r.stdout || '');
    for (const raw of rawOut.split('\0')) {
      if (!raw) continue;
      const p = raw.replace(/^(?:\.\/)+/, '');
      if (p) pathSet.add(p);
    }
  }
  const entries = [];
  for (const p of [...pathSet].sort()) {
    if (p.startsWith('/') || p.split('/').includes('..')) continue;
    const abs = path.resolve(realDir, p);
    if (!abs.startsWith(realDir + path.sep)) continue;
    try {
      const lst = fs.lstatSync(abs);
      if (lst.isSymbolicLink()) {
        entries.push({ p, kind: 'link', mode: lst.mode & 0o777, target: fs.readlinkSync(abs) });
      } else if (lst.isFile()) {
        const buf = fs.readFileSync(abs);
        entries.push({ p, kind: 'file', mode: lst.mode & 0o777, h: crypto.createHash('sha256').update(buf).digest('hex') });
      } else {
        entries.push({ p, kind: 'other', size: lst.size });
      }
    } catch (e) {
      entries.push({ p, kind: e && e.code === 'ENOENT' ? 'missing' : 'unreadable' });
    }
  }
  const contentHash = crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex');
  return { ok: statusText !== null, statusText, contentHash };
}

/**
 * 送审前硬门禁 v2：L0 静态快闸（自包含/密钥/冲突标记/根 README 状态/版本防自改/差异检查）+
 * 按改动映射模块测试（未映射回落全量）+ 测后工作区污染检查 + 可注入降权隔离 HOME。
 */
export function runHardGate(objectType, ticket, dir, opts = {}) {
  let dropBundle = null;
  try {
    const envLike = opts.envLike || process.env;
    const loaded = opts.profiles ? { rules: [], ...opts.profiles } : loadGateProfiles(envLike);
    const profiles = {
      ...loaded,
      timeoutMs: clampInt(loaded.timeoutMs, 1000, 300000, GATE_PROFILES.timeoutMs),
      maxTailChars: 500,
      managedRoots: Array.isArray(opts.managedRoots) && opts.managedRoots.length ? opts.managedRoots : loaded.managedRoots,
      rules: Array.isArray(loaded.rules) ? loaded.rules : [],
    };
    const type = OPC_OBJECT_TYPES.includes(objectType) ? objectType : resolveObjectType(ticket, envLike);
    const baseSha = nonEmpty(opts.baseHeadSha) ? opts.baseHeadSha : (nonEmpty(opts.rec?.baseHeadSha) ? opts.rec.baseHeadSha : null);
    const realDir = nonEmpty(dir) ? safeRealpath(dir) : null;
    const dirOk = Boolean(realDir && fs.existsSync(realDir) && fs.statSync(realDir).isDirectory());
    const gitRunner = typeof opts.gitRunner === 'function' ? opts.gitRunner : defaultLocalGitRunner;
    // 仓名判据：git 探测名 ∈ SOFA_REPOS 优先，否则回落 opts.repoName（见 resolveDetectedRepo）
    const detectedRepo = resolveDetectedRepo(opts.repoName, realDir ? detectRepoName(realDir) : null);
    const gateCtx = {
      baseHeadSha: baseSha,
      baseHeadTrusted: baseSha ? opts.baseHeadTrusted !== false : false,
      cursorLost: Boolean(opts.cursorLost),
      repoName: detectedRepo,
    };
    const dec = decideCodeGate(type, ticket, dir, profiles, gateCtx);

    dropBundle = buildDropContext(opts, envLike);
    const dropCtx = dropBundle.ctx;

    // L0 检查构造（仅针对收集到的改动文件，保留原有 checks 字段形状）
    const buildL0Checks = (files, extraReleaseScan = null) => {
      const l0 = [];
      const extraTokens = [];
      if (Array.isArray(opts.forbiddenTokens)) extraTokens.push(...opts.forbiddenTokens);
      if (typeof envLike.STATION_FORBIDDEN_TOKENS === 'string') extraTokens.push(...envLike.STATION_FORBIDDEN_TOKENS.split(/[:,\n]/u).map((s) => s.trim()));
      const toks = extraTokens.filter((t) => typeof t === 'string' && t.length >= 4);

      const scFails = [];
      const secFails = [];
      const cfFails = [];
      for (const f of files) {
        if (typeof f.content !== 'string') continue;
        const sc = scanSelfContainment(f.path, f.content, toks);
        for (const x of sc.findings) scFails.push(`${f.path} 命中规则#${x.rule} 行${x.line}`);
        const sec = scanSecrets(f.content);
        for (const x of sec.findings) secFails.push(`${f.path}:${x.type} 行${x.line}`);
        if (!BINARY_SKIP_EXTS.has(path.extname(f.path).toLowerCase())) {
          const cf = extractConflictLines(f.content, f.path);
          if (cf.length) cfFails.push(`${f.path} 冲突标记行 ${cf.slice(0, 5).join(',')}`);
        }
      }
      l0.push({ name: 'self-containment', cmd: 'internal:self-containment', rc: scFails.length ? 1 : 0, ok: !scFails.length, tail: scFails.slice(0, 8).join('；'), ...(scFails.length ? { reason_code: 'SCOPE_OUT' } : {}) });
      l0.push({ name: 'secret-scan', cmd: 'internal:secret-scan', rc: secFails.length ? 1 : 0, ok: !secFails.length, tail: secFails.slice(0, 8).join('；'), ...(secFails.length ? { reason_code: 'NEED_PROOF' } : {}) });
      l0.push({ name: 'conflict-marker', cmd: 'internal:conflict-marker', rc: cfFails.length ? 1 : 0, ok: !cfFails.length, tail: cfFails.slice(0, 8).join('；'), ...(cfFails.length ? { reason_code: 'TESTS_FAIL' } : {}) });

      // 根 README 新增行状态词检查（仅在 README.md/README_CN.md 改动时运行）
      for (const rel of ['README.md', 'README_CN.md']) {
        const f = files.find((x) => x.path === rel);
        if (!f || typeof f.content !== 'string') continue;
        const lsMatch = gitRunner(['ls-files', '--error-unmatch', '--', rel], realDir);
        let added = [];
        if (lsMatch && lsMatch.rc !== 0) {
          added = f.content.split('\n'); // 未跟踪新文件按全文行
        } else {
          const diffBase = baseSha && gateCtx.baseHeadTrusted ? baseSha : 'HEAD';
          const rD = gitRunner(['diff', '--unified=0', diffBase, '--', rel], realDir);
          if (rD && rD.rc === 0) {
            added = String(rD.stdout || '').split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1));
          } else added = f.content.split('\n');
        }
        const badLines = added.map((l, idx) => ({ l, idx })).filter(({ l }) => /(\bWIP\b|\bdraft\b|开发中)/iu.test(l));
        l0.push({
          name: 'root-readme-status', cmd: 'internal:root-readme-status',
          rc: badLines.length ? 1 : 0, ok: !badLines.length,
          tail: badLines.length ? `${rel} 新增行含 WIP/draft/开发中状态词` : 'README 状态词合规',
          ...(badLines.length ? { reason_code: 'DOC_DRIFT' } : {}),
        });
      }

      // package.json 版本号防自改
      const pkgFile = files.find((x) => x.path === 'package.json');
      if (pkgFile) {
        let newVer = null;
        try { const j = JSON.parse(pkgFile.content || ''); if (j && typeof j.version === 'string') newVer = j.version; } catch { newVer = null; }
        let failTail = '';
        if (!newVer) failTail = 'package.json 解析失败或缺少 version';
        else if (baseSha && gateCtx.baseHeadTrusted) {
          const rB = gitRunner(['show', `${baseSha}:package.json`], realDir);
          if (rB && rB.rc === 0) {
            let baseVer = null;
            try { const bj = JSON.parse(rB.stdout || ''); if (bj && typeof bj.version === 'string') baseVer = bj.version; } catch { baseVer = null; }
            if (baseVer !== newVer && opts.allowReleaseVersionChange !== true) failTail = 'package.json 版本号不得在普通任务中自行变更';
          } else if (newVer !== '1.0.0') failTail = '新建 package.json 首版版本号须为 1.0.0';
        } else if (!fs.existsSync(path.join(realDir, 'package.json'))) {
          // 无可信基线时不比对版本值
        }
        l0.push({ name: 'package-version-guard', cmd: 'internal:package-version-guard', rc: failTail ? 1 : 0, ok: !failTail, tail: failTail, ...(failTail ? { reason_code: 'DOC_DRIFT' } : {}) });
      }

      if (extraReleaseScan && extraReleaseScan.length) {
        l0.push({ name: 'release-self-containment', cmd: 'internal:release-self-containment', rc: 1, ok: false, tail: extraReleaseScan.slice(0, 8).join('；'), reason_code: 'SCOPE_OUT' });
      }

      // git diff --check（只读，在 git 工作区内执行一次）
      if (dirOk) {
        const inside = runGitReadOnly(['rev-parse', '--is-inside-work-tree'], realDir);
        if (inside.ok && inside.out === 'true') {
          const rDC = gitRunner(['diff', '--check'], realDir);
          const ok = Boolean(rDC && rDC.rc === 0);
          l0.push({ name: 'git-diff-check', cmd: 'git diff --check', rc: ok ? 0 : 1, ok, tail: tailOf(String(rDC?.stdout || '') + String(rDC?.stderr || ''), 500), ...(ok ? {} : { reason_code: 'TESTS_FAIL' }) });
        }
      }
      return l0;
    };

    const l0FailCode = (l0) => {
      for (const c of l0) if (!c.ok) return GATE_REASON_CODES.has(c.reason_code) ? c.reason_code : 'TESTS_FAIL';
      return null;
    };
    const l0FailReason = (l0, defMsg) => {
      const secBad = l0.some((c) => c.name === 'secret-scan' && !c.ok);
      const firstBad = l0.find((c) => !c.ok);
      if (!firstBad) return '门禁未通过（fail-closed 不送审）';
      const detail = firstBad.tail ? `（${firstBad.tail.slice(0, 160)}）` : '';
      return (secBad ? '检出疑似硬编码密钥/私钥，禁止送审；' : '') + defMsg + detail;
    };

    // L0 扫描文件集：工作区收集（含索引隐藏位/git 错误 fail-closed）与 committed 树非删除文件按 path 并集（同路径工作区优先）
    const collectL0Files = () => {
      const ci = collectChangedFiles(realDir, baseSha, gitRunner);
      if (!ci || ci.ok === false) {
        return { ok: false, checkName: 'changed-files-readable', reason: String(ci?.reason || 'collectChangedFiles 读取失败') };
      }
      const flagsR = checkIndexHiddenFlags(gitRunner, realDir);
      if (!flagsR || flagsR.ok === false) {
        return { ok: false, checkName: 'index-hidden-flags', reason: String(flagsR?.reason || '索引存在 assume-unchanged/skip-worktree 隐藏位或检查失败') };
      }
      const byPath = new Map();
      if (typeof baseSha === 'string' && /^[0-9a-f]{40}$/i.test(baseSha)) {
        const headR = gitRunner(['rev-parse', 'HEAD'], realDir);
        const headSha = headR && headR.rc === 0 ? String(headR.stdout || '').trim() : '';
        if (!/^[0-9a-f]{40}$/i.test(headSha)) {
          return { ok: false, checkName: 'committed-tree-readable', reason: '无法读取当前 HEAD sha 以执行提交树扫描' };
        }
        const cc = collectCommittedChanges(realDir, baseSha, headSha, gitRunner);
        if (!cc || cc.ok === false) {
          return { ok: false, checkName: 'committed-tree-readable', reason: String(cc?.reason || 'collectCommittedChanges 读取失败') };
        }
        for (const f of cc.files || []) {
          if (!f.deleted) byPath.set(f.path, f);
        }
      }
      for (const f of ci.files || []) {
        if (!f.deleted) byPath.set(f.path, f);
      }
      return { ok: true, files: [...byPath.values()] };
    };
    const failL0Collect = (col, scope, extraChecks = [], mappingMode = 'collect_failed') => ({
      status: 'fail', scope, mappingMode, gateTouched: false,
      checks: [...extraChecks, { name: col.checkName || 'changed-files-readable', cmd: 'internal:collect-changed', rc: 1, ok: false, tail: sanitizeOutboundText(String(col.reason || '收集失败'), { maxChars: 200 }).text, reason_code: 'NEED_PROOF' }],
      reason: '改动收集失败或索引含隐藏位/提交树或工作区含软链接/超限不可读文件（fail-closed 不送审）：' + sanitizeOutboundText(String(col.reason || ''), { maxChars: 120 }).text,
      reason_code: 'NEED_PROOF',
    });

    // rule-change：本体七门 + 若 realDir 为受管 git 目录并行 L0
    if (type === 'rule-change') {
      if (!dec.run) return { status: 'skipped_readonly', checks: [], reason: dec.reason, reason_code: null };
      const cand0 = opts.ontologyDir || (dirOk ? realDir : null);
      if (!cand0) return { status: 'fail', checks: [], reason: 'rule-change 缺少本体目标目录参数（ontologyDir / dir）', reason_code: 'NEED_PROOF' };
      let realOnto = safeRealpath(cand0);
      if (realOnto && !fs.existsSync(path.join(realOnto, 'objects.md')) && fs.existsSync(path.join(realOnto, 'ontology', 'objects.md'))) {
        realOnto = safeRealpath(path.join(realOnto, 'ontology'));
      }
      if (!realOnto || !isInsideAny(realOnto, profiles.managedRoots)
          || !fs.existsSync(path.join(realOnto, 'objects.md')) || !fs.existsSync(path.join(realOnto, 'actions.md'))) {
        return { status: 'fail', checks: [], reason: 'rule-change 本体目录不在受管范围或缺 objects.md/actions.md（fail-closed）', reason_code: 'NEED_PROOF' };
      }
      const script = opts.checkOntologyBin || profiles.checkOntologyBin || defaultCheckOntologyScript();
      if (!script || !fs.existsSync(script) || !fs.statSync(script).isFile()) {
        return { status: 'fail', checks: [], reason: '找不到 check-ontology.mjs 脚本（fail-closed）', reason_code: 'NEED_PROOF' };
      }
      const useDroppedState = dropCtx.mode !== 'off' && nonEmpty(dropCtx.tempHome) && dropCtx.canDrop(realOnto);
      const stateDir = useDroppedState
        ? fs.mkdtempSync(path.join(dropCtx.tempHome, 'onto-state-'))
        : fs.mkdtempSync(path.join(os.tmpdir(), 'opc-gate-state-'));
      if (useDroppedState && dropBundle.uid !== null && dropBundle.gid !== null) {
        try { fs.chownSync(stateDir, dropBundle.uid, dropBundle.gid); } catch { /* 尽力 chown */ }
      }
      let ontoChecks;
      try {
        ontoChecks = [execCheckOne({ name: 'check-ontology', cmd: [process.execPath, script, '--root', realOnto, '--state-dir', stateDir] }, realOnto, profiles.timeoutMs, profiles.maxTailChars, false, dropCtx)];
      } finally {
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
      let l0 = [];
      if (dirOk && isInsideAny(realDir, profiles.managedRoots)) {
        const inside = runGitReadOnly(['rev-parse', '--is-inside-work-tree'], realDir);
        if (inside.ok && inside.out === 'true') {
          const col = collectL0Files();
          if (!col.ok) return failL0Collect(col, 'ontology', ontoChecks, 'ontology');
          l0 = buildL0Checks(col.files);
        }
      }
      const checks = [...ontoChecks, ...l0];
      const ontoOk = ontoChecks.every((c) => c.ok);
      const l0Ok = l0.every((c) => c.ok);
      const ok = ontoOk && l0Ok;
      return {
        status: ok ? 'pass' : 'fail',
        checks,
        scope: 'ontology',
        mappingMode: 'ontology',
        gateTouched: false,
        reason: ok ? '本体七门校验通过' : (ontoOk ? l0FailReason(l0, '本体任务 L0 检查未通过') : '本体七门校验未通过（fail-closed）'),
        reason_code: ok ? null : (!ontoOk ? 'ONTO_CONFLICT' : (l0FailCode(l0) || 'ONTO_CONFLICT')),
      };
    }

    // 非 rule-change：先保留旧版 dec.run===false（真只读/无目录/非 git）免检分支，再校验目录受管范围
    if (!dec.run) {
      return { status: 'skipped_readonly', scope: 'readonly', mappingMode: 'none', gateTouched: false, checks: [], reason: dec.reason, reason_code: null };
    }
    if (!dirOk || !isInsideAny(realDir, profiles.managedRoots)) {
      return { status: 'fail', checks: [], reason: '缺少检查目标目录 dir 或目录不在受管代码仓范围内（fail-closed）', reason_code: 'NEED_PROOF', scope: 'code' };
    }

    const col = collectL0Files();
    if (!col.ok) return failL0Collect(col, 'code');
    const allFiles = col.files;
    const classify = classifyChanges(allFiles, type);

    // 纯文档/媒体改动：L0 静态门禁（未执行代码测试）
    if (type !== 'release-batch' && classify.docOnly && !classify.touchesConfigOrDeps) {
      const l0 = buildL0Checks(allFiles);
      const ok = l0.every((c) => c.ok);
      return {
        status: ok ? 'pass' : 'fail',
        scope: 'docs_static_l0',
        mappingMode: 'l0_only',
        gateTouched: false,
        checks: l0,
        reason: ok ? '纯文档/媒体改动 L0 静态检查通过（未执行代码测试）' : l0FailReason(l0, '文档静态门禁未通过'),
        reason_code: ok ? null : (l0FailCode(l0) || 'TESTS_FAIL'),
      };
    }

    // 代码/配置/release-batch 路径：组装 codeCmds 与映射模式
    const matchedRule = dec.matchedRule || profiles.rules.find((r) => ruleMatches(r, realDir, type, ticket, detectedRepo));
    const coreCmds = (matchedRule?.fullCommands?.length ? matchedRule.fullCommands : (matchedRule?.commands || []));
    const npmAvailable = hasNpmTest(realDir);
    let codeCmds = [];
    let mappingMode = 'default_full';
    let usingNpmFallback = false;

    if (type === 'release-batch') {
      codeCmds = coreCmds.length ? coreCmds.map((c) => [...c]) : [];
      mappingMode = 'release_full';
      if (!codeCmds.length && npmAvailable) { codeCmds = [['npm', 'test']]; usingNpmFallback = true; }
    } else if (matchedRule && isPlainObj(matchedRule.moduleTests) && Object.keys(matchedRule.moduleTests).length > 0 && !classify.touchesConfigOrDeps) {
      const coreWithFallback = coreCmds.length ? coreCmds : (npmAvailable ? [['npm', 'test']] : []);
      const sel = selectModuleCommands(allFiles.map((f) => f.path), matchedRule.moduleTests, coreWithFallback);
      codeCmds = sel.commands;
      mappingMode = sel.mode;
    } else {
      codeCmds = coreCmds.length ? coreCmds.map((c) => [...c]) : [];
      mappingMode = matchedRule ? 'profile_full' : 'default_full';
      if (!codeCmds.length && npmAvailable) { codeCmds = [['npm', 'test']]; usingNpmFallback = true; }
    }

    // release-batch 额外全仓 tracked 文件自包含扫描（排除 node_modules/.workbuddy，≤2MB 常规文本文件）
    const releaseScFails = [];
    if (type === 'release-batch') {
      const lsR = gitRunner(['ls-files', '-z'], realDir);
      if (lsR && lsR.rc === 0) {
        for (const rel of String(lsR.stdout || '').split('\0').filter(Boolean)) {
          if (rel.includes('node_modules/') || rel.startsWith('.workbuddy/') || rel.includes('/.workbuddy/')) continue;
          const abs = path.join(realDir, rel);
          try {
            const st = fs.lstatSync(abs);
            if (!st.isFile() || st.isSymbolicLink() || st.size > 2 * 1024 * 1024) continue;
            const txt = fs.readFileSync(abs, 'utf8');
            const sc = scanSelfContainment(rel, txt, []);
            for (const f of sc.findings) releaseScFails.push(`${rel} 命中规则#${f.rule} 行${f.line}`);
          } catch { /* 不可读单文件跳过自包含（密钥未扫） */ }
        }
      }
    }

    const l0 = buildL0Checks(allFiles, releaseScFails);
    if (!codeCmds.length) {
      const l0ReasonCode = l0FailCode(l0);
      return {
        status: 'fail', checks: l0, scope: 'code', mappingMode, gateTouched: Boolean(classify.touchesGatePath),
        reason: type === 'release-batch'
          ? 'release-batch 无匹配测试命令且目标仓 package.json 无真实 test 脚本（fail-closed 不编造 pass）'
          : dec.unprovenClean
            ? '无法证明只读且 package.json 无真实 test 脚本（fail-closed 缺证据不送审）'
            : '检出代码改动但目标仓无真实 test 脚本（fail-closed 不送审）',
        reason_code: l0ReasonCode || (dec.unprovenClean ? 'NEED_PROOF' : 'TESTS_FAIL'),
      };
    }

    // git diff --check 与 L0 已有项及其他重复逻辑命令按 JSON 去重，只执行一次
    const l0HasDiffCheck = l0.some((c) => c.name === 'git-diff-check' && c.cmd === 'git diff --check');
    const seenCmdJson = new Set();
    const dedupedCodeCmds = [];
    for (const c of codeCmds) {
      const j = JSON.stringify(c);
      if (l0HasDiffCheck && j === JSON.stringify(['git', 'diff', '--check'])) continue;
      if (seenCmdJson.has(j)) continue;
      seenCmdJson.add(j);
      dedupedCodeCmds.push(c);
    }

    const specs = dedupedCodeCmds.map((c, i) => ({
      name: usingNpmFallback ? 'npm-test' : (matchedRule ? `${matchedRule.name || 'rule'}#${i + 1}` : 'npm-test'),
      cmd: c,
    }));
    // 测前快照（状态行 + 内容哈希）
    const snapBefore = computeWorkspaceSnapshot(realDir, gitRunner);
    // 外部测试命令检查项放前、L0 内部项放后：保持旧版 checks[0] 与 summaryWithGate 前缀契约
    const testChecks = specs.map((s) => execCheckOne(s, realDir, profiles.timeoutMs, profiles.maxTailChars, true, dropCtx));

    // 测后工作区污染检查：status 行与内容哈希双对比必须同时一致（测试改写已脏夹具即使 status 行不变也 fail）
    const snapAfter = computeWorkspaceSnapshot(realDir, gitRunner);
    const sameStatus = Boolean(snapBefore.ok && snapAfter.ok)
      && snapBefore.statusText === snapAfter.statusText
      && snapBefore.contentHash === snapAfter.contentHash;
    const hygieneCheck = {
      name: 'workspace-hygiene',
      cmd: 'internal:status-diff',
      rc: sameStatus ? 0 : 1,
      ok: Boolean(sameStatus),
      tail: sameStatus ? '工作区状态未因测试改变' : '测试执行改变了工作区文件状态（疑似测试改写夹具或遗留缓存）',
      ...(sameStatus ? {} : { reason_code: 'TESTS_FAIL' }),
    };

    const gateTouched = Boolean(classify.touchesGatePath || touchesExecutedTests(allFiles, specs));
    const allChecks = [...testChecks, ...l0, hygieneCheck];
    const l0Code = l0FailCode(l0);
    const ok = testChecks.every((c) => c.ok) && l0.every((c) => c.ok) && hygieneCheck.ok;
    return {
      status: ok ? 'pass' : 'fail',
      scope: 'code',
      mappingMode,
      gateTouched,
      checks: allChecks,
      reason: ok
        ? (mappingMode === 'module' ? '映射模块测试与 L0 检查全部通过' : '全部检查命令与 L0 检查 rc=0')
        : l0FailReason(l0, hygieneCheck.ok ? '存在未通过检查项（fail-closed 不送审）' : hygieneCheck.tail),
      reason_code: ok ? null : (l0Code || 'TESTS_FAIL'),
    };
  } catch (e) {
    return { status: 'fail', checks: [], reason: `门禁配置或执行异常 fail-closed：${String(e?.message || e).slice(0, 160)}`, reason_code: 'NEED_PROOF' };
  } finally {
    // 只清理本次 runHardGate 自己 mkdtemp 创建且严格匹配前缀的 tempHome
    if (dropBundle && dropBundle.ownsTempHome && nonEmpty(dropBundle.ctx.tempHome)) {
      const th = dropBundle.ctx.tempHome;
      if (path.dirname(th) === os.tmpdir() && path.basename(th).startsWith('station-gate-home-')) {
        try { fs.rmSync(th, { recursive: true, force: true }); } catch { /* 尽力清理 */ }
      }
    }
  }
}

/** 送审摘要门禁行：pass 写命令读数，文档静态门禁明示未跑代码测试，只读如实写免代码门禁，总长 ≤450 码点 */
export function summaryWithGate(gate, summary, prUrl) {
  const s = typeof summary === 'string' ? summary : '';
  const prOk = typeof prUrl === 'string' && /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+\/?$/u.test(prUrl);
  if (!gate) return prOk ? [...`${s} PR:${prUrl}`].slice(0, 450).join('') : s.slice(0, 500);
  let line;
  if (gate.status === 'skipped_readonly') line = `【只读任务免代码门禁】｜ ${s}${prOk ? ` PR:${prUrl}` : ''}`;
  else if (gate.status === 'pass' && gate.scope === 'docs_static_l0') {
    const l0okCount = (gate.checks || []).filter((c) => c && c.ok).length;
    line = `【文档静态门禁: pass·未跑代码测试】L0通过${l0okCount}项 ｜ ${s}`;
  } else if (gate.status === 'pass') {
    let cmdStr = (gate.checks || []).map((c) => `${c.name} rc=${c.rc}`).join(' · ') || 'checks ok';
    cmdStr = [...cmdStr].slice(0, 170).join('');
    const touched = gate.gateTouched === true ? ' · 触及门禁/测试文件请重点审' : '';
    line = `【门禁: pass】${cmdStr}${touched}${prOk ? ` · PR ${prUrl}` : ''} ｜ ${s}`;
  } else line = `【门禁: fail】${gate.reason || ''}`;
  return [...line].slice(0, 450).join('');
}

/**
 * DSH 官方 retryTicket 可重派判定（只读镜像上游 canRetry）：
 * 上游 stage.ts:24-26 `!ticket.ended && (waitsForPerson(ticket) || !!ticket.delivery)`；
 * model.ts:349-353 `waitsForPerson` 要求最新报告为 blocked/failed 且无更新人工输入。
 * 已 completed 结束的票 ticket.ended 非空，恒不可经官方 retry 重派。
 */
export function isOfficialRetryable(ticket) {
  if (!ticket || ticket.ended) return false;
  if (ticket.delivery) return true;
  const lastA = (Array.isArray(ticket.assignments) ? ticket.assignments : []).at(-1);
  const st = lastA?.report?.state;
  if (st !== 'blocked' && st !== 'failed') return false;
  const rAt = String(lastA.report.at || '');
  const inputs = Array.isArray(ticket.inputs) ? ticket.inputs : [];
  return !inputs.some((i) => i?.kind === 'trigger' && i?.human && !i?.context && String(i?.at || '') > rAt);
}

/** 最新报告指纹：同一失败报告 10s 轮询只判一次门禁、只重派一次 */
export function reportFingerprint(ticket) {
  const list = Array.isArray(ticket?.assignments) ? ticket.assignments : [];
  const lastA = list.at(-1);
  if (!lastA || !lastA.report) return null;
  const r = lastA.report;
  const raw = [list.length - 1, lastA.id || lastA.assignmentId || '', lastA.state || '', lastA.endedAt || '', r.at || '', r.state || '', r.summary || '', ticket?.ended?.at || ''].join('|');
  return crypto.createHash('sha256').update(raw).digest('hex');
}

/** 调 DSH 官方 POST /orchestrator/api/tickets/:id/retry（仅允许本机回环 http，同源头 x-orchestrator-request: 1，超时 ≤10s） */
export async function callDshRetry(ticketId, { baseUrl, fetchImpl, cookie, timeoutMs = 10000 } = {}) {
  const base = String(baseUrl || 'http://127.0.0.1:13082').replace(/\/+$/, '');
  let u;
  try { u = new URL(base); } catch { return { ok: false, error: 'retry base URL 非法' }; }
  if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(u.hostname)) {
    return { ok: false, skipped: true, error: 'retry base 非本机回环 http，拒绝调用' };
  }
  const f = fetchImpl || globalThis.fetch;
  try {
    const headers = { 'x-orchestrator-request': '1', ...(nonEmpty(cookie) ? { cookie } : {}) };
    const res = await f(`${base}/orchestrator/api/tickets/${encodeURIComponent(ticketId)}/retry`, {
      method: 'POST', headers, redirect: 'manual', signal: AbortSignal.timeout(Math.min(10000, Math.max(100, timeoutMs))),
    });
    if ((res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') {
      return { ok: false, status: res.status, code: 'UNEXPECTED_REDIRECT', error: '拒绝跟随 DSH retry 的 3xx 重定向' };
    }
    const j = await res.json().catch(() => ({}));
    if (res.ok && j && j.retried !== false) return { ok: true, status: res.status };
    return { ok: false, status: res.status, code: j?.code || null, error: String(j?.error || 'retry 未成功').slice(0, 200) };
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 200) };
  }
}

/** 从 s1a result 文本解析已重派计数与已判报告指纹（本地读与 HTTP-on 读共用一份解析，防重置无限 retry） */
function gateStateFromResult(resultText) {
  try {
    const j = JSON.parse(resultText || '{}') || {};
    const n = Number(j.reworkCount);
    return { reworkCount: Number.isInteger(n) && n >= 0 ? n : 0, lastCheckedReportKey: nonEmpty(j.lastCheckedReportKey) ? j.lastCheckedReportKey : null };
  } catch { return { reworkCount: 0, lastCheckedReportKey: null }; }
}
/** 游标丢失时从本地 s1a result 恢复（off 路径；HTTP-on 由 syncTicket 内经 GET /v1/task/:id 取 result 再共用 gateStateFromResult） */
function readS1aGateState(s1aHome, taskId) {
  try {
    const file = path.join(s1aHome, 's1a.db');
    if (!fs.existsSync(file)) return { reworkCount: 0, lastCheckedReportKey: null };
    const db = new DatabaseSync(file, { readOnly: true });
    try { return gateStateFromResult(db.prepare('SELECT result FROM tasks WHERE id = ?').get(taskId)?.result); } finally { db.close(); }
  } catch { return { reworkCount: 0, lastCheckedReportKey: null }; }
}

/**
 * 计算业务 task 的 tenant_id（纯函数）：
 *   - mode='org'：tenant_id = orgId（稳定、非空、同 org 恒定；orgId 异常缺失时才回落固定值）；
 *   - mode='fixed'（或未知非空 mode 的安全回落）：STATION_TENANT_ID || SOFAGENT_S1A_TENANT || 't-default'；
 *   - STATION_TENANT_MODE 未设置时取默认 'org'（门控 task 独立于业务 task，租户值不影响 gateCli）。
 */
export function resolveTenantId(orgId, envLike = process.env) {
  const env = envLike || {};
  const rawMode = String(env.STATION_TENANT_MODE ?? '').trim();
  const mode = rawMode || 'org';
  const fixedTenant = nonEmpty(env.STATION_TENANT_ID)
    ? env.STATION_TENANT_ID.trim()
    : (nonEmpty(env.SOFAGENT_S1A_TENANT) ? env.SOFAGENT_S1A_TENANT.trim() : 't-default');
  if (mode === 'org' && nonEmpty(orgId)) return orgId.trim();
  return fixedTenant;
}

/** 所属 org_node 行存在且已退役则视为不可用（无 org_node 表或无对应行时不误伤纯桩测试） */
function isOrgRetired(db, orgId) {
  try {
    const r = db.prepare('SELECT retired_at FROM org_node WHERE org_id = ?').get(orgId);
    return Boolean(r && r.retired_at);
  } catch {
    return false;
  }
}

/**
 * 身份桥：actor{source,id} → identity（且 org_node 未退役）→ org_id；未命中 / 已退役 / 跨域 → 拒办。
 * 仅当 source 为 'wechat'/'agent-http' 且精确匹配无行时，回落查 manual + 对应前缀（'wechat:'/'agent-http:'）+ actor.id（管理员显式预登记）；
 * 精确行已存在但 retired/跨域时不走回落，非 wechat 来源绝不查 wechat: 前缀回落。
 */
export function resolveIdentity(db, actor, domainId) {
  if (!actor || !nonEmpty(actor.source) || !nonEmpty(actor.id)) {
    return { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: 'actor.source / actor.id 缺失' };
  }
  const row = db
    .prepare('SELECT org_id, domain_id, retired_at FROM identity WHERE im_source = ? AND im_userid = ? AND domain_id = ?')
    .get(actor.source, actor.id, domainId);
  if (row) {
    if (row.retired_at) return { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: 'identity 已退役' };
    if (isOrgRetired(db, row.org_id)) return { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: '所属组织已退役' };
    return { ok: true, org_id: row.org_id };
  }
  // 本域无行：不分域存在即跨域存在（fail-closed，不回落 manual；同现口径拒因）
  const cross = db.prepare('SELECT 1 AS x FROM identity WHERE im_source = ? AND im_userid = ?').get(actor.source, actor.id);
  if (cross) return { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: 'identity 不在本域' };
  if (actor.source === 'wechat' || actor.source === 'agent-http') {
    const prefix = actor.source === 'wechat' ? WECHAT_MANUAL_PREFIX : AGENT_HTTP_MANUAL_PREFIX;
    const mrow = db
      .prepare("SELECT org_id, domain_id, retired_at FROM identity WHERE im_source = 'manual' AND im_userid = ? AND domain_id = ?")
      .get(`${prefix}${actor.id}`, domainId);
    if (mrow) {
      if (mrow.retired_at) return { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: 'manual identity 已退役' };
      if (isOrgRetired(db, mrow.org_id)) return { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: '所属组织已退役' };
      return { ok: true, org_id: mrow.org_id, via: actor.source === 'wechat' ? 'manual_wechat' : 'manual_agent_http' };
    }
    const mcross = db.prepare("SELECT 1 AS x FROM identity WHERE im_source = 'manual' AND im_userid = ?").get(`${prefix}${actor.id}`);
    if (mcross) return { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: 'manual identity 不在本域' };
    return { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: `${actor.source} actor 未登记 manual 映射` };
  }
  return { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: `${actor.source} actor 未映射 identity` };
}

/** 从主仓现有 task_link 反查 task_id（游标丢失时自愈，保证不重复建单） */
function recoverTaskId(db, sessionId) {
  const r = db.prepare('SELECT task_id FROM task_link WHERE dsh_session_id = ?').get(sessionId);
  return r?.task_id ?? null;
}

/** RP27-P1 开关：STATION_BRIDGE_HTTP=1 才走中心 Console HTTP 口；缺省（未设/0/其他）保持基线直连路径 */
export function bridgeHttpEnabled(envLike = process.env) {
  return String(envLike?.STATION_BRIDGE_HTTP ?? '') === '1';
}

/**
 * RP28-P4：HTTP-on 路径建 t3 票 provider（临期自动续期 + 原子写回 env + 并发单飞 + fail-closed）。
 * off 开关（非 '1'）→ 返回 null：不建 provider、不读票文件、不发任何刷新请求（off 行为逐字不变）。
 * envFile 缺省：envLike.SOFAGENT_ENV_FILE 非空取之，否则 /etc/sofagent/env；deps 可注入 provider/fetch/now/阈值等测试替身。
 */
export function makeBridgeHttpTokens(envLike, deps = {}) {
  if (!bridgeHttpEnabled(envLike)) return null;
  const envFile = typeof deps.envFile === 'string' && deps.envFile.trim() !== ''
    ? deps.envFile.trim()
    : (typeof envLike.SOFAGENT_ENV_FILE === 'string' && envLike.SOFAGENT_ENV_FILE.trim() !== '' ? envLike.SOFAGENT_ENV_FILE.trim() : '/etc/sofagent/env');
  const base = deps.tokenProvider || createT3TokenProvider({
    env: envLike,
    envFile,
    fetchImpl: deps.fetchImpl,
    now: deps.now,
    thresholdMs: deps.refreshThresholdMs,
    lockTimeoutMs: deps.refreshLockTimeoutMs,
    lockPath: deps.refreshLockPath,
    timeoutMs: deps.refreshTimeoutMs,
  });
  // N2/S2-08：降级可观测——provider 处 snapshot（envFile 缺失）或 degradedReason 非空时，经既有 console.error 约定每实例去重上报一次。
  // 只含 mode（file/snapshot/unknown）与原因码（枚举/系统码，如 ENV_FILE_MISSING/EACCES），不含票值、不含 envFile 路径；
  // off 路径已在上方返回 null，零调用零日志；deps.signalSink 仅供测试捕获注入。
  const sink = typeof deps.signalSink === 'function' ? deps.signalSink : (line) => console.error(line);
  let reported = false;
  const reportDegraded = () => {
    if (reported) return;
    if (base && (base.mode === 'snapshot' || base.degradedReason)) {
      reported = true;
      sink(`[station-bridge] t3 provider 降级观测：mode=${base.mode ?? 'unknown'} reason=${base.degradedReason ?? '-'}`);
    }
  };
  const wrappedGet = async (kind) => {
    const token = await base.get(kind);
    reportDegraded();
    return token;
  };
  const wrapped = new Proxy(base, {
    get(t, prop) {
      if (prop === 'get') return wrappedGet;
      return t[prop];
    },
  });
  return wrapped;
}

/** RP28-P6F：跨轮去重缺省状态（模块级；测试经 deps.warnState 注入自有状态，避免跨用例串扰） */
const defaultWarmupWarnState = { sig: null };

/**
 * RP28-P6：轮询预刷双票。off 首行早退——off 不构造 provider、不读票文件、不调 fetch、不打日志、不触碰 warnState
 * （与 makeBridgeHttpTokens off 同口径；早退保持为函数第一句，在一切调用之前）。
 * on：注入缝 `deps.makeProvider`（缺省走 `makeBridgeHttpTokens`，测试可注入替身观测构造层调用次数/入参）；
 * 沿用既有注入口径（deps.tokenProvider / envFile / fetchImpl / now / 阈值 / 锁），再顺序预刷 org、bot。
 * 日志只经 `deps.logSink`（缺省 console.error）：降级行 + error / missing 各至多 1 行，ok 静默；
 * 行内不含票值、不含 envFile 路径、不含 e.message；跨轮同签名去重——状态签名不变则不再重复打印。
 * 本函数不抛（provider 构造意外抛错由 pollRound 兜）。
 */
export async function warmupBridgeTokens(envLike = process.env, deps = {}) {
  if (!bridgeHttpEnabled(envLike)) return { ok: true, skipped: true, results: {}, rejectedKinds: 0 };
  const make = typeof deps.makeProvider === 'function' ? deps.makeProvider : makeBridgeHttpTokens;
  // provider 自带的每实例降级行经 signalSink 抑制；降级行统一由本函数按跨轮签名去重输出
  const provider = make(envLike, { ...deps, signalSink: () => {} });
  const res = await warmupT3Tokens(provider, { kinds: deps.kinds });
  const sig = `${provider?.mode ?? '-'}|${provider?.degradedReason ?? '-'}|${Object.entries(res.results).map(([k, r]) => `${k}:${r.state}${r.code ? `:${r.code}` : ''}`).join(',')}|rej=${res.rejectedKinds || 0}`;
  const st = deps.warnState && typeof deps.warnState === 'object' ? deps.warnState : defaultWarmupWarnState;
  if (st.sig === sig) {
    return { ok: res.ok, skipped: false, results: res.results, rejectedKinds: res.rejectedKinds || 0 };
  }
  st.sig = sig;
  const sink = typeof deps.logSink === 'function' ? deps.logSink : (line) => console.error(line);
  if (provider && (provider.mode === 'snapshot' || provider.degradedReason)) {
    sink(`[station-bridge] t3 provider 降级观测：mode=${provider.mode ?? 'unknown'} reason=${provider.degradedReason ?? '-'}`);
  }
  for (const [kind, r] of Object.entries(res.results)) {
    if (r.state === 'error') {
      sink(`[station-bridge] t3 预刷失败 kind=${kind} code=${r.code}`);
    } else if (r.state === 'missing') {
      sink(`[station-bridge] t3 预刷未就绪 kind=${kind} state=missing`);
    }
  }
  return { ok: res.ok, skipped: false, results: res.results, rejectedKinds: res.rejectedKinds || 0 };
}

/**
 * RP28-P6：单轮轮询——先预刷双票（warmupBridgeTokens），再执行 sync（默认 syncAll）。
 * warmup 异常由本函数兜（记一行脱敏日志，不中断轮询）；sync 抛错照旧上抛，由 daemon 既有 catch 处理。
 * deps 原样透传给 sync（含 `onBlocked` 钩子；预热段不消费的键忽略）。返回 `{ warm, results }`。
 */
export async function pollRound({ opt = DEFAULTS, envLike = process.env, deps = {}, sync = syncAll } = {}) {
  let warm;
  try {
    warm = await warmupBridgeTokens(envLike, deps);
  } catch (e) {
    const code = warmupSafeCode(e);
    const sink = typeof deps.logSink === 'function' ? deps.logSink : (line) => console.error(line);
    sink(`[station-bridge] t3 预刷失败 kind=* code=${code}`);
    warm = { ok: false, skipped: false, results: {}, rejectedKinds: 0, error: { code } };
  }
  const results = await sync(opt, { deps });
  return { warm, results };
}

/** HTTP 读侧身份桥：同 resolveIdentity 口径，改走 Console 只读 GET 口（identity/lookup + org-node/:id） */
export async function resolveIdentityHttp(client, actor, domainId) {
  if (!actor || !nonEmpty(actor.source) || !nonEmpty(actor.id)) {
    return { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: 'actor.source / actor.id 缺失' };
  }
  const orgRetired = async (orgId) => {
    const node = await client.readOrgNode(orgId);
    return Boolean(node && node.retired_at);
  };
  const row = await client.readIdentity({ source: actor.source, userid: actor.id, domain: domainId });
  if (row && row.external_domain) return { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: row.retired ? 'identity 已退役' : 'identity 不在本域' };
  if (row) {
    if (row.retired_at) return { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: 'identity 已退役' };
    if (row.domain_id !== domainId) return { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: 'identity 不在本域' };
    if (await orgRetired(row.org_id)) return { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: '所属组织已退役' };
    return { ok: true, org_id: row.org_id };
  }
  if (actor.source === 'wechat' || actor.source === 'agent-http') {
    const prefix = actor.source === 'wechat' ? WECHAT_MANUAL_PREFIX : AGENT_HTTP_MANUAL_PREFIX;
    const mrow = await client.readIdentity({ source: 'manual', userid: `${prefix}${actor.id}`, domain: domainId });
    // 跨域精确行（基线口径）：不回落、不换 reason 为「未登记」
    if (mrow && mrow.external_domain) return { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: mrow.retired ? 'manual identity 已退役' : 'manual identity 不在本域' };
    if (!mrow) return { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: `${actor.source} actor 未登记 manual 映射` };
    if (mrow.retired_at) return { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: 'manual identity 已退役' };
    if (mrow.domain_id !== domainId) return { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: 'manual identity 不在本域' };
    if (await orgRetired(mrow.org_id)) return { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: '所属组织已退役' };
    return { ok: true, org_id: mrow.org_id, via: actor.source === 'wechat' ? 'manual_wechat' : 'manual_agent_http' };
  }
  return { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: `${actor.source} actor 未映射 identity` };
}

/**
 * RP27-P2 任务写口幂等键生成器（桥侧）：幂等只认调用方显式 request_id（服务端不按内容派生、无 request_id 不缓存直接执行）。
 * 每次调用本生成器（即每次 syncTicket 执行）取新 runNonce + 递增 seq → 每次逻辑操作键唯一：
 * 同票重放、blocked→running、setResult A→B→A 等都不会误命中旧回执；仅同一次 HTTP 调用内的重试复用同键。
 * 形如 `t:<ticketId>:<site>:<runNonce>:<seq>`（site 为调用点标签，seq 递增）。
 */
export function makeTaskRequestIdGen(ticketId) {
  const runNonce = crypto.randomUUID().replace(/-/g, '').slice(0, 16); // 64bit（≥64bit；S3 第 3 轮建议③）
  let seq = 0;
  return (site) => `t:${ticketId}:${site}:${runNonce}:${++seq}`;
}

/** 桥侧 transition reason 规范化（去 NUL + 截断 ≤200 字符，与 console task-http 上限同值）：HTTP 发送前与本地直连同用，保证 on/off 等价（S3 第 4 轮裁定建议 2） */
export function sanitizeTaskReason(reason) {
  return typeof reason === 'string' ? reason.replace(/\u0000/g, '').slice(0, 200) : reason;
}

/**
 * RP27-P2 桥侧 s1a 任务写口适配器（HTTP on）：方法签名对齐 s1a task-writer（createTask / transition / setResult）。
 * 幂等键：createTask 用 nextRequestId('create')；transition / setResult 只取调用方显式 opts.request_id（缺则服务端前 client 拒）。
 * 不发送 actor / owner / tenant（服务端按 token claims 解析）；失败抛错（同直连 s1a 抛错语义，错误只带码不带响应体/令牌）。
 */
export function makeHttpTaskWriter(httpTask, nextRequestId) {
  const call = async (p) => {
    const r = await p;
    if (r && r.ok === true) return r;
    const e = new Error(`s1a task 写口 HTTP 失败（${r?.error?.code || 'UNKNOWN'}）`);
    e.code = r?.error?.code || 'CONSOLE_HTTP_UNAVAILABLE';
    // 内部判定标记（不外泄 message 细节）：仅 Console 业务层明确回「task 不存在」才算任务 404；写口 PERMISSION_DENIED 来自 HTTP 403
    e.taskMissing = Boolean(r?.error?.code === 'NOT_FOUND' && r?.error?.message === 'task 不存在');
    e.httpForbidden = Boolean(r?.error?.status === 403 && r?.error?.code === 'PERMISSION_DENIED');
    throw e;
  };
  return {
    async createTask(input) {
      const r = await call(httpTask.createTask({
        request_id: nextRequestId('create'),
        idempotency_key: input.idempotencyKey, domain: input.domain, trigger_id: input.triggerId,
        payload_digest: input.payloadDigest, acceptance_when: input.acceptanceWhen,
      }));
      return { id: r.id, inserted: r.inserted === true, tenant_id: r.tenant_id };
    },
    async transition(id, toStatus, opts = {}) {
      return call(httpTask.transitionTask(id, toStatus, { request_id: opts.request_id, reason: sanitizeTaskReason(opts.reason) }));
    },
    async setResult(id, result, opts = {}) {
      return call(httpTask.setResult(id, result, { request_id: opts.request_id }));
    },
  };
}

/**
 * RP27-P3 spawnFromSplit 的 HTTP 版（开关 on 且 client 带 spawnSubtask 时用；不直连中心库）：
 * 语义与 station/subtask-spawner.mjs spawnFromSplit 等价——先按 SPLIT_LIMITS.maxPerTicket 截断、budget 非法/超 maxBudget 记
 * BUDGET_EXCEEDED、其余逐条 POST /v1/subtask（服务端校验总开关/父单归属/根对象域/受托 agent 在册/硬限）；单条失败记入 results 不阻断其余。
 * I-3：子单必须挂父协同单方可验收（accept_sub/reject_sub 依赖 parent_collab_id）。优先用显式 parentCollabId；
 * 否则经 client.listCollabOrders()（GET /v1/collab/orders，scope collab:read，只列本 org 为当事方的单）找同 object_ref 且非终态的父单；
 * C-8：按 creator_org_id === creatorOrgId（当前 org；服务端 /v1/subtask 要求调用方=父单创建方）过滤，并分页取（limit 50，非默认 20），
 * 不再盲取首个候选（他 org 创建的单会 403）；creatorOrgId 未传时不按 creator 过滤（兼容旧调用）。
 * 找不到 → skipped:'no_parent_collab'（不派「死路」子单）。
 * HTTP 快照：spawned[{subtask_id,assignee,budget}] / results[{ok,subtask_id?,code,assignee}] / dropped / skipped?。
 */
export async function spawnFromSplitHttp(client, { rootObjectRef, domainId, splits, parentCollabId = null, creatorOrgId = null } = {}) {
  const list = Array.isArray(splits) ? splits : [];
  if (!rootObjectRef) return { spawned: [], dropped: list.length, skipped: 'no_root_object_ref', results: [] };
  let pid = nonEmpty(parentCollabId) ? parentCollabId : null;
  if (!pid && typeof client.listCollabOrders === 'function') {
    try {
      const orders = [];
      const seenIds = new Set();
      for (let page = 0; page < 4; page += 1) {
        const batch = await client.listCollabOrders({ limit: 50, offset: page * 50 });
        if (!Array.isArray(batch) || !batch.length) break;
        let added = 0;
        for (const o of batch) { const cid = o?.collab_id; if (cid && !seenIds.has(cid)) { seenIds.add(cid); orders.push(o); added += 1; } }
        if (batch.length < 50 || added === 0) break;
      }
      const hit = orders.find((o) => o && o.object_ref === rootObjectRef && !['closed', 'rejected_final', 'expired', 'cancelled'].includes(o.state)
        && (creatorOrgId == null || o.creator_org_id === creatorOrgId));
      pid = hit?.collab_id ?? null;
    } catch { pid = null; }
  }
  if (!pid) return { spawned: [], dropped: list.length, skipped: 'no_parent_collab', results: [] };
  const head = list.slice(0, SPLIT_LIMITS.maxPerTicket);
  const truncated = list.length - head.length;
  const spawned = []; const results = []; let budgetDropped = 0;
  for (const s of head) {
    if (!s || typeof s.budget !== 'number' || s.budget > SPLIT_LIMITS.maxBudget) {
      budgetDropped++;
      results.push({ ok: false, code: 'BUDGET_EXCEEDED', assignee: s?.assignee });
      continue;
    }
    const r = await client.spawnSubtask({
      parent_collab_id: pid,
      root_object_ref: rootObjectRef, domain_id: domainId, assignee_agent_id: s.assignee,
      spec: s.spec && typeof s.spec === 'object' && !Array.isArray(s.spec) ? s.spec : {}, budget_limit: s.budget, ttl_ms: 1800000,
    });
    if (r && r.ok === true) {
      spawned.push({ subtask_id: r.subtask_id, assignee: s.assignee, budget: s.budget });
      results.push({ ok: true, subtask_id: r.subtask_id, code: null });
    } else {
      results.push({ ok: false, code: r?.error?.code || 'CONSOLE_HTTP_UNAVAILABLE', assignee: s.assignee });
    }
  }
  return { spawned, dropped: truncated + budgetDropped, results };
}

function readState(file, hooks, opts = {}) {
  const instanceId = nonEmpty(opts.instanceId) ? String(opts.instanceId) : '';
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return { tickets: {} }; }
  let j = null;
  let bad = false;
  try { j = JSON.parse(raw); } catch { bad = true; }
  if (!bad && !(j && typeof j === 'object' && !Array.isArray(j) && j.tickets && typeof j.tickets === 'object' && !Array.isArray(j.tickets))) bad = true;
  // RP-30 P1-3：实例归属校验——游标盖了别实例 instanceId 视为外来游标，按损坏路径备份重置，不把对方工单记作本实例在办（未盖戳的遗留游标容忍）
  if (!bad && instanceId && nonEmpty(j.instanceId) && j.instanceId !== instanceId) bad = true;
  if (bad) {
    const backup = `${file}.corrupt-${Date.now()}`;
    let backedUp = false;
    try { fs.renameSync(file, backup); backedUp = true; } catch { /* 尽力备份损坏游标 */ }
    if (backedUp && hooks && typeof hooks.onCorrupt === 'function') {
      try { hooks.onCorrupt({ backupName: path.basename(backup) }); } catch { /* 告警钩子异常不影响恢复 */ }
    }
    console.error(`ledger-bridge: state 游标非法或损坏（已尽力备份 .corrupt 文件），重置空游标并禁止同报告重复 retry: ${path.basename(file)}`);
    return { tickets: {} };
  }
  return j;
}

/** 异常告警统一出口：开关/chatId 门禁 → 限频去重 → 文案脱敏 → 飞书发送（全程吞异常，绝不中断主链或代签） */
async function emitStationAlert(kind, payload, dedupKey, ctx = {}, bridgeDeps = {}) {
  try {
    const env = ctx.env || process.env;
    if (String(env.STATION_ALERT_ENABLED ?? 'on').trim().toLowerCase() === 'off') return { ok: false, skipped: true, code: 'ALERT_OFF' };
    const chatId = String(env.STATION_ALERT_CHAT_ID || '').trim();
    if (!chatId) return { ok: false, skipped: true, code: 'NO_ALERT_CHAT' };
    const holder = ctx.useVolatile ? volatileAlertState : (isPlainObj(ctx.st) ? ctx.st : volatileAlertState);
    if (!isPlainObj(holder.alerts)) holder.alerts = { byKey: {}, times: [], suppressed: 0 };
    const nowMs = Number.isFinite(ctx.nowMs) ? ctx.nowMs : Date.now();
    const d = shouldEmitAlert(holder.alerts, dedupKey, nowMs, { cooldownMs: ctx.cooldownMs });
    if (!d.send) return { ok: false, skipped: true, code: d.reason };

    const text = buildAlertText({ ...payload, kind, suppressedOverflow: d.suppressedOverflow });
    let r;
    if (typeof bridgeDeps.sendFeishuTextAlert === 'function') {
      r = await bridgeDeps.sendFeishuTextAlert(text, { chatId, envLike: env, egressFn: bridgeDeps.egressFn });
    } else {
      r = await sendFeishuTextAlert(text, {
        chatId,
        envLike: env,
        fetchImpl: typeof bridgeDeps.feishuFetch === 'function' ? bridgeDeps.feishuFetch : globalThis.fetch,
        egressFn: bridgeDeps.egressFn,
      });
    }
    if (ctx.rec && typeof ctx.rec === 'object') ctx.rec.lastAlert = { ok: Boolean(r?.ok), code: r?.code || null };
    if (r && !r.skipped) {
      const lfNow = Number.isFinite(ctx.nowMs) ? ctx.nowMs : nowMs;
      await emitBridgeSpans([{
        name: 'alert_sent',
        ticketId: payload?.ticketId || 'unknown',
        sessionId: payload?.ticketId ? `worker-${payload.ticketId}` : undefined,
        objectRef: ctx.objectRef,
        taskId: ctx.rec?.taskId,
        kind,
        alertOk: Boolean(r?.ok),
        code: r?.code || (r?.ok ? 'OK' : 'ALERT_FAILED'),
        summary: `${kind} ${payload?.reasonCode || ''}`.trim(),
        dedupeHint: r?.messageId ? String(r.messageId) : `alert-${lfNow}`,
        startTimeMs: lfNow, endTimeMs: lfNow,
      }], { env, rec: ctx.rec, st: ctx.st, objectRef: ctx.objectRef }, bridgeDeps);
    }
    return r || { ok: false, code: 'ALERT_EMPTY_RESULT' };
  } catch {
    return { ok: false, code: 'ALERT_EXCEPTION' };
  }
}

/**
 * 桥侧 Langfuse span 发送包装（幂等 + 全程吞异常，绝不改变业务 stage / 结果）：
 *   - 显式注入 deps.langfuseSend 时供测试直连（绕过开关仅绕过桥侧短路；默认发送器内部仍校验 STATION_LANGFUSE_ENABLED==='on'）。
 *   - 游标 rec.langfuseSentKeys 仅存内容指纹（≤50 个），仅把发送成功的 key 记入已发集合；失败不记 key，下轮可补发。
 */
/**
 * 桥侧 Langfuse 持久 outbox + 冲刷（幂等 + 全程吞异常，绝不改变业务 stage / 结果）：
 *   - lfActive 为 false 时完全短路：不构造事件、不写 rec 任何 langfuse 字段、0 网络。
 *   - 入队不受退避阻塞：新 span 先进 rec.langfuseOutbox（按 key 去重、FIFO ≤OUTBOX_LIMIT，存 buildBridgeSpans 完整 span 对象），随 persistRec 落盘，重启不丢。
 *   - 冲刷先看出盒是否为空（空则 0 网络早退），再查 langfuseBackoffUntil（退避期只留 outbox 不发网），发送后仅移除 res.sentKeys 真正成功的项。
 */
export async function emitBridgeSpans(events, ctx = {}, deps = {}) {
  try {
    const rec = ctx.rec;
    const env = { ...(ctx.env || process.env), ...(deps.langfuseEnv || {}) };
    const customSend = typeof deps.langfuseSend === 'function' ? deps.langfuseSend : null;
    if (!customSend && env.STATION_LANGFUSE_ENABLED !== 'on') return { ok: false, skipped: true };

    const nowMs = typeof deps.nowMs === 'function' ? deps.nowMs() : (Number.isFinite(ctx.nowMs) ? ctx.nowMs : Date.now());
    const list = Array.isArray(events) ? events : [];
    const traceContext = (typeof deps.getTraceContext === 'function' && ctx.ticketId)
      ? (deps.getTraceContext(ctx.ticketId) || null) : null;
    const spans = list.length ? buildBridgeSpans(list, {
      nowMs,
      fullSessions: env.STATION_LANGFUSE_FULL_SESSIONS || '',
      traceContext,
    }) : [];

    const saveRec = () => {
      if (rec && ctx.st && ctx.ticketId) persistRec(ctx.st, ctx.cfg || DEFAULTS, ctx.ticketId, rec, deps);
    };

    // 无持久 rec（如临时游标告警）走直接发送兜底，仍吞所有异常
    if (!rec || typeof rec !== 'object') {
      if (!spans.length) return { ok: true, deduped: true };
      try {
        const sender = customSend || sendLangfuseBatch;
        return (await sender(spans, { env })) || { ok: true };
      } catch {
        return { ok: false, code: 'LANGFUSE_SEND_THROWN' };
      }
    }

    let outbox = Array.isArray(rec.langfuseOutbox) ? rec.langfuseOutbox.filter((x) => x && typeof x.key === 'string') : [];
    const sentKeys = Array.isArray(rec.langfuseSentKeys) ? rec.langfuseSentKeys : [];
    const have = new Set([...outbox.map((s) => s.key), ...sentKeys]);
    let changed = false;
    for (const span of spans) {
      if (!have.has(span.key)) { outbox.push(span); have.add(span.key); changed = true; }
    }
    if (outbox.length > OUTBOX_LIMIT) { outbox = outbox.slice(-OUTBOX_LIMIT); changed = true; }
    if (rec.langfuseOutbox !== outbox || changed || outbox.length) rec.langfuseOutbox = outbox;

    // outbox 空立即早退（在退避判断之前）：正常已发票每轮 0 网络调用
    if (!outbox.length) {
      if (changed) { try { saveRec(); } catch {} }
      return { ok: true, deduped: true };
    }
    if (Number.isFinite(rec.langfuseBackoffUntil) && nowMs < rec.langfuseBackoffUntil) {
      if (changed) { try { saveRec(); } catch {} }
      return { ok: false, skipped: true, code: 'LANGFUSE_BACKOFF', outboxLen: outbox.length };
    }

    const sender = customSend || sendLangfuseBatch;
    let res = null;
    try {
      res = await sender(outbox.slice(), { env });
      if (res === undefined && customSend) res = { ok: true };
    } catch (e) {
      res = { ok: false, code: 'LANGFUSE_SEND_THROWN', error: String(e?.message || e).slice(0, 120) };
    }

    const outKeys = new Set(outbox.map((s) => s.key));
    const okKeys = Array.isArray(res?.sentKeys)
      ? [...new Set(res.sentKeys.filter((k) => outKeys.has(k)))]
      : (res?.ok ? [...outKeys] : []);

    if (okKeys.length) {
      const okSet = new Set(okKeys);
      rec.langfuseOutbox = outbox.filter((s) => !okSet.has(s.key));
      rec.langfuseSentKeys = [...new Set([...sentKeys, ...okKeys])].slice(-SENT_KEYS_LIMIT);
      if (!rec.langfuseOutbox.length) {
        if (rec.langfuseBackoffUntil !== undefined) delete rec.langfuseBackoffUntil;
        if (rec.langfuseLastError) delete rec.langfuseLastError;
      } else {
        // 部分成功：未发项保留在 outbox，对余量记 30s 退避避免密集重试
        rec.langfuseBackoffUntil = nowMs + 30000;
        rec.langfuseLastError = String(res?.code || 'LANGFUSE_PARTIAL').slice(0, 60);
      }
      try { saveRec(); } catch {}
      return { ok: true, sentKeys: okKeys, remaining: rec.langfuseOutbox.length };
    }

    // 失败：outbox 全部保留（不清除未发项），只推迟下次网络重试 30s
    rec.langfuseOutbox = outbox;
    if (!res?.skipped) {
      rec.langfuseBackoffUntil = nowMs + 30000;
      rec.langfuseLastError = String(res?.code || 'LANGFUSE_SEND_FAILED').slice(0, 60);
    }
    try { saveRec(); } catch {}
    return res || { ok: false };
  } catch {
    return { ok: false, code: 'LANGFUSE_BRIDGE_ERROR' };
  }
}

function writeState(file, st) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2));
  fs.renameSync(tmp, file);
}

function s1aStatus(s1aHome, taskId) {
  const db = new DatabaseSync(path.join(s1aHome, 's1a.db'), { readOnly: true });
  try { return db.prepare('SELECT status FROM tasks WHERE id = ?').get(taskId)?.status ?? null; }
  finally { db.close(); }
}

function s1aEnv(opts) {
  return { ...(opts.s1aEnv || process.env), S1A_HOME: opts.s1aHome };
}

/** 按 id 查 s1a 业务 task（库文件尚未创建时返回 null，交由 createTask 正常建库建单） */
function lookupS1aById(s1aHome, taskId) {
  const file = path.join(s1aHome, 's1a.db');
  if (!fs.existsSync(file)) return null;
  let db = null;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    return db.prepare('SELECT id, tenant_id FROM tasks WHERE id = ?').get(taskId) ?? null;
  } catch (e) {
    if (/no such table|unable to open/i.test(String(e?.message))) return null;
    throw e;
  } finally {
    if (db) { try { db.close(); } catch { /* 已关闭或打开中断时安全忽略 */ } }
  }
}

/** 跨 tenant 按 owner + idempotency_key 反查已有业务 task（防模式切换后游标丢失重复建单） */
function recoverS1aByOwner(s1aHome, owner, idemKey, preferTenant) {
  const file = path.join(s1aHome, 's1a.db');
  if (!fs.existsSync(file)) return null;
  let db = null;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare('SELECT id, tenant_id FROM tasks WHERE owner = ? AND idempotency_key = ? ORDER BY created_at ASC, rowid ASC').all(owner, idemKey);
    if (!rows.length) return null;
    return rows.find((r) => r.tenant_id === preferTenant) || rows[0];
  } catch (e) {
    if (/no such table|unable to open/i.test(String(e?.message))) return null;
    throw e;
  } finally {
    if (db) { try { db.close(); } catch { /* 已关闭或打开中断时安全忽略 */ } }
  }
}

function persistRec(st, cfg, ticketId, rec, deps) {
  if (!st.tickets || typeof st.tickets !== 'object' || Array.isArray(st.tickets)) st.tickets = {};
  // RP-30 P1：游标按实例盖戳，供 readState 归属校验；instanceId 为空串（遗留模式）不写该键，保遗留逐字一致
  if (nonEmpty(cfg.instanceId)) st.instanceId = cfg.instanceId;
  st.tickets[ticketId] = rec;
  if (!deps.state) writeState(cfg.statePath, st);
}

const DEFAULT_HTTP_FAIL_HOLD_MS = 1800000;
/** STATION_HTTP_FAIL_HOLD_MS：非负整数 ms（默认 30 分钟；'0' 关闭冷却；非有限非负整数一律回落默认） */
function parseHttpFailHoldMs(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_HTTP_FAIL_HOLD_MS;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return DEFAULT_HTTP_FAIL_HOLD_MS;
  const n = Number(s);
  return Number.isSafeInteger(n) && n >= 0 ? n : DEFAULT_HTTP_FAIL_HOLD_MS;
}

/** s1a result 结构化载荷：带对象锚与原始 IM 来源归因 */
function makeResultPayload(ticket, product, summary, extra = {}) {
  return {
    execution_directory: product.dir || null,
    pr: product.pr,
    object_ref: product.objectRef,
    actor_source: ticket?.mandate?.actor?.source ?? null,
    actor_id: ticket?.mandate?.actor?.id ?? null,
    summary,
    ...extra,
  };
}

/**
 * 单张 ticket 幂等推进。deps 可注入覆盖（沙箱/测试用）：
 *   { mainDb?, ontology?, s1aHome?, state?, cfg?, s1aEnv?, skipCard?, consoleUrl? }
 */
async function syncTicketInner(ticket, deps = {}) {
  if (!ticket || typeof ticket !== 'object' || !nonEmpty(ticket.id)) {
    return { ticket: ticket && typeof ticket === 'object' ? (ticket.id ?? null) : null, stage: 'rejected_invalid_ticket', code: 'INVALID_TICKET', reason: 'ticket.id 缺失或不是非空字符串' };
  }
  const cfg = normalizeCfg(deps.cfg);
  const domainId = cfg.domainId;
  const sessionId = `worker-${ticket.id}`; // 会话锚固定为 worker-<ticket.id>
  // RP-30 P2（U-2）：幂等键带实例 / 域前缀，避免多实例共中心库撞键；遗留模式（instanceId 空串）逐字保持 `dsh:<ticketId>`
  const idemKey = nonEmpty(cfg.instanceId) ? `dsh:${cfg.instanceId}:${domainId}:${ticket.id}` : `dsh:${ticket.id}`;
  // RP-30 P1：返回对象实例字段——instanceId 为空串时省略该键，保遗留输出形状逐字不变
  const instField = () => nonEmpty(cfg.instanceId) ? { instance: cfg.instanceId } : {};
  // RP-30 FIX-2（R1-02）：域闸收敛到内层入口——分区模式下工单域标记非本域 → 直接跳过，
  // 不读 state、不落账、不发卡、不写游标；不论调用方走 syncAll 还是直调 syncTicket，口径一致、不双计。
  if (nonEmpty(cfg.instanceId)) {
    const td = ticketDomain(ticket);
    if (td !== null && td !== cfg.domainId) {
      return { ticket: ticket.id, stage: 'skipped', code: 'DOMAIN_NOT_MINE', ...instField() };
    }
  }
  let corruptNotice = null;
  const st = deps.state || readState(cfg.statePath, { onCorrupt: (info) => { corruptNotice = info; if (typeof deps.onCorrupt === 'function') { try { deps.onCorrupt(info); } catch { /* 钩子异常不影响恢复 */ } } } }, { instanceId: cfg.instanceId });
  if (!st.tickets || typeof st.tickets !== 'object' || Array.isArray(st.tickets)) st.tickets = {};
  const rec = st.tickets[ticket.id] || {};
  const priorBaseHeadSha = nonEmpty(rec.baseHeadSha) ? rec.baseHeadSha.trim() : null;
  // K-14 F-1：本轮开头从持久游标读出的首跳基线快照（绝不使用本轮补录/回写的 rec.baseHeadSha）
  const chatBaselineShaAtStart = (typeof rec.chatBaselineHeadSha === 'string' && /^[0-9a-f]{40}$/i.test(rec.chatBaselineHeadSha.trim()))
    ? rec.chatBaselineHeadSha.trim() : null;
  let recoveredExistingTask = false;

  // HTTP 开关（STATION_BRIDGE_HTTP=1）：on 不直连中心库，读/写全走 Console HTTP 口；off 基线逐字不变
  // env 统一（S3 第 3 轮裁定）：SOFAGENT_S1A_HOME 优先、回落 S1A_HOME（与 console task-http.mjs 同序）
  const s1aHomePre = deps.s1aHome || cfg.s1aHome || process.env.SOFAGENT_S1A_HOME || process.env.S1A_HOME || '/var/lib/sofagent/s1a';
  const envPre = s1aEnv({ ...deps, s1aHome: s1aHomePre });
  const httpOn = bridgeHttpEnabled(envPre);
  const http = httpOn ? (deps.httpClient || createConsoleHttpClient({ env: envPre, tokenProvider: makeBridgeHttpTokens(envPre, deps) })) : null;
  const nowFn = () => (typeof deps.nowMs === 'function' ? deps.nowMs() : Date.now());
  const httpHoldMs = parseHttpFailHoldMs(envPre.STATION_HTTP_FAIL_HOLD_MS ?? process.env.STATION_HTTP_FAIL_HOLD_MS);
  // 确定性失败静默冷却早退：位于本体 digest 校验与一切 HTTP 读/写之前；零 HTTP、零 persistRec（不重写 state.json）；
  // 不动 rec.step（到期恢复后按原 step 继续）；stage 以 _held 结尾，daemon/CLI /_held$/ 过滤自动不打日志。off 路径无视 hold 字段。
  if (httpOn && httpHoldMs > 0 && Number(rec.httpHoldUntil) > nowFn()) {
    return {
      ticket: ticket.id, session_id: sessionId, task_id: rec.taskId ?? undefined,
      stage: rec.httpHoldKind === 'task_not_found' ? 'http_task_404_held' : 'http_no_grant_held',
      code: rec.httpHoldCode || null, deduped: true, hold_until: Number(rec.httpHoldUntil),
    };
  }
  // RP28-P1 本体版本一致（HTTP-on）：每轮 syncTicket 在身份/写口之前核对「本地 ontology 文件 digest == 中心 GET /v1/ontology/meta」。
  // 不一致或不可核（本地读不到/坏 JSON/缺 digest/alg 不符/401/403/网络错/超时/5xx）一律 fail-closed：
  //   不写四账/任务/卡、不落桥游标、日志 ONTOLOGY_DIGEST_MISMATCH、回 stage:'ontology_mismatch'（每轮重核，不缓存）。
  // 本地文件 = 本轮实际用的 ontology 源（deps.ontology.source 优先，否则 cfg.ontology 即 ONTOLOGY_PATH / 默认部署位）。
  // 生产 fail-closed（R1 第 2 轮收紧）：默认自建 client（未注入 deps.httpClient）必进校验；若它缺 getOntologyMeta → 按不可核拒写。
  // 仅**显式注入** deps.httpClient 的旧式瘦测试替身（未实现该读口；相关测试文件不在本包白名单）放行以守既有 on/off 用例；
  // 真实 createConsoleHttpClient 恒带该方法（A6-match 断言）；off 路径逐字不变（不校验、不调用）。
  const ontologyMetaInjectable = Boolean(deps.httpClient);
  const ontologyMetaCheckable = httpOn && typeof http?.getOntologyMeta === 'function';
  if (httpOn && (ontologyMetaCheckable || !ontologyMetaInjectable)) {
    const localFile = nonEmpty(deps.ontology?.source) ? deps.ontology.source : cfg.ontology;
    let local = null; let localErr = null;
    try { local = readOntologyMeta(localFile); } catch (e) { localErr = e?.code || 'ONTOLOGY_NOT_FOUND'; }
    let center = null; let centerErr = null;
    if (!ontologyMetaCheckable) centerErr = 'ONTOLOGY_META_UNAVAILABLE';
    else { try { center = await http.getOntologyMeta(); } catch (e) { centerErr = e?.code || 'CONSOLE_HTTP_UNAVAILABLE'; } }
    if (!local || !center || !ontologyMetaMatches(local, center)) {
      const why = localErr || centerErr || 'DIGEST_MISMATCH';
      const short = (d) => (typeof d === 'string' ? d.slice(0, 19) : '-');
      console.error(`[station-bridge] ONTOLOGY_DIGEST_MISMATCH（本地 ontology 与中心不是同一版本，拒写不推进；ticket=${ticket.id} 本地=${short(local?.digest)} 中心=${short(center?.digest)} 原因=${why}）`);
      return {
        ticket: ticket.id, session_id: sessionId, stage: 'ontology_mismatch', code: 'ONTOLOGY_DIGEST_MISMATCH',
        local_digest: local?.digest ?? null, center_digest: center?.digest ?? null, cause: why,
        reason: '本地 ontology digest 与中心 Console 不一致或不可核（fail-closed：不写四账/任务/卡，不推进）',
      };
    }
  }
  // HTTP 读侧失败映射：403/401/网络错/5xx（非 503 忙）不冒成 stage:error，按无授权拒办（裁定口径 stage=rejected_no_grant，code=IDENTITY_NO_GRANT）
  // C-2 忙判据（F-2 收窄）：仅 503 + retryable:true 且 code==='STATE_CONFLICT'（任务口/边界的瞬时忙语义）→ 可重试忙
  // （stage:'error' + code TASK_BUSY、retryable:true），绝不落 rejected_no_grant；其它 503（如 GATE_UNAVAILABLE）仍按原口径
  const httpRead = async (fn) => {
    try { return { ok: true, value: await fn() }; } catch (e) {
      const code = e?.code || 'CONSOLE_HTTP_UNAVAILABLE';
      const status = e?.status;
      return e?.status === 503 && e?.retryable === true && code === 'STATE_CONFLICT' ? { ok: false, code, status, busy: true } : { ok: false, code, status };
    }
  };
  const httpNoGrant = (code) => ({ ticket: ticket.id, session_id: sessionId, stage: 'rejected_no_grant', code: 'IDENTITY_NO_GRANT', reason: `HTTP 读侧 403/不可达（${code}）：按无 signer/admin 授权拒办` });
  const httpBusy = (code) => ({ ticket: ticket.id, session_id: sessionId, stage: 'error', code: 'TASK_BUSY', retryable: true, reason: `HTTP 读侧 503 瞬时忙（${code}）：可重试（不计无授权拒办）` });
  const enterHttpHold = (kind, code) => {
    rec.httpHoldKind = kind;
    rec.httpHoldUntil = nowFn() + httpHoldMs;
    rec.httpHoldCode = String(code || '').slice(0, 64);
    persistRec(st, cfg, ticket.id, rec, deps);
  };
  /** 读侧失败统一出口：503 retryable:true 且 STATE_CONFLICT（F-2）→ 可重试忙；仅真实 HTTP 403（r.status === 403 单判据）进 no_grant 冷却；其余（含 status:0 的 PERMISSION_DENIED、读侧 NOT_FOUND、401/网络/5xx/其它 503）→ rejected_no_grant（原口径，不写 hold） */
  const httpReadFail = (r) => {
    if (r && r.busy) return httpBusy(r.code); // TASK_BUSY 绝不进冷却
    if (httpOn && httpHoldMs > 0 && r && r.status === 403) {
      enterHttpHold('no_grant', r.code || 'PERMISSION_DENIED');
      return httpNoGrant(r.code);
    }
    return httpNoGrant(r?.code);
  };
  // C-6：对象读 getObject（asLib 形制，失败回 {ok:false,error} 不抛）也包进 httpRead：异常 / 非 ANCHOR_NOT_FOUND 的失败一律按读侧失败归口（同其它读口）
  // ANCHOR_NOT_FOUND 原样回交下游「对象缺失 → 建单」分支
  const httpGetObject = async (ref) => {
    const r = await httpRead(() => http.getObject(ref));
    if (!r.ok) return r;
    const v = r.value;
    if (v && v.ok === true) return { ok: true, value: v };
    const code = v?.error?.code || 'CONSOLE_HTTP_UNAVAILABLE';
    if (code === 'ANCHOR_NOT_FOUND') return { ok: true, value: v };
    // asLib 透传真实 HTTP status：STATE_CONFLICT + retryable:true（503 瞬时忙）按可重试忙归口（status 一并保留）；其余带 status 交 httpReadFail 单判 r.status===403
    const status = typeof v?.error?.status === 'number' ? v.error.status : undefined;
    return code === 'STATE_CONFLICT' && v?.error?.retryable === true
      ? { ok: false, code, status, busy: true }
      : { ok: false, code, status };
  };
  // RP27-P2：s1a 任务写口 HTTP 化。开关 on 且 client 带任务写口（createTask）→ 15 个调用点走 HTTP，各点传本次逻辑操作
  // 专用的显式 request_id（nextTaskReqId，见 makeTaskRequestIdGen）；重试只在 client 内（同键，仅网络错/超时/5xx，≤1 次）。
  // off（或注入的只读 mock 无任务口）→ taskW=null，调用点走原 getTaskWriter() 直连（原调用与参数逐字不变）。
  const httpTask = httpOn && typeof http?.createTask === 'function' ? http : null;
  const nextTaskReqId = makeTaskRequestIdGen(ticket.id);
  const taskW = httpTask ? makeHttpTaskWriter(httpTask, nextTaskReqId) : null;
  // RP27-P2（S3 第 3/4 轮裁定）：HTTP-on 时 s1a 状态读改走 GET /v1/task/:id（scope task:read，RP27-P6 G-1），不读本地 s1a.db；off 仍本地读不变。
  // 读失败（403/5xx/网络）一律经 httpRead 收敛为 { ok:false, code } → 调用点回 rejected_no_grant（不冒成 stage:error）；
  // C-2 例外：503 retryable:true 带 busy:true → httpReadFail 走 TASK_BUSY（stage:'error'，可重试），不落 rejected_no_grant
  const httpTaskRead = httpOn && typeof http?.getTask === 'function' ? http : null;
  const s1aStatusRead = async (taskId) => {
    if (!httpTaskRead) return { ok: true, value: s1aStatus(s1aHomePre, taskId) };
    const r = await httpRead(() => httpTaskRead.getTask(taskId));
    return r.ok ? { ok: true, value: r.value?.status ?? null } : r;
  };
  const s1aGateStateRead = async (taskId) => {
    if (!httpTaskRead) return { ok: true, value: readS1aGateState(s1aHomePre, taskId) };
    const r = await httpRead(() => httpTaskRead.getTask(taskId));
    return r.ok ? { ok: true, value: gateStateFromResult(r.value?.result) } : r;
  };
  // RP27-P3 边界写口：seal 事件 on 走 POST /v1/seal/event（服务端代写封链，scope seal:write）；off（或无 seal 口的只读 mock）仍原 recordSealEvent 直连。
  // S-3：on/off 均为「失败即 throw」，由 3 个调用点 catch 记日志（不再静默丢链；仍不阻断桥主流程）。
  // 无 request_id → client 单发不重试（attempts=1，避免重复上链）。
  const httpSeal = httpOn && typeof http?.sealEvent === 'function' ? http : null;
  const recordSeal = async (p) => {
    // RP-30 P1：seal detail 带实例归属；instanceId 为空串时省略 instance 键，保遗留 detail 逐字一致
    const detail = nonEmpty(cfg.instanceId) ? { ...(p.detail || {}), instance: cfg.instanceId } : (p.detail || {});
    // RP-30 P2（U-2）：HTTP 路传确定性 request_id（同逻辑事件同键：idemKey + subject + detail 指纹前 16 位）；直连路 recordSealEvent 不收该参
    const sealReqId = `seal:${idemKey}:${p.subject}:${crypto.createHash('sha256').update(JSON.stringify(detail)).digest('hex').slice(0, 16)}`;
    const r = httpSeal ? await httpSeal.sealEvent({ subject: p.subject, verdict: p.verdict, taskId: p.taskId, detail, request_id: sealReqId }) : await recordSealEvent({ ...p, detail });
    if (!r || r.ok !== true) throw new Error(`seal 落链失败（${httpSeal ? (r?.error?.code || 'UNKNOWN') : (r?.code || 'UNKNOWN')}）`);
    return r;
  };
  // RP27-P3 边界写口：子单派生 on 走 POST /v1/subtask（scope collab:write）；off 原 spawnFromSplit 直连不变
  const httpSpawn = httpOn && typeof http?.spawnSubtask === 'function' ? http : null;
  // RP27-P3 边界写口：审批卡通知 on 走 POST /v1/approval/:id/notify（服务端代发，scope handoff:write）；off 原 notifyApproval 不变
  const httpNotify = httpOn && typeof http?.notifyApproval === 'function' ? http : null;
  // RP27-P5 F-1 挂起单状态读口：on 走 GET /v1/hold/:id（scope task:read，RP27-P6 G-1；HTTP-on 下 wdb 为 null，gate_held 分支绝不 wdb.prepare）；off 仍原直连查 collab_gate_hold
  const httpHoldRead = httpOn && typeof http?.getHold === 'function' ? http : null;
  // 打开主仓只读句柄用于身份 / 权限 / 锚点查询（HTTP on 时不打开）
  const closeMain = !deps.mainDb;
  const mainDb = httpOn ? null : (deps.mainDb || new DatabaseSync(cfg.consoleDb, { readOnly: true }));
  try {
    const s1aHome = s1aHomePre;
    const env = envPre;
    const handoffFn = deps.handoff || handoff, gateHoldFn = deps.createGateHold || createGateHold;
    const lfActive = typeof deps.langfuseSend === 'function' || ((deps.langfuseEnv?.STATION_LANGFUSE_ENABLED ?? env.STATION_LANGFUSE_ENABLED) === 'on');
    let id;
    if (httpOn) { const r = await httpRead(() => resolveIdentityHttp(http, ticket.mandate?.actor, domainId)); if (!r.ok) return httpReadFail(r); id = r.value; }
    else id = resolveIdentity(mainDb, ticket.mandate?.actor, domainId);
    if (!id.ok) {
      if (String(env.STATION_ALERT_IDENTITY || 'off').trim().toLowerCase() === 'on') {
        await emitStationAlert('identity_unmapped', { ticketId: ticket.id, repo: 'unknown', stage: 'rejected_identity', reasonCode: id.code || 'IDENTITY_NOT_MAPPED', detail: id.reason || '' }, 'identity-unmapped:' + ticket.id, { env, useVolatile: true, nowMs: nowFn() }, deps);
      }
      return { ticket: ticket.id, session_id: sessionId, stage: 'rejected_identity', code: id.code, reason: id.reason };
    }
    const orgId = id.org_id;
    let roles;
    if (httpOn) { const r = await httpRead(() => http.readRoleGrant({ org: orgId, domain: domainId })); if (!r.ok) return httpReadFail(r); roles = new Set(r.value); }
    else roles = rolesOf(mainDb, orgId, domainId);
    if (!roles.has('signer') && !roles.has('admin')) {
      if (String(env.STATION_ALERT_IDENTITY || 'off').trim().toLowerCase() === 'on') {
        await emitStationAlert('identity_unmapped', { ticketId: ticket.id, repo: 'unknown', stage: 'skipped_no_grant', reasonCode: 'IDENTITY_NO_GRANT', detail: '身份命中但无 signer/admin 授权' }, 'identity-nogrant:' + ticket.id, { env, useVolatile: true, nowMs: nowFn() }, deps);
      }
      return { ticket: ticket.id, session_id: sessionId, stage: 'skipped_no_grant', org_id: orgId, reason: '身份命中但无 signer/admin 授权（如观察者），不建主仓任务' };
    }
    const configuredTenantId = resolveTenantId(orgId, deps.s1aEnv || process.env);
    if (!rec.taskId) {
      if (httpOn) { const r = await httpRead(() => http.readTaskLink(sessionId)); if (!r.ok) return httpReadFail(r); rec.taskId = r.value?.task_id ?? null; }
      else rec.taskId = recoverTaskId(mainDb, sessionId);
      if (rec.taskId) recoveredExistingTask = true;
    }
    if (rec.taskId) {
      if (!rec.tenantId) {
        let byId;
        if (httpTaskRead) { const gr = await httpRead(() => httpTaskRead.getTask(rec.taskId)); if (!gr.ok) return httpReadFail(gr); byId = gr.value; }
        else byId = lookupS1aById(s1aHome, rec.taskId);
        rec.tenantId = byId?.tenant_id || configuredTenantId;
      }
    } else {
      // HTTP-on 不读本地 s1a.db：不做本机跨 tenant 反查；随后 POST /v1/task 由 s1a UNIQUE 三元组幂等（重复返回原 id，inserted:false）
      const hit = httpTaskRead ? null : recoverS1aByOwner(s1aHome, orgId, idemKey, configuredTenantId);
      if (hit) { rec.taskId = hit.id; rec.tenantId = hit.tenant_id; recoveredExistingTask = true; }
    }

    const tenantId = rec.tenantId || configuredTenantId;
    // 自愈恢复 taskId：游标 → task_link → s1a 跨 tenant (owner + idempotency_key) 反查；命中已有任务即复用其 id 与 tenant_id
    const ontology = deps.ontology || loadOntology(cfg.ontology);
    const product = productInfo(ticket);
    if (!rec.targetRepo) {
      let bindings = {};
      try {
        bindings = isPlainObj(deps.repoBindings) ? deps.repoBindings : readRepoBindings(env.STATION_REPO_BINDINGS_PATH || '/var/lib/sofagent/station-bridge/repo-bindings.json');
      } catch (e) {
        bindings = {};
        if (String(env.STATION_PR_MODE || '').toLowerCase() === 'github') rec.targetRepoError = String(e?.message || '仓绑定文件损坏').slice(0, 160);
      }
      const bindingRepo = isPlainObj(bindings) && Object.prototype.hasOwnProperty.call(bindings, ticket.id) ? bindings[ticket.id] : null;
      if (!rec.targetRepoError) {
        const tr = resolveTargetRepo({ title: String(ticket.title || ''), bindingRepo });
        if (tr.ok) { rec.targetRepo = tr.repo; delete rec.targetRepoError; }
        else rec.targetRepoError = tr.reason || '目标仓解析失败';
      }
    }
    const digest = 'sha256:' + crypto.createHash('sha256').update(`${tenantId}|${orgId}|${idemKey}`).digest('hex');

    // 阶段一：仅在确认无任何既有任务时建 s1a task + 建主仓 object + 首跳 handoff(reroute → mainBot)
    if (!rec.taskId) {
      // (1/15) createTask：on 走 POST /v1/task（owner/tenant/actor 服务端按 token 解析）；off 原直连调用
      const c = taskW
        ? await taskW.createTask({
            tenantId, owner: orgId, idempotencyKey: idemKey, domain: domainId,
            triggerId: ticket.origin?.triggerId || ticket.id,
            payloadDigest: digest, acceptanceWhen: 'DSH report submitted for human sign',
            actor: `org:${orgId}`, env,
          })
        : getTaskWriter().createTask({
            tenantId, owner: orgId, idempotencyKey: idemKey, domain: domainId,
            triggerId: ticket.origin?.triggerId || ticket.id,
            payloadDigest: digest, acceptanceWhen: 'DSH report submitted for human sign',
            actor: `org:${orgId}`, env,
          });
      if (taskW && !nonEmpty(c?.id)) return { ticket: ticket.id, session_id: sessionId, stage: 'error', code: 'TASK_CREATE_FAILED', reason: 's1a task 写口回执缺 id' };
      rec.taskId = c.id;
      rec.tenantId = taskW && nonEmpty(c.tenant_id) ? c.tenant_id : tenantId;
    }

    const closeW = !deps.mainDb;
    const wdb = httpOn ? null : (deps.mainDb || openMainDb(cfg.consoleDb, { applySchema: false }));
    try {
      const ctxOrg = { org_id: orgId, domain_id: domainId, task_id: rec.taskId, dsh_session_id: sessionId };
      // 首次同步固化模式：已 ended 的存量票走 history（落首跳 + 终态 + result，不 submit 造未决待签）；未结束走 live
      if (!rec.mode) rec.mode = ticket.ended ? 'history' : 'live';

      // objectRef 固化与撞车保护：游标优先 → 本 task 交接记录恢复 → 避让他人孤儿 draft / 已占锚点后定死并写游标
      const baseRef = product.objectRef;
      const myTaskId = rec.taskId;
      if (!rec.objectRef && myTaskId && !httpOn) {
        const ownedRef = wdb.prepare('SELECT object_ref FROM handoff_record WHERE task_id = ? ORDER BY seq LIMIT 1').get(myTaskId)?.object_ref;
        if (ownedRef) rec.objectRef = ownedRef;
      }
      if (!rec.objectRef) {
        const refUnavailable = (ref) => {
          if (wdb.prepare('SELECT 1 FROM handoff_record WHERE object_ref = ? AND task_id <> ? LIMIT 1').get(ref, myTaskId)) return true;
          if (!wdb.prepare('SELECT object_ref FROM object_state WHERE object_ref = ?').get(ref)) return false;
          // 对象已存在但无本任务交接记录（如他票门控失败后留下的孤儿 draft）：不抢占、不混用
          return !wdb.prepare('SELECT 1 FROM handoff_record WHERE object_ref = ? AND task_id = ? LIMIT 1').get(ref, myTaskId);
        };
        // HTTP 模式：仅凭对象视图判断锚点占用（存在即不抢占，保守避让；无 handoff_record 归属查询口）；读失败先记账、判完即拒
        let anchorFail = null;
        const refUnavailableHttp = async (ref) => {
          const r = await httpRead(() => http.getObjectView(ref));
          if (!r.ok) { anchorFail = r; return true; }
          return Boolean(r.value);
        };
        const taken = async (ref) => (httpOn ? refUnavailableHttp(ref) : refUnavailable(ref));
        const short8 = String(ticket.id).slice(0, 8);
        const hash6 = crypto.createHash('sha256').update(`${ticket.id}|${baseRef}`).digest('hex').slice(0, 6);
        let candidate = baseRef;
        if (await taken(candidate)) {
          candidate = `${baseRef}#${short8}`;
          if (await taken(candidate)) candidate = `${baseRef}#${short8}-${hash6}`;
        }
        if (anchorFail) return httpReadFail(anchorFail);
        rec.objectRef = candidate;
      }
      product.objectRef = rec.objectRef;
      // Langfuse 桥侧 span 公共上下文（非出域事件只记脱敏摘要与关键属性；发送失败绝不阻断业务）
      const lfCtx = { env, rec, st, cfg, ticketId: ticket.id, objectRef: product.objectRef };
      const stableEventMs = (slotKey, preferredMs) => {
        if (!lfActive) return Number.isFinite(preferredMs) ? preferredMs : nowFn();
        if (!rec.langfuseEventTimes || typeof rec.langfuseEventTimes !== 'object') rec.langfuseEventTimes = {};
        const slotHash = crypto.createHash('sha256').update(String(slotKey)).digest('hex').slice(0, 12);
        if (Number.isFinite(rec.langfuseEventTimes[slotHash])) return rec.langfuseEventTimes[slotHash];
        const v = Number.isFinite(preferredMs) ? preferredMs : nowFn();
        rec.langfuseEventTimes[slotHash] = v;
        const keys = Object.keys(rec.langfuseEventTimes);
        while (keys.length > 64) delete rec.langfuseEventTimes[keys.shift()];
        return v;
      };
      const reportMs = () => {
        for (const raw of [lastA?.endedAt, lastReport?.at, ticket.ended?.at]) {
          const t = Date.parse(String(raw || ''));
          if (Number.isFinite(t)) return t;
        }
        return null;
      };
      const gateSpanEvents = (gate, stageOverride, reportKey) => {
        if (!lfActive || !gate) return [];
        const headSha = rec.gateCheckedHeadSha || '';
        const evMs = stableEventMs(`gate:${reportKey || gate.status}`, reportMs());
        const list = [{
          ticketId: ticket.id, taskId: rec.taskId, sessionId, objectRef: product.objectRef,
          name: 'gate_verdict', status: gate.status,
          reasonCode: gate.reason_code || null,
          checks: Array.isArray(gate.checks) ? gate.checks : [],
          headSha, summary: gate.reason || '', dedupeHint: reportKey || '',
          startTimeMs: evMs, endTimeMs: evMs,
        }];
        const failStage = stageOverride || '';
        if (gate.status === 'fail' && failStage === 'gate_failed_blocked') {
          const rw = Number.isInteger(rec.reworkCount) ? rec.reworkCount : 0;
          list.push({
            ticketId: ticket.id, taskId: rec.taskId, sessionId, objectRef: product.objectRef,
            name: 'gate_failed_blocked', status: 'gate_failed_blocked',
            reasonCode: gate.reason_code || null,
            checks: Array.isArray(gate.checks) ? gate.checks : [],
            headSha, summary: gate.reason || '', limited: true, reworkCount: rw,
            blockReason: rw > 2 ? 'rework_limit_exceeded' : 'official_retry_unsupported',
            dedupeHint: reportKey || '',
            startTimeMs: evMs, endTimeMs: evMs,
          });
        }
        // EGRESS 判定摘要：仅当 gate 上带 egress/verdict_band/egress_code 任一字段才追加，只放 band/code 摘要，无该类字段 0 行为
        const egressBand = gate.verdict_band ?? gate.egress ?? null;
        const egressCode = gate.egress_code ?? null;
        if (egressBand !== null || egressCode !== null) {
          list.push({
            ticketId: ticket.id, taskId: rec.taskId, sessionId, objectRef: product.objectRef,
            name: 'egress_decision', status: gate.status,
            metadata: {
              ...(egressBand !== null ? { egress_band: String(egressBand) } : {}),
              ...(egressCode !== null ? { egress_code: String(egressCode) } : {}),
            },
            dedupeHint: `egress:${reportKey || ticket.id}`,
            startTimeMs: evMs, endTimeMs: evMs,
          });
        }
        return list;
      };
      // 基线 HEAD 固化：首次见到票即记录当前 HEAD 供后续同步比对；已建过交接/恢复出的旧票若游标缺基线则视为游标丢失（不轻信新 HEAD）
      let priorHandoff = null;
      if (rec.taskId) {
        if (httpOn) {
          // HTTP 模式：对象已离开 draft 即视为已有交接记录（与基线 handoff_record 存在性同口径）
          const pr = await httpRead(() => http.getObjectView(product.objectRef));
          if (!pr.ok) return httpReadFail(pr);
          priorHandoff = pr.value && pr.value.state && pr.value.state !== 'draft' ? { x: 1 } : null;
        } else {
          priorHandoff = wdb.prepare('SELECT 1 AS x FROM handoff_record WHERE task_id = ? LIMIT 1').get(rec.taskId);
        }
      }
      // 统一 HEAD 读取口径（S2）：成功返回 40hex 字符串；非 git/目录不可读/HEAD 取不到一律返回 null（不混用 ''）
      const readHeadShaNow = () => {
        if (!nonEmpty(product.dir)) return null;
        const rd = safeRealpath(product.dir);
        if (!rd || !fs.existsSync(rd) || !fs.statSync(rd).isDirectory()) return null;
        const inside = runGitReadOnly(['rev-parse', '--is-inside-work-tree'], rd);
        if (!inside.ok || inside.out !== 'true') return null;
        const r = runGitReadOnly(['rev-parse', 'HEAD'], rd);
        const s = r.ok ? String(r.out || '').trim() : '';
        return /^[0-9a-f]{40}$/i.test(s) ? s : null;
      };
      const priorSyncSeen = Boolean(priorHandoff || recoveredExistingTask || rec.dispatched || rec.step === 'submitted' || rec.lastCheckedReportKey);

      // K-14：已落 chat_reply_done（s1a 已 cancelled 终态）或处于取消失败退避窗口 → 在首次无条件 persistRec 之前早退，
      // 确保 held/backoff 轮零 state.json 写入（ino/mtime 不变）、不 submit、不建 approval、不发卡、不改主对象状态。
      if (rec.step === 'chat_reply_done') {
        let chatCur = null;
        if (httpOn) { const r = await httpGetObject(product.objectRef); if (!r.ok) return httpReadFail(r); chatCur = r.value; }
        else chatCur = getObject(wdb, ontology, ctxOrg, { object_ref: product.objectRef });
        const chatState = chatCur?.state ?? null;
        const chatVer = chatCur?.version ?? null;
        const chatHead = readHeadShaNow();
        const lastAChat = Array.isArray(ticket.assignments) ? ticket.assignments.at(-1) : null;
        if (chatState === 'assigned'
          && chatVer === rec.chatReplyVer
          && rec.chatReplyKey === reportFingerprint(ticket)
          && chatHead === (rec.chatReplyHeadSha ?? null)
          && !hasAnyDeliverySignal({ ticket, lastReport: lastAChat?.report || null, lastAssignment: lastAChat, productPr: product.pr })) {
          return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId, stage: 'chat_reply_held', object_ref: product.objectRef, main_state: chatState, deduped: true };
        }
        // I-1 安全网：首次进入 superseded 持久化告警标记 + 发一次告警 + 打一条日志；后续轮零告警、零 persistRec（state.json ino/mtime 不变）
        if (!rec.chatSupersededAlerted) {
          rec.chatSupersededAlerted = true;
          persistRec(st, cfg, ticket.id, rec, deps);
          try {
            await emitStationAlert('chat_reply_superseded', {
              ticketId: ticket.id, repo: rec.targetRepo || 'unknown', stage: 'chat_reply_superseded',
              reasonCode: 'CHAT_REPLY_SUPERSEDED',
              detail: '对话票任务已取消后出现新交付/新指派，未在已取消任务上送审，请重派新任务',
            }, 'chat-superseded:' + ticket.id, { env, st, rec, nowMs: nowFn() }, deps);
          } catch { /* 告警异常绝不阻断主流程 */ }
          console.error(`[station-bridge] 对话票已取消后出现新交付/新指派，未在已取消任务上送审（ticket=${ticket.id}），请重派新任务`);
        }
        return {
          ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId,
          stage: 'chat_reply_superseded_held',
          reason: 's1a 任务已按对话票取消，新变更需重开新任务，不在已取消任务上建审批',
          object_ref: product.objectRef, main_state: chatState, deduped: true,
        };
      }
      // I-2：退避早退须同时绑定报告指纹 + HEAD + 报告仍 ready + 无交付信号；任一变化立即跳出退避走正常基线
      if (Number(rec.chatReplyNextAt) > 0 && nowFn() < Number(rec.chatReplyNextAt) && rec.dispatched) {
        let chatCur = null;
        if (httpOn) { const r = await httpGetObject(product.objectRef); if (!r.ok) return httpReadFail(r); chatCur = r.value; }
        else chatCur = getObject(wdb, ontology, ctxOrg, { object_ref: product.objectRef });
        const chatState = chatCur?.state ?? null;
        const lastAChat = Array.isArray(ticket.assignments) ? ticket.assignments.at(-1) : null;
        const reportReadyChat = Boolean(lastAChat?.report) && String(lastAChat.report.state).trim() === 'ready';
        const headNowChat = readHeadShaNow();
        const attemptHeadChat = typeof rec.chatReplyAttemptHeadSha === 'string' && nonEmpty(rec.chatReplyAttemptHeadSha) ? rec.chatReplyAttemptHeadSha : null;
        if (chatState === 'assigned'
          && reportReadyChat
          && reportFingerprint(ticket) === rec.chatReplyAttemptKey
          && headNowChat === attemptHeadChat
          && !hasAnyDeliverySignal({ ticket, lastReport: lastAChat?.report || null, lastAssignment: lastAChat, productPr: product.pr })) {
          return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId, stage: 'chat_reply_backoff_held', object_ref: product.objectRef, main_state: chatState, nextAt: rec.chatReplyNextAt, deduped: true };
        }
      }

      if (!priorBaseHeadSha && product.dir) {
        const realDir = safeRealpath(product.dir);
        if (realDir && fs.statSync(realDir).isDirectory()) {
          const h0 = runGitReadOnly(['rev-parse', 'HEAD'], realDir);
          if (h0.ok && h0.out) {
            rec.baseHeadSha = h0.out;
            rec.baseHeadAt = new Date().toISOString();
          }
        }
      }
      persistRec(st, cfg, ticket.id, rec, deps);
      if (corruptNotice) {
        const info = corruptNotice;
        corruptNotice = null;
        await emitStationAlert('state_corrupt', { ticketId: ticket.id, repo: rec.targetRepo || 'unknown', stage: 'cursor_recovered', detail: `游标文件损坏已备份重建（${info.backupName || 'corrupt'}），缺失计数从 s1a 恢复` }, 'state-corrupt:' + new Date(nowFn()).toISOString().slice(0, 10) + ':' + ticket.id, { env, st, rec, nowMs: nowFn() }, deps);
        persistRec(st, cfg, ticket.id, rec, deps);
      }

      let obj;
      if (httpOn) { const r = await httpGetObject(product.objectRef); if (!r.ok) return httpReadFail(r); obj = r.value; }
      else obj = getObject(wdb, ontology, ctxOrg, { object_ref: product.objectRef });
      if (!obj.ok) {
        if (obj.error?.code !== 'ANCHOR_NOT_FOUND') {
          return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, stage: 'error', code: obj.error?.code, reason: obj.error?.message };
        }
        const desiredType = cfg.objectType || resolveObjectType(ticket, env);
        // 灰度兼容：本体尚未切到四类型而桥先升级时回落 tech-dev；切到新本体后按规则建 dev-task / release-batch / rule-change
        const knownTypes = ontology?.objects instanceof Map ? [...ontology.objects.keys()] : null;
        const objectType = knownTypes && !knownTypes.includes(desiredType) && knownTypes.includes('tech-dev') ? 'tech-dev' : desiredType;
        obj = httpOn
          ? await http.createObject({ object_ref: product.objectRef, domain_id: domainId, object_type: objectType, summary: ticket.title || product.objectRef })
          : createObject(wdb, ontology, ctxOrg, { object_ref: product.objectRef, domain_id: domainId, object_type: objectType, summary: ticket.title || product.objectRef });
        if (!obj.ok) {
          return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, stage: 'error', code: obj.error?.code, reason: obj.error?.message };
        }
      }
      let cur;
      if (httpOn) { const r = await httpGetObject(product.objectRef); if (!r.ok) return httpReadFail(r); cur = r.value; }
      else cur = getObject(wdb, ontology, ctxOrg, { object_ref: product.objectRef });
      let curState = cur?.state ?? null;
      let curVer = cur?.version ?? null;

      // 首跳：draft → assigned（reroute 派给 mainBot）
      if (!rec.dispatched && curState === 'draft') {
        const h = httpOn
          ? await http.handoff({
            object_ref: product.objectRef, action_id: 'reroute', to: cfg.mainBot,
            verdict: 'pass', expected_version: curVer, summary: String(ticket.title || product.objectRef).slice(0, 300),
            task_id: rec.taskId, dsh_session_id: sessionId,
          })
          : await handoffFn(wdb, ontology, ctxOrg, {
            object_ref: product.objectRef, action_id: 'reroute', to: cfg.mainBot,
            verdict: 'pass', expected_version: curVer, summary: String(ticket.title || product.objectRef).slice(0, 300),
          });
        if (!h.ok) {
          const gEvFail = stableEventMs('gate-decision:reroute:fail');
          await emitBridgeSpans([{
            ticketId: ticket.id, taskId: rec.taskId, sessionId, objectRef: product.objectRef,
            name: 'gate_decision', status: 'blocked',
            metadata: { gate_action_id: 'reroute', gate_object_type: 'ticket', gate_ok: false, gate_code: h.error?.code ?? null },
            dedupeHint: `gate-decision:reroute:fail:${rec.taskId || ticket.id}`,
            startTimeMs: gEvFail, endTimeMs: gEvFail,
          }], lfCtx, deps);
          persistRec(st, cfg, ticket.id, rec, deps);
          return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, stage: 'gate_blocked_first_hop', code: h.error?.code, reason: h.error?.message, retryable: h.error?.retryable, object_ref: product.objectRef };
        }
        {
          const gEvMs = stableEventMs('gate-decision:reroute');
          await emitBridgeSpans([{
            ticketId: ticket.id, taskId: rec.taskId, sessionId, objectRef: product.objectRef,
            name: 'gate_decision', status: h.ok ? 'pass' : 'blocked',
            metadata: { gate_action_id: 'reroute', gate_object_type: 'ticket', gate_ok: Boolean(h.ok), gate_code: h.error?.code ?? null },
            dedupeHint: `gate-decision:reroute:${rec.taskId || ticket.id}`,
            startTimeMs: gEvMs, endTimeMs: gEvMs,
          }], lfCtx, deps);
        }
        // K-14 F-1：仅在真正执行首跳派单（首次置 rec.dispatched 且 !priorSyncSeen 且无历史执行报告）成功落游标时一次性固化 chatBaselineHeadSha；
        // 此后永不覆盖、游标丢失重建或 baseHeadSha 补录均不回填本字段。
        const hasHistoryExecReport = (Array.isArray(ticket.assignments) ? ticket.assignments : []).some((a) => Boolean(a?.report));
        if (rec.chatBaselineHeadSha === undefined && !priorSyncSeen && !hasHistoryExecReport) {
          rec.chatBaselineHeadSha = readHeadShaNow();
        }
        rec.dispatched = true;
        persistRec(st, cfg, ticket.id, rec, deps);
        try {
          await recordSeal({ subject: 'handoff_dispatched', verdict: 'pass', taskId: sessionId, detail: { ticket_id: ticket.id, task_id: rec.taskId, to: cfg.mainBot } });
        } catch (e) { console.error('[station-bridge] seal 落链失败（handoff_dispatched，不阻断主流程）:', String(e?.message || e).slice(0, 200)); }
        const stR = await s1aStatusRead(rec.taskId); if (!stR.ok) return httpReadFail(stR);
        if (!TERMINAL_S1A.has(stR.value) && stR.value !== 'running') {
          // (2/15) transition：on 走 HTTP，off 原直连
          if (taskW) await taskW.transition(rec.taskId, 'running', { request_id: nextTaskReqId('first-hop:running'), reason: 'DSH first hop dispatched' });
          else getTaskWriter().transition(rec.taskId, 'running', { env, actor: `bot:${cfg.mainBot}`, reason: sanitizeTaskReason('DSH first hop dispatched') });
        }
        // 首跳成功后立即重读对象刷新 curState/curVer：允许同轮继续 submit（若报告已就绪），且回执 main_state 与库内一致
        if (httpOn) { const r = await httpGetObject(product.objectRef); if (!r.ok) return httpReadFail(r); cur = r.value; }
        else cur = getObject(wdb, ontology, ctxOrg, { object_ref: product.objectRef });
        curState = cur?.state ?? null;
        curVer = cur?.version ?? null;
      } else if (curState && curState !== 'draft') {
        // 已在 assigned/pending_sign：说明首跳 handoff 之前已发生（幂等恢复）
        rec.dispatched = true;
      }

      // history 模式（首次见到时已 ended）：首跳落账后如实落 s1a 终态与 result，不起未决 approval
      if (rec.mode === 'history' && ticket.ended && rec.dispatched) {
        const isStop = ticket.ended.by === 'person' || ticket.ended.outcome === 'stopped' || ticket.ended.outcome === 'cancelled';
        const lastSum = (Array.isArray(ticket.assignments) ? ticket.assignments : []).filter((a) => a.report?.summary).at(-1)?.report?.summary ?? null;
        // (3/15) setResult：on 走 HTTP，off 原直连
        const histResultPayload = makeResultPayload(ticket, product, lastSum, { ended: ticket.ended });
        if (taskW) await taskW.setResult(rec.taskId, histResultPayload, { request_id: nextTaskReqId('history:result') });
        else getTaskWriter().setResult(rec.taskId, histResultPayload, { env });
        const hR = await s1aStatusRead(rec.taskId); if (!hR.ok) return httpReadFail(hR); const curS = hR.value;
        const targetS = isStop ? 'cancelled' : 'done';
        if (curS && !TERMINAL_S1A.has(curS) && curS !== targetS) {
          // (4/15) transition：on 走 HTTP，off 原直连
          if (taskW) await taskW.transition(rec.taskId, targetS, { request_id: nextTaskReqId('history:transition'), reason: `DSH history ended: ${ticket.ended.outcome || ticket.ended.by}` });
          else getTaskWriter().transition(rec.taskId, targetS, { env, actor: `org:${orgId}`, reason: sanitizeTaskReason(`DSH history ended: ${ticket.ended.outcome || ticket.ended.by}`) });
        }
        // 防重进守卫：进入终态前记 prevStep，已是终态（history_done/cancelled/failed_done）则不再重跑 cleanup
        const prevStep = rec.step;
        rec.step = isStop ? 'cancelled' : 'history_done';
        persistRec(st, cfg, ticket.id, rec, deps);
        // 票结清 DSH worktree（0232 §一）：cleanupEndedWorktree 是同步 spawnSync（最坏 3 次 git × 30s 阻塞本轮 poll；
        // 票结频次低，可接受）。不用 setImmediate「真异步」：只改时机不改阻塞时长，且 --once/进程退出路径会丢掉清理。
        // 旧写法 `void Promise.resolve(fn()).catch()` 并不隔离异常（fn 同步抛出由 try/catch 接），已改为直呼。
        if (prevStep !== 'history_done' && prevStep !== 'cancelled' && prevStep !== 'failed_done') {
          try { (deps.cleanupEndedWorktree || cleanupEndedWorktree)(ticket.id, { log: (m) => console.log(`[worktree-cleanup] ${m}`) }); } catch { /* 清理尽力而为 */ }
        }
        return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId, stage: rec.step, mode: 'history', object_ref: product.objectRef };
      }

      // 人停优先于产物收口：ended.by === 'person' → s1a cancelled
      if (ticket.ended?.by === 'person') {
        const pR = await s1aStatusRead(rec.taskId); if (!pR.ok) return httpReadFail(pR); const s = pR.value;
        // (5/15) setResult：on 走 HTTP，off 原直连
        const stopResultPayload = makeResultPayload(ticket, product, null, { ended: ticket.ended });
        if (taskW) await taskW.setResult(rec.taskId, stopResultPayload, { request_id: nextTaskReqId('person-stop:result') });
        else getTaskWriter().setResult(rec.taskId, stopResultPayload, { env });
        if (s && !TERMINAL_S1A.has(s)) {
          // (6/15) transition：on 走 HTTP，off 原直连
          if (taskW) await taskW.transition(rec.taskId, 'cancelled', { request_id: nextTaskReqId('person-stop:cancelled'), reason: 'DSH ended.by=person (person stopped)' });
          else getTaskWriter().transition(rec.taskId, 'cancelled', { env, actor: `org:${orgId}`, reason: sanitizeTaskReason('DSH ended.by=person (person stopped)') });
        }
        // 防重进守卫：进入终态前记 prevStep，已是终态则不再重跑 cleanup
        const prevStep = rec.step;
        rec.step = 'cancelled';
        persistRec(st, cfg, ticket.id, rec, deps);
        // 票结清 DSH worktree（0232 §一）：同步 spawnSync，口径与理由同 history 块（不用 setImmediate）
        if (prevStep !== 'history_done' && prevStep !== 'cancelled' && prevStep !== 'failed_done') {
          try { (deps.cleanupEndedWorktree || cleanupEndedWorktree)(ticket.id, { log: (m) => console.log(`[worktree-cleanup] ${m}`) }); } catch { /* 清理尽力而为 */ }
        }
        return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId, stage: 'cancelled', object_ref: product.objectRef };
      }

      // DF2 票结清理补位——live 票停在 submitted 后 ended：
      //   rec.mode 首次同步即固化（上方 `if (!rec.mode) ...`），live 票永不进 history 块；failed_done 出口要求 step!=='submitted'；
      //   person-stop 出口只认 by==='person' → 此前该路径零清理挂点，worktree 永久残留。
      // 挂点判据（T1 实证）：挂在「票 ended」而非「submitted」——
      //   ① submitted 时票未 ended，worker 可能仍在用目录；PR 刚发布必未合并，merge-base 门禁必 skip，挂了也是空转；
      //   ② step==='submitted' 后 L2407 守卫（step!=='submitted' && curState==='assigned'）使 PR 回环 L2658/2675/2721 不再进入，
      //      桥对 product.dir 不再有硬读：readHeadShaNow 对缺失目录容错回 null，execution_directory 只是结果里的字符串记录；
      //   ③ 候选甲（PR 合并后）无挂点：桥不跟踪 PR 状态（无 prMerged 类字段），且 merge-base 门禁天然只在合并后才放行删除。
      if (ticket.ended && rec.step === 'submitted' && !rec.cleanupDone) {
        let res = { removed: [], skipped: [], orphanBranches: [] };
        try {
          res = (deps.cleanupEndedWorktree || cleanupEndedWorktree)(ticket.id, { log: (m) => console.log(`[worktree-cleanup] ${m}`) }) || res;
        } catch (e) { console.error(`[worktree-cleanup] threw for ${ticket.id}: ${e?.message || e}`); }
        // 兜底：畸形返回（缺 removed/skipped）视为「已处理」置位，防 TypeError 炸整轮 poll
        const removedN = Array.isArray(res?.removed) ? res.removed.length : 0;
        const skippedN = Array.isArray(res?.skipped) ? res.skipped.length : 0;
        // 重试语义：全清（skipped 空）才置位；skipped 非空一律不置位，下轮重试，并打 deferred 日志（运维 grep「门禁拒了」的唯一入口）。
        //   门禁因时序拒（分支未合入 / 脏树 / locked）→ removed 空且 skipped 非空 → 不置位重试；
        //   mixed（部分清，同票多 skill 目录、部分已合入）→ 不置位重试；已清目录下轮扫不到，只处理剩余——否则未清目录永久残留且零可观测；
        //   目录不存在 / 回滚失败成孤儿 / 抛异常 / 畸形返回 → skipped 空 → 置位不再重试。
        // 结构性限制（R1 异议 2/3，下卡另立）：桥开的 PR 不是 DSH own Thread，worker ready 即 ended，此时分支必未合入；
        // merge-base 门禁的 HEAD 是 worktree 所属主仓本地 main（生产 /root/src/DSH-SuperAgent，人工合并），非 station-sync 跟的 /opt/sofagent。
        if (skippedN === 0) {
          rec.cleanupDone = true;
          persistRec(st, cfg, ticket.id, rec, deps);
        } else {
          console.error(`[worktree-cleanup] deferred for ${ticket.id}: ${res.skipped.join(', ')}`);
        }
      }

      // 产物收口跳：只看 assignments 里最新一个 assignment（防前一次 failed、后一次 pending 重试时误拿旧报告送审）
      const assignments = Array.isArray(ticket.assignments) ? ticket.assignments : [];
      const lastA = assignments.at(-1) ?? null;
      const lastReport = lastA?.report && nonEmpty(lastA.report.summary) ? lastA.report : null;
      const lastEnded = lastA?.state === 'ended' && Boolean(lastReport);
      const reportGood = lastEnded && isGoodReport(lastReport);
      let newSubmit = false;
      let gateInfo = rec.gateInfo || null;
      let publishPrUrl = null;
      let publishNoChanges = false;

      if (rec.step === 'gate_held') {
        // F-1：HTTP-on 下 wdb 为 null（不直连中心库）——挂起单状态经 GET /v1/hold/:id 读（scope task:read），不再 wdb.prepare。
        // F-1（S3 第 1 轮裁定·R1 重要）：HTTP-on 下读不到「明确状态」（404→null / 5xx / 403 / 网络错 / 注入 mock 无 getHold）一律
        // **不落终态**——保持 rec.step='gate_held' 并 return，下一轮再查（与 pending 同语义；避免配置偏差/瞬时不可达静默杀死真实待签单）；
        // G-2（RP27-P6）：state 不在已知闭集 KNOWN_HOLD_STATES（pending/approved/rejected/expired/consumed）→ 同样视同不可用，
        // 保持 gate_held + 日志、不落终态（防未来新增状态被误杀成 expired）；只有明确给出闭集内 state 才按下述分支推进。
        // off 基线逐字不变：仍原直连查 collab_gate_hold（单行 SELECT state），缺行同原口径走 expired 分支。
        let holdState;
        if (httpOn) {
          const holdR = httpHoldRead
            ? await httpRead(() => httpHoldRead.getHold(rec.gateHoldId))
            : { ok: false, code: 'CONSOLE_HTTP_UNAVAILABLE' };
          const reported = holdR.ok ? holdR.value?.state : null;
          const unknownState = nonEmpty(reported) && !KNOWN_HOLD_STATES.has(reported);
          if (!nonEmpty(reported) || unknownState) {
            const why = holdR.ok ? (unknownState ? 'UNKNOWN_STATE' : 'NOT_FOUND') : holdR.code;
            const detail = unknownState ? `（未知 state=${String(reported).slice(0, 64)}）` : '';
            console.error(`[station-bridge] 挂起单状态不可用（${why}${detail}，hold_id=${rec.gateHoldId}）：保持 gate_held，下轮再查`);
            persistRec(st, cfg, ticket.id, rec, deps);
            return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, stage: 'gate_held', hold_id: rec.gateHoldId, hold_state_unavailable: true, code: why, object_ref: product.objectRef };
          }
          holdState = reported;
        } else {
          const holdRow = wdb.prepare('SELECT state FROM collab_gate_hold WHERE hold_id = ?').get(rec.gateHoldId);
          holdState = holdRow?.state ?? null;
        }
        if (holdState === 'approved' || holdState === 'consumed') {
          rec.step = 'submitted';
          persistRec(st, cfg, ticket.id, rec, deps);
          await emitBridgeSpans([{ ticketId: ticket.id, taskId: rec.taskId, sessionId, objectRef: product.objectRef, name: 'gate_hold_replayed', status: 'pass', metadata: { hold_id: rec.gateHoldId }, dedupeHint: `gate-hold-replayed:${rec.gateHoldId}`, startTimeMs: stableEventMs('gate-hold-replayed:'), endTimeMs: stableEventMs('gate-hold-replayed:') }], lfCtx, deps);
        } else if (holdState === 'rejected') {
          rec.step = 'gate_denied';
          persistRec(st, cfg, ticket.id, rec, deps);
          await emitBridgeSpans([{ ticketId: ticket.id, taskId: rec.taskId, sessionId, objectRef: product.objectRef, name: 'gate_hold_denied', status: 'blocked', metadata: { hold_id: rec.gateHoldId }, dedupeHint: `gate-hold-denied:${rec.gateHoldId}`, startTimeMs: stableEventMs('gate-hold-denied:'), endTimeMs: stableEventMs('gate-hold-denied:') }], lfCtx, deps);
          return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, stage: 'gate_denied', hold_id: rec.gateHoldId, object_ref: product.objectRef };
        } else if (holdState === 'pending') {
          persistRec(st, cfg, ticket.id, rec, deps);
          return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, stage: 'gate_held', hold_id: rec.gateHoldId, object_ref: product.objectRef };
        } else {
          rec.step = 'gate_denied';
          rec.gateHoldExpired = true;
          persistRec(st, cfg, ticket.id, rec, deps);
          await emitBridgeSpans([{ ticketId: ticket.id, taskId: rec.taskId, sessionId, objectRef: product.objectRef, name: 'gate_hold_expired', status: 'blocked', metadata: { hold_id: rec.gateHoldId }, dedupeHint: `gate-hold-expired:${rec.gateHoldId}`, startTimeMs: stableEventMs('gate-hold-expired:'), endTimeMs: stableEventMs('gate-hold-expired:') }], lfCtx, deps);
          return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, stage: 'gate_denied', hold_id: rec.gateHoldId, reason: 'GATE_HOLD_EXPIRED', object_ref: product.objectRef };
        }
      }
      // RP27-FIX：硬门禁已落 blocked 终态（gate_failed_blocked）且报告指纹、HEAD 均未变 → 直接早退：
      // 不重跑 runHardGate、不重写状态机、不重复输出 gate_failed_blocked（10s 轮询不再刷同一条日志）。
      // 仅在终态 + 同一失败报告 + HEAD 未变（沿用既有 cacheHeadOk 口径：非 git 目录视为不变；git 目录须 Boolean(HEAD) 且与 gateCheckedHeadSha 相等）时生效；
      // gate_failed_rework（可重派）、新报告指纹或 HEAD 变化（如人工补提交修复）仍走原门禁/重派重判路径，不封死恢复路径。
      const gateVerdictStage = rec.lastGateVerdict?.stage || null;
      const heldHead = readHeadShaNow();
      const heldHeadOk = heldHead === null || (Boolean(heldHead) && rec.gateCheckedHeadSha === heldHead);
      if (rec.step === 'gate_blocked'
        && gateVerdictStage !== 'gate_failed_rework'
        && heldHeadOk
        && rec.lastCheckedReportKey && rec.lastCheckedReportKey === reportFingerprint(ticket)) {
        return {
          ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId,
          stage: 'gate_blocked_held', object_ref: product.objectRef, main_state: curState,
          ...(rec.gateInfo ? { gate: rec.gateInfo } : {}), reworkCount: rec.reworkCount || 0, deduped: true,
        };
      }
      if (rec.dispatched && reportGood && curState === 'assigned' && rec.step !== 'submitted' && rec.step !== 'gate_held' && rec.step !== 'chat_reply_done') {
        // K-14 对话票（闲聊）：独立保守纯判定 decideChatTicket（仅 A/B/C 三类 + ready + 无交付信号 + 类型合规才短路）；
        // 返回不可闲聊时落回下方原 runHardGate → submit 基线路径（全局 decideCodeGate/runHardGate 零改动）。
        const gOpts = deps.gateOpts || {};
        const loadedP = gOpts.profiles ? { rules: [], ...gOpts.profiles } : loadGateProfiles(env);
        const chatManagedRoots = Array.isArray(gOpts.managedRoots) && gOpts.managedRoots.length ? gOpts.managedRoots : loadedP.managedRoots;
        const chatDec = decideChatTicket({
          ticket, envLike: env, curObjectType: cur?.object_type || null, cfgObjectType: cfg.objectType || null, dir: product.dir,
          lastReport, lastAssignment: lastA, productPr: product.pr,
          chatBaselineHeadSha: chatBaselineShaAtStart, baseHeadTrusted: gOpts.baseHeadTrusted !== false,
          managedRoots: Array.isArray(chatManagedRoots) ? chatManagedRoots : [],
          ...(typeof gOpts.chatGitRunner === 'function' ? { gitRunner: gOpts.chatGitRunner } : {}),
        });
        if (chatDec.chat) {
          const sR = await s1aStatusRead(rec.taskId); if (!sR.ok) return httpReadFail(sR);
          const writeChatBackoff = () => {
            rec.chatReplyFailCount = (Number(rec.chatReplyFailCount) || 0) + 1;
            rec.chatReplyNextAt = nowFn() + Math.min(30 * 60 * 1000, 60 * 1000 * Math.pow(2, Math.min(8, rec.chatReplyFailCount - 1)));
            rec.chatReplyAttemptKey = reportFingerprint(ticket);
            rec.chatReplyAttemptHeadSha = readHeadShaNow();
            persistRec(st, cfg, ticket.id, rec, deps);
          };
          // R4 建议 2：首次读到的 cancelled 可能是运维/其它流程先前取消（非本轮本桥发起），绝不直接冒充 chat_reply；
          // 并发取消幂等仅在下方本桥 transition 抛错后的 catch 复读严格 === 'cancelled' 时成立。
          let chatProceedDone = false;
          if (sR.value === null || sR.value === undefined || sR.value === '') {
            // I-3：s1a 任务 404/空状态绝不 transition、绝不落 chat_reply_done，走退避失败路径
            writeChatBackoff();
            console.error(`[station-bridge] 对话票 s1a 任务状态为空/不存在（task=${rec.taskId}），未取消未落 chat_reply_done（退避重试，failCount=${rec.chatReplyFailCount}）`);
            return {
              ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId,
              stage: 'chat_reply_task_missing', code: 'CHAT_REPLY_TASK_MISSING', retryable: true, nextAt: rec.chatReplyNextAt,
              object_ref: product.objectRef, main_state: curState,
              reason: '对话票 s1a 任务读取为空（404/task missing），未落 chat_reply_done，退避后重试',
            };
          }
          if (!TERMINAL_S1A.has(sR.value)) {
            let cancelErr = null;
            try {
              if (taskW) await taskW.transition(rec.taskId, 'cancelled', { request_id: nextTaskReqId('chat-reply:cancelled'), reason: 'chat_reply' });
              else {
                // R4 建议 1：off 直连 task-writer 失败可能返回 { ok:false, error } 而不抛错，必须与抛错走同一退避/复读路径
                const trRet = getTaskWriter().transition(rec.taskId, 'cancelled', { env, actor: `bot:${cfg.mainBot}`, reason: 'chat_reply' });
                if (trRet && typeof trRet === 'object' && trRet.ok === false) {
                  const trErr = new Error(String(trRet.error?.message || 'off transition returned ok:false'));
                  trErr.code = trRet.error?.code || 'CHAT_REPLY_CANCEL_FAILED';
                  throw trErr;
                }
              }
            } catch (e) { cancelErr = e; }
            if (cancelErr) {
              // 并发幂等：transition 抛错立刻复读一次；仅当复读严格 === 'cancelled' 才视为幂等成功
              const againR = await s1aStatusRead(rec.taskId);
              if (againR.ok && againR.value === 'cancelled') {
                chatProceedDone = true;
              } else {
                writeChatBackoff();
                console.error(`[station-bridge] 对话票 s1a 取消失败（退避重试，failCount=${rec.chatReplyFailCount}）：${String(cancelErr?.message || cancelErr).slice(0, 200)}`);
                return {
                  ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId,
                  stage: 'error', code: cancelErr?.code || againR?.code || 'CHAT_REPLY_CANCEL_FAILED',
                  retryable: true, reason: `对话票 s1a 取消失败（未落 chat_reply_done，退避后重试）：${String(cancelErr?.message || cancelErr).slice(0, 200)}`,
                };
              }
            } else {
              chatProceedDone = true;
            }
          }
          if (chatProceedDone) {
            rec.step = 'chat_reply_done';
            rec.chatReplyKey = reportFingerprint(ticket);
            rec.chatReplyVer = curVer;
            rec.chatReplyHeadSha = readHeadShaNow();
            rec.chatReplyFailCount = 0;
            rec.chatReplyNextAt = 0;
            persistRec(st, cfg, ticket.id, rec, deps);
            return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId, stage: 'chat_reply', object_ref: product.objectRef, main_state: curState };
          }
          // I-3 / R4 建议 2：sR.value 为初始已 cancelled 或 done/failed 等终态 → 不冒充 chat_reply、不写 chat_reply_done，跳出短路继续走下方基线 runHardGate → submit
        }

        const toOrgs = ontology.actions?.get?.('submit')?.to_orgs || [];
        const envLike = deps.s1aEnv || process.env;
        const reviewer = nonEmpty(envLike.STATION_BRIDGE_REVIEWER) ? envLike.STATION_BRIDGE_REVIEWER.trim() : null;
        const toOrg = toOrgs.includes(orgId) ? orgId : (reviewer && toOrgs.includes(reviewer) ? reviewer : null);
        if (toOrg === null) {
          // 发起人不在 submit.to_orgs 且未配置合法 reviewer：不跨人兜底 submit、不建跨人 approval、不发审批卡
          // (7/15) setResult：on 走 HTTP，off 原直连
          const skippedReviewPayload = makeResultPayload(ticket, product, lastReport.summary, {
            report_state: lastReport.state,
            review_skipped: '发起人不在 submit.to_orgs 且未配置合法验收人',
            ...(rec.prUrl ? { pr: rec.prUrl } : {}),
          });
          if (taskW) await taskW.setResult(rec.taskId, skippedReviewPayload, { request_id: nextTaskReqId('skipped-review:result') });
          else getTaskWriter().setResult(rec.taskId, skippedReviewPayload, { env });
          persistRec(st, cfg, ticket.id, rec, deps);
          return {
            ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId,
            stage: 'skipped_reviewer_not_in_ontology',
            reason: '发起人 org 不在本体 submit.to_orgs 内且未配置合法 reviewer，保留对象状态且不跨人送审',
            object_ref: product.objectRef, main_state: curState,
          };
        }

        // 送审前硬门禁（STATION_HARD_GATE=off 紧急回退旧行为，但仍只看最新 assignment ready 防线）
        const hardGateOn = String(env.STATION_HARD_GATE ?? 'on').trim().toLowerCase() !== 'off';
        if (hardGateOn) {
          const fp = reportFingerprint(ticket);
          const headBefore = readHeadShaNow();
          const isGitDir = headBefore !== null;
          const curHeadSha = headBefore || null;
          const cacheHeadOk = !isGitDir || (Boolean(curHeadSha) && rec.gateCheckedHeadSha === curHeadSha);
          if (fp && rec.lastCheckedReportKey === fp && rec.lastGateVerdict && cacheHeadOk) {
            // 同一报告指纹去重：10s 轮询不重复跑门禁、不重复累加 reworkCount、不重复调官方 retry
            if (rec.lastGateVerdict.kind === 'fail') {
              await emitBridgeSpans(gateSpanEvents(rec.lastGateVerdict.gate || gateInfo, rec.lastGateVerdict.stage, fp), lfCtx, deps);
              persistRec(st, cfg, ticket.id, rec, deps);
              return {
                ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId,
                stage: rec.lastGateVerdict.stage || 'gate_failed_blocked', object_ref: product.objectRef,
                main_state: curState, gate: gateInfo, reworkCount: rec.reworkCount || 0, deduped: true,
              };
            }
            gateInfo = rec.lastGateVerdict.gate;
          } else {
            const objType = cur?.object_type || resolveObjectType(ticket, env);
            const runGate = deps.runHardGate || runHardGate;
            const injectedBase = nonEmpty(deps.gateOpts?.baseHeadSha) ? deps.gateOpts.baseHeadSha : null;
            const g = runGate(objType, ticket, product.dir, {
              ...(deps.gateOpts || {}), envLike: env,
              repoName: rec.targetRepo || undefined,
              baseHeadSha: priorBaseHeadSha || injectedBase,
              baseHeadTrusted: Boolean(priorBaseHeadSha || injectedBase),
              cursorLost: priorSyncSeen && !priorBaseHeadSha,
            });
            gateInfo = (g && ['pass', 'fail', 'skipped_readonly'].includes(g.status)) ? g : { status: 'fail', checks: [], reason: '门禁执行器返回非法结构（fail-closed）' };
            if (isGitDir) {
              const headAfter = readHeadShaNow();
              if (headBefore && headAfter && headBefore === headAfter) {
                rec.gateCheckedHeadSha = headAfter;
              } else {
                rec.gateCheckedHeadSha = null;
                persistRec(st, cfg, ticket.id, rec, deps);
                return {
                  ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId,
                  stage: 'gate_stale_head', code: 'GATE_STALE_HEAD', object_ref: product.objectRef,
                  main_state: curState, gate: gateInfo,
                  reason: '门禁执行前后 HEAD 不一致或不可读，本次门禁结果失效（不 submit 不 push 不重派）',
                };
              }
            }
            if (gateInfo.status === 'fail') {
              const gR = await s1aGateStateRead(rec.taskId); if (!gR.ok) return httpReadFail(gR); const s1aGate = gR.value;
              const cursorRework = Number.isInteger(rec.reworkCount) ? rec.reworkCount : null;
              const recoveredRework = cursorRework !== null ? cursorRework : s1aGate.reworkCount;
              // 游标丢失 lastCheckedReportKey 且 s1a 已有失败重派计数：同报告（或无法排除同报告）不再自动 retry，直接止损
              const lostCursorGuard = cursorRework === null && !nonEmpty(rec.lastCheckedReportKey) && recoveredRework >= 1
                && (!s1aGate.lastCheckedReportKey || s1aGate.lastCheckedReportKey === fp);
              rec.reworkCount = recoveredRework + 1;
              const suggestedCode = gateInfo.reason_code || (objType === 'rule-change' ? 'ONTO_CONFLICT' : 'TESTS_FAIL');
              const officialRetryable = isOfficialRetryable(ticket);
              const attemptRetry = rec.reworkCount <= 2 && officialRetryable && !lostCursorGuard;
              const retryReceipt = attemptRetry
                ? await callDshRetry(ticket.id, { baseUrl: deps.dshRetryBase || env.STATION_DSH_RETRY_BASE, fetchImpl: deps.fetch, cookie: deps.dshCookie || env.DSH_PANEL_COOKIE })
                : null;
              const retriedOk = Boolean(attemptRetry && retryReceipt?.ok);
              const blockReason = retriedOk ? null : (lostCursorGuard ? 'cursor_lost_prior_rework_guard' : (!officialRetryable ? 'official_retry_unsupported' : (rec.reworkCount > 2 ? 'rework_limit_exceeded' : 'official_retry_failed')));
              // (8/15) setResult：on 走 HTTP，off 原直连
              const gateFailPayload = makeResultPayload(ticket, product, lastReport.summary, {
                report_state: lastReport.state,
                gate: gateInfo,
                reason_code: suggestedCode,
                reworkCount: rec.reworkCount,
                lastCheckedReportKey: fp,
                rework_exhausted: !retriedOk,
                ...(rec.prUrl ? { pr: rec.prUrl } : {}),
                ...(retryReceipt ? { retry: retryReceipt } : {}),
                ...(blockReason ? { rework_block_reason: blockReason } : {}),
              });
              if (taskW) await taskW.setResult(rec.taskId, gateFailPayload, { request_id: nextTaskReqId('gate-fail:result') });
              else getTaskWriter().setResult(rec.taskId, gateFailPayload, { env });
              if (!retriedOk) {
                const gsR = await s1aStatusRead(rec.taskId); if (!gsR.ok) return httpReadFail(gsR); const curS = gsR.value;
                if (curS && !TERMINAL_S1A.has(curS) && curS !== 'blocked') {
                  try {
                    // (9/15) transition：on 走 HTTP，off 原直连
                    if (taskW) await taskW.transition(rec.taskId, 'blocked', { request_id: nextTaskReqId('gate-fail:blocked'), reason: `hard gate fail ${suggestedCode}: ${blockReason}` });
                    else getTaskWriter().transition(rec.taskId, 'blocked', { env, actor: `bot:${cfg.mainBot}`, reason: sanitizeTaskReason(`hard gate fail ${suggestedCode}: ${blockReason}`) });
                  } catch { /* 状态机/CHECK 不允许 blocked 时保持状态，result 已写 rework_exhausted:true */ }
                }
                // RP26-K03：blocked 落定后通知注入钩子建草（缺省 undefined 整段跳过；钩子异常一律吞掉，不阻断桥主流程）。
                const onBlockedHook = typeof deps.onBlocked === 'function' ? deps.onBlocked : null;
                if (onBlockedHook) {
                  try { await onBlockedHook({ taskId: rec.taskId, ticketId: ticket.id, reason: `hard gate fail ${suggestedCode}: ${blockReason}`, suggestedCode, blockReason, env }); } catch { /* 钩子失败不影响 blocked 结果 */ }
                }
                try {
                  await recordSeal({ subject: 'gate_decision', verdict: 'blocked', taskId: sessionId, detail: { ticket_id: ticket.id, task_id: rec.taskId, suggestedCode, blockReason } });
                } catch (e) { console.error('[station-bridge] seal 落链失败（gate_decision，不阻断主流程）:', String(e?.message || e).slice(0, 200)); }
              }
              const failStage = retriedOk ? 'gate_failed_rework' : 'gate_failed_blocked';
              rec.step = 'gate_blocked';
              rec.gateInfo = gateInfo;
              rec.lastCheckedReportKey = fp;
              rec.lastGateVerdict = { kind: 'fail', stage: failStage, gate: gateInfo };
              if (failStage === 'gate_failed_blocked') {
                await emitStationAlert('gate_blocked', { ticketId: ticket.id, repo: rec.targetRepo || 'unknown', stage: failStage, reasonCode: suggestedCode, checks: Array.isArray(gateInfo.checks) ? gateInfo.checks : [], detail: gateInfo.reason || '' }, 'gate-blocked:' + ticket.id + ':' + String(fp || '').slice(0, 12), { env, st, rec, nowMs: nowFn() }, deps);
              }
              await emitBridgeSpans(gateSpanEvents(gateInfo, failStage, fp), lfCtx, deps);
              persistRec(st, cfg, ticket.id, rec, deps);
              return {
                ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId,
                stage: failStage, object_ref: product.objectRef, main_state: curState,
                gate: gateInfo, reworkCount: rec.reworkCount, reason_code: suggestedCode,
                ...(retryReceipt ? { retry: retryReceipt } : {}),
              };
            }
            rec.gateInfo = gateInfo;
            rec.lastCheckedReportKey = fp;
            rec.lastGateVerdict = { kind: gateInfo.status, gate: gateInfo };
            persistRec(st, cfg, ticket.id, rec, deps);
          }
          if (gateInfo && gateInfo.status !== 'fail') {
            await emitBridgeSpans(gateSpanEvents(gateInfo, null, fp), lfCtx, deps);
          }
        }
        // PR 发布步（档位 1：仅 STATION_PR_MODE=github 且门禁 pass；skipped_readonly 无代码提交直接送审；off 完全不执行）
        const prModeGithub = String(env.STATION_PR_MODE || 'off').trim().toLowerCase() === 'github';
        if (prModeGithub && (!hardGateOn || (gateInfo && gateInfo.status === 'pass'))) {
          const expectedBranch = (() => {
            const nm = ticket.execution && typeof ticket.execution.name === 'string' ? ticket.execution.name.trim() : '';
            if (!nm) return null;
            try { return branchForName(nm); } catch { return null; }
          })();
          const nowMs = nowFn();
          if (rec.targetRepoError || !expectedBranch || !rec.targetRepo) {
            await emitStationAlert('pr_publish_blocked', { ticketId: ticket.id, repo: rec.targetRepo || 'unknown', stage: 'pr_publish_blocked', reasonCode: 'BRANCH_OR_REPO_INVALID', detail: rec.targetRepoError || '无法确定目标仓或 bot/<name> 分支' }, 'pr-blocked:' + ticket.id, { env, st, rec, nowMs }, deps);
            persistRec(st, cfg, ticket.id, rec, deps);
            return {
              ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId,
              stage: 'pr_publish_blocked', code: 'BRANCH_OR_REPO_INVALID', object_ref: product.objectRef, main_state: curState,
            };
          }
          // PR 步前置：worktree 当前分支须为 bot/<name>。DSH fork 票（DSH wake() 以 agent/<name> 复活）或尚未迁移到 bot/ 的
          // worktree 若硬走 publisher，会因 BRANCH_MISMATCH 进入 pr_publish_failed 退避且 step=pr_publish_pending 永不 submit。
          // 分支不符 → 记日志跳过 PR 步（含退避检查），直接走原 submit 路径：不置 pending、不告警、不改 rec。
          // Pre-flight: the worktree must sit on bot/<name>. A DSH fork ticket revived on agent/<name>
          // (or any worktree not yet migrated) would hit BRANCH_MISMATCH → pr_publish_failed backoff with
          // step=pr_publish_pending and never submit. On mismatch log and fall through to submit untouched.
          const curBranch = nonEmpty(product.dir) ? runGitReadOnly(['branch', '--show-current'], product.dir) : { ok: false, out: '' };
          const branchMismatch = !(curBranch.ok && curBranch.out === expectedBranch);
          if (branchMismatch) {
            console.log(`[station-bridge] PR 步跳过：分支 ${curBranch.out || '(不可读/detached)'} 非 ${expectedBranch}（fork 票或未迁移）· ticket=${ticket.id}`);
          }
          if (!branchMismatch) {
            if (rec.nextPublishAt && nowMs < rec.nextPublishAt) {
              persistRec(st, cfg, ticket.id, rec, deps);
              return {
                ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId,
                stage: 'pr_publish_backoff', code: 'PR_PUBLISH_BACKOFF', nextPublishAt: rec.nextPublishAt, object_ref: product.objectRef, main_state: curState,
              };
            }

            let reuseCachedPr = false;
            if (rec.publishedHeadSha && rec.prUrl && nonEmpty(product.dir)) {
              const hCur = runGitReadOnly(['rev-parse', 'HEAD'], product.dir);
              if (hCur.ok && hCur.out && hCur.out === rec.publishedHeadSha) {
                publishPrUrl = rec.prUrl;
                reuseCachedPr = true;
              }
            }

            if (!reuseCachedPr) {
              const baseForPub = priorBaseHeadSha || (nonEmpty(deps.gateOpts?.baseHeadSha) ? deps.gateOpts.baseHeadSha : null);
              let pub = null;
              if (!baseForPub) {
                pub = { ok: false, code: 'NO_TRUSTED_BASE', reason: '缺少可信 baseHeadSha，拒绝把当前 HEAD 当基线' };
              } else {
                try {
                  const pubFn = deps.publishPullRequest || publishPullRequest;
                  pub = await pubFn({
                    dir: product.dir,
                    repoName: rec.targetRepo,
                    owner: env.STATION_GITHUB_OWNER || DEFAULT_GITHUB_OWNER,
                    branchName: expectedBranch,
                    baseSha: baseForPub,
                    gate: hardGateOn && gateInfo ? gateInfo : { status: 'pass', scope: 'gate_off', checks: [] },
                    summary: lastReport.summary,
                    title: '[PR] ' + String(ticket.title || expectedBranch).slice(0, 80),
                    ticketId: ticket.id,
                    envLike: env,
                    managedRoots: deps.gateOpts?.managedRoots || undefined,
                    expectedHeadSha: rec.gateCheckedHeadSha,
                  });
                } catch (e) {
                  pub = { ok: false, code: 'PR_PUBLISH_ERROR', reason: String(e?.message || e).slice(0, 200) };
                }
              }

              if (pub && pub.ok && (pub.status === 'published' || nonEmpty(pub.prUrl))) {
                const pubHeadOk = nonEmpty(pub.headSha) && /^[0-9a-f]{40}$/i.test(pub.headSha) && pub.headSha === rec.gateCheckedHeadSha;
                if (!pubHeadOk) {
                  rec.gateCheckedHeadSha = null;
                  rec.lastCheckedReportKey = null;
                  delete rec.lastGateVerdict;
                  rec.prUrl = null;
                  rec.publishedHeadSha = null;
                  // (10/15) setResult：on 走 HTTP，off 原直连
                  const prMismatchPayload = makeResultPayload(ticket, product, lastReport.summary, {
                    prPublish: { ok: false, code: 'PUBLISH_HEAD_MISMATCH' },
                  });
                  if (taskW) await taskW.setResult(rec.taskId, prMismatchPayload, { request_id: nextTaskReqId('pr-head-mismatch:result') });
                  else getTaskWriter().setResult(rec.taskId, prMismatchPayload, { env });
                  await emitStationAlert('pr_publish_blocked', { ticketId: ticket.id, repo: rec.targetRepo || 'unknown', stage: 'pr_publish_head_changed', reasonCode: 'PUBLISH_HEAD_MISMATCH', detail: 'publisher 返回的 headSha 与门禁钉死 HEAD 不一致或缺失，拒绝送审' }, 'pr-head-mismatch:' + ticket.id, { env, st, rec, nowMs: nowMs }, deps);
                  persistRec(st, cfg, ticket.id, rec, deps);
                  return {
                    ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, stage: 'pr_publish_head_changed',
                    code: 'PUBLISH_HEAD_MISMATCH', object_ref: product.objectRef, main_state: curState,
                  };
                }
              }

              if (pub && pub.ok && pub.status === 'no_changes') {
                publishNoChanges = true;
              } else if (pub && pub.ok && nonEmpty(pub.prUrl)) {
                rec.prUrl = pub.prUrl;
                rec.prNumber = pub.prNumber || null;
                rec.publishedHeadSha = nonEmpty(pub.headSha) ? pub.headSha : (nonEmpty(product.dir) ? (runGitReadOnly(['rev-parse', 'HEAD'], product.dir).out || rec.publishedHeadSha || null) : (rec.publishedHeadSha || null));
                rec.publishAttempts = 0;
                delete rec.nextPublishAt;
                publishPrUrl = rec.prUrl;
                persistRec(st, cfg, ticket.id, rec, deps);
              } else {
                const pubCode = (pub && pub.code) || 'PR_PUBLISH_ERROR';
                const pubReason = sanitizeOutboundText(String((pub && pub.reason) || ''), { maxChars: 200 }).text;
                rec.publishAttempts = (Number.isInteger(rec.publishAttempts) ? rec.publishAttempts : 0) + 1;
                rec.nextPublishAt = nowMs + Math.min(15 * 60 * 1000, 60 * 1000 * Math.pow(2, Math.min(10, rec.publishAttempts - 1)));
                // (11/15) setResult：on 走 HTTP，off 原直连
                const prFailPayload = makeResultPayload(ticket, product, lastReport.summary, {
                  prPublish: { ok: false, code: pubCode, reason: pubReason },
                  ...(rec.prUrl ? { pr: rec.prUrl } : {}),
                });
                if (taskW) await taskW.setResult(rec.taskId, prFailPayload, { request_id: nextTaskReqId('pr-publish-fail:result') });
                else getTaskWriter().setResult(rec.taskId, prFailPayload, { env });
                await emitStationAlert('pr_publish_failed', { ticketId: ticket.id, repo: rec.targetRepo || 'unknown', stage: 'pr_publish_failed', reasonCode: pubCode, detail: pubReason }, 'pr-fail:' + ticket.id, { env, st, rec, nowMs }, deps);
                rec.step = 'pr_publish_pending';
                persistRec(st, cfg, ticket.id, rec, deps);
                return {
                  ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId,
                  stage: 'pr_publish_failed', code: pubCode, object_ref: product.objectRef, main_state: curState,
                };
              }
            }
          }
        }

        if (rec.step === 'gate_blocked') delete rec.step;

        // K-09：SPLIT 块剥离（开关默认关；非精确 '1' 一律关，关时 summary 原文逐字透传）
        let splitBody = lastReport.summary;
        let splitSplits = [];
        let splitParseFailed = false;
        if (env.STATION_SUBTASK_SPAWN_ENABLED === '1' && lastReport && typeof lastReport.summary === 'string') {
          const ex = extractSplit(lastReport.summary);
          splitBody = ex.body;
          splitSplits = ex.splits;
          splitParseFailed = lastReport.summary.includes('<<<SPLIT') && ex.splits.length === 0;
        }
        const bridgeCtx = { bot_id: cfg.mainBot, domain_id: domainId, task_id: rec.taskId, dsh_session_id: sessionId };
        // 挂起人审钩子只挂在 off 直连 ctx 上：HTTP-on 时 submit 走服务端 handoff（挂起/发卡由服务端做），且 wdb 为 null 不得被此闭包引用
        if (!httpOn && askHoldEnabled(env)) {
          bridgeCtx.gateHold = (input) => gateHoldFn(wdb, input, { now: () => Date.now(), sendHoldCard: createHoldCardSender(wdb) });
          bridgeCtx.askHold = true;
        }
        const submitSummaryText = publishNoChanges ? `${splitBody}（本次无新提交代码 PR）` : splitBody;
        const useGateSummary = Boolean(gateInfo && (hardGateOn || publishPrUrl));
        const approvalSummaryText = useGateSummary ? summaryWithGate(gateInfo, submitSummaryText, publishPrUrl || undefined) : String(submitSummaryText).slice(0, 500);
        const submitArgs = {
          object_ref: product.objectRef, action_id: 'submit', to: toOrg,
          verdict: 'pass', expected_version: curVer,
          summary: approvalSummaryText,
        };
        const h = httpOn
          ? await http.handoff({ ...submitArgs, task_id: rec.taskId, dsh_session_id: sessionId }, { asBot: true })
          : await handoffFn(wdb, ontology, bridgeCtx, submitArgs);
        if (h.ok && h.state === 'pending' && h.hold_id) {
          rec.step = 'gate_held';
          rec.gateHoldId = h.hold_id;
          persistRec(st, cfg, ticket.id, rec, deps);
          await emitBridgeSpans([{ ticketId: ticket.id, taskId: rec.taskId, sessionId, objectRef: product.objectRef, name: 'gate_hold_created', status: 'pass', metadata: { input: { hold_id: h.hold_id, object_ref: product.objectRef } }, dedupeHint: `gate-hold-created:${h.hold_id}`, startTimeMs: stableEventMs('gate-hold-created:'), endTimeMs: stableEventMs('gate-hold-created:') }], lfCtx, deps);
          return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, stage: 'gate_held', hold_id: h.hold_id, object_ref: product.objectRef };
        }
        if (!h.ok && h.state === 'expired') {
          persistRec(st, cfg, ticket.id, rec, deps);
          await emitBridgeSpans([{ ticketId: ticket.id, taskId: rec.taskId, sessionId, objectRef: product.objectRef, name: 'gate_hold_expired', status: 'blocked', metadata: { hold_id: h.hold_id }, dedupeHint: `gate-hold-expired:${h.hold_id}`, startTimeMs: stableEventMs('gate-hold-expired:'), endTimeMs: stableEventMs('gate-hold-expired:') }], lfCtx, deps);
          return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, stage: 'gate_blocked_submit', code: 'GATE_HOLD_EXPIRED', reason: h.reason, retryable: true, object_ref: product.objectRef };
        }
        if (!h.ok) {
          const gEvFail = stableEventMs('gate-decision:submit:fail');
          await emitBridgeSpans([{
            ticketId: ticket.id, taskId: rec.taskId, sessionId, objectRef: product.objectRef,
            name: 'gate_decision', status: 'blocked',
            metadata: { gate_action_id: 'submit', gate_object_type: 'ticket', gate_ok: false, gate_code: h.error?.code ?? null },
            dedupeHint: `gate-decision:submit:fail:${rec.taskId || ticket.id}`,
            startTimeMs: gEvFail, endTimeMs: gEvFail,
          }], lfCtx, deps);
          persistRec(st, cfg, ticket.id, rec, deps);
          return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, stage: 'gate_blocked_submit', code: h.error?.code, reason: h.error?.message, retryable: h.error?.retryable, object_ref: product.objectRef };
        }
        {
          const gEvMs = stableEventMs('gate-decision:submit');
          await emitBridgeSpans([{
            ticketId: ticket.id, taskId: rec.taskId, sessionId, objectRef: product.objectRef,
            name: 'gate_decision', status: h.ok ? 'pass' : 'blocked',
            metadata: { gate_action_id: 'submit', gate_object_type: 'ticket', gate_ok: Boolean(h.ok), gate_code: h.error?.code ?? null },
            dedupeHint: `gate-decision:submit:${rec.taskId || ticket.id}`,
            startTimeMs: gEvMs, endTimeMs: gEvMs,
          }], lfCtx, deps);
        }
        // K-09：派生子单（失败不阻断 submit；spec 正文不进 span/日志）
        if (env.STATION_SUBTASK_SPAWN_ENABLED === '1') {
          const spawnEvts = [];
          if (splitParseFailed) spawnEvts.push({ ticketId: ticket.id, taskId: rec.taskId, sessionId, objectRef: product.objectRef, name: 'split_parse_failed', status: 'warn', metadata: { input: { reason: 'malformed_split_block' } }, dedupeHint: `split-parse:${rec.taskId || ticket.id}`, startTimeMs: stableEventMs('split-parse:'), endTimeMs: stableEventMs('split-parse:') });
          if (splitSplits.length > 0) {
            try {
              const spawnRes = httpSpawn
                ? await spawnFromSplitHttp(httpSpawn, { rootObjectRef: product.objectRef, domainId, splits: splitSplits, creatorOrgId: orgId })
                : await spawnFromSplit(wdb, { taskId: rec.taskId, ticketId: ticket.id, objectRef: product.objectRef, domainId, rootObjectRef: product.objectRef, splits: splitSplits, now: nowFn(), botId: cfg.mainBot });
              for (const s of spawnRes.spawned) spawnEvts.push({ ticketId: ticket.id, taskId: rec.taskId, sessionId, objectRef: product.objectRef, name: 'subtask_spawned', status: 'pass', metadata: { input: { subtask_id: s.subtask_id, assignee: s.assignee, budget: s.budget } }, dedupeHint: `subtask:${s.subtask_id}`, startTimeMs: stableEventMs('subtask:' + s.subtask_id), endTimeMs: stableEventMs('subtask:' + s.subtask_id) });
              if (spawnRes.dropped > 0) spawnEvts.push({ ticketId: ticket.id, taskId: rec.taskId, sessionId, objectRef: product.objectRef, name: 'split_dropped', status: 'pass', metadata: { input: { count: spawnRes.dropped } }, dedupeHint: `split-dropped:${rec.taskId || ticket.id}`, startTimeMs: stableEventMs('split-drop:'), endTimeMs: stableEventMs('split-drop:') });
              if (spawnRes.skipped) spawnEvts.push({ ticketId: ticket.id, taskId: rec.taskId, sessionId, objectRef: product.objectRef, name: 'subtask_spawn_skipped', status: 'skipped', metadata: { reason: spawnRes.skipped }, dedupeHint: `subtask-skip:${rec.taskId || ticket.id}`, startTimeMs: stableEventMs('subtask-skip:'), endTimeMs: stableEventMs('subtask-skip:') });
            } catch (e) {
              spawnEvts.push({ ticketId: ticket.id, taskId: rec.taskId, sessionId, objectRef: product.objectRef, name: 'subtask_spawn_failed', status: 'error', metadata: { code: String(e?.message || e).slice(0, 120) }, dedupeHint: `subtask-spawn-fail:${rec.taskId || ticket.id}`, startTimeMs: stableEventMs('subtask-fail:'), endTimeMs: stableEventMs('subtask-fail:') });
            }
          }
          if (spawnEvts.length) await emitBridgeSpans(spawnEvts, lfCtx, deps);
        }
        // 此处（submitted 出口）**不挂** worktree 清理，原因：票尚未 ended，worker 可能 rework；
        // 且 PR 回环 L2658/2675/2721 要回读 product.dir（rev-parse HEAD / publishPullRequest dir 校验）。
        // 清理统一挂「票 ended」：history 块 / person-stop / failed_done / 上方 DF2 submitted 补位，四处同口径。
        rec.step = 'submitted';
        rec.submittedTo = toOrg;
        newSubmit = true;
        try {
          await recordSeal({ subject: 'handoff_submitted', verdict: 'pass', taskId: sessionId, detail: { ticket_id: ticket.id, task_id: rec.taskId, approvalHash: crypto.createHash('sha256').update(approvalSummaryText).digest('hex') } });
        } catch (e) { console.error('[station-bridge] seal 落链失败（handoff_submitted，不阻断主流程）:', String(e?.message || e).slice(0, 200)); }
        if (lfActive) {
          const subMs = stableEventMs(`submitted:${rec.taskId || ticket.id}`, reportMs());
          await emitBridgeSpans([{
            ticketId: ticket.id, taskId: rec.taskId, sessionId, objectRef: product.objectRef,
            name: 'submitted', status: 'submitted',
            approvalHash: crypto.createHash('sha256').update(approvalSummaryText).digest('hex'),
            toOrg, ...(rec.prUrl ? { prUrl: rec.prUrl } : {}),
            summary: lastReport.summary, dedupeHint: rec.lastCheckedReportKey || rec.taskId || ticket.id,
            startTimeMs: subMs, endTimeMs: subMs,
          }], lfCtx, deps);
        }
      }

      // 彻底失败收口（ticket 已 ended 且最新报告非成功）：s1a 落 failed，不起 approval 送审
      if (rec.dispatched && ticket.ended && lastEnded && !reportGood && rec.step !== 'submitted') {
        // (12/15) setResult：on 走 HTTP，off 原直连
        const failedResultPayload = makeResultPayload(ticket, product, lastReport?.summary ?? null, { report_state: lastReport?.state ?? null, ended: ticket.ended });
        if (taskW) await taskW.setResult(rec.taskId, failedResultPayload, { request_id: nextTaskReqId('failed:result') });
        else getTaskWriter().setResult(rec.taskId, failedResultPayload, { env });
        const sfR = await s1aStatusRead(rec.taskId); if (!sfR.ok) return httpReadFail(sfR); const sf = sfR.value;
        if (sf && !TERMINAL_S1A.has(sf)) {
          // (13/15) transition：on 走 HTTP，off 原直连
          if (taskW) await taskW.transition(rec.taskId, 'failed', { request_id: nextTaskReqId('failed:transition'), reason: 'DSH ended with failed/blocked report' });
          else getTaskWriter().transition(rec.taskId, 'failed', { env, actor: `org:${orgId}`, reason: sanitizeTaskReason('DSH ended with failed/blocked report') });
        }
        // 防重进守卫：进入终态前记 prevStep，已是终态则不再重跑 cleanup
        const prevStep = rec.step;
        rec.step = 'failed_done';
        await emitStationAlert('worker_failed', { ticketId: ticket.id, repo: rec.targetRepo || 'unknown', stage: 'failed_done', reasonCode: 'TESTS_FAIL', detail: lastReport?.summary || 'worker 未给出摘要' }, 'worker-fail:' + ticket.id + ':' + String(reportFingerprint(ticket) || '').slice(0, 12), { env, st, rec, nowMs: nowFn() }, deps);
        persistRec(st, cfg, ticket.id, rec, deps);
        // 票结清 DSH worktree（0232 §一）：同步 spawnSync，口径与理由同 history 块（不用 setImmediate）
        if (prevStep !== 'history_done' && prevStep !== 'cancelled' && prevStep !== 'failed_done') {
          try { (deps.cleanupEndedWorktree || cleanupEndedWorktree)(ticket.id, { log: (m) => console.log(`[worktree-cleanup] ${m}`) }); } catch { /* 清理尽力而为 */ }
        }
        return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId, stage: 'failed_done', object_ref: product.objectRef };
      }

      // 报告非 ready 收口（report.state==='blocked'，或 ticket 带 attention 且 report.state 非 ready）：
      // 主仓对象仍 assigned 时把 s1a 任务落 blocked（off 直连 / on HTTP 写口，同硬门禁 blocked 形制），游标记 report_blocked；
      // 不跑门禁 / 不 submit。之后每轮 sync 在写状态机前早退（stage:'report_blocked_held'），不再重复 dispatched 空转。
      const rawReport = lastA?.report && typeof lastA.report === 'object' ? lastA.report : null;
      const reportState = nonEmpty(rawReport?.state) ? String(rawReport.state).trim() : null;
      const reportReadyState = reportState === 'ready' || reportState === 'completed';
      const ticketAttention = ticket.attention;
      const hasAttention = (Array.isArray(ticketAttention) && ticketAttention.length > 0)
        || (typeof ticketAttention === 'string' && ticketAttention.trim() !== '')
        || (Boolean(ticketAttention) && typeof ticketAttention === 'object' && !Array.isArray(ticketAttention) && Object.keys(ticketAttention).length > 0);
      const reportBlocked = reportState === 'blocked' || (hasAttention && reportState !== null && !reportReadyState);
      if (rec.dispatched && curState === 'assigned' && reportBlocked) {
        if (rec.step === 'report_blocked') {
          return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId, stage: 'report_blocked_held', object_ref: product.objectRef, main_state: curState };
        }
        const rbR = await s1aStatusRead(rec.taskId); if (!rbR.ok) return httpReadFail(rbR); const rbCur = rbR.value;
        const rbReason = `DSH report ${reportState || 'unknown'}${hasAttention ? ' with attention' : ''}`;
        const rbReasonSafe = sanitizeTaskReason(rbReason);
        if (rbCur && !TERMINAL_S1A.has(rbCur) && rbCur !== 'blocked') {
          try {
            // 状态机/CHECK 不允许 blocked 时保持状态；仍落游标避免下轮重复写
            if (taskW) await taskW.transition(rec.taskId, 'blocked', { request_id: nextTaskReqId('report-blocked:blocked'), reason: rbReason });
            else getTaskWriter().transition(rec.taskId, 'blocked', { env, actor: `bot:${cfg.mainBot}`, reason: rbReasonSafe });
          } catch { /* 保持现状态 */ }
        }
        rec.step = 'report_blocked';
        persistRec(st, cfg, ticket.id, rec, deps);
        return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId, stage: 'report_blocked', code: reportState === 'blocked' ? 'REPORT_BLOCKED' : 'REPORT_NOT_READY_ATTENTION', object_ref: product.objectRef, main_state: curState };
      }

      const liveCurState = newSubmit ? 'pending_sign' : curState;
      if (rec.step === 'submitted') {
        // (14/15) setResult：on 走 HTTP，off 原直连
        const submittedResultPayload = makeResultPayload(ticket, product, lastReport?.summary ?? null, {
          ...(gateInfo ? { gate: gateInfo } : {}),
          ...(rec.prUrl ? { pr: rec.prUrl } : {}),
        });
        if (taskW) await taskW.setResult(rec.taskId, submittedResultPayload, { request_id: nextTaskReqId('submitted:result') });
        else getTaskWriter().setResult(rec.taskId, submittedResultPayload, { env });
        const sR = await s1aStatusRead(rec.taskId); if (!sR.ok) return httpReadFail(sR); const s = sR.value;
        if (s && !TERMINAL_S1A.has(s) && s !== 'awaiting_human') {
          // (15/15) transition：on 走 HTTP，off 原直连
          if (taskW) await taskW.transition(rec.taskId, 'awaiting_human', { request_id: nextTaskReqId('submitted:awaiting_human'), reason: 'DSH report submitted; awaiting human sign' });
          else getTaskWriter().transition(rec.taskId, 'awaiting_human', { env, actor: `bot:${cfg.mainBot}`, reason: sanitizeTaskReason('DSH report submitted; awaiting human sign') });
        }
      }

      // 自动发飞书审批卡（仅针对成功 report 且尚未通知过的 approval；token 与接收人均取 approval.signer_org_id 本人）
      let cardNotified = null;
      if (rec.step === 'submitted' && reportGood) {
        let ap = null;
        if (httpOn) { const r = await httpRead(() => http.readApproval({ target_id: rec.taskId, pendingOnly: true })); ap = r.ok ? r.value : null; }
        else ap = wdb.prepare('SELECT approval_id, signer_org_id FROM approval WHERE target_id = ? AND outcome IS NULL ORDER BY seq DESC LIMIT 1').get(rec.taskId);
        // HTTP 模式下不本地签 t1、不直连库：P3 起走 POST /v1/approval/:id/notify 由服务端代发（off 仍原 notifyApproval）
        if (ap && rec.cardSentFor !== ap.approval_id && !deps.skipCard && (!httpOn || httpNotify)) {
          const cardChat = ap.signer_org_id === orgId ? feishuChatId(ticket) : null;
          cardNotified = httpNotify
            ? await notifyApprovalHttp(httpNotify, { approvalId: ap.approval_id, chatId: cardChat })
            : await notifyApproval(wdb, { approvalId: ap.approval_id, chatId: cardChat, baseUrl: deps.consoleUrl || 'http://127.0.0.1:8787' });
          if (cardNotified?.ok) rec.cardSentFor = ap.approval_id;
        }
      }

      persistRec(st, cfg, ticket.id, rec, deps);
      return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId, ...instField(), stage: rec.step === 'chat_reply_done' ? 'chat_reply_superseded_held' : (rec.step || (rec.dispatched ? 'dispatched' : 'created')), object_ref: product.objectRef, main_state: liveCurState, ...(gateInfo ? { gate: gateInfo } : {}), card_notified: cardNotified?.ok ?? undefined };
    } catch (err) {
      // 写侧确定性失败冷却（绝不改 rec.step，只写独立 hold 字段；其余异常一律原样重抛，由 syncAll / pollRound 既有 catch 收敛）：
      // ① 仅 makeHttpTaskWriter 标记 taskMissing===true（上游 r.error.message 精确为「task 不存在」）的已派发任务 404；
      //    告警按票**一次性**（rec.httpTaskAlerted===true 即不再 emit）：卡 B 给的 30 分钟冷却到期后同一票再失败，
      //    shouldEmitAlert 的 cooldown 也到期 → 此前会重复告警。冷却仍照常续期（hold 逻辑不动）。
      if (httpOn && httpHoldMs > 0 && err?.code === 'NOT_FOUND' && err?.taskMissing === true && rec.dispatched && rec.taskId) {
        if (rec.httpTaskAlerted === true) {
          // 已告警过：只续冷却，不再 emit（下同，不 return 以保持 rec/persist 口径一致）
        } else {
          // emit 前先查 task_link：有行 = 任务在中心库、只是不在 s1a 表（DSH 工单非 board 任务），桥调 /v1/task/:id 天然 404。
          // 读不到（403/网络/无行）按原逻辑告警。kind 保持 http_task_404（不新开 kind 以免影响 daemon /_held$/ 等过滤）。
          let taskLinkRow = null;
          if (typeof http?.readTaskLink === 'function' && sessionId) {
            try { taskLinkRow = await http.readTaskLink(sessionId); } catch { taskLinkRow = null; }
          }
          const linked = Boolean(taskLinkRow && typeof taskLinkRow === 'object' && taskLinkRow.task_id);
          // detail 不重复「无需处理」——hint 行说清动作，detail 只讲事实。
          // linked 分支带专属 hint：任务不在 s1a 表，冷却到期重试必然再 404，默认 hint「自动重试」对它是误导；
          // 无行/读不到分支不传 hint，回落 ALERT_HINTS.http_task_404（自动重试口径不变）。
          const detail = linked
            ? '任务在中心库但不在 s1a 表（DSH 工单非 board 任务）'
            : '桥调任务接口返回不存在';
          const hint = linked ? '该票为 DSH 工单非 board 任务，桥已停止跟进，无需处理。' : undefined;
          try {
            await emitStationAlert('http_task_404', { ticketId: ticket.id, repo: rec.targetRepo || 'unknown', stage: 'http_task_404', reasonCode: 'NOT_FOUND', detail, hint }, 'http-task-404:' + ticket.id, { env, st, rec, nowMs: nowFn() }, deps);
          } catch { /* 告警失败不影响冷却落盘 */ }
          rec.httpTaskAlerted = true;
        }
        rec.httpHoldKind = 'task_not_found';
        rec.httpHoldUntil = nowFn() + httpHoldMs;
        rec.httpHoldCode = 'NOT_FOUND';
        persistRec(st, cfg, ticket.id, rec, deps);
        return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId, org_id: orgId ?? null, stage: 'http_task_404', code: 'NOT_FOUND', reason: 's1a task 写口 404（中心无此任务），进入静默冷却' };
      }
      // ② 写侧 httpForbidden===true（asLib PERMISSION_DENIED 来自 HTTP 403）进 no_grant 冷却；tokenProvider status:0 错无此标记不冷却
      if (httpOn && httpHoldMs > 0 && err?.code === 'PERMISSION_DENIED' && err?.httpForbidden === true) {
        rec.httpHoldKind = 'no_grant';
        rec.httpHoldUntil = nowFn() + httpHoldMs;
        rec.httpHoldCode = 'PERMISSION_DENIED';
        persistRec(st, cfg, ticket.id, rec, deps);
        return { ticket: ticket.id, session_id: sessionId, task_id: rec.taskId ?? null, org_id: orgId ?? null, stage: 'rejected_no_grant', code: 'IDENTITY_NO_GRANT', reason: 'HTTP 写口 403 无权限，进入静默冷却' };
      }
      throw err;
    } finally {
      // 持久 outbox 统一兜底冲刷：终态/已 submitted/早退各分支只要 outbox 有滞留项就尝试补发（lfActive 且内部自带退避检查）
      if (lfActive && Array.isArray(rec.langfuseOutbox) && rec.langfuseOutbox.length) {
        await emitBridgeSpans([], { env, rec, st, cfg, ticketId: ticket.id }, deps);
      }
      if (closeW && wdb) wdb.close();
    }
  } finally {
    if (closeMain && mainDb) mainDb.close();
  }
}

/**
 * RP-30 P1 R1-04：syncTicket 统一出口包装。
 * 分区模式（instanceId 非空）下，全部分支（含身份未映射 / 无授权 / 早退 / 错误等）返回对象统一带 `instance`；
 * 遗留模式（instanceId 空串）逐字不加该键，保遗留输出形状不变。内部闭包返回（httpRead 等）不经本出口，不受影响。
 */
export async function syncTicket(ticket, deps = {}) {
  const cfg = normalizeCfg(deps && deps.cfg);
  const res = await syncTicketInner(ticket, deps);
  if (nonEmpty(cfg.instanceId) && res && typeof res === 'object' && !Array.isArray(res) && res.instance === undefined) {
    res.instance = cfg.instanceId;
  }
  return res;
}

/**
 * 发审批通知卡（不是签字！）：用主仓官方 issueToken 给 signer 签通知 token，调正规 HTTP POST /v1/card。
 * 卡片由 sendCard 生成同意/拒绝按钮与 nonce，最终 sign 仍由人亲手点击触发。
 */
export async function notifyApproval(db, { approvalId, chatId = null, baseUrl = 'http://127.0.0.1:8787' }) {
  // 回环 http 严格闸先于 DB 查询与 issueToken：非回环/带凭据/非 http/坏 URL 一律拒发，不签 t1 也不发请求
  let baseUrlSafe = null;
  try {
    const u = new URL(typeof baseUrl === 'string' ? baseUrl.trim() : '');
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]')
      && u.username === '' && u.password === '') {
      baseUrlSafe = u.toString().replace(/\/+$/, '');
    }
  } catch { /* 落入下方统一拒绝 */ }
  if (!baseUrlSafe) return { ok: false, reason: 'baseUrl 仅允许回环 http' };

  // RP-30 FIX-3（R1-03）：离线 identity 解析按 approval 本域；无域 / 无本域行 fail-closed，不回落无域查询。
  // 真实 schema.sql：approval.domain_id NOT NULL；旧最小测试 stub 若未建该列，按遗留单域旧口径（仅兼容 stub，非真实库行为）。
  const apCols = db.prepare('PRAGMA table_info(approval)').all().map((c) => c.name);
  const apHasDomain = apCols.includes('domain_id');
  const ap = apHasDomain
    ? db.prepare('SELECT signer_org_id, outcome, domain_id FROM approval WHERE approval_id = ?').get(approvalId)
    : db.prepare('SELECT signer_org_id, outcome FROM approval WHERE approval_id = ?').get(approvalId);
  if (!ap || ap.outcome !== null) return { ok: false, reason: 'approval 不存在或已决' };
  const apDomain = apHasDomain ? (ap.domain_id ?? null) : null;
  let idRow;
  if (apHasDomain) {
    if (!nonEmpty(apDomain)) return { ok: false, reason: 'signer 无本域 feishu identity' };
    idRow = db.prepare("SELECT im_userid FROM identity WHERE org_id = ? AND im_source = 'feishu' AND domain_id = ? AND retired_at IS NULL ORDER BY length(im_userid) DESC LIMIT 1").get(ap.signer_org_id, apDomain);
  } else {
    // legacy 最小 stub（无 domain_id 列）：遗留单域口径，旧行为逐字不变
    idRow = db.prepare("SELECT im_userid FROM identity WHERE org_id = ? AND im_source = 'feishu' AND retired_at IS NULL ORDER BY length(im_userid) DESC LIMIT 1").get(ap.signer_org_id);
  }
  if (!idRow) return { ok: false, reason: apHasDomain ? 'signer 无本域 feishu identity' : 'signer 无 feishu identity' };
  const tok = apHasDomain
    ? issueToken(db, { im_source: 'feishu', im_userid: idRow.im_userid, domain_id: apDomain })
    : issueToken(db, { im_source: 'feishu', im_userid: idRow.im_userid });
  if (!tok?.ok || !tok.token) return { ok: false, reason: 'issueToken 未返回 token' };
  const body = chatId ? { approval_id: approvalId, receive_id: chatId } : { approval_id: approvalId };
  try {
    const res = await fetch(`${baseUrlSafe}/v1/card`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tok.token}` },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    });
    // 禁跟跳：300..399 直接按失败返回，绝不把 Authorization 头带去 Location 目标
    if (res.status >= 300 && res.status < 400) return { ok: false, status: res.status, code: 'UNEXPECTED_REDIRECT' };
    const j = await res.json();
    return res.ok && j.ok ? { ok: true, messageId: j.message_id ?? j.messageId ?? null } : { ok: false, status: res.status, code: j.code ?? null };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e) };
  }
}

/**
 * RP27-P3 审批卡通知 HTTP 版（开关 on）：POST /v1/approval/:id/notify 由服务端代发（不签 t1、不直连库）。
 * 回执形状对齐 notifyApproval { ok:true, messageId } / { ok:false, code?|reason? }；永不抛（失败吞成回执，不阻断桥主流程）。
 */
async function notifyApprovalHttp(client, { approvalId, chatId = null } = {}) {
  try {
    // RP-30 P2（U-2）：确定性 request_id（同审批单 + 同接收人同键；缺省发本人落 `self`）
    const body = { approval_id: approvalId, request_id: `notify:${approvalId}:${chatId || 'self'}` };
    if (chatId) body.chat_id = chatId;
    const r = await client.notifyApproval(body);
    if (r && r.ok === true) return { ok: true, messageId: r.message_id ?? null };
    return { ok: false, code: r?.error?.code ?? null };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e).slice(0, 200) };
  }
}

export async function syncAll(cfg = DEFAULTS, opts = {}) {
  const cfgN = normalizeCfg(cfg);
  const limit = opts.limit ?? null;
  const deps = opts.deps || {};
  const db = new DatabaseSync(cfgN.dshDb, { readOnly: true });
  let rows;
  try {
    rows = db.prepare('SELECT value FROM ticket ORDER BY rowid').all();
  } finally { db.close(); }
  if (limit) rows = rows.slice(0, limit);
  const out = [];
  for (const r of rows) {
    let t = null;
    try {
      t = JSON.parse(r.value);
    } catch (e) {
      out.push({ ticket: null, stage: 'error', code: 'INVALID_TICKET_JSON', reason: String(e?.message || e).slice(0, 200) });
      continue;
    }
    // RP-30 P1（U-1 按域分区）：分区模式下非本域工单不接走、不落账、不发卡；遗留模式（instanceId 空）不过滤，行为逐字不变
    if (nonEmpty(cfgN.instanceId)) {
      const td = ticketDomain(t);
      if (td !== null && td !== cfgN.domainId) {
        out.push({ ticket: t && typeof t === 'object' ? (t.id ?? null) : null, stage: 'skipped', code: 'DOMAIN_NOT_MINE', ...(nonEmpty(cfgN.instanceId) ? { instance: cfgN.instanceId } : {}) });
        continue;
      }
    }
    try {
      out.push(await syncTicket(t, { cfg: cfgN, ...deps }));
    } catch (e) {
      out.push({ ticket: t && typeof t === 'object' ? (t.id ?? null) : null, stage: 'error', code: e?.code || 'SYNC_TICKET_ERROR', reason: String(e?.message || e).slice(0, 200) });
    }
  }
  return out;
}

/**
 * CLI 旗标解析：`--daemon` / `--once` 无值（布尔）；`--dsh-db` / `--state` / `--console-db` 带值；未知旗标、旗标缺值 → 抛（CLI 入口退 2 用法错）。
 * 此前把 argv 当「步进 2」的键值对遍历：`--daemon --state /x` 里 `--daemon` 把 `--state` 当成自己的值吞掉，
 * `--state /x` 整对丢失，statePath 静默回落缺省位（游标错位触发 cursorLost 路径）。
 * `--once` 为 README 既有的单轮自检写法（不带 --daemon 本就单轮），显式收下、不视为未知旗标。
 */
export function parseCliArgs(argv) {
  const optOverrides = {};
  const KEY = { '--dsh-db': 'dshDb', '--state': 'statePath', '--console-db': 'consoleDb' };
  let daemon = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--daemon') { daemon = true; continue; }
    if (a === '--once') { continue; }
    if (Object.hasOwn(KEY, a)) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error(`旗标 ${a} 缺值`);
      optOverrides[KEY[a]] = v;
      i += 1;
      continue;
    }
    throw new Error(`未知旗标：${a}`);
  }
  return { opt: { ...DEFAULTS, ...optOverrides }, daemon };
}

// CLI 入口：--once 跑一轮退出；--daemon 常驻轮询（systemd 用）；--dsh-db / --state / --console-db 可覆盖
if (import.meta.url === `file://${process.argv[1]}`) {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`用法错：${e?.message || e}\n用法：ledger-bridge.mjs [--daemon | --once] [--dsh-db <path>] [--state <path>] [--console-db <path>]`);
    process.exit(2);
  }
  const { opt, daemon } = parsed;
  // O-15 G-1：daemon/CLI 启动路径真实装配 `onBlocked`（blocked 草稿落读数/通知）；
  // env 缺 SOFAGENT_S1A_BIN 时适配器回 NOT_CONFIGURED，不抛、不阻断桥主流程。
  const bridgeDeps = { onBlocked: makeOnBlockedFromEnv(process.env) };
  const runOnce = async () => {
    const r = (await pollRound({ opt, envLike: process.env, deps: bridgeDeps })).results;
    for (const x of r) { if (/_held$/.test(String(x.stage || ''))) continue; process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), ...x }) + '\n'); }
  };
  if (daemon) {
    const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
    process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), event: 'daemon_start', poll_ms: opt.pollMs }) + '\n');
    for (;;) {
      try { await runOnce(); } catch (e) {
        console.error('ledger-bridge round error:', e?.message || e);
        if (nonEmpty(process.env.STATION_ALERT_CHAT_ID) && String(process.env.STATION_ALERT_ENABLED ?? 'on').trim().toLowerCase() !== 'off') {
          const now = Date.now();
          const d = shouldEmitAlert(daemonAlertState, 'daemon-round', now);
          if (d.send) {
            sendFeishuTextAlert(buildAlertText({ kind: 'daemon_error', ticketId: 'round', repo: 'bridge', stage: 'round_error', detail: String(e?.message || '').slice(0, 300), suppressedOverflow: d.suppressedOverflow }), {
              envLike: process.env, chatId: process.env.STATION_ALERT_CHAT_ID,
            }).catch(() => {});
          }
        }
      }
      await sleep(opt.pollMs);
    }
  } else {
    runOnce().catch((e) => { console.error('ledger-bridge failed:', e?.stack || e); process.exit(1); });
  }
}

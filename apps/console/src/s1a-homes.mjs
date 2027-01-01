/**
 * apps/console/src/s1a-homes.mjs · RP-30 P3 多 S1A home 路由（域 → home 映射单一真源）
 *
 * 中心 Console 持有「域 → s1a home 目录」映射：任务读写口按工单归属域解析到对应 s1a 库；
 * 无映射配置时全部回落 cfg s1aHome → env SOFAGENT_S1A_HOME → S1A_HOME → 中心部署位（单实例零偏离）。
 * 配置非法 fail-closed（抛错，不静默回落缺省 home）。本件无外部依赖。
 */
import path from 'node:path';

/** 缺省 S1A home（中心部署位；与 task-http.mjs / edge-http.mjs 既有回落口径一致） */
export const DEFAULT_S1A_HOME = '/var/lib/sofagent/s1a';

/** 多 home 映射 env 键名（JSON 字符串，形如 {"d1":"/var/lib/s1a","d2":"/var/lib/s1a-2"}） */
export const S1A_HOMES_ENV_KEY = 'SOFAGENT_S1A_HOMES';
/** 控制字符 / NUL 闸（含 U+0000 与 DEL） */
const CTRL_RE = /[\x00-\x1f\x7f]/;

function failParse(reason) {
  throw new Error(`${S1A_HOMES_ENV_KEY} 配置非法：${reason}（fail-closed，不回落缺省 home）`);
}

/** 归一 home 目录：posix normalize + 去尾斜杠（根 `/` 保留）；不做空串/绝对路径二次校验 */
function normHome(home) {
  let h = path.posix.normalize(home);
  if (h.length > 1) h = h.replace(/\/+$/, '');
  return h;
}

/**
 * 解析域 → home 映射。raw 可为：
 *  - JSON 字符串（env SOFAGENT_S1A_HOMES）；
 *  - 普通对象（域 → home 目录）；
 *  - Map（域 → home 目录，与普通对象走同一套 fail-closed 校验）；
 *  - null / undefined → 空 Map。
 * 非法（坏 JSON / 非对象 / 数组 / 空值 / 非字符串 / 控制字符 / NUL / 非绝对路径 / 重复域键）一律抛错，不静默回落。
 * @param {unknown} raw 配置原值
 * @returns {Map<string, string>} 域 → home（键 trim、值已归一）
 */
export function parseS1aHomes(raw) {
  if (raw === null || raw === undefined) return new Map();
  let obj = raw;
  if (typeof raw === 'string') {
    let parsed;
    try { parsed = JSON.parse(raw); } catch (e) { failParse(`JSON 解析失败：${String(e?.message || e).slice(0, 120)}`); }
    obj = parsed;
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) failParse('须为 JSON 对象（域 → home 目录映射）');
  const homes = new Map();
  const entries = obj instanceof Map ? [...obj.entries()] : Object.entries(obj);
  for (const [domainId, home] of entries) {
    const key = String(domainId).trim();
    if (key === '') failParse('域标识为空串');
    if (typeof home !== 'string') failParse(`域 ${key} 的 home 须为字符串`);
    const trimmed = home.trim();
    if (trimmed === '') failParse(`域 ${key} 的 home 为空串`);
    if (CTRL_RE.test(trimmed)) failParse(`域 ${key} 的 home 含控制字符 / NUL`);
    if (!trimmed.startsWith('/')) failParse(`域 ${key} 的 home 须为绝对路径（不以 / 开头）：${trimmed}`);
    if (homes.has(key)) failParse(`域键重复：${key}（同一域不得配置多个 home，last-wins 静默覆盖不允许）`);
    homes.set(key, normHome(trimmed));
  }
  return homes;
}

/** 取生效映射：显式配置非空则用显式；显式为空映射（{} / 空 Map / JSON "{}"）视为未配置，继续读 env 映射；env 亦空则空 Map */
function resolveHomes(s1aHomes, env) {
  const homes = parseS1aHomes(s1aHomes);
  if (homes.size === 0) return parseS1aHomes(env[S1A_HOMES_ENV_KEY]);
  return homes;
}

/** 回落链：cfg s1aHome → env.SOFAGENT_S1A_HOME → env.S1A_HOME → DEFAULT_S1A_HOME（各取 trim 后非空者，值归一） */
function fallbackHome({ s1aHome, env = process.env }) {
  const chain = [s1aHome, env.SOFAGENT_S1A_HOME, env.S1A_HOME, DEFAULT_S1A_HOME];
  for (const v of chain) { const t = typeof v === 'string' ? v.trim() : ''; if (t !== '') return normHome(t); }
  return DEFAULT_S1A_HOME;
}

/**
 * 解析单域 home：domainId 命中映射 → 映射 home；否则按回落链取缺省 home。
 * @param {string} domainId 工单归属域
 * @param {{ s1aHome?: string|null, s1aHomes?: Map|object|string|null, env?: NodeJS.ProcessEnv }} opts
 *   s1aHomes 可为 Map / 对象 / JSON 串，一律经 parseS1aHomes 同一套 fail-closed 校验
 * @returns {string} 已归一的 home 绝对路径
 */
export function resolveS1aHome(domainId, { s1aHome, s1aHomes, env = process.env } = {}) {
  const homes = resolveHomes(s1aHomes, env);
  if (typeof domainId === 'string' && domainId.trim() !== '') {
    const key = domainId.trim();
    if (homes.has(key)) return homes.get(key);
  }
  return fallbackHome({ s1aHome, env });
}

/**
 * 候选 home 有序去重列表：先按 domains 排序去重逐个解析，再追加缺省回落 home（均按归一值去重）。
 * 返回数组长度 ≥1；无配置时只含缺省 home（与改前逐字一致）。
 * @param {Iterable<string>} domains 归属域集合
 * @param {object} opts 同 resolveS1aHome
 * @returns {string[]} 候选 home 有序列表（归一值）
 */
export function candidateHomes(domains, opts = {}) {
  const uniq = [...new Set((Array.isArray(domains) ? domains : []).filter((d) => typeof d === 'string' && d.trim() !== ''))].sort();
  const homes = [];
  for (const d of uniq) {
    const h = resolveS1aHome(d, opts);
    if (!homes.includes(h)) homes.push(h);
  }
  const def = fallbackHome(opts);
  if (!homes.includes(def)) homes.push(def);
  return homes;
}

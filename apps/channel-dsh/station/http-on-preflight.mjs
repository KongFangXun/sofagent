#!/usr/bin/env node
/**
 * http-on-preflight.mjs · RP28-P0 开 on 前置只读自检（不开 on、不改生产）
 *
 * 只读纪律：不写任何文件；全脚本只发两个 GET：`<base>/healthz` 与 `<base>/v1/ontology/meta`，
 * 无任何 POST/PUT/PATCH/DELETE。env 文件不可读、中心不可达、本地本体缺失均按对应项 fail-closed，
 * 不崩、不打印令牌/密钥/任何 env 值（digest 与 STATION_BRIDGE_HTTP 读数除外）。
 *
 * 输出：stdout 单行 JSON `{ ok, checks: { <13 键> } }`，每项 `{ ok, detail }`；
 * 退出码 0 = 十三项全过，3 = 有未过。开 `STATION_BRIDGE_HTTP=1` 属 L1 人工签核，本脚本只读数不参与判定。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createConsoleHttpClient, assertLoopbackBase, ConsoleHttpError } from '../../channel-dsh/src/console-http-client.mjs';
import { readOntologyMeta, ontologyMetaMatches, ONTOLOGY_DIGEST_ALG } from '../../console/src/ontology-meta.mjs';
import { isValidInstanceId, ENV_BRIDGE_INSTANCE, ENV_BRIDGE_DOMAIN } from '../../bridge/src/instance-id.mjs';
import { parseS1aHomes } from '../../console/src/s1a-homes.mjs';

/** org 票所需 scope 闭集（9 项；board:read/board:write 属 RP-28 P2 引入的最终口径） */
const REQUIRED_ORG_SCOPES = [
  'object:create',
  'handoff:write',
  'task:write',
  'seal:write',
  'task:read',
  'collab:read',
  'collab:write',
  'board:read',
  'board:write',
];

const DEFAULT_ENV_FILE = '/etc/sofagent/env';
const DEFAULT_ONTOLOGY_PATH = '/opt/sofagent/ontology/export.json';

/** 固定十三项 check 键名（兜底形状也必须保持这十三键，不得另起 fallback 键）；前 10 项为既有口径，后 3 项为 RP-30 多实例扩项 */
const CHECK_KEYS = [
  'env_file', 't3_token', 't3_bot_token', 'token_scopes', 'station_bridge_http',
  'env_keys', 'center_healthz', 'center_ontology_meta', 'local_ontology_meta', 'ontology_digest_match',
  'instance_partition', 's1a_homes', 'domain_isolation',
];

/** 解析 env 文件（KEY=VALUE；忽略空行与 # 注释；值剥一层成对同引号）；不可读回 { readable:false, vars:{} } */
function parseEnvFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { readable: false, vars: {} };
  }
  const vars = {};
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = rawLine.indexOf('=');
    if (eq < 0) continue;
    const key = rawLine.slice(0, eq).trim();
    if (!key) continue;
    let value = rawLine.slice(eq + 1).trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    vars[key] = value;
  }
  return { readable: true, vars };
}

/** 解析 t3 三段式票：payload 为 base64url(JSON)，scope 须为数组；不验签、不回显票值 */
function parseTicket(token) {
  if (typeof token !== 'string' || token.trim() === '') return { ok: false, reason: '缺失' };
  const t = token.trim();
  if (!t.startsWith('t3.')) return { ok: false, reason: '格式不符' };
  const parts = t.split('.');
  if (parts.length !== 3 || parts.some((p) => p === '')) return { ok: false, reason: '格式不符' };
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: '格式不符' };
  }
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.scope)) return { ok: false, reason: '格式不符' };
  return { ok: true, payload };
}

/** 取非空键值（多别名按序回落；不回显值） */
function nonEmpty(env, names) {
  for (const name of names) {
    const v = env[name];
    if (typeof v === 'string' && v.trim() !== '') return name;
  }
  return null;
}

/** 顶层异常兜底：固定十三键 checks 形状（异常码填入每项 detail；不另起 fallback 键），供 CLI catch 与单测复用 */
export function fallbackChecks(errorCode) {
  return Object.fromEntries(CHECK_KEYS.map((k) => [k, { ok: false, detail: errorCode }]));
}

/**
 * 跑一次预检（进程内可调用；不直接动 process.exit）。
 * opts: { envFile?: env 文件路径（缺省 process.env.SOFAGENT_ENV_FILE，再缺省 DEFAULT_ENV_FILE），
 *         overrides?: 叠到 process.env 之上的键值（测试注入基址/令牌用） }
 * 返回 { exitCode, output, checks }；output 为单行 JSON 字符串。
 */
export async function runPreflight(opts = {}) {
  const { envFile, overrides = {} } = opts;
  const envFilePath = envFile
    ?? (typeof process.env.SOFAGENT_ENV_FILE === 'string' && process.env.SOFAGENT_ENV_FILE.trim() !== ''
      ? process.env.SOFAGENT_ENV_FILE.trim()
      : DEFAULT_ENV_FILE);
  const parsed = parseEnvFile(envFilePath);
  // 有效 env：文件可读时 process.env → overrides → env 文件键值（文件缺键回落 process.env）；
  // 文件不可读 → 有效 env 为空（只留 overrides 测试注入），依赖 env 的检查项全部按缺失判，不回落 process.env
  const effective = parsed.readable
    ? { ...process.env, ...overrides, ...parsed.vars }
    : { ...overrides };

  const checks = {};
  const put = (key, result) => { checks[key] = { ok: Boolean(result.ok), detail: String(result.detail) }; };

  // 1. env_file：可读且解析出 ≥1 个键值（detail 只写路径与键数，不含值）
  const envKeyCount = Object.keys(parsed.vars).length;
  put('env_file', parsed.readable && envKeyCount >= 1
    ? { ok: true, detail: `${envFilePath} · 键数 ${envKeyCount}` }
    : { ok: false, detail: `env 文件不可读或为空（${envFilePath}）` });

  // 2/3. 双令牌存在性与形态（detail 只写状态，不含票值或任一段）
  const orgRaw = effective.SOFAGENT_T3_TOKEN || '';
  const botRaw = effective.SOFAGENT_T3_BOT_TOKEN || '';
  const orgTicket = parseTicket(orgRaw);
  const botTicket = parseTicket(botRaw);
  put('t3_token', orgTicket.ok ? { ok: true, detail: '存在' } : { ok: false, detail: orgTicket.reason });
  put('t3_bot_token', botTicket.ok ? { ok: true, detail: '存在' } : { ok: false, detail: botTicket.reason });

  // 4. token_scopes：org 票 payload.scope 覆盖 9 项固定清单
  if (!orgTicket.ok) {
    put('token_scopes', { ok: false, detail: 'org 票不可解析' });
  } else {
    const actual = [...new Set(orgTicket.payload.scope)].sort();
    const missing = REQUIRED_ORG_SCOPES.filter((s) => !actual.includes(s));
    put('token_scopes', missing.length === 0
      ? { ok: true, detail: `实际: ${actual.join(', ')}` }
      : { ok: false, detail: `实际: ${actual.join(', ')}；缺: ${missing.join('/')}` });
  }

  // 5. station_bridge_http：读数项，恒 ok:true（开 on 属 L1 人工，不参与全过判定）
  const bridgeRaw = effective.STATION_BRIDGE_HTTP;
  const bridgeValue = typeof bridgeRaw === 'string' && bridgeRaw.trim() !== '' ? bridgeRaw.trim() : '未设';
  put('station_bridge_http', { ok: true, detail: bridgeValue });

  // 6. env_keys：SOFAGENT_API_BASE / s1a home / seal bin 非空 + 至少一个 FEISHU_ 前缀键非空（detail 不列值）
  const apiBaseName = nonEmpty(effective, ['SOFAGENT_API_BASE']);
  const homeName = nonEmpty(effective, ['S1A_HOME', 'SOFAGENT_S1A_HOME']);
  const sealName = nonEmpty(effective, ['SOFAGENT_SEAL_BIN', 'SEAL_BIN']);
  const feishuName = Object.keys(effective).find((k) => k.startsWith('FEISHU_') && typeof effective[k] === 'string' && effective[k].trim() !== '');
  const envKeyReport = [
    `SOFAGENT_API_BASE=${apiBaseName ? '存在' : '缺失'}`,
    `${homeName || 'S1A_HOME'}=${homeName ? '存在' : '缺失'}`,
    `${sealName || 'SEAL_BIN'}=${sealName ? '存在' : '缺失'}`,
    `FEISHU_*=${feishuName ? `存在(${feishuName})` : '缺失'}`,
  ];
  put('env_keys', apiBaseName && homeName && sealName && feishuName
    ? { ok: true, detail: envKeyReport.join('，') }
    : { ok: false, detail: envKeyReport.join('，') });

  // 7. center_healthz：GET /healthz，不带 Authorization；200 且 JSON ok===true
  const apiBase = apiBaseName ? effective[apiBaseName].trim() : '';
  let centerHealth = { ok: false, detail: '缺键 SOFAGENT_API_BASE' };
  if (apiBase) {
    try {
      // 坏 URL（无法被 new URL 解析）先归 CONSOLE_HTTP_UNAVAILABLE，不误标回环闸拒
      let origin;
      try {
        origin = new URL(apiBase.replace(/\/+$/, '')).origin;
      } catch {
        throw new ConsoleHttpError('CONSOLE_HTTP_UNAVAILABLE', 'SOFAGENT_API_BASE 不是可解析 URL');
      }
      const healthUrl = origin + '/healthz';
      // 复用中心客户端同一回环闸：非回环基址 fail-closed，不发任何请求（与 meta 口同 code）
      assertLoopbackBase(origin);
      const res = await fetch(healthUrl, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(5000) });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { json = null; }
      centerHealth = res.status === 200 && json && json.ok === true
        ? { ok: true, detail: `HTTP ${res.status}` }
        : { ok: false, detail: `HTTP ${res.status}` };
    } catch (e) {
      // ConsoleHttpError（回环闸拒 / 基址非法 / 坏 URL）保留其 code；网络不可达 / 超时 / 未知异常统一
      // CONSOLE_HTTP_UNAVAILABLE（与 center_ontology_meta sibling 口径一致），拒连不再误标 API_BASE_NOT_LOOPBACK
      centerHealth = { ok: false, detail: e instanceof ConsoleHttpError ? (e.code || 'API_BASE_NOT_LOOPBACK') : 'CONSOLE_HTTP_UNAVAILABLE' };
    }
  }
  put('center_healthz', centerHealth);

  // 8. center_ontology_meta：复用中心客户端 getOntologyMeta（基址/令牌从有效 env 取；构造抛错归入本项）
  let remoteMeta = null;
  let centerMeta = { ok: false, detail: '未执行' };
  let client = null;
  try {
    client = createConsoleHttpClient({ env: effective, token: orgRaw, timeoutMs: 5000 });
  } catch (e) {
    centerMeta = { ok: false, detail: e?.code || 'CLIENT_MISSING' };
  }
  if (client) {
    try {
      remoteMeta = await client.getOntologyMeta();
      const digestOk = remoteMeta && /^sha256:[0-9a-f]{64}$/.test(remoteMeta.digest || '');
      if (digestOk && remoteMeta.digest_alg === ONTOLOGY_DIGEST_ALG) {
        centerMeta = { ok: true, detail: `digest=${remoteMeta.digest} alg=${remoteMeta.digest_alg}` };
      } else {
        centerMeta = { ok: false, detail: 'digest/alg 不符' };
      }
    } catch (e) {
      centerMeta = { ok: false, detail: e?.code || 'CONSOLE_HTTP_UNAVAILABLE' };
    }
  }
  put('center_ontology_meta', centerMeta);

  // 9. local_ontology_meta：复用 readOntologyMeta（ONTOLOGY_PATH，缺省 /opt/sofagent/ontology/export.json）
  let localMeta = null;
  const ontologyPath = effective.ONTOLOGY_PATH && effective.ONTOLOGY_PATH.trim() !== ''
    ? effective.ONTOLOGY_PATH.trim()
    : DEFAULT_ONTOLOGY_PATH;
  try {
    localMeta = readOntologyMeta(ontologyPath);
    put('local_ontology_meta', { ok: true, detail: `digest=${localMeta.digest}` });
  } catch (e) {
    put('local_ontology_meta', { ok: false, detail: e?.code || 'ONTOLOGY_NOT_FOUND' });
  }

  // 10. ontology_digest_match：复用 ontologyMetaMatches(local, remote)；任一侧缺失 → 无法对比
  if (!localMeta || !remoteMeta) {
    put('ontology_digest_match', { ok: false, detail: '无法对比' });
  } else {
    const matched = ontologyMetaMatches(localMeta, remoteMeta);
    put('ontology_digest_match', matched ? { ok: true, detail: '一致' } : { ok: false, detail: '不一致' });
  }

  // 11. instance_partition（RP-30 多实例）：STATION_BRIDGE_INSTANCE 未设/空 → 遗留单实例（detail 注明 legacy）；
  //     设了 → 实例标识须合法（instance-id.mjs 正则单源）且 STATION_BRIDGE_DOMAIN 非空；任一不满足 → not ok（点名哪一项，不回显值）。
  const instRaw = effective[ENV_BRIDGE_INSTANCE];
  const instValue = typeof instRaw === 'string' ? instRaw.trim() : '';
  const domainRaw = effective[ENV_BRIDGE_DOMAIN];
  const domainValue = typeof domainRaw === 'string' ? domainRaw.trim() : '';
  if (instValue === '') {
    put('instance_partition', { ok: true, detail: 'legacy（未设 STATION_BRIDGE_INSTANCE，遗留单实例）' });
  } else {
    const badReasons = [];
    if (!isValidInstanceId(instValue)) badReasons.push('实例标识非法（字符集/长度不符）');
    if (domainValue === '') badReasons.push('STATION_BRIDGE_DOMAIN 为空');
    put('instance_partition', badReasons.length === 0
      ? { ok: true, detail: '实例标识合法 · 域已配置' }
      : { ok: false, detail: badReasons.join('；') });
  }

  // 12. s1a_homes（RP-30 多 home）：SOFAGENT_S1A_HOMES 未设/空/空映射 → 遗留单 home（ok）；
  //     设了 → parseS1aHomes fail-closed 解析：抛错 → not ok（记「解析非法」+ 错误类别，不含原值）；
  //     解析成功 → 逐项 statSync 须为目录（异常 → not ok，点名域）；全过 → ok。
  const homesRaw = effective.SOFAGENT_S1A_HOMES;
  const homesValue = typeof homesRaw === 'string' ? homesRaw.trim() : '';
  if (homesValue === '') {
    put('s1a_homes', { ok: true, detail: 'legacy（未设 SOFAGENT_S1A_HOMES，遗留单 home）' });
  } else {
    let homes;
    try {
      homes = parseS1aHomes(homesValue);
    } catch (e) {
      const category = String(e?.message || e).replace(/：.*$/, '');
      put('s1a_homes', { ok: false, detail: `解析非法：${category}` });
      homes = null;
    }
    if (homes) {
      const nonDir = [];
      for (const [domainId, home] of homes) {
        let stat;
        try {
          stat = fs.statSync(home);
        } catch {
          nonDir.push(`${domainId}（不可读/不存在）`);
          continue;
        }
        if (!stat.isDirectory()) nonDir.push(`${domainId}（非目录）`);
      }
      put('s1a_homes', nonDir.length === 0
        ? { ok: true, detail: `${homes.size} 个域 home 均为目录` }
        : { ok: false, detail: `home 非目录：${nonDir.join('；')}` });
    }
  }

  // 13. domain_isolation（RP-30 按域隔离）：STATION_BRIDGE_DOMAIN 未设 → 单域遗留（ok，detail 注明）；
  //     设了 → 若 SOFAGENT_S1A_HOMES 设了，其映射必须含本域（不含 → not ok「本域无专属 home 映射」）；
  //     未设多 home → 单 home 遗留（ok）。域名属配置键可回显，不回显 home 路径以外的值。
  if (domainValue === '') {
    put('domain_isolation', { ok: true, detail: 'legacy（未设 STATION_BRIDGE_DOMAIN，单域遗留）' });
  } else if (homesValue === '') {
    put('domain_isolation', { ok: true, detail: 'legacy（单 home 遗留，未配多 home 映射）' });
  } else {
    let mapped = null;
    try {
      mapped = parseS1aHomes(homesValue);
    } catch {
      mapped = null;
    }
    if (mapped && mapped.has(domainValue)) {
      put('domain_isolation', { ok: true, detail: `域 ${domainValue} 有专属 home 映射` });
    } else {
      put('domain_isolation', { ok: false, detail: `本域 ${domainValue} 无专属 home 映射` });
    }
  }

  const allOk = Object.values(checks).every((c) => c.ok === true);
  return { exitCode: allOk ? 0 : 3, output: JSON.stringify({ ok: allOk, checks }), checks };
}

function invokedAsSelf() {
  if (!process.argv[1]) return false;
  const real = (p) => {
    try { return fs.realpathSync(p); } catch { return p; }
  };
  return real(path.resolve(process.argv[1])) === real(fileURLToPath(import.meta.url));
}

if (invokedAsSelf()) {
  // 直接跑本文件才起 CLI；被 import（自检/测试）时只拿 runPreflight
  main().catch((e) => {
    // 未预期异常：仍输出合法 JSON，退出码 3；兜底形状仍是固定十三键 checks（各自 {ok:false, detail:异常码}），
    // 不另起 fallback 键；异常文本不进 stdout/stderr
    const code = e?.code || 'INTERNAL';
    process.stdout.write(JSON.stringify({ ok: false, checks: fallbackChecks(code) }) + '\n');
    process.exitCode = 3;
  });
}

async function main() {
  const r = await runPreflight();
  process.stdout.write(r.output + '\n');
  process.exitCode = r.exitCode;
}

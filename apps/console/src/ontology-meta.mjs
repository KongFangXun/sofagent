// apps/console/src/ontology-meta.mjs · 本体版本指纹（RP-28 P1；Console 与远程桥共用本模块，单值算法）
//
// 算法（两侧同一函数、同一口径，写进回执）：
//   digest      = 'sha256:' + hex( SHA-256( UTF-8( canonicalJson(JSON.parse(export.json 原文)) ) ) )
//   digest_alg  = 'sha256-canonical-json-v1'
//   canonicalJson：对象键**递归**按 JS 默认字符串序（UTF-16 码元）升序；数组保持原序；
//     字符串/数字/布尔/null 用 JSON.stringify 字面量；分隔符只有 `,` 与 `:`，不带任何空白。
//   ⇒ 仅空白/键序不同的同一本体 → 同 digest；任一值、数组顺序、键名变化 → digest 变。
//   object_ids  = export.json 的 objects[].object_id（或 objects[].id）按声明顺序；updated_at 取 raw.updated_at，
//     缺省回落文件 mtime（ISO-8601，UTC）。
// 读取失败 / JSON 坏 / objects 缺 object_id → 抛 OntologyMetaError（不静默降级）。
import fs from 'node:fs';
import { createHash } from 'node:crypto';

export const ONTOLOGY_DIGEST_ALG = 'sha256-canonical-json-v1';

export class OntologyMetaError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OntologyMetaError';
    this.code = code;
  }
}

/** 规范化 JSON 文本（确定性：键递归排序、数组保序、无空白） */
export function canonicalJson(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(value)) throw new OntologyMetaError('ONTOLOGY_INVALID', '本体内容含非有限数字，无法规范化');
    return JSON.stringify(value);
  }
  if (t === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (t === 'object') {
    const keys = Object.keys(value).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  throw new OntologyMetaError('ONTOLOGY_INVALID', `本体内容含不支持的 JSON 值类型：${t}`);
}

/** 已解析本体正本 → digest（'sha256:' + 64 位小写 hex） */
export function ontologyDigest(raw) {
  let canon;
  try {
    canon = canonicalJson(raw);
  } catch (e) {
    throw e instanceof OntologyMetaError ? e : new OntologyMetaError('ONTOLOGY_INVALID', '本体内容无法规范化');
  }
  return 'sha256:' + createHash('sha256').update(canon, 'utf8').digest('hex');
}

function objectIdsOf(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.objects) || raw.objects.length === 0) {
    throw new OntologyMetaError('ONTOLOGY_INVALID', 'export.json 缺非空 objects 数组');
  }
  return raw.objects.map((o) => {
    const id = o && typeof o === 'object' ? (o.object_id ?? o.id) : null;
    if (typeof id !== 'string' || id.trim() === '') throw new OntologyMetaError('ONTOLOGY_INVALID', 'export.json objects 缺 object_id');
    return id;
  });
}

/** 已解析正本 → meta（updatedAt 为文件侧回落值，可省） */
export function metaFromRaw(raw, { updatedAt = null } = {}) {
  const digest = ontologyDigest(raw);
  const objectIds = objectIdsOf(raw);
  const rawUpdated = typeof raw.updated_at === 'string' && raw.updated_at.trim() !== '' ? raw.updated_at : null;
  return { digest, digest_alg: ONTOLOGY_DIGEST_ALG, object_ids: objectIds, updated_at: rawUpdated ?? updatedAt ?? null };
}

/** 从 export.json 文件读 meta（桥本地与 Console 启动装载共用同一读取口径） */
export function readOntologyMeta(file) {
  if (typeof file !== 'string' || file.trim() === '') throw new OntologyMetaError('ONTOLOGY_NOT_FOUND', '未给 ontology export.json 路径');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new OntologyMetaError('ONTOLOGY_NOT_FOUND', `读不到 ontology 文件（${e?.code ?? 'ERR'}）`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new OntologyMetaError('ONTOLOGY_INVALID', 'export.json 不是合法 JSON');
  }
  let mtime = null;
  try {
    mtime = fs.statSync(file).mtime.toISOString();
  } catch {
    mtime = null;
  }
  return metaFromRaw(raw, { updatedAt: mtime });
}

/**
 * 两侧是否同一本体版本（单值判据）：
 *   digest_alg 两侧都必须是 ONTOLOGY_DIGEST_ALG；digest 必须是 sha256:<64hex> 且逐字相等；
 *   object_ids 两侧都必须是数组且逐项相等（长度+顺序+值）；任一方非数组 → false（收紧，RP28-P1 第 2 轮）。
 * 任何缺字段 / alg 不符 / 非对象 → false（调用方据此 fail-closed）。
 */
export function ontologyMetaMatches(local, remote) {
  if (!local || !remote || typeof local !== 'object' || typeof remote !== 'object') return false;
  if (local.digest_alg !== ONTOLOGY_DIGEST_ALG || remote.digest_alg !== ONTOLOGY_DIGEST_ALG) return false;
  if (typeof local.digest !== 'string' || local.digest !== remote.digest) return false;
  if (!/^sha256:[0-9a-f]{64}$/.test(local.digest)) return false;
  if (!Array.isArray(local.object_ids) || !Array.isArray(remote.object_ids)) return false;
  if (local.object_ids.length !== remote.object_ids.length) return false;
  for (let i = 0; i < local.object_ids.length; i += 1) if (local.object_ids[i] !== remote.object_ids[i]) return false;
  return true;
}

/**
 * Console 侧：按已装载的 ontology 得版本 meta。
 *   · 常规（--ontology 从文件装载，ontology.source 即该文件）：读文件原文按单值算法算 digest；
 *   · 源不是可读文件（测试内联 buildOntology 等）：退到运行态投影，digest_alg 标 'sha256-runtime-json-v1'
 *     （与桥要求的 ONTOLOGY_DIGEST_ALG 不同 ⇒ ontologyMetaMatches 必为 false，桥 fail-closed 不误配）。
 * 永不抛：无法得出 meta 时回 null（路由回 503 ONTOLOGY_NOT_SET）。
 */
export function metaFromOntology(ontology) {
  if (!ontology || typeof ontology !== 'object') return null;
  const src = typeof ontology.source === 'string' ? ontology.source : '';
  if (src) {
    try {
      return readOntologyMeta(src);
    } catch {
      /* 源文件不可读：落到运行态投影 */
    }
  }
  try {
    const objects = ontology.objects instanceof Map ? [...ontology.objects.values()] : [];
    const actions = ontology.actions instanceof Map ? [...ontology.actions.values()] : [];
    if (objects.length === 0 || actions.length === 0) return null;
    const raw = {
      schema_version: ontology.schema_version ?? 1,
      objects: objects.map((o) => ({ object_id: o.object_id, name: o.name, states: [...(o.states ?? [])] })),
      actions: actions.map((a) => ({
        action_id: a.action_id, object_id: a.object_id ?? null, from_states: [...(a.from_states ?? [])],
        to_state: a.to_state, sign: a.sign === true, when: a.when,
        to_bots: [...(a.to_bots ?? [])], to_orgs: [...(a.to_orgs ?? [])],
      })),
      transitions: Array.isArray(ontology.transitions)
        ? ontology.transitions.map((t) => ({ object_id: t.object_id ?? null, action_id: t.action_id, from: t.from, to: t.to }))
        : [],
      reject_reasons: Array.isArray(ontology.reject_reasons) ? [...ontology.reject_reasons] : [],
      relations: ontology.relations instanceof Map ? [...ontology.relations.values()].map((r) => ({ ...r })) : [],
    };
    raw.objects.sort((a, b) => (a.object_id < b.object_id ? -1 : a.object_id > b.object_id ? 1 : 0));
    raw.actions.sort((a, b) => (a.action_id < b.action_id ? -1 : a.action_id > b.action_id ? 1 : 0));
    return { digest: ontologyDigest(raw), digest_alg: 'sha256-runtime-json-v1', object_ids: raw.objects.map((o) => o.object_id), updated_at: null };
  } catch {
    return null;
  }
}

#!/usr/bin/env node
/**
 * 候选判据部署预览/执行脚本（默认 dry-run 零写入）。
 * 安全边界：
 * - 绝不内置默认生产路径：必须显式给 --target-dir；默认只部署三条动作判据，不碰 EGRESS Q1。
 * - 绝不给生产代签：--apply 必须同时给人线下提供的 --signoff-file 与 --key-file（或环境变量指定的 key 路径）。
 * - 密码学闸：默认 HMAC-SHA256 常量时间验签（13 键）或 Ed25519 非对称公钥验签（14 键含 alg，服务器只放公钥），
 *   绑定目标目录 realpath、落盘文件名集合、候选包哈希、
 *   本次待入库十档阈值哈希 thresholds_sha256、目标库 realpath db_path、tenant_id、有效期与 EGRESS 替换开关。
 * - 阈值闸：--apply --db 必须显式给 --threshold-draft（禁隐式默认阈值入库）；十档值仅 'local'/'ask' 且至少一档 ask；
 *   事务提交与文件 rename 前用 s1a bands.readThreshold 回读非空且一致，否则整体回滚。
 * - OS 权限闸与原子一致性闸：权限位/属主白名单校验；tmp+fsync、原字节备份、SQLite 事务内写库与 rename、失败全回滚零残留。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CRITERIA_DIR = path.join(SCRIPT_DIR, 'criteria');
export const APPROVAL_ACTION = 'deploy-gate-criteria';
export const APPROVAL_VERSION = 1;
/** 13 个固定键序（老板 HMAC 签核的全部绑定维度） */
export const CANONICAL_KEYS = Object.freeze([
  'action', 'allow_egress_replace', 'approved', 'approved_at', 'criteria_sha256',
  'db_path', 'expires_at', 'files', 'signer', 'target_dir', 'tenant_id', 'thresholds_sha256', 'version',
]);
/** Ed25519 模式 14 键序（在 13 键基础上纳入算法标识 alg='ed25519'，防跨算法替换） */
export const ED25519_CANONICAL_KEYS = Object.freeze([...CANONICAL_KEYS, 'alg'].sort());
const EGRESS_TARGET = 'gate-noul.json';
const BAND_KEYS = Array.from({ length: 10 }, (_, i) => `band_${i}`);

/** 源候选文件 → 现网目标落盘文件名 固定闭集映射 */
export const DEPLOY_MAP = Object.freeze([
  Object.freeze({ candidate: 'action-submit.json', target: 'c-submit.json' }),
  Object.freeze({ candidate: 'action-reroute.json', target: 'c-reroute.json' }),
  Object.freeze({ candidate: 'action-reject.json', target: 'c-reject.json' }),
  Object.freeze({ candidate: 'egress-risk.json', target: 'gate-noul.json' }),
]);

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 候选判据包规范哈希：按固定映射顺序拼接 `<目标文件名>:<候选文件sha256>\n` 后取 sha256（绑定全包四件） */
export function computeCriteriaSha256(criteriaDir = DEFAULT_CRITERIA_DIR) {
  const hash = crypto.createHash('sha256');
  for (const item of DEPLOY_MAP) {
    const bytes = fs.readFileSync(path.join(criteriaDir, item.candidate));
    hash.update(`${item.target}:${sha256Hex(bytes)}\n`);
  }
  return hash.digest('hex');
}

/** 选出本次部署项：默认仅三条动作判据；只有 --only 显式点名才包含 gate-noul.json */
export function selectDeployItems({ only } = {}) {
  const onlyGiven = only !== undefined && only !== null && String(only).trim() !== '';
  const onlySet = onlyGiven
    ? new Set(String(only).split(',').map((s) => s.trim()).filter(Boolean))
    : null;
  const selected = DEPLOY_MAP.filter((item) => {
    if (!onlySet) return item.target !== EGRESS_TARGET;
    return onlySet.has(item.target) || onlySet.has(item.candidate)
      || onlySet.has(item.candidate.replace('.json', ''));
  });
  if (onlyGiven && selected.length === 0) {
    throw new Error('--only 未匹配任何白名单候选文件（闭集仅允许三个动作判据与 gate-noul.json）');
  }
  return selected;
}

/**
 * 十档阈值严格校验并归一为固定 band_0..band_9 键序对象：
 * 仅允许字符串 'local'/'ask'（拒 'pass'/'reroute'/'local ' 等变相放行值），且至少一档 'ask'（拒全 local），方向不得倒置。
 */
export function validateBandValue(valueInput) {
  const parsed = typeof valueInput === 'string' ? JSON.parse(valueInput) : valueInput;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('阈值 value 须为对象或 JSON 字符串');
  if (Object.keys(parsed).sort().join(',') !== [...BAND_KEYS].sort().join(',')) {
    throw new Error('阈值 value 必须恰含 band_0..band_9 十个键');
  }
  for (const k of BAND_KEYS) {
    if (typeof parsed[k] !== 'string' || !['local', 'ask'].includes(parsed[k])) {
      throw new Error(`阈值 ${k} 必须是字符串 'local' 或 'ask'（拒其它字符串/类型），实得 ${JSON.stringify(parsed[k])}`);
    }
  }
  if (!BAND_KEYS.some((k) => parsed[k] === 'ask')) {
    throw new Error('阈值表不得全为 local（至少保留一档 ask 人工闸）');
  }
  if (parsed.band_0 === 'ask' && parsed.band_9 === 'local') {
    throw new Error('阈值带位方向反向（band_0=ask 而 band_9=local），拒绝风险判据阈值表');
  }
  return Object.fromEntries(BAND_KEYS.map((k) => [k, parsed[k]]));
}

function sortByRef(entries) {
  return [...entries].sort((a, b) => (a.threshold_ref < b.threshold_ref ? -1 : a.threshold_ref > b.threshold_ref ? 1 : 0));
}

function normalizeThresholdEntries(entries) {
  return sortByRef(entries).map((e) => ({
    threshold_ref: String(e.threshold_ref),
    tenant_id: String(e.tenant_id),
    value: validateBandValue(e.value),
  }));
}

/** thresholds_sha256：排序 [{threshold_ref, tenant_id, value:{band_0..9}}] 规范化 JSON 序列化后的 sha256 hex */
export function computeThresholdsSha256(entries = []) {
  return sha256Hex(Buffer.from(JSON.stringify(normalizeThresholdEntries(entries)), 'utf8'));
}

/** 固定键序构造规范化待签对象：默认原 13 键（HMAC）；alg='ed25519' 时 14 键含 alg */
export function canonicalSigningPayload(fields, alg) {
  const mode = alg || (fields && fields.alg === 'ed25519' ? 'ed25519' : 'hmac-sha256');
  const source = {
    action: fields.action,
    allow_egress_replace: Boolean(fields.allow_egress_replace),
    approved: fields.approved === true,
    approved_at: fields.approved_at,
    criteria_sha256: String(fields.criteria_sha256 || '').toLowerCase(),
    db_path: fields.db_path === undefined || fields.db_path === '' ? null : fields.db_path,
    expires_at: fields.expires_at === undefined || fields.expires_at === '' ? null : fields.expires_at,
    files: Array.isArray(fields.files) ? [...fields.files].map(String).sort() : [],
    signer: fields.signer,
    target_dir: fields.target_dir,
    tenant_id: fields.tenant_id,
    thresholds_sha256: String(fields.thresholds_sha256 || '').toLowerCase(),
    version: fields.version === undefined ? APPROVAL_VERSION : Number(fields.version),
  };
  const ordered = {};
  for (const key of mode === 'ed25519' ? ED25519_CANONICAL_KEYS : CANONICAL_KEYS) {
    ordered[key] = key === 'alg' ? 'ed25519' : source[key];
  }
  return ordered;
}

export function canonicalJsonString(fields, alg) {
  return JSON.stringify(canonicalSigningPayload(fields, alg));
}

export function computeHmacHex(canonicalJson, keyBuffer) {
  return crypto.createHmac('sha256', keyBuffer).update(canonicalJson).digest('hex');
}

function ownerAllowed(uid) {
  if (uid === 0) return true;
  return typeof process.geteuid === 'function' && uid === process.geteuid();
}

/** 读取并校验 HMAC key 文件：非软链常规文件、0600/0400、属主当前用户或 root、trim 后 ≥32 字符 */
export function loadKeyMaterial({ keyFile, env = process.env } = {}) {
  const rawPath = keyFile || env.GATE_SIGNOFF_KEY_FILE;
  if (!rawPath || !String(rawPath).trim()) {
    throw new Error('缺少 HMAC key 文件：须给 --key-file 或设置环境变量 GATE_SIGNOFF_KEY_FILE');
  }
  const resolved = path.resolve(String(rawPath));
  const lst = fs.lstatSync(resolved);
  if (lst.isSymbolicLink() || !lst.isFile()) throw new Error(`key 文件必须是非软链常规文件：${resolved}`);
  const st = fs.statSync(resolved);
  if ((st.mode & 0o077) !== 0) throw new Error(`key 文件权限须为 0600/0400（group/world 不可读），当前 ${(st.mode & 0o777).toString(8)}`);
  if (!ownerAllowed(st.uid)) throw new Error(`key 文件属主须为当前用户或 root（uid=${st.uid}）`);
  const key = fs.readFileSync(resolved, 'utf8').trim();
  if (key.length < 32) throw new Error('key 文件内容 trim 后长度须 ≥32 字符');
  return { keyBuffer: Buffer.from(key, 'utf8'), keyPath: resolved };
}

/** 读取并校验 Ed25519 私钥（PKCS8 PEM）：非软链、0600/0400、属主 euid/root、类型须 ed25519 */
export function loadEd25519PrivateKey({ keyFile, env = process.env } = {}) {
  const rawPath = keyFile || env.GATE_SIGNOFF_ED25519_PRIVKEY_FILE;
  if (!rawPath || !String(rawPath).trim()) {
    throw new Error('缺少 Ed25519 私钥文件：须给 --ed25519-key-file 或设置环境变量 GATE_SIGNOFF_ED25519_PRIVKEY_FILE');
  }
  const resolved = path.resolve(String(rawPath));
  const lst = fs.lstatSync(resolved);
  if (lst.isSymbolicLink() || !lst.isFile()) throw new Error(`私钥文件必须是非软链常规文件：${resolved}`);
  const st = fs.statSync(resolved);
  if ((st.mode & 0o077) !== 0) throw new Error(`私钥文件权限须为 0600/0400（group/world 不可读），当前 ${(st.mode & 0o777).toString(8)}`);
  if (!ownerAllowed(st.uid)) throw new Error(`私钥文件属主须为当前用户或 root（uid=${st.uid}）`);
  let keyObj;
  try {
    keyObj = crypto.createPrivateKey(fs.readFileSync(resolved, 'utf8'));
  } catch {
    throw new Error('Ed25519 私钥 PEM 解析失败（须为 PKCS8 PEM）');
  }
  if (keyObj.asymmetricKeyType !== 'ed25519') throw new Error('私钥 asymmetricKeyType 必须为 ed25519');
  return { privateKey: keyObj, keyPath: resolved };
}

/** 读取并校验 Ed25519 公钥（SPKI PEM）：非软链、非 group/world 可写、属主 euid/root、类型须 ed25519 */
export function loadEd25519PublicKey({ pubkeyFile, env = process.env } = {}) {
  const rawPath = pubkeyFile || env.GATE_SIGNOFF_ED25519_PUBKEY_FILE;
  if (!rawPath || !String(rawPath).trim()) {
    throw new Error('缺少 Ed25519 公钥文件：须给 --pubkey-file 或设置环境变量 GATE_SIGNOFF_ED25519_PUBKEY_FILE');
  }
  const resolved = path.resolve(String(rawPath));
  const lst = fs.lstatSync(resolved);
  if (lst.isSymbolicLink() || !lst.isFile()) throw new Error(`公钥文件必须是非软链常规文件：${resolved}`);
  const st = fs.statSync(resolved);
  if ((st.mode & 0o022) !== 0) throw new Error(`公钥文件不得 group/world 可写（0644/0640/0600 均可），当前 ${(st.mode & 0o777).toString(8)}`);
  if (!ownerAllowed(st.uid)) throw new Error(`公钥文件属主须为当前用户或 root（uid=${st.uid}）`);
  let keyObj;
  try {
    keyObj = crypto.createPublicKey(fs.readFileSync(resolved, 'utf8'));
  } catch {
    throw new Error('Ed25519 公钥 PEM 解析失败（须为 SPKI PEM）');
  }
  if (keyObj.asymmetricKeyType !== 'ed25519') throw new Error('公钥 asymmetricKeyType 必须为 ed25519');
  return { publicKey: keyObj, pubkeyPath: resolved };
}

/** 老板本机生成 Ed25519 密钥对：0700 目录（非空拒覆盖）、0600 私钥、0644 公钥（wx 独占） */
export function generateEd25519Keypair({ outDir }) {
  if (!outDir || !String(outDir).trim()) throw new Error('--gen-ed25519-keypair 必须显式指定 --out-dir <目录>');
  const dir = path.resolve(String(outDir));
  if (fs.existsSync(dir)) {
    const lst = fs.lstatSync(dir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) throw new Error(`--out-dir 必须是非软链目录：${dir}`);
    if (fs.readdirSync(dir).length > 0) throw new Error(`--out-dir 目录非空，拒绝覆盖已有 key：${dir}`);
    fs.chmodSync(dir, 0o700);
  } else {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
  const pair = crypto.generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const privateKeyPath = path.join(dir, 'ed25519-private.pem');
  const publicKeyPath = path.join(dir, 'ed25519-public.pem');
  const writeNew = (file, text, mode) => {
    const fd = fs.openSync(file, 'wx', mode);
    try {
      fs.fchmodSync(fd, mode);
      fs.writeFileSync(fd, text, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  };
  writeNew(privateKeyPath, pair.privateKey, 0o600);
  try {
    writeNew(publicKeyPath, pair.publicKey, 0o644);
  } catch (err) {
    try { fs.unlinkSync(privateKeyPath); } catch { /* ignore */ }
    throw err;
  }
  return { dir, privateKeyPath, publicKeyPath, publicKeySha256: sha256Hex(Buffer.from(pair.publicKey, 'utf8')) };
}

/** targetDir 安全闸：存在、非软链目录、非 group/world 可写、属主当前用户或 root */
export function assertSafeTargetDir(targetDir) {
  const resolved = path.resolve(targetDir);
  const lst = fs.lstatSync(resolved);
  if (lst.isSymbolicLink() || !lst.isDirectory()) throw new Error(`targetDir 必须是非软链目录：${resolved}`);
  const st = fs.statSync(resolved);
  if ((st.mode & 0o022) !== 0) {
    throw new Error(`targetDir 不得 group/world 可写（拒绝 0777 等），当前 ${(st.mode & 0o777).toString(8)}`);
  }
  if (!ownerAllowed(st.uid)) throw new Error(`targetDir 属主须为当前用户或 root（uid=${st.uid}）`);
  return { dirPath: resolved, realDir: fs.realpathSync(resolved) };
}

/** 审批单文件安全闸：非软链常规文件、非 group/world 可写（拒绝 0666）、属主当前用户或 root */
export function assertSafeApprovalFile(filePath) {
  const resolved = path.resolve(filePath);
  const lst = fs.lstatSync(resolved);
  if (lst.isSymbolicLink() || !lst.isFile()) throw new Error(`审批单必须是非软链常规文件：${resolved}`);
  const st = fs.statSync(resolved);
  if ((st.mode & 0o022) !== 0) {
    throw new Error(`审批单文件不得 group/world 可写（拒绝 0666，建议 0600），当前 ${(st.mode & 0o777).toString(8)}`);
  }
  if (!ownerAllowed(st.uid)) throw new Error(`审批单属主须为当前用户或 root（uid=${st.uid}）`);
  return resolved;
}

/** 纯函数审批单生成（供老板亲手 --make-approval 调用；给 ed25519PrivateKey 时签 Ed25519 base64url） */
export function createApproval({
  keyBuffer, targetDir, criteriaSha256, files, signer, approvedAt, expiresAt = null,
  allowEgressReplace = false, dbPath = null, tenantId = 't-default',
  thresholdsEntries = null, thresholdsSha256 = null, ed25519PrivateKey = null, alg = null,
}) {
  const useEd = alg === 'ed25519' || Boolean(ed25519PrivateKey);
  const body = {
    version: APPROVAL_VERSION,
    action: APPROVAL_ACTION,
    approved: true,
    signer,
    approved_at: approvedAt || new Date().toISOString(),
    expires_at: expiresAt === undefined || expiresAt === '' ? null : expiresAt,
    allow_egress_replace: Boolean(allowEgressReplace),
    criteria_sha256: String(criteriaSha256).toLowerCase(),
    db_path: dbPath === undefined ? null : dbPath,
    target_dir: targetDir,
    tenant_id: tenantId,
    thresholds_sha256: thresholdsSha256 || computeThresholdsSha256(thresholdsEntries || []),
    files: [...files].map(String).sort(),
  };
  if (useEd) {
    if (!ed25519PrivateKey) throw new Error('alg=ed25519 签名须给 ed25519PrivateKey');
    body.alg = 'ed25519';
    const canonicalJson = canonicalJsonString(body, 'ed25519');
    return { ...body, signoff: crypto.sign(null, Buffer.from(canonicalJson, 'utf8'), ed25519PrivateKey).toString('base64url') };
  }
  const canonicalJson = canonicalJsonString(body);
  return { ...body, signoff: computeHmacHex(canonicalJson, keyBuffer) };
}

/**
 * 纯函数校验审批单：结构类型 + HMAC 常量时间比较 + 13 键绑定逐项核对 + 有效期。
 * ctx: { expectedSha256, realTargetDir, expectedFiles, expectedDbPath, expectedTenantId, expectedThresholdsSha256, keyBuffer, nowMs }
 */
export function validateSignoff(signoff, ctx = {}) {
  const errors = [];
  if (!signoff || typeof signoff !== 'object' || Array.isArray(signoff)) {
    return { ok: false, errors: ['审批单不是 JSON 对象'] };
  }
  if (signoff.version !== APPROVAL_VERSION) errors.push('version 必须为 1');
  if (signoff.action !== APPROVAL_ACTION) errors.push(`action 必须为 ${APPROVAL_ACTION}`);
  if (signoff.approved !== true) errors.push('approved 必须严格等于布尔值 true');
  if (typeof signoff.signer !== 'string' || signoff.signer.trim() === '') {
    errors.push('signer 必须为非空字符串');
  }
  if (typeof signoff.approved_at !== 'string' || signoff.approved_at.trim() === ''
    || !Number.isFinite(Date.parse(signoff.approved_at))) {
    errors.push('approved_at 必须为有效 ISO 时间字符串');
  }
  if (signoff.allow_egress_replace !== undefined && typeof signoff.allow_egress_replace !== 'boolean') {
    errors.push('allow_egress_replace 须为布尔值');
  }
  const nowMs = ctx.nowMs === undefined ? Date.now() : Number(ctx.nowMs);
  if (signoff.expires_at !== undefined && signoff.expires_at !== null && signoff.expires_at !== '') {
    if (typeof signoff.expires_at !== 'string' || !Number.isFinite(Date.parse(signoff.expires_at))) {
      errors.push('expires_at 非 null 时必须为有效 ISO 时间字符串');
    } else if (Date.parse(signoff.expires_at) <= nowMs) {
      errors.push('审批单已过期（expires_at 不晚于当前时间）');
    }
  }
  if (typeof signoff.criteria_sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(signoff.criteria_sha256)
    || String(signoff.criteria_sha256).toLowerCase() !== String(ctx.expectedSha256 || '').toLowerCase()) {
    errors.push(`criteria_sha256 与待部署候选不一致（期望 ${ctx.expectedSha256}）`);
  }
  if (typeof signoff.thresholds_sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(signoff.thresholds_sha256)
    || String(signoff.thresholds_sha256).toLowerCase() !== String(ctx.expectedThresholdsSha256 || '').toLowerCase()) {
    errors.push('thresholds_sha256 与本次待入库阈值集合不一致（阈值草案未获本审批单签核或内容已变）');
  }
  if (ctx.expectedDbPath !== undefined) {
    const gotDb = signoff.db_path === undefined ? null : signoff.db_path;
    if (gotDb !== ctx.expectedDbPath) {
      errors.push(`db_path 与本次目标 DB realpath 不一致（审批=${JSON.stringify(signoff.db_path)}，实际=${JSON.stringify(ctx.expectedDbPath)}）`);
    }
  }
  if (signoff.db_path !== null && (typeof signoff.db_path !== 'string' || signoff.db_path.length === 0)) {
    errors.push('db_path 须为 null 或非空 realpath 字符串');
  }
  if (typeof signoff.tenant_id !== 'string' || signoff.tenant_id.trim() === '') {
    errors.push('tenant_id 必须为非空字符串');
  } else if (ctx.expectedTenantId && signoff.tenant_id !== ctx.expectedTenantId) {
    errors.push(`tenant_id 与本次 --tenant 不一致（审批=${signoff.tenant_id}，实际=${ctx.expectedTenantId}）`);
  }
  if (ctx.realTargetDir && signoff.target_dir !== ctx.realTargetDir) {
    errors.push(`target_dir 与目标目录 realpath 不一致（审批=${signoff.target_dir}，实际=${ctx.realTargetDir}）`);
  }
  if (Array.isArray(ctx.expectedFiles)) {
    const exp = [...ctx.expectedFiles].sort();
    const got = Array.isArray(signoff.files) && signoff.files.every((f) => typeof f === 'string')
      ? [...signoff.files].sort() : null;
    if (!got || JSON.stringify(got) !== JSON.stringify(exp)) {
      errors.push(`files 与本次实际部署目标文件名集合不一致（审批=${JSON.stringify(signoff.files)}，实际=${JSON.stringify(exp)}）`);
    }
  }
  const pubKey = ctx.publicKey || ctx.ed25519PublicKey || null;
  if (pubKey) {
    // 提供公钥即锁死 Ed25519 模式：拒绝任何 HMAC 降级或缺失/未知 alg
    if (signoff.alg !== 'ed25519') {
      errors.push('提供 Ed25519 公钥验签时审批单 alg 必须为 "ed25519"（拒绝降级 HMAC）');
    }
    if (typeof signoff.signoff !== 'string' || !/^[A-Za-z0-9_-]+$/.test(signoff.signoff)) {
      errors.push('signoff 必须为非空 base64url 编码的 Ed25519 签名');
    } else {
      const sigBytes = Buffer.from(signoff.signoff, 'base64url');
      if (sigBytes.length !== 64 || sigBytes.toString('base64url') !== signoff.signoff) {
        errors.push('Ed25519 签名 base64url 解码后须恰为 64 字节且编码规范');
      } else if (signoff.alg === 'ed25519') {
        let verified = false;
        try {
          verified = crypto.verify(null, Buffer.from(canonicalJsonString(signoff, 'ed25519'), 'utf8'), pubKey, sigBytes);
        } catch {
          verified = false;
        }
        if (!verified) errors.push('Ed25519 签名验证失败（审批单被篡改或签名私钥与公钥不对应）');
      }
    }
  } else {
    if (signoff.alg !== undefined && signoff.alg !== 'hmac-sha256') {
      errors.push('HMAC 验签模式下 alg 仅允许缺省或 "hmac-sha256"');
    }
    if (typeof signoff.signoff !== 'string' || !/^[0-9a-f]{64}$/i.test(signoff.signoff)) {
      errors.push('signoff 必须为 64 位十六进制 HMAC-SHA256 字符串');
    } else if (ctx.keyBuffer) {
      const expectedHex = computeHmacHex(canonicalJsonString(signoff, 'hmac-sha256'), ctx.keyBuffer);
      const a = Buffer.from(expectedHex, 'hex');
      const b = Buffer.from(signoff.signoff.toLowerCase(), 'hex');
      if (a.length !== 32 || b.length !== 32 || !crypto.timingSafeEqual(a, b)) {
        errors.push('HMAC-SHA256 签名不匹配（审批单被篡改或密钥不符）');
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

function lineDiffSummary(oldText, newText) {
  if (oldText === null) return { added: newText.replace(/\n$/, '').split('\n').length, removed: 0 };
  const a = oldText.length === 0 ? [] : oldText.replace(/\n$/, '').split('\n');
  const b = newText.length === 0 ? [] : newText.replace(/\n$/, '').split('\n');
  const m = a.length; const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  return { added: n - dp[0][0], removed: m - dp[0][0] };
}

export function planDeploy({ targetDir, criteriaDir = DEFAULT_CRITERIA_DIR, only }) {
  const selected = selectDeployItems({ only });
  return selected.map((item) => {
    const srcPath = path.join(criteriaDir, item.candidate);
    const dstPath = path.join(targetDir, item.target);
    const content = fs.readFileSync(srcPath, 'utf8');
    let exists = false; let oldContent = null; let unsafeKind = null; let oldMode = 0o644;
    try {
      const lst = fs.lstatSync(dstPath);
      if (lst.isSymbolicLink()) unsafeKind = 'symlink';
      else if (!lst.isFile()) unsafeKind = 'non-regular';
      else {
        exists = true;
        oldContent = fs.readFileSync(dstPath, 'utf8');
        oldMode = fs.statSync(dstPath).mode & 0o777;
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const diff = lineDiffSummary(oldContent, content);
    return {
      candidate: item.candidate,
      target: item.target,
      criterion: (() => { try { return JSON.parse(content); } catch { return null; } })(),
      srcPath,
      dstPath,
      exists,
      unsafeKind,
      oldMode,
      changed: oldContent !== content,
      oldSha256: exists ? sha256Hex(Buffer.from(oldContent)) : null,
      newSha256: sha256Hex(Buffer.from(content)),
      addedLines: diff.added,
      removedLines: diff.removed,
      content,
    };
  });
}

/** 读取阈值草案支持格式：① calibrate 的 {thresholdsTable:{rows:[{id,value}]}} ② {thresholds:[{threshold_ref|id,value}]} */
export function loadDraftValueMap(draftPath) {
  const raw = JSON.parse(fs.readFileSync(path.resolve(draftPath), 'utf8'));
  const rows = Array.isArray(raw?.thresholdsTable?.rows) ? raw.thresholdsTable.rows
    : Array.isArray(raw?.thresholds) ? raw.thresholds
      : throwDraftFormat();
  const map = new Map();
  for (const row of rows) {
    const key = row && typeof row === 'object' ? (row.id || row.threshold_ref) : null;
    if (typeof key === 'string') map.set(key, row.value);
  }
  return map;
}

function throwDraftFormat() {
  throw new Error('threshold-draft 格式不支持：须含 thresholdsTable.rows 或 thresholds 数组');
}

/** 为 --db 模式解析本次将落库的阈值集合（缺 --threshold-draft 或缺任一动作 ref 一律拒，绝不用隐式默认阈值） */
function resolveThresholdEntries({ dbRealPath, tenantId, thresholdDraftPath, selectedItems, criteriaDir }) {
  if (!dbRealPath) return [];
  if (!thresholdDraftPath) {
    throw new Error('拒绝用未审默认阈值入库，请显式给 --threshold-draft 并纳入签名');
  }
  const draftMap = loadDraftValueMap(thresholdDraftPath);
  const entries = [];
  for (const item of selectedItems) {
    if (item.target === EGRESS_TARGET) continue;
    const c = JSON.parse(fs.readFileSync(path.join(criteriaDir, item.candidate), 'utf8'));
    const tRef = String(c.threshold_ref || '');
    if (!tRef) throw new Error(`候选 ${item.candidate} 缺 threshold_ref`);
    if (!draftMap.has(tRef)) {
      throw new Error(`--threshold-draft 缺少动作判据 ${tRef} 的阈值行，拒绝遗漏或静默使用默认阈值`);
    }
    entries.push({ threshold_ref: tRef, tenant_id: tenantId, value: validateBandValue(draftMap.get(tRef)) });
  }
  return normalizeThresholdEntries(entries);
}

/** 在已开启的事务内写 thresholds（只追加/已复核幂等）与 criteria_state 精确版本行 + 官方 pin 指针翻转 */
function writeDbChanges(db, pin, entries, planItems, options) {
  const { tenantId, nowIso } = options;
  const entriesByRef = new Map(entries.map((e) => [e.threshold_ref, e]));
  const summary = [];
  for (const item of planItems) {
    if (item.target === EGRESS_TARGET) {
      summary.push({ target: item.target, table: 'none', dbAction: 'skip-egress-json-governed' });
      continue;
    }
    const tRef = String(item.criterion.threshold_ref);
    const entry = entriesByRef.get(tRef);
    if (!entry) throw new Error(`内部错误：阈值集合缺少已签核条目 ${tRef}`);
    const valueJson = JSON.stringify(entry.value);

    // 幂等跳过仅针对「已复核(reviewed_at 非空)且未退役」且 value 相同的行；未复核同值行不跳过、新插 reviewed 版本
    const latest = db.prepare(
      `SELECT version, value FROM thresholds
        WHERE id = ? AND tenant_id = ? AND reviewed_at IS NOT NULL AND retired_at IS NULL
        ORDER BY version DESC LIMIT 1`,
    ).get(tRef, tenantId);
    if (latest && latest.value === valueJson) {
      summary.push({
        table: 'thresholds', thresholdRef: tRef, tenantId, dbAction: 'threshold-skip-identical',
        version: latest.version, value: entry.value,
      });
    } else {
      const maxRow = db.prepare('SELECT COALESCE(MAX(version), 0) AS m FROM thresholds WHERE id = ?').get(tRef);
      const nextVersion = Number(maxRow.m) + 1;
      db.prepare(
        'INSERT INTO thresholds (id, version, value, reviewed_at, tenant_id) VALUES (?, ?, ?, ?, ?)',
      ).run(tRef, nextVersion, valueJson, nowIso, tenantId);
      summary.push({
        table: 'thresholds', thresholdRef: tRef, tenantId, dbAction: 'threshold-insert',
        version: nextVersion, value: entry.value,
      });
    }

    const cid = String(item.criterion.criterion_id);
    const ver = String(item.criterion.criterion_version);
    const stateRow = db.prepare(
      'SELECT threshold_state, is_current FROM criteria_state WHERE criterion_id = ? AND version = ?',
    ).get(cid, ver);
    if (!stateRow) {
      db.prepare(
        'INSERT INTO criteria_state (criterion_id, version, threshold_state, is_current, updated_at) VALUES (?, ?, ?, 0, ?)',
      ).run(cid, ver, 'derived', nowIso);
    } else if (stateRow.threshold_state !== 'derived') {
      db.prepare(
        "UPDATE criteria_state SET threshold_state = 'derived', updated_at = ? WHERE criterion_id = ? AND version = ?",
      ).run(nowIso, cid, ver);
    }
    pin(db, { criterionId: cid, toVersion: ver });
    summary.push({
      table: 'criteria_state', pointerTable: 'criteria_set_pointer',
      criterionId: cid, criterionVersion: ver, dbAction: 'state-derived-current-pinned',
    });
  }
  return summary;
}

/** 事务提交与文件 rename 前回读校验：readThreshold 必须非 null 且 value 与已签核值一致 */
function verifyThresholdReadback(db, readThresholdFn, entries, tenantId) {
  for (const entry of entries) {
    const got = readThresholdFn(db, entry.threshold_ref, tenantId);
    if (!got || typeof got.value !== 'string') {
      throw new Error(`阈值回读失败：readThreshold(${entry.threshold_ref}, ${tenantId}) 返回 null，拒绝提交`);
    }
    const gotObj = validateBandValue(got.value);
    if (JSON.stringify(gotObj) !== JSON.stringify(entry.value)) {
      throw new Error(`阈值回读值与已签核草案不一致：${entry.threshold_ref}，拒绝提交`);
    }
  }
}

/**
 * 原子落盘执行器（文件 + 可选 SQLite）：任何一步失败回滚 DB、恢复已替换文件原字节/删除新建文件、清理全部本轮 .tmp/.bak。
 * fault 支持 'db-fail' 与任意 'rename-<n>'（如 'rename-2'、'rename-3'）。
 */
export function executeAtomicDeploy({
  plan, targetDir, db = null, pin = null, readThresholdFn = null,
  entries = [], dbOptions = null, fault = null, hooks = {},
}) {
  const toWrite = plan.filter((p) => {
    if (p.unsafeKind) throw new Error(`目标路径已存在且不是安全常规文件（${p.unsafeKind}）：${p.dstPath}`);
    if (!p.criterion || typeof p.criterion !== 'object') throw new Error(`候选文件不是合法 JSON 对象：${p.candidate}`);
    return p.changed;
  });

  const token = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const ts = Date.now();
  const staged = [];
  const tmpPaths = [];
  const bakPaths = [];
  const track = { renamed: [], dbSummary: [] };

  const runBody = (t) => {
    if (db) {
      if (hooks.beforeDbWrite) hooks.beforeDbWrite();
      if (fault === 'db-fail') throw new Error('SIMULATED_DB_WRITE_FAILURE');
      t.dbSummary = writeDbChanges(db, pin, entries, plan, dbOptions);
      if (hooks.afterDbWrite) hooks.afterDbWrite(db);
      verifyThresholdReadback(db, readThresholdFn, entries, dbOptions.tenantId);
    }
    let renameIndex = 0;
    for (const s of staged) {
      renameIndex += 1;
      if (hooks.beforeRename) hooks.beforeRename(renameIndex, s);
      const faultMatch = typeof fault === 'string' && fault.match(/^rename-(\d+)$/);
      if (faultMatch && renameIndex === Number(faultMatch[1])) {
        throw new Error(`SIMULATED_RENAME_FAILURE_ON_${renameIndex}`);
      }
      fs.renameSync(s.tmpPath, s.dstPath);
      t.renamed.push(s);
    }
  };

  try {
    for (let idx = 0; idx < toWrite.length; idx += 1) {
      const item = toWrite[idx];
      const tmpPath = path.join(targetDir, `${item.target}.tmp-${token}-${idx + 1}`);
      tmpPaths.push(tmpPath); // 先登记临时路径再写文件，任何中途异常都能清干净
      const fd = fs.openSync(tmpPath, 'wx', 0o644);
      try {
        fs.writeFileSync(fd, item.content, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      // 新目标文件不存在时 origBytes=null（不抛 ENOENT），回滚时对应删除已 rename 的新文件
      const origBytes = item.exists ? fs.readFileSync(item.dstPath) : null;
      const origMode = item.exists ? item.oldMode : 0o644;
      staged.push({ ...item, tmpPath, origBytes, origMode });
      if (item.exists) {
        const bakPath = path.join(targetDir, `${item.target}.bak-${ts}-${idx + 1}`);
        bakPaths.push(bakPath); // 同样先登记再写
        const bfd = fs.openSync(bakPath, 'wx', 0o600);
        try {
          fs.writeFileSync(bfd, origBytes);
          fs.fsyncSync(bfd);
        } finally {
          fs.closeSync(bfd);
        }
      }
    }

    if (db) db.transaction(() => runBody(track))();
    else runBody(track);
    return { writtenCount: staged.length, dbSummary: track.dbSummary, backups: [...bakPaths] };
  } catch (err) {
    for (let i = track.renamed.length - 1; i >= 0; i -= 1) {
      const s = track.renamed[i];
      try {
        if (s.origBytes === null) {
          fs.rmSync(s.dstPath, { force: true });
        } else {
          fs.writeFileSync(s.dstPath, s.origBytes, { mode: s.origMode });
          fs.chmodSync(s.dstPath, s.origMode);
        }
      } catch { /* 尽力恢复 */ }
    }
    for (const p of tmpPaths) {
      try { fs.rmSync(p, { force: true }); } catch { /* 忽略清理失败 */ }
    }
    for (const p of bakPaths) {
      try { fs.rmSync(p, { force: true }); } catch { /* 忽略清理失败 */ }
    }
    throw err;
  }
}

function parseArgs(argv) {
  const booleanFlags = new Set([
    'apply', 'dry-run', 'print-hash', 'print-signing-payload', 'make-approval',
    'allow-egress-replace', 'files-only', 'gen-ed25519-keypair', 'offline-sign',
  ]);
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (!tok.startsWith('--')) throw new Error(`未知位置参数：${tok}`);
    const name = tok.slice(2);
    if (booleanFlags.has(name)) {
      opts[name] = true;
      continue;
    }
    const val = argv[i + 1];
    if (val === undefined || val.startsWith('--')) throw new Error(`参数缺值：--${name}`);
    opts[name] = val;
    i += 1;
  }
  if (opts.apply && opts['dry-run']) throw new Error('--apply 与 --dry-run 不能同时使用');
  return opts;
}

function readS1aModules(s1aSrc) {
  const root = path.resolve(s1aSrc);
  const req = createRequire(path.join(root, 'package.json'));
  const migrateMod = req(path.join(root, 'src/migrate.js'));
  const setMod = req(path.join(root, 'src/gate/criteria-set.js'));
  const bandsMod = req(path.join(root, 'src/gate/bands.js'));
  return { openDb: migrateMod.openDb, pin: setMod.pin, readThreshold: bandsMod.readThreshold };
}

function resolveExpiresAt(opts) {
  if (opts['expires-at']) {
    const ms = Date.parse(opts['expires-at']);
    if (!Number.isFinite(ms) || ms <= Date.now()) throw new Error('--expires-at 须为晚于当前时间的有效 ISO 时间');
    return new Date(ms).toISOString();
  }
  if (opts['ttl-seconds']) {
    const sec = Number(opts['ttl-seconds']);
    if (!Number.isFinite(sec) || sec <= 0) throw new Error('--ttl-seconds 须为正数');
    return new Date(Date.now() + sec * 1000).toISOString();
  }
  return null;
}

function resolveTestFault(extra) {
  if (extra && extra.fault) return extra.fault;
  if (process.env.GATE_CAL_TEST_HOOK === '1' && process.env.GATE_CAL_TEST_FAULT) {
    return process.env.GATE_CAL_TEST_FAULT;
  }
  return null;
}

function assertTenantId(tenantId) {
  if (typeof tenantId !== 'string' || tenantId.trim() === '' || /[\s\x00-\x1f]/.test(tenantId)) {
    throw new Error(`--tenant 租户 ID 非法：${JSON.stringify(tenantId)}`);
  }
  return tenantId;
}

/** --offline-sign 远端服务器路径纯字符串规范化：绝对路径、无控制字符/父目录逃逸、posix 归一去尾斜杠（不触本机 FS） */
export function normalizeOfflineServerPath(rawValue, flagName) {
  if (typeof rawValue !== 'string' || rawValue.trim() === '') {
    throw new Error(`--offline-sign 下 ${flagName} 必须为非空服务器绝对路径字符串`);
  }
  if (/[\x00-\x1f\x7f]/.test(rawValue)) throw new Error(`${flagName} 不得含 NUL/换行/控制字符`);
  if (!rawValue.startsWith('/')) throw new Error(`${flagName} 须为以 / 开头的服务器绝对路径：${JSON.stringify(rawValue)}`);
  if (rawValue.split('/').includes('..')) throw new Error(`${flagName} 不得含 '..' 父目录逃逸段：${JSON.stringify(rawValue)}`);
  const norm = path.posix.normalize(rawValue);
  return norm.length > 1 && norm.endsWith('/') ? norm.slice(0, -1) : norm;
}

function buildPreview(entries, bodyFields) {
  return {
    criteria_sha256: bodyFields.criteria_sha256,
    thresholds_sha256: bodyFields.thresholds_sha256,
    db_path: bodyFields.db_path,
    tenant_id: bodyFields.tenant_id,
    target_dir: bodyFields.target_dir,
    expires_at: bodyFields.expires_at,
    rows: entries.map((e) => ({
      threshold_ref: e.threshold_ref,
      tenant_id: e.tenant_id,
      value: e.value,
      ten_bands: Array.from({ length: 10 }, (_, i) => e.value[`band_${i}`]).join(','),
    })),
  };
}

function logPreviewLines(preview, io) {
  io.err(`preview: criteria_sha256=${preview.criteria_sha256} thresholds_sha256=${preview.thresholds_sha256}`);
  io.err(`preview: tenant_id=${preview.tenant_id} db_path=${JSON.stringify(preview.db_path)} expires_at=${JSON.stringify(preview.expires_at)}`);
  if (preview.rows.length === 0) {
    io.err('preview: (本次无 sqlite 阈值写库条目)');
  }
  for (const r of preview.rows) {
    io.err(`preview: threshold_ref=${r.threshold_ref} tenant_id=${r.tenant_id} band_0..9=[${r.ten_bands}]`);
  }
}

function buildEntriesFromSelected({ only, criteriaDir, thresholdDraftPath, tenantId, dbRealPath }) {
  const items = selectDeployItems({ only });
  return resolveThresholdEntries({
    dbRealPath, tenantId, thresholdDraftPath, selectedItems: items, criteriaDir,
  });
}

function algoLabelFor(opts) {
  return Boolean(opts['pubkey-file'] || process.env.GATE_SIGNOFF_ED25519_PUBKEY_FILE) ? 'Ed25519' : 'HMAC-SHA256';
}

const PIN_NOTE = 'note: pin 切换 criteria_state.is_current 为跨租户全局当前版，未配置本租户阈值者将 fail-closed 转 ask';

export function runDeployCli(argv = process.argv.slice(2), io = { log: (s) => process.stdout.write(`${s}\n`), err: (s) => process.stderr.write(`${s}\n`) }, extra = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    io.err(`参数错误：${err.message}`);
    return 2;
  }

  if (opts['gen-ed25519-keypair']) {
    try {
      const kp = generateEd25519Keypair({ outDir: opts['out-dir'] });
      io.log('Ed25519 密钥对已生成（目录 0700，私钥 0600，公钥 0644；私钥内容绝不打印到终端）');
      io.log(`private_key_path: ${kp.privateKeyPath}（仅老板本机保管，勿上传服务器）`);
      io.log(`public_key_path: ${kp.publicKeyPath}`);
      io.log(`public_key_sha256: ${kp.publicKeySha256}`);
      return 0;
    } catch (err) {
      io.err(`生成 Ed25519 密钥对失败：${err.message}`);
      return 2;
    }
  }

  if (opts.apply && opts['offline-sign']) {
    io.err('参数错误：--apply 不支持 --offline-sign（服务器端始终严格做 realpath 校验）');
    return 2;
  }

  // ---------- 非 --apply 分支：签名预览 / 老板本地生成签名 / dry-run（均零目标写入） ----------
  if (!opts.apply) {
    try {
      const criteriaDir = path.resolve(opts['criteria-dir'] || DEFAULT_CRITERIA_DIR);
      const bundleHash = computeCriteriaSha256(criteriaDir);

      if (opts['print-hash']) {
        io.log(bundleHash);
        return 0;
      }
      if (!opts['target-dir'] || String(opts['target-dir']).trim() === '') {
        io.err('拒绝执行：必须显式指定 --target-dir（本脚本不内置任何生产默认路径）');
        return 2;
      }

      if (opts['make-approval'] || opts['print-signing-payload']) {
        const offlineSign = opts['offline-sign'] === true;
        const realDir = offlineSign
          ? normalizeOfflineServerPath(opts['target-dir'], '--target-dir')
          : fs.realpathSync(path.resolve(opts['target-dir']));
        const tenantId = assertTenantId(opts.tenant || 't-default');
        const allowEgress = opts['allow-egress-replace'] === true; // 只认显式布尔旗标
        let dbRealPath = null;
        if (offlineSign && opts.db !== undefined) {
          dbRealPath = normalizeOfflineServerPath(opts.db, '--db');
        } else if (!offlineSign && opts.db) {
          const p = path.resolve(opts.db);
          if (!fs.existsSync(p) || !fs.statSync(p).isFile()) throw new Error(`--db 目标库文件不存在：${p}`);
          dbRealPath = fs.realpathSync(p);
        }
        if (offlineSign) {
          io.err(`offline_sign=true target_dir=${realDir} db_path=${dbRealPath === null ? 'null' : dbRealPath}`);
        }
        const entries = buildEntriesFromSelected({
          only: opts.only, criteriaDir, thresholdDraftPath: opts['threshold-draft'],
          tenantId, dbRealPath,
        });
        const thresholdsSha256 = computeThresholdsSha256(entries);
        const bodyFields = {
          version: APPROVAL_VERSION,
          action: APPROVAL_ACTION,
          approved: true,
          signer: opts.signer || (opts['print-signing-payload'] ? '<待填写 signer>' : ''),
          approved_at: opts['approved-at'] ? new Date(opts['approved-at']).toISOString() : new Date().toISOString(),
          expires_at: resolveExpiresAt(opts),
          allow_egress_replace: allowEgress,
          criteria_sha256: bundleHash,
          db_path: dbRealPath,
          target_dir: realDir,
          tenant_id: tenantId,
          thresholds_sha256: thresholdsSha256,
          files: selectDeployItems({ only: opts.only }).map((i) => i.target).sort(),
        };
        const edPrivGiven = Boolean(opts['ed25519-key-file'] || process.env.GATE_SIGNOFF_ED25519_PRIVKEY_FILE);
        if (edPrivGiven) bodyFields.alg = 'ed25519';
        const canonicalJson = canonicalJsonString(bodyFields, edPrivGiven ? 'ed25519' : 'hmac-sha256');
        const preview = buildPreview(entries, bodyFields);

        if (opts['print-signing-payload']) {
          logPreviewLines(preview, io);
          io.log(JSON.stringify({ ...bodyFields, canonical_json: canonicalJson, thresholds_preview: preview }, null, 2));
          return 0;
        }

        if (typeof bodyFields.signer !== 'string' || !bodyFields.signer.trim()) {
          throw new Error('--make-approval 必须提供非空 --signer <签核人标识>');
        }
        let signKeyArgs = {};
        if (edPrivGiven) {
          if (opts['key-file']) throw new Error('--ed25519-key-file 与 --key-file 互斥，请勿混传');
          signKeyArgs = { ed25519PrivateKey: loadEd25519PrivateKey({ keyFile: opts['ed25519-key-file'] }).privateKey, alg: 'ed25519' };
        } else {
          signKeyArgs = { keyBuffer: loadKeyMaterial({ keyFile: opts['key-file'] }).keyBuffer };
        }
        const approval = createApproval({
          ...signKeyArgs,
          targetDir: realDir,
          criteriaSha256: bundleHash,
          files: bodyFields.files,
          signer: bodyFields.signer,
          approvedAt: bodyFields.approved_at,
          expiresAt: bodyFields.expires_at,
          allowEgressReplace: bodyFields.allow_egress_replace,
          dbPath: bodyFields.db_path,
          tenantId: bodyFields.tenant_id,
          thresholdsSha256: thresholdsSha256,
        });
        const fullApproval = { ...approval, thresholds_preview: preview };
        const text = `${JSON.stringify(fullApproval, null, 2)}\n`;
        if (opts['approval-out']) {
          const outPath = path.resolve(opts['approval-out']);
          const fd = fs.openSync(outPath, 'wx', 0o600);
          try {
            fs.fchmodSync(fd, 0o600);
            fs.writeFileSync(fd, text, 'utf8');
            fs.fsyncSync(fd);
          } finally {
            fs.closeSync(fd);
          }
          logPreviewLines(preview, io);
          io.err(`审批单已生成（0600 独占新建）：${outPath}；目标=${realDir} files=${bodyFields.files.join(',')}`);
        } else {
          logPreviewLines(preview, io);
          io.log(JSON.stringify(fullApproval, null, 2));
        }
        return 0;
      }

      // dry-run：不建目录、不写任何文件、不查 --files-only 限制
      const targetDir = path.resolve(opts['target-dir']);
      const plan = planDeploy({ targetDir, criteriaDir, only: opts.only });
      io.log(`mode=dry-run targetDir=${targetDir} criteria_sha256=${bundleHash}`);
      for (const p of plan) {
        const state = p.unsafeKind ? `UNSAFE(${p.unsafeKind})` : !p.exists ? 'NEW' : p.changed ? 'REPLACE' : 'UNCHANGED';
        io.log(`[${state}] ${p.candidate} -> ${p.target} +${p.addedLines}/-${p.removedLines}`);
      }
      if (plan.some((p) => p.target !== EGRESS_TARGET)) io.log(PIN_NOTE);
      io.log('dry-run 完成：零写入（未创建目录、未修改文件、未生成备份）。');
      return 0;
    } catch (err) {
      io.err(`预检/验签未通过（零写入）：${err.message}`);
      return 2;
    }
  }

  // ---------- --apply 分支：先完整预检/验签（零写入），再进事务/写入段 ----------
  let execState = null;
  let openedDb = null;
  let db = null;
  try {
    const criteriaDir = path.resolve(opts['criteria-dir'] || DEFAULT_CRITERIA_DIR);
    const bundleHash = computeCriteriaSha256(criteriaDir);
    if (!opts['target-dir'] || String(opts['target-dir']).trim() === '') {
      throw new Error('必须显式指定 --target-dir（本脚本不内置任何生产默认路径）');
    }
    const targetDir = path.resolve(opts['target-dir']);
    const plan = planDeploy({ targetDir, criteriaDir, only: opts.only });
    const hasActionTarget = plan.some((p) => p.target !== EGRESS_TARGET);

    if (hasActionTarget && !opts.db && !opts['files-only']) {
      throw new Error('拒绝未配 --db 的 --apply 动作判据：须配 --db 落库或显式加 --files-only 确认纯文件模式（库缺阈值时判据全转 ask）');
    }

    io.log(`mode=apply targetDir=${targetDir} criteria_sha256=${bundleHash}`);
    for (const p of plan) {
      const state = p.unsafeKind ? `UNSAFE(${p.unsafeKind})` : !p.exists ? 'NEW' : p.changed ? 'REPLACE' : 'UNCHANGED';
      io.log(`[${state}] ${p.candidate} -> ${p.target} +${p.addedLines}/-${p.removedLines}`);
    }
    if (hasActionTarget) io.log(PIN_NOTE);

    const targetInfo = assertSafeTargetDir(opts['target-dir']);
    const criteriaReal = fs.realpathSync(criteriaDir);
    if (targetInfo.realDir === criteriaReal || targetInfo.realDir.startsWith(`${criteriaReal}${path.sep}`)) {
      throw new Error('targetDir 不得指向或位于候选源目录内部（防覆盖源候选）');
    }
    if (!opts['signoff-file']) throw new Error('--apply 必须同时提供 --signoff-file <老板线下签署的审批单 JSON 路径>');

    const tenantId = assertTenantId(opts.tenant || 't-default');
    let dbPath = null;
    let dbRealPath = null;
    if (opts.db) {
      if (!opts['s1a-src']) throw new Error('使用 --db 必须同时显式提供 --s1a-src <s1a 仓根路径>');
      dbPath = path.resolve(opts.db);
      if (!fs.existsSync(dbPath) || !fs.statSync(dbPath).isFile()) {
        throw new Error(`--db 指定的 sqlite 库文件不存在或不是文件（拒绝静默新建空库）：${dbPath}`);
      }
      dbRealPath = fs.realpathSync(dbPath);
    }

    const entries = resolveThresholdEntries({
      dbRealPath, tenantId, thresholdDraftPath: opts['threshold-draft'],
      selectedItems: plan.map((p) => ({ candidate: p.candidate, target: p.target })),
      criteriaDir,
    });
    const thresholdsSha256 = computeThresholdsSha256(entries);

    const signoffPath = assertSafeApprovalFile(opts['signoff-file']);
    const edPubGiven = Boolean(opts['pubkey-file'] || process.env.GATE_SIGNOFF_ED25519_PUBKEY_FILE);
    const keyCtx = edPubGiven
      ? { publicKey: loadEd25519PublicKey({ pubkeyFile: opts['pubkey-file'] }).publicKey }
      : { keyBuffer: loadKeyMaterial({ keyFile: opts['key-file'] }).keyBuffer };
    const signoff = JSON.parse(fs.readFileSync(signoffPath, 'utf8'));
    const verdict = validateSignoff(signoff, {
      expectedSha256: bundleHash,
      realTargetDir: targetInfo.realDir,
      expectedFiles: plan.map((p) => p.target),
      expectedDbPath: dbRealPath,
      expectedTenantId: tenantId,
      expectedThresholdsSha256: thresholdsSha256,
      ...keyCtx,
      nowMs: Date.now(),
    });
    if (!verdict.ok) {
      throw new Error(`审批单签名或绑定字段校验未通过：${verdict.errors.join('；')}`);
    }
    if (plan.some((p) => p.target === EGRESS_TARGET) && signoff.allow_egress_replace !== true) {
      throw new Error('本次包含 gate-noul.json，但审批单 allow_egress_replace 非 true');
    }

    let pin = null;
    let readThresholdFn = null;
    if (opts.db) {
      const mods = readS1aModules(opts['s1a-src']);
      pin = mods.pin;
      readThresholdFn = mods.readThreshold;
      openedDb = mods.openDb({ ...process.env, S1A_HOME: path.dirname(dbPath) });
      db = openedDb;
      if (path.resolve(db.name) !== dbPath || fs.realpathSync(db.name) !== signoff.db_path || dbRealPath !== signoff.db_path) {
        throw new Error(`openDb 实际打开库 realpath 与审批单 db_path 不一致：${fs.realpathSync(db.name)} vs ${signoff.db_path}`);
      }
      const uv = db.pragma('user_version', { simple: true });
      if (!uv || uv < 1) throw new Error(`--db 库 user_version 非法（未迁移库）：${uv}`);
    }
    execState = {
      plan, targetDir: targetInfo.dirPath, db, pin, readThresholdFn, entries,
      dbOptions: { tenantId, nowIso: new Date().toISOString() },
    };

    const algoLabel = algoLabelFor(opts);
    const keyCount = algoLabel === 'Ed25519' ? 14 : 13;
    io.log(`${algoLabel} 签名校验通过（${keyCount} 键含阈值哈希、DB realpath 与租户均已核验）`);
    for (const e of entries) {
      io.log(`threshold-plan: ref=${e.threshold_ref} tenant_id=${e.tenant_id} band_0..9=[${BAND_KEYS.map((k) => e.value[k]).join(',')}]`);
    }
  } catch (err) {
    if (openedDb) { try { openedDb.close(); } catch { /* ignore */ } }
    io.err(`预检/验签未通过（零写入）：${err.message}`);
    return 2;
  }

  // 进入写入与事务段：此处失败才声明回滚
  try {
    const res = executeAtomicDeploy({
      plan: execState.plan,
      targetDir: execState.targetDir,
      db: execState.db,
      pin: execState.pin,
      readThresholdFn: execState.readThresholdFn,
      entries: execState.entries,
      dbOptions: execState.dbOptions,
      fault: resolveTestFault(extra),
      hooks: extra.hooks || {},
    });
    for (const b of res.backups) io.log(`backup: ${b}`);
    io.log(`apply 完成：${algoLabelFor(opts)} 签名校验通过，文件写入=${res.writtenCount} 目标=${fs.realpathSync(opts['target-dir'])}`);
    for (const d of res.dbSummary) io.log(`db: ${JSON.stringify(d)}`);
    return 0;
  } catch (err) {
    io.err(`写入/事务失败，已回滚事务并恢复文件：${err.message}`);
    return 2;
  } finally {
    if (execState.db) {
      try { execState.db.close(); } catch { /* ignore */ }
    }
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isMainModule()) {
  process.exitCode = runDeployCli();
}

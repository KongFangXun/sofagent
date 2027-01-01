// apps/channel-feishu/src/verify.mjs · 飞书回调验签（挂载口径见 `changelog/v1/v1.0.0.md` §4「回调链路」行）
// 三件：原文 body + 时间窗（±300 秒）+ Encrypt Key 签名。缺 key / 缺头一律拒（fail-closed）。
// 密钥只从环境变量读：FEISHU_ENCRYPT_KEY；缺则 throw（不提供内置默认密钥——写死密钥等于把验签做成装饰）。
// 注意：签名算的是**原文 body 字节**，不是 JSON.parse 之后重新序列化的结果。

import crypto from 'node:crypto';

/** 时间窗：±300 秒（飞书事件允许的时钟漂移） */
export const SIGNATURE_WINDOW_MS = 300_000;

const HEADER_TS = 'x-lark-request-timestamp';
const HEADER_NONCE = 'x-lark-request-nonce';
const HEADER_SIG = 'x-lark-signature';

function encryptKeyOf() {
  const key = (process.env.FEISHU_ENCRYPT_KEY || '').trim();
  if (key === '') throw new Error('FEISHU_ENCRYPT_KEY 未设置（验签不提供内置默认密钥）');
  return key;
}

const fail = (code, message) => ({ ok: false, code, message });

/** 飞书加密事件体：AES-256-CBC，key = sha256(encryptKey)，iv = 密文前 16 字节 */
function decryptBody(encryptKey, b64) {
  const key = crypto.createHash('sha256').update(encryptKey, 'utf8').digest();
  const buf = Buffer.from(b64, 'base64');
  if (buf.length <= 16) throw new Error('加密体过短');
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, buf.subarray(0, 16));
  return Buffer.concat([decipher.update(buf.subarray(16)), decipher.final()]).toString('utf8');
}

/**
 * 验签 + 解出事件。
 * @param {Buffer|string} rawBody 原始请求体（签名按它的字节算）
 * @param {object} headers 请求头（大小写不敏感，取小写键）
 * @param {number} now 当前毫秒时间戳（测试可注入）
 * @returns {{ok:true, event:object}|{ok:false, code:string, message:string}}
 */
export function verifyCallback(rawBody, headers = {}, now = Date.now()) {
  const encryptKey = encryptKeyOf();
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');

  const ts = headers[HEADER_TS];
  const nonce = headers[HEADER_NONCE];
  const sig = headers[HEADER_SIG];
  if (!ts || !nonce || !sig) return fail('TOKEN_INVALID', '缺签名头（timestamp / nonce / signature）');

  const tsMs = Number(ts) * 1000;
  if (!Number.isFinite(tsMs)) return fail('TOKEN_INVALID', 'timestamp 不是数字');
  if (Math.abs(now - tsMs) > SIGNATURE_WINDOW_MS) return fail('TOKEN_INVALID', '时间窗超出 ±300 秒');

  const want = crypto.createHash('sha256').update(`${ts}${nonce}${encryptKey}`, 'utf8').update(body).digest();
  const given = Buffer.from(String(sig), 'utf8');
  const wantHex = Buffer.from(want.toString('hex'), 'utf8');
  if (given.length !== wantHex.length || !crypto.timingSafeEqual(given, wantHex)) {
    return fail('TOKEN_INVALID', '签名不符（原文 body 被改或密钥不对）');
  }

  let parsed;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return fail('TOKEN_INVALID', '回调体不是合法 JSON');
  }
  // 加密事件体：encrypt 字段是 base64 密文，解出后才是业务事件
  if (parsed && typeof parsed.encrypt === 'string') {
    try {
      parsed = JSON.parse(decryptBody(encryptKey, parsed.encrypt));
    } catch (e) {
      // 解密失败对外给统一文案，不带 crypto 库消息（同 console / 回调兜底口径）；细节只进服务端日志
      console.error(e);
      return fail('TOKEN_INVALID', '加密体解不开（解密失败）');
    }
  }
  return { ok: true, event: parsed };
}

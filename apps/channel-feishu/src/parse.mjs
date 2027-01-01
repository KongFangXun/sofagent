// apps/channel-feishu/src/parse.mjs · 口令解析（确定性，不用模型）
// 只认完整形态「同意 <domain>/<ref> [<nonce>]」：前缀必须等于**当前域**，否则一律 null（跨前缀同名 ref 不误签）。
// 口令只用于**定位**待签：不带 nonce 时不签，由调用方回报待签摘要并要求补卡片编号（`apps/db/schema.sql` §12 卡片协议）。
// 前缀只用于口令消歧，不改 object_state.object_ref 的存储形态（库里仍是裸值）。
// 旧口令「我认」不兼容、不做别名：审批用语只有「同意」，两套口令并存等于给调用方一个猜错的机会。

// ref 字符集收窄到 [A-Za-z0-9._#-]：中文 / 空白 / 斜杠一律不收，免得把整句话当 ref
// `#` 必须收：object_ref 存储形态含 `#`（如 ticket#847219），不收则口令永远定位不到本人待签（真飞书实测 2026-12-09）
const ACCEPT_RE = /^同意\s+([A-Za-z0-9._-]+)\/([A-Za-z0-9._#-]+)(?:\s+(\S+))?$/;

/**
 * @param {string} text 群消息原文
 * @param {string|null} domainId 当前域的 domain_id（来自 token 的授权域）
 * @returns {{domain_id:string, object_ref:string, nonce:string|null}|null}
 */
export function parseAccept(text, domainId) {
  const m = String(text ?? '').trim().match(ACCEPT_RE);
  if (!m) return null;
  if (!domainId || m[1] !== domainId) return null;
  // object_ref 返回裸值（与 object_state 存储一致）；前缀已用于消歧
  return { domain_id: m[1], object_ref: m[2], nonce: m[3] ?? null };
}

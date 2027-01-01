// apps/channel/src/kind.mjs · 会话锚推导（IM 事件三元组 → dsh_session_id）
// 纯函数：无副作用、不 import db、不读环境变量，可独立 `node -e` 调。
// 口径与服务器转发器生产格式 feishu:'{chat_id}:{message_id}' 对齐（真回调实测 2026-12-07）。
// 粒度：消息级——一条消息 = 一个锚 = 一条链证；root_id 只作 message_id 缺失时的回落，不作主锚。

const MAX_PART = 256;

/** 单段规范化：非 string / 空 / 含控制字符 / 超长 / 孤立代理 → null */
function part(raw) {
  if (typeof raw !== 'string') return null;
  if (raw.length === 0 || raw.length > MAX_PART) return null;
  if (/[\u0000-\u001f\u007f-\u009f]/.test(raw)) return null;
  if (raw.replace(/[\s\p{Cf}]/gu, '') === '') return null;
  if (!raw.isWellFormed()) return null;
  return raw;
}

/**
 * 由 IM 事件三元组推导会话锚。
 * @param {{channel:string, chat_id:string, root_id?:string|null, message_id?:string|null}} ev
 * @returns {string|null} `${channel}:${chat_id}:${message_id ?? root_id}`；任一必填缺 → null
 */
export function anchorOf({ channel, chat_id: chatId, root_id: rootId, message_id: messageId } = {}) {
  const ch = part(channel);
  const chat = part(chatId);
  const msg = part(messageId) ?? part(rootId);
  if (!ch || !chat || !msg) return null;
  return `${ch}:${chat}:${msg}`;
}

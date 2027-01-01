'use strict';

/**
 * 预演只读读数（RP-16 M2 丙线 · 丙产品定义签已签）。
 *
 * 背景：预演件（RP-11 阶段 3）未就位，本批为 dev-pass 隔离夹具口径——
 * 本模块只做规范化 + 成行单一正本；测试夹具显式标注「夹具不充真实读数」。
 * 真实预演读数挂 real-pending（RP-11 阶段 3 校准与丙线验收），不冒充 site-pass。
 *
 * 口径（0132）：`/v1/handoff` 成功响应可选只读键
 *   `preview_readout: { top: string[], surprise: number }`
 *   · top ≤3 候选文本；surprise 有限数 0–1；不出权重 / 置信度细节；
 *   · 无数据整键省略（不是 null / 空对象）；坏输入 fail-safe 视为无数据，
 *     不影响 handoff 成功与判定 / 写面。
 */

/** top 候选文本上限（0132 签核口径） */
export const PREVIEW_TOP_MAX = 3;

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** 单项清洗：非字符串 / 洗完为空串 → null（该项不合法） */
function cleanItem(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(CONTROL_CHARS, '').trim();
  return text === '' ? null : text;
}

/**
 * 规范化可选只读预演读数。
 * 坏输入一律返回 null（视为无数据）：
 *  - 顶层非普通对象；
 *  - top 非数组 / 0 项 / 超过 3 项 / 任一项非字符串或洗完为空串；
 *  - surprise 非有限数 / NaN / ±Infinity / 越界 [0,1]。
 * 不夹带权重、置信度等额外字段。
 * @param {unknown} raw
 * @returns {{ top: string[], surprise: number } | null}
 */
export function normalizePreviewReadout(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const topRaw = raw.top;
  if (!Array.isArray(topRaw)) return null;
  if (topRaw.length === 0 || topRaw.length > PREVIEW_TOP_MAX) return null;
  const top = [];
  for (const item of topRaw) {
    const clean = cleanItem(item);
    if (clean === null) return null;
    top.push(clean);
  }
  const surprise = raw.surprise;
  if (typeof surprise !== 'number' || !Number.isFinite(surprise) || surprise < 0 || surprise > 1) return null;
  return { top, surprise };
}

/**
 * 成行单一正本：`预演：下一状态 1) a 2) b 3) c · 惊讶度 0.xx`。
 * 无数据返回空串（整行省略）；surprise 取两位小数 `toFixed(2)`（`0.xx`，
 * 对齐 RP-16 丙产品定义签与计划 v2.9 签核字面 `0.xx`）。
 * 飞书卡与 Console 两面向共用本函数，格式不允许各写一份。
 * @param {{ top: string[], surprise: number } | null | undefined} readout
 * @returns {string}
 */
export function formatPreviewReadoutLine(readout) {
  if (!readout) return '';
  const items = readout.top.map((text, i) => `${i + 1}) ${text}`).join(' ');
  if (!items) return '';
  return `预演：下一状态 ${items} · 惊讶度 ${readout.surprise.toFixed(2)}`;
}

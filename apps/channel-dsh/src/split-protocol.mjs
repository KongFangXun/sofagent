// split-protocol.mjs · SPLIT 拆单块纯协议解析（零 IO；RP-26 K-09）
// 口径：worker 在 report.summary 末尾写 <<<SPLIT ... >>> 块；本模块只剥块、规范化条目。
// 块 malformed（无闭标记 / 非 JSON / 非数组 / 任一元素缺键或类型不符）→ 整块丢弃，不抛异常。

const MAX_TITLE = 64;
const MAX_SPEC_JSON = 2048;

function nonEmptyString(v) {
  return typeof v === 'string' && v.trim() !== '';
}

/** 单条规范化；不符契约返 null */
function normalizeSplit(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { title, assignee, spec, budget } = raw;
  if (!nonEmptyString(title) || String(title).length > MAX_TITLE) return null;
  if (!nonEmptyString(assignee)) return null;
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  if (!Number.isSafeInteger(budget) || budget < 0) return null;
  if (JSON.stringify(spec).length > MAX_SPEC_JSON) return null;
  return { title: String(title).trim(), assignee: String(assignee).trim(), spec, budget };
}

/**
 * 剥离 summary 中第一个 SPLIT 块（只认首个，其余块原样留在 body）。
 * @param {*} summary
 * @returns {{ body: string|*, splits: object[] }}
 */
export function extractSplit(summary) {
  if (typeof summary !== 'string') return { body: summary, splits: [] };
  const open = summary.indexOf('<<<SPLIT');
  if (open < 0) return { body: summary, splits: [] };
  const close = summary.indexOf('>>>', open + '<<<SPLIT'.length);
  if (close < 0) return { body: summary, splits: [] }; // 无闭标记：原文不动
  const body = (summary.slice(0, open) + summary.slice(close + 3)).trim();
  let parsed;
  try {
    parsed = JSON.parse(summary.slice(open + '<<<SPLIT'.length, close).trim());
  } catch {
    return { body, splits: [] }; // 非 JSON：整块丢弃
  }
  if (!Array.isArray(parsed)) return { body, splits: [] };
  const splits = [];
  for (const raw of parsed) {
    const norm = normalizeSplit(raw);
    if (!norm) return { body, splits: [] }; // 任一元素不符：整块丢弃
    splits.push(norm);
  }
  return { body, splits };
}

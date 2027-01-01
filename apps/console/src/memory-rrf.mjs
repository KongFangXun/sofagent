// apps/console/src/memory-rrf.mjs · 两路 RRF 融合（纯函数，可单测；去重口径：命中项先按 sha12 去重再 map）
//
// 两路键空间均为 sha12；对齐只准 sha12 相等匹配，禁下标对齐。
// 公式：score_rrf = 1/(60+rank_sem) + W·1/(60+rank_rule)；
//   W：reason_code ≠ null → 2.5（规则路精确命中占优）；reason_code = null → 1（等权不奖励老判据）。
// 三段互斥：
//   (a) 两路均有 → 按 score_rrf 降序置顶，同分按 sha12 升序；
//   (b) 仅规则路 → 紧随 (a)，按规则路文件序；
//   (c) 仅语义路且仍在文件（ids_sem ∩ all_ids \ ids）→ 不进 required[]，
//       按 ids_sem 序落 required_semantic[]（文本，查 lines_by_id）+ 同序同长 required_semantic_ids[]。
// stale_ids = ids_sem \ all_ids（TOCTOU：文件里已不在的语义路条目丢弃并记日志）。

const K = 60;

/**
 * 融合两路 id 序。
 * @param {object} args
 * @param {string[]} args.ids_sem   语义路 id 序（s1a memory-rank 返回的 ids）
 * @param {string[]} args.all_ids   规则路过滤前全集 id（precheck.all_ids）
 * @param {string[]} args.ids_rule  规则路命中 id 序（precheck.ids）
 * @param {Record<string,string>} args.lines_by_id  id → 判据要求文本（precheck.lines_by_id）
 * @param {number} args.W           规则路权重（2.5 / 1）
 * @returns {{ required: string[], required_semantic: (string|null)[], required_semantic_ids: string[], required_top: string[], stale_ids: string[] }}
 */

/**
 * RRF 规则路权重（去重口径：命中项先按 sha12 去重再 map）：reason_code 为 null/undefined → 1（等权不奖励老判据）；
 * 否则 → 2.5（规则路精确命中占优）。
 * @param {string|null|undefined} reasonCode
 * @returns {number}
 */
export function rrfWeight(reasonCode) {
  return reasonCode == null ? 1 : 2.5;
}
export function fuse({ ids_sem = [], all_ids = [], ids_rule = [], lines_by_id = {}, W = 1 }) {
  const semSet = new Set(ids_sem);
  const ruleSet = new Set(ids_rule);
  const allSet = new Set(all_ids);

  // 名次（1 起，与 RRF 公式口径一致）；纯函数内下标即名次。
  const ruleRank = new Map(ids_rule.map((id, i) => [id, i + 1]));
  const semRank = new Map(ids_sem.map((id, i) => [id, i + 1]));

  const both = ids_rule.filter((id) => semSet.has(id));
  const ruleOnly = ids_rule.filter((id) => !semSet.has(id));

  const score = (id) => {
    const rs = ruleRank.get(id) ?? 1;
    const ss = semRank.get(id) ?? 1;
    return 1 / (K + ss) + W * (1 / (K + rs));
  };

  // 同分 tie-break：sha12 升序（R1 N3：无 tie-break 时 W=1 下精确并列序随机）。
  both.sort((a, b) => score(b) - score(a) || (a < b ? -1 : a > b ? 1 : 0));

  const required = [...both, ...ruleOnly];

  // (c) 段：语义路 ∩ 全集 \ 规则路，按 ids_sem 序；文本从 lines_by_id 取。
  // 缺键位置保留 null 占位（不 filter）：required_semantic 与 required_semantic_ids 同序同长，
  // 命中项先按 sha12 去重再 map；server 经 precheck 路径 lines_by_id 覆盖全部 all_ids，实际不会出现 null。
  const semOnly = ids_sem.filter((id) => allSet.has(id) && !ruleSet.has(id));
  const required_semantic_ids = semOnly;
  const required_semantic = semOnly.map((id) =>
    Object.prototype.hasOwnProperty.call(lines_by_id, id) ? lines_by_id[id] : null
  );

  const stale_ids = ids_sem.filter((id) => !allSet.has(id));

  const required_top = required.slice(0, 5);

  return {
    required,
    required_semantic,
    required_semantic_ids,
    required_top,
    stale_ids,
  };
}

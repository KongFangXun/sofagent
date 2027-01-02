/**
 * apps/bridge/src/instance-id.mjs · RP-30 P1 实例标识单一真源（R1-07）
 *
 * 桥侧 `apps/channel-dsh/src/ledger-bridge.mjs` 与 console 侧 `apps/console/src/edge-http.mjs`
 * 两侧共用本件的字符集 / 长度口径；两侧不得再各自硬编码同一正则字面量（避免后续一侧放宽 / 收紧
 * 另一侧不跟的漂移风险）。
 *
 * 口径：实例标识为非空字符串，1–64 字符，字符集 `A-Z a-z 0-9 . _ -`；
 * 空串 / 空白 / 越界由调用方按 `nonEmpty` 前置判定，非法值一律 fail-closed 抛错，不得拼路径。
 */

/** 实例标识字符集 / 长度正则（唯一真源） */
export const INSTANCE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * 桥 env 契约键名（单一真源；R1-01 键名漂移修复）：实例标识 / 实例归属域由桥读取的真实 env 键。
 * 预检 / 手册 / 测试一律引用本常量，不得再各自硬编码键名字面量，避免与桥源码契约漂移。
 */
export const ENV_BRIDGE_INSTANCE = 'STATION_BRIDGE_INSTANCE';
export const ENV_BRIDGE_DOMAIN = 'STATION_BRIDGE_DOMAIN';

/**
 * 校验实例标识是否合法。
 * @param {unknown} v 待校验值
 * @returns {boolean} 仅当为非空字符串且匹配 `INSTANCE_ID_RE` 时为 true；其余形态（对象 / 数字 / 空白 / 超长等）返回 false。
 */
export function isValidInstanceId(v) {
  return typeof v === 'string' && INSTANCE_ID_RE.test(v);
}

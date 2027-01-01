// apps/bridge/test/seal-snapshot.mjs · 测试专用工具（非测试套件，仅被各测试 import）：
// 把 seal 的 dist 快照成调用方 tmp 下的进程私有副本，隔离并发 `build` 清空重写共享 dist 的空窗。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');

/** 未显式配置 SOFAGENT_SEAL_BIN 时的默认 seal 入口路径（仅用于解析与存在性判断） */
export function defaultSealBin() {
  return path.join(path.dirname(REPO), 'sofagent-seal', 'dist', 'cli.js');
}

/**
 * 解析 seal 可执行入口并返回私有快照的绝对路径：
 * - 标准布局 `<pkg>/dist/<bin>` 且 dist 目录或入口文件在位：把 dist/、package.json、data/ 拷入 `<tmpDir>/seal-snapshot`，
 *   用 `node <staged>/cli.js --version` 冒烟确认整棵静态依赖图可读，成功返回私有 cli 绝对路径。
 * - 拷贝正撞并发构建 clean 窗口（ENOENT / 半成品语法错误 / 冒烟非 0）时退避 250ms 重试至多 80 次（预算 >20s）。
 * - seal 未装（dist 目录与入口都不存在）或非 dist 目录布局的自定义包装脚本：原样返回源路径，
 *   由各调用方既有的 `existsSync` 分支走原有 not-measured（rc=3）语义，不替它们造 seal。
 * 快照位于调用方传入的 tmpDir 内，随调用方清理 tmpDir 一并回收。
 */
export function preparePrivateSeal(tmpDir, source = process.env.SOFAGENT_SEAL_BIN ?? defaultSealBin()) {
  if (!source) return source;
  const sourceAbs = path.resolve(source);
  const sealDistDir = path.dirname(sourceAbs);
  const sealPkgRoot = path.dirname(sealDistDir);
  if (path.basename(sealDistDir) !== 'dist') return source;
  if (!fs.existsSync(sourceAbs) && !fs.existsSync(sealDistDir)) return source;

  const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const snapshotRoot = path.join(tmpDir, 'seal-snapshot');
  const stagedCli = path.join(snapshotRoot, 'dist', path.basename(sourceAbs));
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      fs.rmSync(snapshotRoot, { recursive: true, force: true });
      fs.mkdirSync(path.join(snapshotRoot, 'dist'), { recursive: true });
      fs.cpSync(sealDistDir, path.join(snapshotRoot, 'dist'), { recursive: true, force: true });
      for (const item of ['package.json', 'data']) {
        const src = path.join(sealPkgRoot, item);
        if (fs.existsSync(src)) fs.cpSync(src, path.join(snapshotRoot, item), { recursive: true, force: true });
      }
      execFileSync(process.execPath, [stagedCli, '--version'], { stdio: 'ignore', timeout: 10000 });
      return stagedCli;
    } catch {
      sleepSync(250);
    }
  }
  return source;
}

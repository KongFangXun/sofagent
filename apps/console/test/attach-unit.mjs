// apps/console/test/attach-unit.mjs · attach.mjs 白盒直调（轮二十二）。
// 跑法：node apps/console/test/attach-unit.mjs
// 为什么要有本件：runNode 清子进程 NODE_OPTIONS 后，up-feishu ⑱⑱b⑲⑳㉒㉓㉔ 原靠 `NODE_OPTIONS=--require` 注入守的
//   flat / flatS / cap / 单行尾标 / 透传前缀 / 控制符字面化 / 双通道序 全部零守。本件**不经 NODE_OPTIONS**，直接 import 直调。
// 口径如实（本件不即兴改产品语义，只锁现状；与头注不符处见各用例注）：
//   · TAB 并非「原样」——CTL 的 \p{Cc} 覆盖 U+0009，TAB 转 \u0009（轮二十三 S-1：头注已改口「TAB 与其余 \p{Cc} 同转」，U6 锁实况）；
//   · 「仅截断标记无正文 → ''」不成立——tail 自带 `\n` 前缀，70000 个换行的 stderr 打出 `[stderr]` + 空行 + 尾标（截断不静默，U2b 锁）。
//     轮二十三 S-2：原跳过分支 `lines[0].startsWith('    …（输出超')` 是死代码，已删；U2b 形态不变。
// 退出码：0 全过 · 1 有红
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { attachOutput, flat, flatS, ATTACH_LINE_CAP, ATTACH_CHARS_CAP } from '../../cli/attach.mjs';

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`);
  }
}
const cps = (s) => Array.from(s).length;
const PREFIX = '    | ';
const CH_TAIL = `    …（输出超 ${ATTACH_CHARS_CAP} 码点，余省——子进程输出异常大，可能是注入；子进程自身的错误行若在余省段则不可见，须人工复核）`;
/** 单行尾标字面（轮二十五 I-3：自报裁前原长 N；轮二十六 I-3：通道已裁且裁点在行中间时 N 前加「≥ 」） */
const LINE_TAIL = (n, ge = false) => `…（本行原 ${ge ? '≥ ' : ''}${n} 码点，裁至 ${ATTACH_LINE_CAP}）`;
/** 附后行去前缀、去单行尾标后的正文（按码点计数的对象） */
const bodyOf = (row) => {
  const body = row.slice(PREFIX.length);
  const m = body.match(/…（本行原 (?:≥ )?\d+ 码点，裁至 \d+）$/u);
  return m ? body.slice(0, -m[0].length) : body;
};
/** 每行 256 码点（255 'a' + 换行）的 n 行串：总码点 = 256n，任一行不超 400（不触发单行尾标，隔离通道 cap 判据） */
const lines256 = (n) => `${'a'.repeat(255)}\n`.repeat(n);

console.log('\nattach.mjs 白盒（附后段 · 插值面转义 · 码点判 · 单行尾标 · 双通道序）');

// U1 基本形态：stderr 两行 → [stderr] 段 + 每行 `    | ` 前缀
check('U1 attachOutput({stderr:"a\\nb"}) → "    [stderr]\\n    | a\\n    | b"', () => {
  assert.equal(attachOutput({ stderr: 'a\nb' }), '    [stderr]\n    | a\n    | b');
});

// U2 空 → ''（三形态：空串 / 缺字段 / null）；「仅截断标记」如实：打出 [stderr] + 尾标（跳过分支死代码，不假装能跳）
check('U2 空 stderr + 空 stdout → ""（空串 / 缺字段 / null 三形态）', () => {
  assert.equal(attachOutput({ stderr: '', stdout: '' }), '');
  assert.equal(attachOutput({}), '');
  assert.equal(attachOutput(null), '');
});
check('U2b 仅尾标无正文（70000 个换行 → 裁后空行全 pop）→ 打 [stderr] + 尾标，**不静默**（卡面「→ ""」驳回：跳过分支曾是死代码，轮二十三 S-2 已删）', () => {
  const r = attachOutput({ stderr: '\n'.repeat(70000) });
  assert.equal(r, `    [stderr]\n\n${CH_TAIL}`);
});

// U3 单行尾标（Z-4）：401 码点 → 400 + `…（本行原 401 码点，裁至 400）`；恰 400 → 无尾标；判据按码点（400 个 emoji 的 UTF-16 length 800 不裁）
check('U3 单行 401 码点 → 400 + 尾标「…（本行原 401 码点，裁至 400）」（自报原长）· `…` 与尾标同单行；恰 400 → 无尾标', () => {
  const over = attachOutput({ stderr: 'x'.repeat(ATTACH_LINE_CAP + 1) });
  assert.equal(over, `    [stderr]\n    | ${'x'.repeat(ATTACH_LINE_CAP)}${LINE_TAIL(ATTACH_LINE_CAP + 1)}`);
  const exact = attachOutput({ stderr: 'x'.repeat(ATTACH_LINE_CAP) });
  assert.equal(exact, `    [stderr]\n    | ${'x'.repeat(ATTACH_LINE_CAP)}`);
  // 修前（轮二十一）形态是 `…` 无尾标——回退验证 RB3：删尾标 → 本断言红
  assert.equal(over.split('\n').length, 2, '尾标须与裁后正文同一行');
});
check('U3a 单行尾标自报原长（轮二十五 I-3 · 轮二十六改守「≥」）：单行 65546 码点 → 总量裁到 65536 · 裁点在行中间 → 单行尾标写「本行原 ≥ 65536」· 不写假精确值（131072 / 1000000 单行裁后同形）· 多行未截行仍写精确 33000', () => {
  // 原长取自 cps.slice **之后**的行（attachOutput 先按通道裁再逐行裁）——单行 65546 经 cap 切成 65536 码点一行，再被单行裁到 400；
  //   轮二十六 I-3 真修：N=65536 对任何 >65536 的单行同形（131072 算丢 65136 实丢 130672）——真实原长无上界，尾标写「≥」。
  //   回退验证 RB-I-3：删 `ge` 条件（恒空串）→ 本断言红 + U3f 红
  const r = attachOutput({ stderr: 'x'.repeat(65546) });
  const lines = r.split('\n');
  assert.equal(lines.length, 4, `[stderr] / 单行尾标行 / 空行 / 体量尾标：${lines.length}`);
  assert.equal(lines[1], `    | ${'x'.repeat(400)}${LINE_TAIL(65536, true)}`, `单行尾标应写「本行原 ≥ 65536」：\n${lines[1].slice(-60)}`);
  assert.equal(lines[3], CH_TAIL);
  assert.match(lines[3], /输出超 65536/u);
  // 更长单行（131072）裁后尾标同形——证「≥」不写假精确值
  const r131 = attachOutput({ stderr: 'x'.repeat(131072) }).split('\n');
  assert.equal(r131[1], `    | ${'x'.repeat(400)}${LINE_TAIL(65536, true)}`, `131072 单行尾标应与 65546 同形「≥ 65536」：\n${r131[1].slice(-60)}`);
  // 多行形态：两行各 33000 → 总量 66001 超 cap，首行被 cap 保留整 33000（未跨行切，非末行）→ 尾标写精确 33000 无「≥」
  const r2 = attachOutput({ stderr: `${'y'.repeat(33000)}\n${'z'.repeat(32536)}` });
  const l2 = r2.split('\n');
  assert.ok(l2[1].endsWith(LINE_TAIL(33000)), `首行尾标应写精确 33000 无「≥」：\n${l2[1].slice(-60)}`);
  assert.ok(!l2[1].includes('≥'), '非末行 / 未截行不得出现「≥」');
});
check('U3b 单行尾标按码点判：400 个 😀（UTF-16 length 800）→ 无尾标；401 个 → 400 + 尾标（不切半代理对）', () => {
  assert.equal(attachOutput({ stderr: '😀'.repeat(ATTACH_LINE_CAP) }), `    [stderr]\n    | ${'😀'.repeat(ATTACH_LINE_CAP)}`);
  const r2 = attachOutput({ stderr: '😀'.repeat(ATTACH_LINE_CAP + 1) }).split('\n');
  assert.equal(r2.length, 2);
  const body = bodyOf(r2[1]);
  assert.equal(cps(body), ATTACH_LINE_CAP, `裁后应恰 ${ATTACH_LINE_CAP} 码点：${cps(body)}`);
  assert.ok(body.endsWith('😀'), '裁后末码点应是完整 😀（不切半代理对）');
});
check('U3c 单行裁在码点边界、转义在裁**后**：398 a + ESC + b + c（401 码点）→ 398 a + \\u001b + b + 尾标', () => {
  const s2 = `${'a'.repeat(398)}\x1bbc`;
  const r2 = attachOutput({ stderr: s2 });
  assert.equal(r2, `    [stderr]\n    | ${'a'.repeat(398)}\\u001bb${LINE_TAIL(401)}`, '裁前 400 码点 = 398 a + ESC + b（ESC 整体保留再转义成 6 字符字面）');
  // 恰 400 码点（398 a + ESC + b）→ 不裁；ESC 转义后变 403 字符也不触发尾标（判据是裁前码点数）
  assert.equal(attachOutput({ stderr: `${'a'.repeat(398)}\x1bb` }), `    [stderr]\n    | ${'a'.repeat(398)}\\u001bb`);
});
check('U3d 尾标数字按码点不按 UTF-16 length（轮二十六 I-5）：401 个 😀（码点 401 · UTF-16 802）单行 → 尾标「本行原 401 码点」', () => {
  // `lcps.length`→`l.length` 变异 → 写「原 802」→ 红（RB-I-5）。U3b 只守「裁不裁」，本条守「尾标数字」——此前 `cps.length`→`l.length` 零守（S2 轮二十五 RB-new#2）
  const r = attachOutput({ stderr: '😀'.repeat(401) });
  assert.equal(r, `    [stderr]\n    | ${'😀'.repeat(400)}${LINE_TAIL(401)}`, `尾标应写 401（码点）非 802（UTF-16 length）：\n${r.slice(-40)}`);
  assert.ok(!r.includes('802'), '尾标不得写 UTF-16 length 802');
});
check('U3e 裁掉的恰是末尾换行 → 末行完整写精确值无「≥」（轮二十六 I-3 · S3 修正判据）：65000a + \\n + 535b + \\n（65537）→ 第二行「本行原 535 码点」', () => {
  // 真相：第 65536 码点（索引 65535）是第二行末的 b，第 65537 码点（索引 65536）是 '\n'——裁掉的只是行尾符，第二行 535 码点完整。
  //   任务书原单条件 `!s.endsWith('\n')` 在此误判为「截」→ 写「≥ 535」→ 红（RB-I-3b：cutMidLine 去掉 `&& cps[C] !== '\\n'` → 本断言红）
  const s = `${'a'.repeat(65000)}\n${'b'.repeat(535)}\n`;
  assert.equal(cps(s), ATTACH_CHARS_CAP + 1, `夹具自检：码点应恰 65537：${cps(s)}`);
  const r = attachOutput({ stderr: s });
  const lines = r.split('\n');
  assert.equal(lines.length, 5, `[stderr] / 首行 / 第二行 / 空行 / 体量尾标：${lines.length}\n${r.slice(-120)}`);
  assert.equal(lines[0], '    [stderr]');
  assert.ok(lines[1].endsWith(LINE_TAIL(65000)), `首行应写精确 65000：\n${lines[1].slice(-50)}`);
  assert.ok(!lines[1].includes('≥'), '首行非末行不得写「≥」');
  assert.equal(lines[2], `    | ${'b'.repeat(400)}${LINE_TAIL(535)}`, `末行完整，尾标应写精确 535 无「≥」：\n${lines[2].slice(-50)}`);
  assert.ok(!lines[2].includes('≥'), '裁掉的只是末尾换行时末行不得写「≥」');
  assert.equal(lines[3], '', '体量尾标前空行（tail 自带 \\n）');
  assert.equal(lines[4], CH_TAIL, '总量仍超 cap，体量尾标照打');
});
check('U3f 裁点在行中间 → 末行写「≥」（轮二十六 I-3）：65000a + \\n + 536b + \\n + X（65539）→ 第二行裁到 535 → 「本行原 ≥ 535 码点」', () => {
  // 真相：第 65536 码点是第二行第 535 个 b，第 65537 码点是第 536 个 b——裁点在行中间，第二行真被截（536 → 535）。
  //   回退验证 RB-I-3：删 `ge` 条件 → 本断言红（「≥」消失）
  const s = `${'a'.repeat(65000)}\n${'b'.repeat(536)}\nX`;
  assert.equal(cps(s), ATTACH_CHARS_CAP + 3, `夹具自检：码点应恰 65539：${cps(s)}`);
  const r = attachOutput({ stderr: s });
  const lines = r.split('\n');
  assert.equal(lines.length, 5, `[stderr] / 首行 / 第二行 / 空行 / 体量尾标：${lines.length}`);
  assert.equal(lines[0], '    [stderr]');
  assert.ok(lines[1].endsWith(LINE_TAIL(65000)), `首行非末行，写精确 65000：\n${lines[1].slice(-50)}`);
  assert.ok(!lines[1].includes('≥'), '首行非末行不得写「≥」');
  assert.equal(lines[2], `    | ${'b'.repeat(400)}${LINE_TAIL(535, true)}`, `末行被截，尾标应写「≥ 535」：\n${lines[2].slice(-50)}`);
  assert.equal(lines[3], '', '体量尾标前空行（tail 自带 \\n）');
  assert.equal(lines[4], CH_TAIL, '总量仍超 cap，体量尾标照打');
  assert.ok(!r.includes(`${PREFIX}X`), '被裁掉的 X 行不得出现');
});

// U4 通道 cap：256 码点/行 × 256 = 65536 → 无「输出超」尾标；再 + 2 码点 → 裁回 256 行整 + 尾标（尾标前恰一空行：tail 自带 \n）
check('U4 通道 65538 码点 → 尾标「输出超 65536 码点」；恰 65536 → 无尾标（每行 ≤ 400，隔离单行尾标）', () => {
  assert.equal(ATTACH_CHARS_CAP, 65536);
  // 恰 65536 码点：256 行（255 a + 换行 ×256，末尾空段 pop）→ 256 行正文，无尾标
  const exactLines = attachOutput({ stdout: lines256(256) }).split('\n');
  assert.equal(exactLines.filter((l) => l.startsWith(PREFIX)).length, 256);
  assert.equal(exactLines[0], '    [stdout]');
  assert.equal(exactLines.length, 257);
  assert.doesNotMatch(exactLines.join('\n'), /输出超/u);
  // 65536 + 2 码点 → 裁到 65536（同 256 行）→ 256 行正文 + 尾标（尾标前恰一空行：tail 自带 \n）
  const over = attachOutput({ stdout: `${lines256(256)}b\n` }).split('\n');
  assert.equal(over.filter((l) => l.startsWith(PREFIX)).length, 256, '裁后正文行数应与恰 65536 时同');
  assert.equal(over.at(-1), CH_TAIL);
  assert.equal(over.at(-2), '', '尾标前应有一空行（tail 的 \n 前缀）');
  // 多出的 'b' 不出现（被裁）
  assert.ok(!over.some((l) => l === `${PREFIX}b`));
});
check('U4b 通道 cap 按码点：32800 😀 + "\\n真因"（码点 32802 ≤ 65536 · UTF-16 length 65602）→ 无「输出超」尾标 · 真因行保留（I-2）', () => {
  const s = `${'😀'.repeat(32800)}\n真因`;
  assert.ok(s.length > ATTACH_CHARS_CAP, `夹具 UTF-16 须超 cap：${s.length}`);
  assert.ok(cps(s) <= ATTACH_CHARS_CAP, `夹具码点须 ≤ cap：${cps(s)}`);
  const r = attachOutput({ stderr: s });
  // 修前判据 s.length（65602 > 65536）→ 走裁 + 打尾标，但 Array.from 切码点一字不少——「一字不裁却打余省」。回退验证 RB4：cps.length 改回 s.length → 本断言红
  assert.doesNotMatch(r, /输出超/u, `码点未超却打「输出超」尾标（判据仍是 s.length？）：${r.slice(-80)}`);
  assert.match(r, /\n {4}\| 真因$/u, '真因行应保留');
  assert.equal(r.split('\n').length, 3, `[stderr] + emoji 行（单行尾标）+ 真因：${r.split('\n').length}`);
});
check('U4c 通道 cap 不切半代理对：255 行×256 码点 + 255 a + 😀 + 换行（65537）→ 裁到 65536 = 末行 255 a + 完整 😀（换行被裁，\\ud83d 不落单）', () => {
  const r = attachOutput({ stdout: `${lines256(255)}${'a'.repeat(255)}😀\n` });
  const rows = r.split('\n').filter((l) => l.startsWith(PREFIX));
  assert.equal(rows.length, 256, `应恰 256 行：${rows.length}`);
  const last = bodyOf(rows.at(-1));
  assert.equal(cps(last), 256);
  assert.ok(last.endsWith('😀'), '裁后末码点应是完整 😀（不切半代理对）');
  assert.ok(r.split('\n').at(-1).startsWith('    …（输出超 65536'));
});
check('U4d 通道 cap 裁剪按码点（反向形态：码点 65537 · UTF-16 length 130307 都 > cap）：255 行×(a + 254😀 + 换行) + 256 a + 换行 → 裁到恰 65536 = 256 行 · 末行 256 个 a · 零孤立代理对（I-2 双点守：U4b 守判据、U4d 守裁剪）', () => {
  // 卡面夹具 `'😀'.repeat(32768) + 'a'.repeat(32769)` 是**单行**——经单行尾标裁到 400 码点后 cps.slice / s.slice 输出全同（前 400 码点都是 😀），零判别力，驳回改多行等价形态：
  //   每行 256 码点 / 510 单元（UTF-16 翻倍），255 行 65280 + 256 a = 65536 + 换行 = 65537 码点；length 130307。两种判据都 > cap → 都走裁，隔离 U4b（守「不误裁」）。
  //   `cps.slice(0, 65536)`：恰 256 行、末行 256 个 a；`s.slice(0, 65536)`：UTF-16 偏移 65536 落在第 129 行某个 😀 中间 → 129 行 + 孤立高代理 \ud83d → 红。
  //   U4c 守的是「ASCII 行 + 末行 emoji、s.length 恰 65536 不走裁」的相邻边界；本条守「length 远超 cap 时裁点位置」——两条同时在位，`cps.slice`→`s.slice` 与 `cps.length`→`s.length` 两种回退各至少一红（RB-I-2）。
  const s = `${`a${'😀'.repeat(254)}\n`.repeat(255)}${'a'.repeat(256)}\n`;
  assert.equal(cps(s), ATTACH_CHARS_CAP + 1, `夹具自检：码点应恰 ${ATTACH_CHARS_CAP + 1}`);
  assert.equal(s.length, 130307, `夹具自检：UTF-16 length 应恰 130307（255×510 + 256 + 1）：${s.length}`);
  const r = attachOutput({ stdout: s });
  const lines = r.split('\n');
  const rows = lines.filter((l) => l.startsWith(PREFIX));
  assert.equal(lines[0], '    [stdout]');
  assert.equal(lines.at(-1), CH_TAIL, `应打总量尾标（两判据都 > cap）：\n${lines.at(-1)?.slice(0, 80)}`);
  assert.equal(rows.length, 256, `裁后应恰 256 行（s.slice 回退时切点落在第 129 行 → 129 行）：${rows.length}`);
  assert.equal(bodyOf(rows.at(-1)), 'a'.repeat(256), '末行应是 256 个 a（裁在码点 65536，emoji 行全保留）');
  const bodyCps = rows.reduce((n, l) => n + cps(bodyOf(l)), 0) + (rows.length - 1); // 行间换行各 1 码点
  assert.equal(bodyCps, ATTACH_CHARS_CAP, `裁后段码点数应恰 ${ATTACH_CHARS_CAP}：${bodyCps}`);
  const lone = Array.from(r).filter((c) => c.length === 1 && c.charCodeAt(0) >= 0xd800 && c.charCodeAt(0) <= 0xdfff).length;
  assert.equal(lone, 0, `输出含 ${lone} 个孤立代理（裁在了 UTF-16 单元中间）`);
});

// U6 控制符字面化：ESC / CR / RLO / 私用区 / 非 BMP → \uXXXX；TAB **转 \u0009**（头注「TAB 原样」不实：\p{Cc} 覆盖 U+0009）
check('U6 控制符字面化：\\x1b[2K\\r → \\u001b[2K\\u000d · U+202E → \\u202e · U+E000 → \\ue000 · U+{f0000} → \\u{f0000} · TAB → \\u0009（非「原样」，如实锁现状）', () => {
  const r = attachOutput({ stderr: 'a\x1b[2K\rb\u202ec\ue000d\u{f0000}e\tf' });
  assert.equal(r, '    [stderr]\n    | a\\u001b[2K\\u000db\\u202ec\\ue000d\\u{f0000}e\\u0009f');
  for (const cp of ['\x1b', '\r', '\u202e', '\ue000', '\u{f0000}', '\t']) assert.equal(r.split(cp).length - 1, 0, `裸 U+${cp.codePointAt(0).toString(16)}`);
  // 普通 ASCII 可打印与中文原样
  assert.equal(attachOutput({ stderr: '中文 ok!"#%&\'()*+,-./:;<=>?@' }), `    [stderr]\n    | 中文 ok!"#%&'()*+,-./:;<=>?@`);
});

// U7 flat / flatS：flat 转控制符不转结构符；flatS 另转 | = [ ] `
check('U7 flat("a\\u2028b") → a\\u2028b 字面 · flatS("a|b=c[d]e`f") → a\\u007cb\\u003dc\\u005bd\\u005de\\u0060f · 中文 / 引号 / 反斜杠原样 · null/undefined → ""', () => {
  assert.equal(flat('a\u2028b'), 'a\\u2028b');
  assert.equal(flat('a\nb\r\nc'), 'a\\u000ab\\u000d\\u000ac');
  assert.equal(flat('a\x1b[2K\rb'), 'a\\u001b[2K\\u000db');
  assert.equal(flat('a|b=c[d]e`f'), 'a|b=c[d]e`f', 'flat 不转结构符（说明文本保可读）');
  assert.equal(flatS('a|b=c[d]e`f'), 'a\\u007cb\\u003dc\\u005bd\\u005de\\u0060f');
  assert.equal(flatS('中文·≠ a"b\\c'), '中文·≠ a"b\\c', '中文 / 引号 / 反斜杠原样');
  assert.equal(flatS('a\u2028b\x1b'), 'a\\u2028b\\u001b', 'flatS 先过 flat（控制符同转）');
  assert.equal(flat(null), '');
  assert.equal(flat(undefined), '');
  assert.equal(flat(14), '14');
});

// U8 双通道序：stderr 段在前、stdout 段在后；单通道只打一段；末尾空行 pop、首部空行不 pop
check('U8 双通道：stderr 段在前 · stdout 段在后；单通道只打一段；末尾空行 pop · 首部空行保留', () => {
  assert.equal(attachOutput({ stderr: 'e1\ne2', stdout: 'o1' }), '    [stderr]\n    | e1\n    | e2\n    [stdout]\n    | o1');
  assert.equal(attachOutput({ stdout: 'o1' }), '    [stdout]\n    | o1');
  assert.equal(attachOutput({ stderr: 'e1', stdout: '' }), '    [stderr]\n    | e1');
  assert.equal(attachOutput({ stderr: 'a\n\n\n' }), '    [stderr]\n    | a');
  assert.equal(attachOutput({ stderr: '\na' }), '    [stderr]\n    | \n    | a');
});

// U3g / U3h（轮二十七）：守头注登记不被删——DYLD 注入不可白盒（env 到不了 attachOutput），能守的是「登记在场」。
//   与轮二十三 C1 组级守同思路：头注是本轮对 I-1 / I-2 的唯一交付，删段 = 回归。只守 attach.mjs 头注（export const ATTACH_LINE_CAP 之前）。
//   任务书 2.5 片段写的是 `must(...)` / `../cli/attach.mjs` / 「38」——本件无 must 帮手（用 assert），本件在 apps/console/test/ 下须 `../../cli/`，
//   符号数 S1 轮二十七亲数是 **37**（CF 23 · Sec 14；`CCRandomGenerateBytes` 来自 libSystem 不在 framework 面），照实况改写。
//   **判别力修正（S1 轮二十七 RB 亲核）**：任务书 2.5 让 `head` 取整个头注——「DYLD_FRAMEWORK_PATH」在 L36 同族句、「SOFAGENT_TOKEN_SECRET」在 interpose / libc++ 句
//   都另有出现，删 FRAMEWORK 段任一要素 head 仍含该字面 → 零红（RB-I-1a/1c/1d 实测全绿）。现把守面收窄到 **FRAMEWORK 段本身**（标题行到下一段首）。
const ATTACH_SRC = readFileSync(new URL('../../cli/attach.mjs', import.meta.url), 'utf8');
const attachHead = ATTACH_SRC.split('export const ATTACH_LINE_CAP')[0];
/** 头注内 FRAMEWORK 段：从段标题行起，到段尾「启动前清 DYLD_*）」止（含）。段内第 2 行也以 ` *  **` 起，不能用「下一条 **」作边界（首版此边界在 ctor 行前截断 → 基线假红，RB 亲核时发现）。 */
const fwSeg = (() => {
  const start = attachHead.indexOf('**`DYLD_FRAMEWORK_PATH` 影子 framework');
  if (start < 0) return '';
  const endMark = attachHead.indexOf('启动前清 DYLD_*）', start);
  return endMark < 0 ? '' : attachHead.slice(start, endMark + '启动前清 DYLD_*）'.length);
})();
check('U3g DYLD_FRAMEWORK_PATH 影子 framework 登记在场（轮二十七 I-1）：attach.mjs 头注 FRAMEWORK 段含「DYLD_FRAMEWORK_PATH」+「37 个」符号数 +「SOFAGENT_TOKEN_SECRET」+「up 照起」四要素——删任一即红（守面收窄到本段，不受 L36 同族句干扰）', () => {
  assert.ok(fwSeg.length > 0, '缺整段「DYLD_FRAMEWORK_PATH 影子 framework」标题');
  assert.ok(fwSeg.includes('DYLD_FRAMEWORK_PATH'), '段内缺 DYLD_FRAMEWORK_PATH');
  // 轮二十八 S-6：`/37 个/` 无锚——段内 37→137 仍绿；加 `(?<![0-9])` 锚，137 / 237 不得命中（RB-S-6 亲核）
  assert.ok(/(?<![0-9])37 个/u.test(fwSeg), '段内缺 37 符号数');
  assert.ok(fwSeg.includes('SOFAGENT_TOKEN_SECRET'), '段内缺 secret 变量名');
  assert.ok(fwSeg.includes('up 照起'), '段内缺「up 照起」');
});
check('U3h interpose 附后行可换登记在场（轮二十七 I-2）：头注含「附后段同样可换」+「原样附后」+「不保证子进程文本未被 C 层替换」', () => {
  assert.ok(attachHead.includes('附后段同样可换'), '缺「附后段同样可换」');
  assert.ok(attachHead.includes('原样附后」忠实附了伪行'), '缺「原样附后」承诺句');
  assert.ok(attachHead.includes('不保证子进程文本未被 C 层替换'), '缺承诺边界句');
});
// U3i（轮二十九 I-1 / I-2）：interpose stdout 面登记字面守。守面收窄到 interpose 段本身（段标题 → 「附后段同样可换」前），
//   「在场 ≠ 可信」在 FRAMEWORK 段「访问地址」括注里，整头注守。删任一 → 红。
check('U3i interpose stdout 面登记在场（轮二十九 I-1/I-2）：interpose 段含「stdout 侧（fd 1）」+「假失败 DoS」，整头注含「在场 ≠ 可信」', () => {
  const start = attachHead.indexOf('**DYLD interpose `write(2)` 同族**');
  assert.ok(start >= 0, '缺 interpose 段标题');
  const seg = attachHead.slice(start, attachHead.indexOf('**附后段同样可换', start));
  assert.ok(seg.includes('stdout 侧（fd 1）'), '缺「stdout 侧（fd 1）」');
  assert.ok(seg.includes('假失败 DoS'), '缺「假失败 DoS」');
  assert.ok(attachHead.includes('在场 ≠ 可信'), '缺「在场 ≠ 可信」');
});
// U3j（轮三十 I-3 / I-4 · 轮三十一扩 · 轮三十二扩 · 轮三十三扩）：DYLD_PRINT_ENV 零代码泄密 + interpose 退码欺骗 + PRINT_TO_FILE 隐身泄密 + JUST_BUILD_CLOSURE 静默 DoS + perl 内层 env 纠错，九要素字面守：PRINT_ENV · exit 退码 · PRINT_TO_FILE · CLOSURE · perl 纠错 · 外层形 · /dev/stdout · 假通过 · FRAMEWORK perl 形。守面：整头注（段分散在 DYLD 段与 interpose 段）。
//   轮三十一加：S-3「主进程 1 次」此前只在标题未断言 · S-4 main.mjs「退 2→0」（drift 库 L102 独有字面，main 侧此前未守）· I-4/I-5 两新登记双文件守 · I-6「皆可到 dyld」纠错句守（删即回退到 rl30 误登）。
//   轮三十二加（13→18，任务书写 17 但列项 5：I-1 ×1 · I-2 ×1 · I-3 ×2（attach + main）· I-4 ×1）：I-1「**外层**形下」· I-2「/dev/stdout」· I-3「假通过面」+ main「CLOSURE 面」· I-4「perl 内层 env 形同成立」。
//   轮三十三加（18→19）：I-1「任意 Mach-O 进程同归 0」——CLOSURE 假通过面从「Node 门控」扩至任意 Mach-O（main 侧「不限于 node」无断言，仅核在场 `grep -c` = 1）。
//   轮三十四加（19→22）：I-1「任意值含空串」（attach）+ main「任意值含空串」+ R1 S-3「早读」（CLOSURE 幸存归因，删即回退到「sanitize 名单不含」误登）。
//   轮三十五加（22→24）：I-1「加载期」+「运行期」——「所有 DYLD_PRINT_*」归 0，删任一即回到全称误登。
//   轮三十六加（24→26）：I-1 回归修复——「早读」「pruneEnvVars」改计数断言防稀释（rl35 L82 带入同字面致删 L77 归因句仍绿）+「先读」改字守。
//   轮三十七加（26→27）：I-1 句内守——L77 归因句以「SIP enabled 下」定位，句内七要素全在（计数守不防顶替，R1-R36 A13/A15b）；「先读」includes 改「L883 先读不剥」上下文守（不守位置，S2-R36 A1/A3）。
//   轮三十八加（27→28）：I-1 从句整句白名单——七要素字面可作噪音串（R1-R37 A15bY 单行自足双 Node 绿），加「此变量在 L883 **无条件早读**，早于 L955 prune，故幸存」整句 includes；边界如实登：句内守取「SIP enabled 下」首现句——整句搬迁（删 L77 + 他处重写完整归因）双绿非逃逸（归因在场，R1-R37 D / S2-R37 S-1）；includes 不守语序（「故幸存」同句换位 rl37 绿，S2-R37 2.2-4b）——从句整句守顺带封（rl38 RB-语序红）。
//   轮三十九加（28→29）：I-1 头注快照守——attachHead === attach-head.snap 文件全文；封 rl38 X 族（否定语境 9 形态）+ rl37 D 搬位 + 全部已见形态。字面守不守语境是结构性边界（铁律 9），快照守是头注载体唯一治本（头注载体内任何改动 · 守本身可删是 rl33 起所有守共有的元边界，非守面——删本 assert / 改快照同步 + 改 attach.mjs 皆绿，前者 git diff 可见，后者是合法双文件编辑形，且同步下分守只兜改锚字面字节形（NFD / 稀释），对字面保留的语境否定零覆盖（X8/X3/D-sync 双 Node 21/21 绿 · R1 轮四十 S-1）；R1-R39 S-1 · S2-R39 S-1）。
const MAIN_SRC = readFileSync(new URL('../../cli/main.mjs', import.meta.url), 'utf8');
const MAIN_HEAD = MAIN_SRC.split('const childNodeOptions')[0];
check('U3j DYLD_PRINT_ENV 泄密 + exit 退码欺骗 + PRINT_TO_FILE + JUST_BUILD_CLOSURE + perl 纠错 + 外层形 + /dev/stdout 反转 + CLOSURE 假通过 + FRAMEWORK perl 形登记在场（轮三十 I-3/I-4 · 轮三十一 I-4/I-5/I-6 · 轮三十二 I-1/I-2/I-3/I-4 · 轮三十三 I-1 · 轮三十四 I-1 · 轮三十五 I-1 · 轮三十六 I-1 · 轮三十七 I-1）：attach.mjs 头注含「DYLD_PRINT_ENV=1」+「主进程 1 次」+「exit` / `_exit」+「drift 库」+「DYLD_PRINT_TO_FILE」+「DYLD_JUST_BUILD_CLOSURE=1」+「皆可到 dyld」+「**外层**形下」+「/dev/stdout」+「假通过面」+「perl 内层 env 形同成立」+「任意 Mach-O 进程同归 0」+「任意值含空串」+「早读」（恰 1）+「pruneEnvVars」（恰 1）+「先读」+「L77 句内七要素」+「归因从句整句」+「头注快照」+「轮三十七 I-1 · 轮三十八 I-1 · 轮三十九 I-1」+「加载期」+「运行期」；main.mjs 头注含「DYLD_PRINT_ENV=1」+「退码面」+「退 2→0」+「DYLD_PRINT_TO_FILE」+「DYLD_JUST_BUILD_CLOSURE=1」+「CLOSURE 面」+「任意值含空串」', () => {
  assert.ok(attachHead.includes('DYLD_PRINT_ENV=1'), '缺「DYLD_PRINT_ENV=1」');
  assert.ok(attachHead.includes('PRINT_ENVIRON'), '缺 R1 轮二十六拼错纠错句');
  assert.ok(attachHead.includes('`exit` / `_exit` 退码欺骗'), '缺「exit / _exit 退码欺骗」');
  assert.ok(attachHead.includes('drift 库'), '缺「drift 库」');
  // 轮三十一 S-3：标题写了「主进程 1 次」但此前无断言——删「主进程 1 次」须红
  assert.ok(attachHead.includes('主进程 1 次'), '缺「主进程 1 次」');
  // 轮三十一 I-6：perl 内层 env 形 FRAMEWORK_PATH 可到 dyld（rl30 误登「仍被剥」纠错）——删「皆可到 dyld」即回退误登，须红
  assert.ok(attachHead.includes('皆可到 dyld'), '缺「皆可到 dyld」perl 内层 env 纠错句');
  // 轮三十一 I-4 / I-5：两新登记双文件守
  assert.ok(attachHead.includes('DYLD_PRINT_TO_FILE'), 'attach.mjs 缺 PRINT_TO_FILE 隐身泄密登记');
  assert.ok(attachHead.includes('DYLD_JUST_BUILD_CLOSURE=1'), 'attach.mjs 缺 JUST_BUILD_CLOSURE 静默 DoS 登记');
  assert.ok(MAIN_HEAD.includes('DYLD_PRINT_ENV=1'), 'main.mjs 缺 PRINT_ENV 同透句');
  assert.ok(MAIN_HEAD.includes('退码面'), 'main.mjs 缺退码面句');
  // 轮三十一 S-4：main.mjs drift 库「退 2→0」（L102 独有字面）此前未守
  assert.ok(MAIN_HEAD.includes('退 2→0'), 'main.mjs 缺 drift 库「退 2→0」');
  assert.ok(MAIN_HEAD.includes('DYLD_PRINT_TO_FILE'), 'main.mjs 缺 PRINT_TO_FILE 同透句');
  assert.ok(MAIN_HEAD.includes('DYLD_JUST_BUILD_CLOSURE=1'), 'main.mjs 缺 JUST_BUILD_CLOSURE 同形句');
  // 轮三十二 I-1：L58 perl 句此前只写「perl 形下到不了 dyld」与 L59「内层皆可到」同括号对冲——删「**外层**形下」即回退到省略形，须红
  assert.ok(attachHead.includes('**外层**形下'), '缺「**外层**形下」——perl 句省略「外层」会与内层句对冲');
  // 轮三十二 I-2：PRINT_TO_FILE 指向 /dev/stdout 形态反转 DoS 新登记
  assert.ok(attachHead.includes('/dev/stdout'), '缺 PRINT_TO_FILE=/dev/stdout 形态反转登记');
  // 轮三十二 I-3：CLOSURE 假通过面（门控 rc 2→0）双文件守
  assert.ok(attachHead.includes('假通过面'), '缺「假通过面」CLOSURE 门控登记');
  assert.ok(MAIN_HEAD.includes('CLOSURE 面'), 'main.mjs 缺「CLOSURE 面」设计注释句');
  // 轮三十二 I-4：FRAMEWORK 段 perl 内层 env 形读数（删即只剩直接 env 形读数）
  assert.ok(attachHead.includes('perl 内层 env 形同成立'), '缺 FRAMEWORK 段「perl 内层 env 形同成立」读数');
  // 轮三十三 I-1：CLOSURE 假通过面扩至任意 Mach-O 进程（false 1→0 · git 128→0 · sh 整段不跑；SIP 下不被剥）——删即回退到「仅 Node 门控」窄面
  assert.ok(attachHead.includes('任意 Mach-O 进程同归 0'), '缺「任意 Mach-O 进程同归 0」CLOSURE 扩面登记');
  // 轮三十四 I-1：CLOSURE 值判据是任意值——删「任意值含空串」即回到「=1」单值登记，检测规则漏 2/3 形态，须红
  assert.ok(attachHead.includes('任意值含空串'), '缺「任意值含空串」CLOSURE 任意值登记');
  // 轮三十六 I-1：改计数断言——rl35 L82 带入「早读」「pruneEnvVars」各 1 处致删 L77 归因句 U3j 仍绿（三方实测）；恰 1 处 + L82 改字「先读」「上文 prune」防稀释
  assert.ok(attachHead.split('早读').length - 1 === 1, '「早读」须恰 1 处（L77 归因）——多处会稀释锚，rl35 回归');
  assert.ok(attachHead.split('pruneEnvVars').length - 1 === 1, '「pruneEnvVars」须恰 1 处（L77 归因）——多处会稀释');
  // 轮三十七 I-1：句内守——计数守只数次数不定位置，删 L77 归因从句换「sanitize 名单不含」误登 + L90 塞「早读」即计数仍 1（R1-R36 A15b · S3 亲核双 Node 绿）；以「SIP enabled 下」定位 L77 句，句内七要素须全在
  const l77 = attachHead.indexOf('SIP enabled 下');
  const l77Sent = l77 < 0 ? '' : attachHead.slice(l77, attachHead.indexOf('\n', l77));
  assert.ok(l77 >= 0 && ['pruneEnvVars', '所有', ':995', 'strncmp', '无条件早读', 'L955', '故幸存'].every(k => l77Sent.includes(k)), 'L77 归因句七要素须在同句内（pruneEnvVars · 所有 · :995 · strncmp · 无条件早读 · L955 · 故幸存）——删从句换 sanitize 误登或远位顶替即红，rl37');
  // 轮三十八 I-1：从句整句白名单——七要素字面可作噪音串与误登同句共存（R1-R37 A15bY：从句换「不在 sanitize 名单」+ 塞「所有 :995 strncmp 无条件早读 L955 故幸存」裸串 → 七要素全 true 双 Node 绿）；白名单封全部变体，黑名单 `!includes('sanitize 名单')` 换词即绕（「非 env 变量不剥」）
  assert.ok(l77Sent.includes('此变量在 L883 **无条件早读**，早于 L955 prune，故幸存'), 'L77 归因从句整句须在「SIP enabled 下」句内——七要素裸串 + 误登同句即红（R1-R37 A15bY / D4），rl38');
  assert.ok(attachHead.includes('L883 先读不剥'), '缺「L883 先读不剥」L82 改字上下文——includes(\'先读\') 不守位置（S2-R36 A1/A3 绿），rl37');
  // 轮三十九 I-1：头注快照守——字面守（计数/句内/从句/整行）守「字面在场」不守「字面未被否定语境架空」：rl38 X8 仅加「并非」二字 · X12b L77 零改动仅 L90 塞「L77 归因已作废」· 前插作废行 → 双 Node 皆绿（R1-R38 9 形态）。语境无边界，字面守结构性零判别力。快照 = 头注整段 exact match，任何位置任何字改动即红；代价是头注任一字改动须同步快照（头注自 rl34 封板，RP-15 收口后不动）
  assert.ok(attachHead === readFileSync(new URL('./attach-head.snap', import.meta.url), 'utf8'), 'attach.mjs 头注与快照不符——任何位置任何字改动（含邻行作废声明 / 否定语境 / 搬位）即红，改头注须同步 attach-head.snap，rl39');
  assert.ok(MAIN_HEAD.includes('任意值含空串'), 'main.mjs 缺「任意值含空串」句');
  // 轮三十五 I-1：DYLD_PRINT_* 加载期七族照打 / 运行期三族归 0——删「加载期」或「运行期」即回到「所有」全称误登，须红
  assert.ok(attachHead.includes('加载期'), '缺「加载期」PRINT_* 分族登记');
  assert.ok(attachHead.includes('运行期'), '缺「运行期」PRINT_* 分族登记');
  // 轮四十（RP-15 M4 §4.3 E1/E2/E5，29→34）：runNode env 白名单源文本守——
  //   E1：L139 全透位改 `env: childEnv()`，非注释行零 `...process.env`；E2：CHILD_ENV_KEYS 恰四键 PATH / HOME / LANG / TMPDIR + childEnv() 自设 NODE_OPTIONS（childNodeOptions()）；
  //   E5：runNode 函数体不出现 process.env。如实边界：源文本守可被空白 spread / `process['env']` / 别名绕（E3 主进程 spawn 探针 up-feishu ㉚ 兜底）；
  //   判别力：删本 5 条 assert → 仍绿（守不在可审计）；runNode 的 `env: childEnv()` 变异回 `{ ...process.env, NODE_OPTIONS: childNodeOptions() }` → 第 3/4/5 条红。
  assert.ok(MAIN_SRC.includes("const CHILD_ENV_KEYS = Object.freeze(['PATH', 'HOME', 'LANG', 'TMPDIR']);"), '缺 CHILD_ENV_KEYS 四键白名单常量（恰 PATH / HOME / LANG / TMPDIR + 自设 NODE_OPTIONS；RP-15 M4）');
  const childEnvFn = MAIN_SRC.slice(MAIN_SRC.indexOf('function childEnv()'), MAIN_SRC.indexOf('function runNode'));
  assert.ok(childEnvFn.includes('for (const k of CHILD_ENV_KEYS)') && childEnvFn.includes('env.NODE_OPTIONS = childNodeOptions()'), 'childEnv() 应按 CHILD_ENV_KEYS 逐键取（空串不写）+ 自设 NODE_OPTIONS（childNodeOptions()）');
  const runNodeBody = MAIN_SRC.slice(MAIN_SRC.indexOf('function runNode'), MAIN_SRC.indexOf('const exitLabel'));
  assert.ok(runNodeBody.includes('env: childEnv()'), 'runNode 的 env 实参应为 childEnv() 白名单（非全透）');
  assert.ok(!runNodeBody.includes('process.env'), 'runNode 函数体不得出现 process.env（全透回退）');
  assert.equal(MAIN_SRC.split('\n').filter((l) => l.includes('...process.env') && !/^\s*\*/u.test(l)).length, 0, 'MAIN_SRC 非注释行不得含 ...process.env 全透位（E1；头注历史登记行以 ` *` 起不计）');
});

console.log(`\n${fail === 0 ? '全绿' : '有红'}：${pass} 通过 · ${fail} 失败 · attach.mjs 白盒 · 不经 NODE_OPTIONS`);
process.exit(fail === 0 ? 0 : 1);

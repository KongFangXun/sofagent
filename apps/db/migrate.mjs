#!/usr/bin/env node
// apps/db/migrate.mjs · 应用 schema 并推进游标
// 用法：node apps/db/migrate.mjs --db <path> [--json]
// 游标：PRAGMA user_version（照 s1a）；schema.sql 全为 IF NOT EXISTS，故可重入。
// 分工：../schema.sql 是「当前版长什么样」的正本；./migrations/ 是「从旧版走到当前版」的路径。
//   新库：先应用 schema.sql（已含当前列），再逐件跑 migrations/；已存在的列由 guard 判为 already。
//   老库：schema.sql 的 IF NOT EXISTS 只补建缺表，既有的 object_state 不会被改列；
//         列级变更由 migrations/ 的增量件完成——这是老库唯一的走法。
// 增量件约定：
//   · 文件名 `<序号>_<主题>.sql`，同目录 `*.rollback.sql` 为回滚件（不参与正向执行）；
//   · 文件头一行 `-- guard: <table>.<column>` 声明幂等守卫；migrate 用 PRAGMA table_info 查列，
//     已在则跳过并打印 already —— 二跑不会报 duplicate column；
//   · 底座表 PK 演进另用 `-- rebuild: <table> pk=<col1>,...`（与 guard 互斥，目标须在 REBUILD_WHITELIST 内）；
//     现表 PK 列与指令逐项全等即 already，否则整表重建（同事务，失败回滚）；
//   · 每件单独一个事务，失败即整件回滚并报错，不留半件。
// 退出码：0 成功（含重入无变更）· 1 失败 · 2 用法错

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SCHEMA_VERSION = 1;
export const SCHEMA_PATH = path.join(HERE, 'schema.sql');
const MIGRATIONS_DIR = path.join(HERE, 'migrations');

/** 底座表 PK 演进白名单：`-- rebuild:` 只允许指名白名单内的表（RP-25 事故教训：底座表约束演进须走迁移脚本 + 白名单） */
export const REBUILD_WHITELIST = Object.freeze(['identity']);

function failUsage(msg) {
  console.error(`用法错：${msg}`);
  console.error('用法：node apps/db/migrate.mjs --db <path> [--json]');
  process.exit(2);
}

function parseArgs(argv) {
  const out = { db: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--db') out.db = argv[++i] ?? null;
    else if (a.startsWith('--db=')) out.db = a.slice(5);
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') failUsage('见下');
    else failUsage(`未知参数 ${a}`);
  }
  if (!out.db) failUsage('缺 --db');
  return out;
}

/** 去掉 schema 里的连接级 PRAGMA，事务内它们不生效也无害，但会打断 BEGIN */
function stripPragmas(sql) {
  return sql
    .split('\n')
    .filter((l) => !/^\s*PRAGMA\b/i.test(l))
    .join('\n');
}

function tableNames(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name);
}

/** 正向增量件：只收 `.sql`，排除回滚件，文件名升序（序号前缀即执行序） */
export function migrationFiles() {
  if (!fs.existsSync(MIGRATIONS_DIR)) return [];
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql') && !f.endsWith('.rollback.sql'))
    .sort();
}

/**
 * 文件头 `-- guard: <table>.<column>[ notnull=<0|1>][ default=<字面量>]`。
 * 前两项定位列；后两项是形状期望——列已在但形状不符时必须报错，不能静默跳过：
 * 静默跳过会留下「有人手改过的库」与「migrate 以为已迁好」两种形状并存。
 * 缺 guard 的增量件按「无守卫」处理（每次都跑）。
 */
function guardOf(sql) {
  const m = sql.match(/^\s*--\s*guard:\s*([A-Za-z_]\w*)\.([A-Za-z_]\w*|\*)((?:\s+[a-z]+=\S+)*)\s*$/m);
  if (!m) return null;
  const opts = {};
  for (const kv of (m[3] ?? '').trim().split(/\s+/).filter(Boolean)) {
    const [k, v] = kv.split('=');
    opts[k] = v;
  }
  return { table: m[1], column: m[2], notnull: opts.notnull, dflt: opts.default };
}

/**
 * 文件头 `-- rebuild: <table> pk=<col1>,<col2>,...`：底座表 PK 演进（整表重建迁移）。
 * 与 `-- guard:` 互斥；rebuild 目标须在 REBUILD_WHITELIST 内。
 * 幂等判据：现表 PK 列（PRAGMA table_info 里 pk>0 按 pk 序号升序）与指令 `pk=` 逐项全等即 already。
 */
function rebuildOf(sql) {
  const m = sql.match(/^\s*--\s*rebuild:\s*([A-Za-z_]\w*)\s+pk=([A-Za-z_]\w*(?:,[A-Za-z_]\w*)*)\s*$/m);
  if (!m) return null;
  return { table: m[1], pk: m[2].split(',') };
}

/** PRAGMA table_info 里那一列（不存在给 null）；table 只来自文件头声明，经字符类校验 */
function columnOf(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().find((c) => c.name === column) ?? null;
}

/**
 * 后续列级增量件为各表补的列（`<table>.<column>`，表级 guard 不在此列）。
 * 表级 guard 的期望形状要容忍这些列「缺席或后补」：`-- guard: <table>.*` 的 DDL 是这张表被建出来那一刻的形状，
 * 此后由列级件补的列（0005 nonce.message_id）在 fresh 库由 schema.sql 一次建齐、在老库要等该件跑完才有——
 * 两条路都是合法形状，表级 guard 不能把任一条判红。只豁免 migrations/ 里真有列级件声明的那些列；
 * 别的多列 / 缺列（含手改加列）照旧报「多列 / 缺列」，形状闸不放宽。
 */
function columnMigrations() {
  const out = new Map();
  for (const file of migrationFiles()) {
    const g = guardOf(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
    if (!g || g.column === '*') continue;
    if (!out.has(g.table)) out.set(g.table, new Set());
    out.get(g.table).add(g.column);
  }
  return out;
}

/**
 * 表级 guard（`-- guard: <table>.*`）的形状期望：把增量件原样跑进一个 `:memory:` 库，
 * 再用 PRAGMA table_info / foreign_key_list 读它建出来的**真形状**。
 * 为什么不用正则解析 SQL：正则切列会把 `CHECK(...)`、复合主键、`WITHOUT ROWID` 切错，
 * 而「跑一遍再问 PRAGMA」拿到的就是 SQLite 自己的结论，两边同源、无需再猜。
 *
 * 返回 `{ bad, missing, tables }`：
 *   bad     现库已存在的表上、与期望形状不符的差异（非空 ⇒ 报错退 1，不跳过）
 *   missing 现库还没有的表（非空 ⇒ 本条要执行，靠 IF NOT EXISTS 补建）
 *   tables  本条增量件建出的表名（多条 CREATE TABLE 一并建、逐一比对）
 */
export function tableShapeCheck(db, sql) {
  const mem = new DatabaseSync(':memory:');
  try {
    mem.exec(sql);
    const tables = mem
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => r.name);
    if (tables.length === 0) return { bad: ['增量件里没有 CREATE TABLE（表级 guard 无从比对）'], missing: [], tables: [] };

    const bad = [];
    const missing = [];
    for (const table of tables) {
      // 用 table_xinfo：table_info 不返回生成列（实测 hidden 列只在 xinfo 里），只比 info 会漏掉整列
      const wantCols = mem.prepare(`PRAGMA table_xinfo(${table})`).all();
      const wantFks = mem.prepare(`PRAGMA foreign_key_list(${table})`).all();
      const haveCols = db.prepare(`PRAGMA table_xinfo(${table})`).all();
      if (haveCols.length === 0) {
        missing.push(table);
        continue;
      }
      const haveFks = db.prepare(`PRAGMA foreign_key_list(${table})`).all();
      const optionalCols = columnMigrations().get(table) ?? new Set();
      bad.push(...diffShape(table, wantCols, wantFks, haveCols, haveFks, optionalCols));
      // 列/外键之外的五项（索引 · 触发器 · UNIQUE · STRICT · 生成列）也必须同形：
      // 只比列的话，「加了 UNIQUE 约束」「漏了索引」「少了个触发器」这类差异全都看不见。
      bad.push(...diffAux(table, auxOf(mem, table), auxOf(db, table)));
    }
    return { bad, missing, tables };
  } finally {
    mem.close();
  }
}

/** SQL 归一：只比结构不比空白/换行（同一 DDL 写两行的差异不算差异） */
const normSql = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/**
 * 一表的「附属形状」：索引（含 UNIQUE 自动索引）· 触发器 · STRICT · 生成列。
 * 全部取自 SQLite 自己的目录（PRAGMA / sqlite_master），不解析 DDL 文本。
 */
function auxOf(db, table) {
  const t = String(table).replace(/'/g, "''");
  const quote = (n) => `'${String(n).replace(/'/g, "''")}'`;
  const indexes = db
    .prepare(`PRAGMA index_list(${quote(table)})`)
    .all()
    .map((i) => ({
      name: i.name,
      origin: i.origin,
      unique: Number(i.unique),
      partial: Number(i.partial),
      cols: db.prepare(`PRAGMA index_info(${quote(i.name)})`).all().map((c) => c.name),
    }));
  const triggers = db
    .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ${quote(table)} ORDER BY name`)
    .all()
    .map((x) => ({ name: x.name, sql: normSql(x.sql) }));
  const tl = db.prepare('PRAGMA table_list').all().find((r) => r.name === table);
  const generated = db
    .prepare(`PRAGMA table_xinfo(${t})`)
    .all()
    .filter((c) => Number(c.hidden) > 0)
    .map((c) => `${c.name}:${c.hidden}`)
    .sort();
  return { indexes, triggers, strict: tl ? Number(tl.strict) : null, generated };
}

/** 五项附属形状比对：不一致即进 bad（报得出「哪一项、期望什么、实得什么」） */
function diffAux(table, want, have) {
  const bad = [];
  if (want.strict !== have.strict) bad.push(`STRICT=${have.strict ?? '(未知)'}（期望 ${want.strict ?? '(未知)'}）`);

  const setDiff = (label, wantList, haveList) => {
    const w = new Map();
    for (const x of wantList) w.set(x, (w.get(x) ?? 0) + 1);
    const h = new Map();
    for (const x of haveList) h.set(x, (h.get(x) ?? 0) + 1);
    for (const [k, n] of w) {
      const m = h.get(k) ?? 0;
      if (m < n) bad.push(`${label}缺 ${k}`);
      if (m === n) h.delete(k);
      else if (m > n) h.set(k, m - n);
    }
    for (const [k, n] of h) if (n > 0) bad.push(`${label}多 ${k}`);
  };
  setDiff('生成列', want.generated, have.generated);

  // 索引签名：显式索引用名字，自动索引（UNIQUE / 主键）用 origin+列集
  const sig = (i) => `${i.origin === 'c' ? i.name : `${i.origin}:${i.cols.join(',')}`}|unique=${i.unique}|partial=${i.partial}|cols=${i.cols.join(',')}`;
  setDiff('索引', want.indexes.map(sig), have.indexes.map(sig));

  const wt = new Map(want.triggers.map((x) => [x.name, x.sql]));
  const ht = new Map(have.triggers.map((x) => [x.name, x.sql]));
  for (const [n, sql] of wt) {
    if (!ht.has(n)) bad.push(`触发器缺 ${n}`);
    else if (ht.get(n) !== sql) {
      bad.push(`触发器 ${n} 定义不同`);
      ht.delete(n);
    } else ht.delete(n);
  }
  for (const n of ht.keys()) bad.push(`触发器多 ${n}`);
  return bad;
}

/** 单表逐列逐外键比对（两边都是 PRAGMA 读数，同源可比）；optionalCols = 列级增量件后补的列（可缺席 · 可不在本 DDL 里） */
function diffShape(table, wantCols, wantFks, haveCols, haveFks, optionalCols = new Set()) {
  const bad = [];
  const byName = new Map(haveCols.map((c) => [c.name, c]));
  for (const w of wantCols) {
    const h = byName.get(w.name);
    if (!h) {
      if (optionalCols.has(w.name)) continue; // 后补列老库还没有：归那一件补，不算形状不符
      bad.push(`缺列 ${w.name}`);
      continue;
    }
    byName.delete(w.name);
    if (String(h.type ?? '').toUpperCase() !== String(w.type ?? '').toUpperCase()) {
      bad.push(`${w.name}.type=${h.type}（期望 ${w.type}）`);
    }
    if (Number(h.notnull) !== Number(w.notnull)) bad.push(`${w.name}.notnull=${h.notnull}（期望 ${w.notnull}）`);
    if ((h.dflt_value ?? null) !== (w.dflt_value ?? null)) {
      bad.push(`${w.name}.default=${h.dflt_value ?? 'NULL'}（期望 ${w.dflt_value ?? 'NULL'}）`);
    }
    const hPk = Number(h.pk) > 0;
    const wPk = Number(w.pk) > 0;
    if (hPk !== wPk) bad.push(wPk ? `缺主键 ${w.name}` : `${w.name} 多出主键`);
    // hidden：0=普通列 · 2=VIRTUAL 生成列 · 3=STORED 生成列；同名字段不同形态也算差异
    if (Number(h.hidden ?? 0) !== Number(w.hidden ?? 0)) {
      bad.push(`${w.name}.hidden=${h.hidden ?? 0}（期望 ${w.hidden ?? 0}）`);
    }
  }
  for (const extra of byName.keys()) if (!optionalCols.has(extra)) bad.push(`多列 ${extra}`);

  // 外键按 from→table.to 三元组做多重集合比对（顺序不作数，条数要一致）
  const fkKey = (f) => `${f.from}→${f.table}.${f.to ?? '(pk)'}`;
  const want = new Map();
  for (const f of wantFks) want.set(fkKey(f), (want.get(fkKey(f)) ?? 0) + 1);
  const have = new Map();
  for (const f of haveFks) have.set(fkKey(f), (have.get(fkKey(f)) ?? 0) + 1);
  for (const [k, n] of want) {
    const m = have.get(k) ?? 0;
    if (m >= n) {
      if (m === n) have.delete(k);
      else have.set(k, m - n);
      continue;
    }
    // 同一个来源列指到了别的表/列：按「实 vs 期望」并排报，不笼统说「外键数不对」
    const from = k.split('→')[0];
    const clash = [...have.keys()].find((hk) => hk.startsWith(`${from}→`));
    if (clash) {
      bad.push(`外键 ${clash}（期望 ${k}）`);
      have.delete(clash);
    } else {
      bad.push(`缺外键 ${k}`);
    }
  }
  for (const k of have.keys()) bad.push(`多外键 ${k}`);
  return bad;
}

/** 列形状与 guard 期望比对；返回不符项（空 = 相符） */
function shapeMismatch(col, guard) {
  const bad = [];
  if (guard.notnull !== undefined && Number(guard.notnull) !== Number(col.notnull)) {
    bad.push(`notnull=${col.notnull}（期望 ${guard.notnull}）`);
  }
  if (guard.dflt !== undefined) {
    // SQLite 原样回存声明的引号形式：DEFAULT 'legacy' 与 DEFAULT "legacy" 都要认
    const got = col.dflt_value === null ? null : String(col.dflt_value).replace(/^["']|["']$/g, '');
    if (got !== guard.dflt) bad.push(`default=${col.dflt_value ?? 'NULL'}（期望 ${guard.dflt}）`);
  }
  return bad;
}

let canonicalCache = null;
let canonicalCheckCache = null;
/**
 * schema.sql（「当前版长什么样」的正本）的列形状：`<table>.<column>` → { type, notnull, dflt }。
 * 列级 guard 命中「列已存在」时拿它补足 guard 行没声明的项（类型 / NOT NULL / 默认值）：
 *   只查「列在不在」会放行手改过的形状（R1-13：nonce.message_id 手改成 INTEGER NOT NULL DEFAULT 5 静默 already）。
 * 只读正本，不改 guard 行格式；正本里没有的列不猜。
 * 列级 CHECK 同批取（`<table>.<column>` → 'CHECK (…)' | null），见 columnCheckOf。
 */
function canonicalColumns() {
  if (canonicalCache) return canonicalCache;
  const out = new Map();
  const checks = new Map();
  const mem = new DatabaseSync(':memory:');
  try {
    mem.exec(stripPragmas(fs.readFileSync(SCHEMA_PATH, 'utf8')));
    const tables = mem
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all();
    for (const { name: table } of tables) {
      for (const c of mem.prepare(`PRAGMA table_info(${table})`).all()) {
        out.set(`${table}.${c.name}`, { type: String(c.type ?? ''), notnull: Number(c.notnull), dflt: c.dflt_value ?? null });
        checks.set(`${table}.${c.name}`, columnCheckOf(mem, table, c.name));
      }
    }
  } finally {
    mem.close();
  }
  canonicalCache = out;
  canonicalCheckCache = checks;
  return out;
}

/** 列已存在的形状比对：guard 行声明 + schema.sql 正本（guard 没写的项按正本补）；返回不符项（空 = 相符） */
function columnShapeBad(table, column, col, guard) {
  const bad = shapeMismatch(col, guard);
  const canon = canonicalColumns().get(`${table}.${column}`);
  if (!canon) return bad;
  if (String(col.type ?? '').toUpperCase() !== canon.type.toUpperCase()) {
    bad.push(`type=${col.type}（期望 ${canon.type}）`);
  }
  if (guard.notnull === undefined && Number(col.notnull) !== canon.notnull) {
    bad.push(`notnull=${col.notnull}（期望 ${canon.notnull}）`);
  }
  if (guard.dflt === undefined && (col.dflt_value ?? null) !== canon.dflt) {
    bad.push(`default=${col.dflt_value ?? 'NULL'}（期望 ${canon.dflt ?? 'NULL'}）`);
  }
  return bad;
}

/**
 * 取 `<table>.<column>` 在 sqlite_master 里跟着该列的 CHECK 子句文本（归一后；无 CHECK → null）。
 * 为什么从 sqlite_master 读而不解析增量件：SQLite 把 DDL 原文存回 sqlite_master（ALTER ADD COLUMN 也原样追加），
 * 现库与增量件两边都从「跑一遍再读 sqlite_master」取，同源可比、不必手写正则猜括号配对。
 * 三点契约：
 *   · 单向：正本无 CHECK 时不核「多余」（现库多一个列级 CHECK 不报错，只报不缺不少的形）；
 *   · 归一口径在比对侧（normCheck）：小写 · 压空白 · `IN (a, b)` 列表内按值排序——`IN (1,0)` / `IN (0, 1)` / 小写 `in` 都算同形；
 *     本函数只归一空白并剥 `--` 行注释（`CHECK (degraded IN (0, 1)) -- trailing` 此前报 `check=(无)`，约束实际在；
 *     尾注释吞掉的收尾 `)` 按左括号数补齐）；
 *   · 只认列级：表级 `CHECK (...)` 不计（不扩识别面），缺席时文案明示「列级 CHECK 缺席；表级 CHECK 不计」。
 */
function columnCheckOf(db, table, column) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  if (!row?.sql) return null;
  // 剥 `--` 行注释：切段前剥，注释里的逗号 / 括号才不会扰乱括号深度计数。
  // 只剥前面是空白或行首的 `--`（`DEFAULT '--'` 这类字面量里的不动；SQL 注释法定义 `--` 须前接空白）。
  // ALTER ADD COLUMN 带尾注释时 SQLite 把注释存进列 DDL 尾部（`… CHECK (…) -- note)`），剥掉会连带吞收尾 `)`：
  // 按左括号数补齐右括号，body 切片才落到真正的表体末尾。
  let sql = normSql(row.sql.replace(/(^|\s)--[^\n]*/g, '$1'));
  const open = (sql.match(/\(/g) ?? []).length;
  const close = (sql.match(/\)/g) ?? []).length;
  for (let i = close; i < open; i += 1) sql += ')';
  const body = sql.slice(sql.indexOf('(') + 1, sql.lastIndexOf(')'));
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const ch of body) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  for (const p of parts) {
    const m = p.trim().match(new RegExp(`^${column}\\b(.*)$`, 'is'));
    if (!m) continue;
    // 取该列声明段里**第一个** CHECK 的括号平衡体（不贪到段尾）：ALTER ADD COLUMN 带尾注释时 SQLite 把注释存进列 DDL，
    // 剥注释后表级 `CHECK (seq_to >= seq_from)` 会与列级 CHECK 挤进同一段——贪到段尾会把两个 CHECK 拼成一个。
    const km = m[1].match(/\bCHECK\s*\(/i);
    if (!km || km.index === undefined) return null;
    let depth = 0;
    let bodyTxt = '';
    let closed = false;
    for (let j = km.index + km[0].length; j < m[1].length; j += 1) {
      const ch = m[1][j];
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        if (depth === 0) {
          closed = true;
          break;
        }
        depth -= 1;
      }
      bodyTxt += ch;
    }
    return closed ? `CHECK (${normSql(bodyTxt)})` : null;
  }
  return null;
}

/**
 * CHECK 体归一（比对口径）：小写 · 压空白 · `IN (a, b)` 列表内按值排序。
 * `CHECK (degraded IN (0, 1))` 与 `check(degraded in (1,0))` 归一到同一串；只用于比对，报错文案仍显示原文。
 */
function normCheck(check) {
  const lower = String(check).toLowerCase().replace(/\s+/g, ' ').trim();
  return lower.replace(/\bin\s*\(([^()]*)\)/g, (_m, list) => `in (${list.split(',').map((v) => v.trim()).filter(Boolean).sort().join(', ')})`);
}

/** 逐件执行增量件：升序 · 每件一个事务 · guard 命中且形状相符即 already · 形状不符即报错 */
function applyMigrations(db) {
  const applied = [];
  const skipped = [];
  for (const file of migrationFiles()) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    const guard = guardOf(sql);
    const rebuild = rebuildOf(sql);
    if (guard && rebuild) {
      throw new Error(`增量件 ${file} 不得同时声明 -- guard: 与 -- rebuild:（两种守卫互斥）`);
    }
    if (rebuild) {
      if (!REBUILD_WHITELIST.includes(rebuild.table)) {
        throw new Error(
          `增量件 ${file}：rebuild 表 ${rebuild.table} 不在底座表 PK 演进白名单（${[...REBUILD_WHITELIST].join(', ')}）`
        );
      }
      const pkCols = db
        .prepare(`PRAGMA table_info(${rebuild.table})`)
        .all()
        .filter((c) => Number(c.pk) > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name);
      const already =
        pkCols.length === rebuild.pk.length && pkCols.every((c, i) => c === rebuild.pk[i]);
      if (already) {
        skipped.push({ file, guard: `${rebuild.table}.rebuild`, status: 'already' });
        continue;
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(sql);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw new Error(`增量件失败：${file}（${e.message}）`);
      }
      applied.push({ file, guard: `${rebuild.table}.rebuild` });
      continue;
    }
    if (guard && guard.column === '*') {
      const chk = tableShapeCheck(db, sql);
      if (chk.bad.length > 0) {
        throw new Error(
          `增量件前置形态不符：${file} → 表 ${chk.tables.join(' · ')} ${chk.bad.join(' · ')}（表已存在但形状不对，先人工核对再迁）`
        );
      }
      if (chk.missing.length === 0) {
        skipped.push({ file, guard: `${guard.table}.*`, status: 'already' });
        continue;
      }
    }
    if (guard && guard.column !== '*') {
      const col = columnOf(db, guard.table, guard.column);
      if (col) {
        const bad = columnShapeBad(guard.table, guard.column, col, guard);
        // 列级 CHECK 也须同形：只核 notnull / default 会把「手建 INTEGER NOT NULL DEFAULT 1 无 CHECK」静默 already，
        // CHECK 缺席后 doctor 的三态分流就失了库侧兜底。期望从 schema.sql 正本取（跑进 :memory: 再读 sqlite_master），不手抄。
        // 比对经 normCheck 归一（小写 · 压空白 · IN 列表排序），`IN (1,0)` 与正本 `IN (0, 1)` 同形；表级 CHECK 不计（见 columnCheckOf）。
        canonicalColumns(); // 确保正本（含列级 CHECK 缓存）已建
        const wantCheck = canonicalCheckCache.get(`${guard.table}.${guard.column}`);
        const haveCheck = columnCheckOf(db, guard.table, guard.column);
        if (wantCheck !== null && normCheck(haveCheck ?? '') !== normCheck(wantCheck)) {
          bad.push(`check=${haveCheck ?? '(无)（列级 CHECK 缺席；表级 CHECK 不计）'}（期望 ${wantCheck}）`);
        }
        if (bad.length) {
          throw new Error(
            `增量件前置形态不符：${file} → ${guard.table}.${guard.column} ${bad.join(' · ')}（列已存在但形状不对，先人工核对再迁）`
          );
        }
        skipped.push({ file, guard: `${guard.table}.${guard.column}`, status: 'already' });
        continue;
      }
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(sql);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw new Error(`增量件失败：${file}（${e.message}）`);
    }
    applied.push({ file, guard: guard ? `${guard.table}.${guard.column}` : null });
  }
  return { applied, skipped };
}

export function migrate(dbFile, { json = false } = {}) {
  if (dbFile !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbFile)), { recursive: true });
  const db = new DatabaseSync(dbFile);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA journal_mode = WAL');

    const before = db.prepare('PRAGMA user_version').get().user_version;
    // 防降级（SOF-R3-01）：库版本高于本工具 → 拒，不动库（rc=2）。此前会直接跑 DDL 并把 user_version 改写回 1，
    // 等于用旧工具静默「降级」新库——新列 / 新约束被 IF NOT EXISTS 跳过、游标却被拨回去，下次再用新工具打开就成「半新半旧」。
    // 退出码 2 = 用法/环境错（不是迁移失败 1）：这是「拿错工具」，不是「迁坏了」。
    if (before > SCHEMA_VERSION) {
      throw Object.assign(
        new Error(`migrate 拒：库版本 ${before} 高于本工具 ${SCHEMA_VERSION}，不降级——用对应版本工具打开`),
        { exitCode: 2 }
      );
    }
    // 幂等短路（SOF-R3-01）：库已在当前版本 → 跳过 schema.sql 的 DDL 直返（省掉一次全量 IF NOT EXISTS）。
    // 只按 user_version 判：migrate 自己每次成功都把游标推到 SCHEMA_VERSION，游标相等即「本工具已完整跑过」。
    // 增量件仍走一遍 applyMigrations：它有 guard 幂等、不写库，只为报告里照实列出 already（不凭空说「无」）。
    if (before === SCHEMA_VERSION) {
      const tables = tableNames(db);
      const steps = applyMigrations(db);
      const report = {
        ok: true,
        db: dbFile,
        schema_version: SCHEMA_VERSION,
        user_version: { before, after: before },
        tables,
        table_count: tables.length,
        added: [],
        migrations: steps,
        noop: true,
        ddl_skipped: true,
      };
      if (json) console.log(JSON.stringify(report, null, 2));
      else {
        console.log(`schema 已在当前版本（user_version ${before} = ${SCHEMA_VERSION}），跳过 DDL`);
        console.log(`表数 ${tables.length} · user_version ${before} → ${before}`);
        console.log('无新增表（重入）');
        console.log(steps.applied.length ? `已应用增量件：${steps.applied.map((s) => s.file).join(' · ')}` : '增量件：无新增');
        for (const s of steps.skipped) console.log(`already：${s.file}（${s.guard} 已存在，跳过）`);
      }
      return report;
    }
    const beforeTables = tableNames(db);
    const sql = stripPragmas(fs.readFileSync(SCHEMA_PATH, 'utf8'));

    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(sql);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }

    // schema 之后逐件走增量件：老库靠这里补列，新库在这里全是 already
    const steps = applyMigrations(db);

    const afterTables = tableNames(db);
    const after = db.prepare('PRAGMA user_version').get().user_version;
    const added = afterTables.filter((t) => !beforeTables.includes(t));

    const report = {
      ok: true,
      db: dbFile,
      schema_version: SCHEMA_VERSION,
      user_version: { before, after },
      tables: afterTables,
      table_count: afterTables.length,
      added,
      migrations: steps,
      noop: added.length === 0 && before === after && steps.applied.length === 0,
    };
    if (json) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`schema 已应用：${dbFile}`);
      console.log(`表数 ${afterTables.length} · user_version ${before} → ${after}`);
      console.log(added.length ? `新增表：${added.join(' · ')}` : '无新增表（重入）');
      console.log(steps.applied.length ? `已应用增量件：${steps.applied.map((s) => s.file).join(' · ')}` : '增量件：无新增');
      for (const s of steps.skipped) console.log(`already：${s.file}（${s.guard} 已存在，跳过）`);
    }
    return report;
  } finally {
    db.close();
  }
}

/**
 * 自入口守卫：直接 `node migrate.mjs …` 才进 CLI；被别的模块 import 时不执行。
 * macOS 的 /tmp 是符号链接（→ /private/tmp）：经 /tmp 词面路径调用时与 import.meta.url 的 realpath 不等值，
 * 裸比会让 CLI 分支静默跳过——`migrate` 当没跑却 rc=0。两侧都过 realpath 再比（不存在保留原值）。
 */
function invokedAsSelf() {
  if (!process.argv[1]) return false;
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  };
  return real(path.resolve(process.argv[1])) === real(fileURLToPath(import.meta.url));
}

if (invokedAsSelf()) {
  const args = parseArgs(process.argv.slice(2));
  try {
    migrate(args.db, { json: args.json });
  } catch (e) {
    // 防降级（exitCode 2）是「拿错工具」，与「迁坏了」（1）分开退：调用方（cli/main.mjs）据此判是否该换工具。
    // 防降级的文案自带「migrate 拒：」前缀（卡面原文），不再叠一层前缀。
    console.error(e.exitCode === 2 ? e.message : `迁移失败：${e.message}`);
    // 轮十九撤 fd 3：同进程同权下带外通道不可私有，自身错误只写 stderr——up 侧不从中选「根因行」，原样附后（见 apps/cli/main.mjs 头注）
    // exitCode 不用 exit()：exit() 在 pipe 尚未排空时终止，大 stderr 被截在 64 KiB（doctor.mjs 同口径）
    process.exitCode = e.exitCode ?? 1;
  }
}

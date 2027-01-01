#!/usr/bin/env node
// apps/db/test/upgrade.mjs · v0 → 当前 的升级幂等测试：退出码即结论
// 用法：node apps/db/test/upgrade.mjs
//
// 判据（版本上下界与逐版迁移，见 apps/db/schema.sql 与 doctor）：
//   ① 空库灌 apps/db/fixtures/v0.sql（user_version=0）后，八表行数与 sha256 先记一份
//   ② 跑 migrate.mjs 的 migrate()：八表行数与 sha256 必须逐字不变（升级不丢数据、不改数据；
//      快照只投影 v0 原有列——列级增量件 0006 给 seal_link 补 degraded，新列默认值不进 sha，其形状与存量值由 guard-shape 另核）
//   ③ object_state / role_grant 已建、为空；user_version 由 0 走 ≥1
//   ④ 再跑一次 migrate()：noop（幂等）；doctor 十四表齐
//   ⑤ 增量件 0004：老库（有 object_state、没有 title、已有数据）跑 migrate → title 补上且可空，
//      既有数据不变；再跑幂等；回滚件只拆列不丢行，回滚后再 migrate 又补回
//   ⑥ 新库（schema.sql 一次建）↔ 老库（v0 + 增量件）逐表逐列同形——两处必须收敛
//
// 口径：表快照 = `SELECT <v0 列清单> ORDER BY rowid` 逐行 JSON 拼串后的 sha256 前 16 位；
//       行数单独另记，因为 sha 只证「内容同」，不证「没多没少」。
// 退出码：0 全过 · 1 有任一条不合格 · 2 用法错

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { migrate, migrationFiles } from '../migrate.mjs';
import { doctor, FOURTEEN_TABLES, EXPECTED_TABLE_COUNT } from '../doctor.mjs';

/** RP28-P2：0008 迁移建出的 3 张白名单扩展表（swarm_announce / swarm_notes / swarm_tasks）+ RP30-P2 0009 幂等表 edge_idem，共 4 张白名单扩展表，不计入底座十四表；fresh migrate 总表数 14 + 4 = 18 */
const BOARD_EXTENSION_TABLES = 4;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V0_SQL = path.join(HERE, '..', 'fixtures', 'v0.sql');
const SCHEMA_SQL = path.join(HERE, '..', 'schema.sql');
/** schema.sql 建表序清单：与 doctor 清单双向比对，缺表/多表即红 */
const schemaTables = [...fs.readFileSync(SCHEMA_SQL, 'utf8').matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1]);

/** v0 八表，顺序 = v0.sql 的建表序 */
const V0_TABLES = [
  'domain',
  'org_node',
  'bot_binding',
  'session_link',
  'task_link',
  'seal_link',
  'handoff_record',
  'approval',
];
/** 升级后才有的五表：必须已建且为空 */
const NEW_TABLES = ['object_state', 'role_grant', 'nonce', 'reason_count', 'memory_candidate'];

const failures = [];
function check(ok, msg) {
  if (!ok) failures.push(msg);
  console.log(`${ok ? '过' : '红'} · ${msg}`);
}

function usage(msg) {
  console.error(`用法错：${msg}`);
  console.error('用法：node apps/db/test/upgrade.mjs（无参数）');
  process.exit(2);
}

if (process.argv.slice(2).length > 0) usage(`不收参数，实得 ${process.argv.slice(2).join(' ')}`);

function sha16(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

function tableNames(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name);
}

function count(db, table) {
  return db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
}

/** 逐表快照：行数 + sha256（表不存在时记 null，交给调用方判）。
 *  只投影 `cols` 指定的列（缺省 = 该表当前全部列）：列级增量件（0006 给 v0 八表内的 seal_link 补 degraded）会给每行多出一个默认值，
 *  `SELECT *` 的 sha 必变——但判据是「升级不丢不改**既有**数据」，新列的默认值由 guard-shape 另核。 */
function snapshot(dbFile, tables, cols = null) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const out = {};
    for (const t of tables) {
      if (!tableNames(db).includes(t)) {
        out[t] = null;
        continue;
      }
      const all = db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
      // 升级后新补的列不在 v0 列清单里：投影时跳过（清单来自升级前的读数，升级后表里一定还有这些列）
      const pick = (cols?.[t] ?? all).filter((c) => all.includes(c));
      const rows = db.prepare(`SELECT ${pick.join(', ')} FROM ${t} ORDER BY rowid`).all();
      out[t] = { n: rows.length, sha: sha16(rows.map((r) => JSON.stringify(r)).join('\n')) };
    }
    return { tables: out, names: tableNames(db), userVersion: db.prepare('PRAGMA user_version').get().user_version };
  } finally {
    db.close();
  }
}

/** 各表当前列清单（在升级前取一次，之后所有快照按它投影） */
function columnsOf(dbFile, tables) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    return Object.fromEntries(tables.map((t) => [t, db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name)]));
  } finally {
    db.close();
  }
}

const cell = (v) => (v === undefined || v === null ? '-' : String(v));
function row(c1, c2, c3, c4, c5) {
  return [cell(c1).padEnd(15), cell(c2).padEnd(9), cell(c3).padEnd(18), cell(c4).padEnd(18), cell(c5)].join(' ');
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofagent-upgrade-'));
const dbFile = path.join(tmp, 'v0.db');

// ⑤ 的老库住址（⑥ 要拿它与新库逐表比对，故提到 try 顶层）
const oldFile = path.join(tmp, 'v3.db');

try {
  // ① 灌 v0（user_version 停在 0）
  const seed = new DatabaseSync(dbFile);
  seed.exec(fs.readFileSync(V0_SQL, 'utf8'));
  seed.close();

  const before = snapshot(dbFile, V0_TABLES);
  // v0 各表列清单：之后所有快照按它投影，列级增量件（0006 seal_link.degraded）补出的默认值不进 sha
  const v0Cols = columnsOf(dbFile, V0_TABLES);
  console.log(`\n库：${dbFile}`);
  console.log(`v0 落地：${before.names.length} 表 · user_version ${before.userVersion}`);
  check(before.userVersion === 0, `灌完 v0 的 user_version = 0（实得 ${before.userVersion}）`);
  check(V0_TABLES.every((t) => before.tables[t] !== null), 'v0 八表齐（八表各有一行以上）');

  // ② 升级：走与 migrate.mjs CLI 同一个函数
  const m1 = migrate(dbFile);
  const after = snapshot(dbFile, V0_TABLES, v0Cols);

  console.log('\n' + row('表', '行数', 'sha 升级前', 'sha 升级后', '判定'));
  const diffs = [];
  for (const t of V0_TABLES) {
    const b = before.tables[t];
    const a = after.tables[t];
    const same = b && a && b.n === a.n && b.sha === a.sha;
    console.log(row(t, `${b?.n}→${a?.n}`, b?.sha, a?.sha, same ? '不变' : '变了'));
    diffs.push({ t, b, a, same });
  }
  console.log('');
  for (const { t, b, a, same } of diffs) {
    check(same, `${t}：行数与 sha256 升级前后一致（${b?.n} 行 · ${b?.sha}）`);
  }

  // ③ 新表已建且为空；游标前进
  const grown = snapshot(dbFile, NEW_TABLES);
  for (const t of NEW_TABLES) {
    const s = grown.tables[t];
    check(s !== null, `${t}：已建（升级前不存在）`);
    check(s !== null && s.n === 0, `${t}：空表（行数 ${s?.n}）`);
  }
  check(after.userVersion >= 1, `user_version 0 → ${after.userVersion}（须 ≥1）`);
  check(m1.table_count === EXPECTED_TABLE_COUNT + BOARD_EXTENSION_TABLES && after.names.length === EXPECTED_TABLE_COUNT + BOARD_EXTENSION_TABLES,
    `表数 ${after.names.length} / 期望 ${EXPECTED_TABLE_COUNT} 底座 + ${BOARD_EXTENSION_TABLES} 张白名单扩展表（升级前 ${before.names.length}）`);
  check(schemaTables.length === EXPECTED_TABLE_COUNT, `schema.sql 表数 ${schemaTables.length} / 期望 ${EXPECTED_TABLE_COUNT}`);
  check(
    schemaTables.length === FOURTEEN_TABLES.length &&
      schemaTables.every((t) => FOURTEEN_TABLES.includes(t)) &&
      FOURTEEN_TABLES.every((t) => schemaTables.includes(t)),
    'schema.sql ↔ doctor 清单集合双向相等（缺表/多表即红）',
  );

  // ④ 幂等：再跑一次必须是无变更
  const m2 = migrate(dbFile);
  const again = snapshot(dbFile, V0_TABLES, v0Cols);
  const noop = m2.noop === true && m2.added.length === 0 && m2.user_version.before === m2.user_version.after;
  check(noop, `第二次 migrate 无变更（noop=${m2.noop} · 新增表 ${m2.added.length}）`);
  check(V0_TABLES.every((t) => again.tables[t].sha === before.tables[t].sha),
    '第二次 migrate 后八表 sha256 仍与 v0 基线一致');

  const { report, code } = doctor(dbFile);
  // v0 夹具的 seal_link(s1) 自报 verified_chain=ok，而其 task t1 唯一的 approval 是 kind=sign · outcome=NULL（待签）：
  // 产品里 seal_link 只在 sign() 把 approval 置 accept 之后才写，这种「有链证却无 sign-accept」是签字被删 / 改写（或老账手写）的形态，
  // doctor 第二锚必判漂移退 2——迁移本身不动存量行，这里核「十四表齐 · 无缺表 · 漂移恰是第二锚那条」，不要求 rc=0。
  check(report.table_count === EXPECTED_TABLE_COUNT + BOARD_EXTENSION_TABLES && report.missing.length === 0, `doctor 底座十四表齐（退 ${code} · 表数 ${report.table_count} = ${EXPECTED_TABLE_COUNT} + ${BOARD_EXTENSION_TABLES} 扩展表 · 缺表 ${report.missing.length}）`);
  check(code === 2 && report.seal_chain_drift.length === 1 && /无 sign-accept/u.test(report.seal_chain_drift[0]),
    `v0 夹具「有链证却无 sign-accept」被第二锚判漂移（退 ${code} · ${JSON.stringify(report.seal_chain_drift)}）`);

  // ⑤ 增量件 0004：object_state 补 title（可空）。上面这条路径走不到它——v0 没有 object_state，
  //    该表由 schema.sql 一次建到当前形状（title 已在），0004 对它是 already。
  //    所以这里另起一个「0001–0003 时代」的库：有 object_state、没有 title、里面已有数据，
  //    跑 migrate 必须由 0004 把列补上，且补列前后八表与 object_state 的既有数据一字不变。
  console.log('\n⑤ 增量件 0004：object_state 补 title（老库路径）');
  {
    const seed = new DatabaseSync(oldFile);
    seed.exec(fs.readFileSync(V0_SQL, 'utf8'));
    seed.close();
    // 先迁到「有 object_state、还没 title」：跑当前 migrate（会把 title 建出来），再把列拆掉还原成老形状。
    // 拆列而不是手拼 CREATE：手拼的表会漏 CHECK / 外键，测的就不是「真老库」了。
    migrate(oldFile);
    const old = new DatabaseSync(oldFile);
    old.exec('ALTER TABLE object_state DROP COLUMN title');
    old
      .prepare(
        `INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
         VALUES ('ticket#OLD1','d1','legacy','closed',3,'org','u1','2026-11-01T00:00:00Z')`
      )
      .run();
    const oldCols = old.prepare('PRAGMA table_info(object_state)').all().map((c) => c.name);
    old.close();
    check(!oldCols.includes('title'), `造的老库确实没有 title 列（列：${oldCols.join(',')}）`);
    const oldV0Cols = columnsOf(oldFile, V0_TABLES);
    const v0Before = snapshot(oldFile, V0_TABLES, oldV0Cols);

    // 跑 migrate：0004 生效（不是 already）
    migrate(oldFile);
    const up = new DatabaseSync(oldFile);
    const col = up.prepare('PRAGMA table_info(object_state)').all().find((c) => c.name === 'title');
    check(Boolean(col), '0004 跑后 object_state.title 已建');
    check(col && Number(col.notnull) === 0 && Number(col.pk) === 0, 'title 可空（老行没有标题是常态，不许 NOT NULL 把老库卡死）');
    check(col && col.dflt_value === null, 'title 无默认值（没标题就是 NULL，不发明空串）');
    const kept = up.prepare("SELECT object_ref, state, version, title FROM object_state WHERE object_ref = 'ticket#OLD1'").get();
    check(kept?.state === 'closed' && kept?.version === 3 && kept?.title === null, `老行数据不变、title 为 NULL（实得 ${JSON.stringify(kept)}）`);
    up.close();
    const v0After = snapshot(oldFile, V0_TABLES, oldV0Cols);
    check(V0_TABLES.every((t) => v0After.tables[t].sha === v0Before.tables[t].sha), '补列前后 v0 八表 sha256 不变');

    // 幂等：再跑一次，0004 判 already，列不被重复加（重复 ADD COLUMN 会直接抛错）
    const againOld = migrate(oldFile);
    const twice = new DatabaseSync(oldFile);
    const nTitle = twice.prepare('PRAGMA table_info(object_state)').all().filter((c) => c.name === 'title').length;
    twice.close();
    check(nTitle === 1 && againOld.noop === true, `第二次 migrate 幂等（title 列数 ${nTitle} · noop=${againOld.noop}）`);

    // 回滚件可用：DROP COLUMN 后列不在，再 migrate 又补回（回滚不是一锤子买卖）
    const rbFile = path.join(tmp, 'v3-rollback.db');
    fs.copyFileSync(oldFile, rbFile);
    const rbSql = fs.readFileSync(path.join(HERE, '..', 'migrations', '0004_object_state_title.rollback.sql'), 'utf8');
    const rb = new DatabaseSync(rbFile);
    rb.exec(rbSql);
    check(rb.prepare('PRAGMA table_info(object_state)').all().every((c) => c.name !== 'title'), '回滚件跑后 title 列不在');
    const rbRow = rb.prepare("SELECT state, version FROM object_state WHERE object_ref = 'ticket#OLD1'").get();
    check(rbRow?.state === 'closed' && rbRow?.version === 3, '回滚只拆列，不丢行');
    rb.close();
    migrate(rbFile);
    const rbBack = new DatabaseSync(rbFile);
    check(rbBack.prepare('PRAGMA table_info(object_state)').all().some((c) => c.name === 'title'), '回滚后再 migrate：title 补回');
    rbBack.close();
    check(typeof migrationFiles === 'function' && migrationFiles().some((f) => f.startsWith('0004_') && f.endsWith('.sql') && !f.endsWith('.rollback.sql')), '0004 正向件在 migrations/ 清单里');
  }

  // ⑥ 两条路同形（schema.sql 头注：「新库长什么样」与「老库靠增量件走到同一形状」两处必须收敛）：
  //    空库直接 migrate（schema.sql 一次建到当前形状）与 ⑤ 的老库（增量件补列）逐表逐列必须一致。
  //    只测老库路径会漏掉「schema.sql 忘了加列」——那条路上增量件会把列补上，看不见收敛失败
  //    （0004 的 title 在自证里就这么漏过一次：拿掉 schema.sql 的 title，upgrade 仍全过）。
  //    **只比列集合、不比列序**：ADD COLUMN 永远追加在表尾，schema.sql 里的列可以写在中间——
  //    这是 SQLite 的固有行为，不是收敛失败；全仓 object_state 的写入都是具名列（无 SELECT * / 裸 VALUES 消费者），列序无感。
  console.log('\n⑥ 新库 ↔ 老库 逐表同形（schema.sql 与增量件收敛）');
  {
    const freshFile = path.join(tmp, 'fresh.db');
    migrate(freshFile);
    const fresh = new DatabaseSync(freshFile, { readOnly: true });
    const old = new DatabaseSync(oldFile, { readOnly: true });
    try {
      const tables = tableNames(fresh);
      const oldTables = tableNames(old);
      check(tables.length === EXPECTED_TABLE_COUNT + BOARD_EXTENSION_TABLES && oldTables.length === EXPECTED_TABLE_COUNT + BOARD_EXTENSION_TABLES, `两库表数都是 ${EXPECTED_TABLE_COUNT} + ${BOARD_EXTENSION_TABLES} 扩展表（新 ${tables.length} · 老 ${oldTables.length}）`);
      /** 形状签名：逐列（名 / 类型 / NOT NULL / 默认值 / 主键），按列名排序——不比列序 */
      const shapeOf = (d, t) =>
        JSON.stringify(
          d
            .prepare(`PRAGMA table_xinfo(${t})`)
            .all()
            .map((c) => [c.name, c.type, Number(c.notnull), c.dflt_value, Number(c.pk)])
            .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0))
        );
      for (const t of tables) {
        const a = shapeOf(fresh, t);
        const b = oldTables.includes(t) ? shapeOf(old, t) : null;
        check(a === b, `${t}：新库与老库逐列同形（名 / 类型 / NOT NULL / 默认值 / 主键；不比列序）${a === b ? '' : `\n      新 ${a}\n      老 ${b}`}`);
      }
      const titleCols = fresh.prepare('PRAGMA table_info(object_state)').all().filter((c) => c.name === 'title');
      check(titleCols.length === 1 && Number(titleCols[0].notnull) === 0, '新库 object_state.title 恰一列且可空');
      // 正本位是文本事实，形状观测不到：增量件在时，schema.sql 即便漏写这一列，两条路也会被它补成同形
      // （自证实测：拿掉 schema.sql 的 title，上面逐表同形仍全过）。所以直接读 schema.sql 的建表段。
      const ddlOf = (table) => {
        const text = fs.readFileSync(SCHEMA_SQL, 'utf8');
        const m = text.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(([\\s\\S]*?)\\n\\);`));
        return m ? m[1] : null;
      };
      const osDdl = ddlOf('object_state');
      check(osDdl !== null, 'schema.sql 里读得到 object_state 的建表段');
      check(/^\s*title\s+TEXT\s*,?\s*$/m.test(osDdl ?? ''), 'schema.sql 的 object_state 建表段声明了 `title TEXT`（正本位；增量件只是老库的补法）');
    } finally {
      fresh.close();
      old.close();
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.log(`\n判决：FAIL · ${failures.length} 条不合格`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log('\n判决：PASS（致命 0）· 八表行数与 sha256 未变 · 十四表齐 · 幂等');
process.exit(0);

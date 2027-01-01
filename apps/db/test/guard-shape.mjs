// apps/db/test/guard-shape.mjs · 表级 guard 的形状比对 + seal_link.degraded 迁移与 doctor 三态 + 缺表守卫 + 自入口 realpath
// 跑法：node apps/db/test/guard-shape.mjs
// 判据：`-- guard: <table>.*` 的期望形状从「增量件跑进 :memory: 后的 PRAGMA」取，
//   现库已存在的表逐列（名 / 类型 / NOT NULL / 默认值 / 主键）与逐外键（from→table.to）比对，
//   不符即抛错退 1，不跳过。本件打 `tableShapeCheck` 与 `migrate` 两个入口，另经子进程打 doctor / migrate 的 CLI 面。
// 退出码：0 全过 · 1 有红

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { migrate, tableShapeCheck } from '../migrate.mjs';
import { doctor, sealChainScan } from '../doctor.mjs';

const HERE_DB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'); // apps/db（本件在 apps/db/test/）
const DOCTOR_FILE = path.join(HERE_DB, 'doctor.mjs');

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

/** 期望形状（增量件原文）；各用例只改现库，不改它 */
const WANT = `
CREATE TABLE IF NOT EXISTS probe (
  id     TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES org_node(org_id),
  n      INTEGER NOT NULL DEFAULT 0
);
`;

/** 造一个现库：表结构由 sql 决定（可故意造错） */
function dbWith(sql) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('CREATE TABLE IF NOT EXISTS org_node (org_id TEXT PRIMARY KEY)');
  db.exec('CREATE TABLE IF NOT EXISTS domain (domain_id TEXT PRIMARY KEY)');
  if (sql) db.exec(sql);
  return db;
}

const badOf = (sql) => {
  const db = dbWith(sql);
  try {
    return tableShapeCheck(db, WANT).bad;
  } finally {
    db.close();
  }
};

console.log('\n表级 guard 形状比对（期望 = 增量件跑进 :memory: 后的 PRAGMA）');

// ① 正常库：0002 仍 already + noop
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-'));
  const f = path.join(tmp, 'ok.db');
  try {
    migrate(f);
    const again = migrate(f);
    check('正常库：0002 already · noop=true（表级 guard 不误报）', () => {
      assert.equal(again.noop, true, `noop=${again.noop}`);
      assert.ok(
        again.migrations.skipped.some((s) => s.file === '0002_nonce.sql' && s.status === 'already'),
        JSON.stringify(again.migrations)
      );
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ② 形状一致 → 无差异
check('形状一致 → bad 为空', () => {
  assert.deepEqual(
    badOf('CREATE TABLE probe (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES org_node(org_id), n INTEGER NOT NULL DEFAULT 0)'),
    []
  );
});

// ③ 表不存在 → 记进 missing（交给调用方执行建表），不算差异
check('现库没有该表 → bad 空 · missing 含 probe', () => {
  const db = dbWith(null);
  try {
    const r = tableShapeCheck(db, WANT);
    assert.deepEqual(r.bad, []);
    assert.deepEqual(r.missing, ['probe']);
  } finally {
    db.close();
  }
});

// ④ 缺列
check('缺列 n → 「缺列 n」', () => {
  assert.match(badOf('CREATE TABLE probe (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES org_node(org_id))').join(' '), /缺列 n/);
});

// ⑤ 多列
check('多列 extra → 「多列 extra」', () => {
  assert.match(
    badOf('CREATE TABLE probe (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES org_node(org_id), n INTEGER NOT NULL DEFAULT 0, extra TEXT)').join(' '),
    /多列 extra/
  );
});

// ⑥ 类型不同
check('类型不同 → 「n.type=TEXT（期望 INTEGER）」', () => {
  assert.match(
    badOf("CREATE TABLE probe (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES org_node(org_id), n TEXT NOT NULL DEFAULT 0)").join(' '),
    /n\.type=TEXT（期望 INTEGER）/
  );
});

// ⑦ NOT NULL 不同
check('可空 vs NOT NULL → 「n.notnull=0（期望 1）」', () => {
  assert.match(
    badOf('CREATE TABLE probe (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES org_node(org_id), n INTEGER DEFAULT 0)').join(' '),
    /n\.notnull=0（期望 1）/
  );
});

// ⑧ DEFAULT 不同
check('DEFAULT 不同 → 「n.default=1（期望 0）」', () => {
  assert.match(
    badOf('CREATE TABLE probe (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES org_node(org_id), n INTEGER NOT NULL DEFAULT 1)').join(' '),
    /n\.default=1（期望 0）/
  );
});

// ⑨ 无主键
check('无主键 → 「缺主键 id」', () => {
  assert.match(
    badOf('CREATE TABLE probe (id TEXT NOT NULL, org_id TEXT NOT NULL REFERENCES org_node(org_id), n INTEGER NOT NULL DEFAULT 0)').join(' '),
    /缺主键 id/
  );
});

// ⑩ 外键指向不同表
check('外键指错表 → 「外键 org_id→domain.domain_id（期望 org_id→org_node.org_id）」', () => {
  const msg = badOf(
    'CREATE TABLE probe (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES domain(domain_id), n INTEGER NOT NULL DEFAULT 0)'
  ).join(' ');
  assert.match(msg, /外键 org_id→domain\.domain_id（期望 org_id→org_node\.org_id）/);
});

// ⑪ 外键挂错列（源列名不同）
check('外键挂错列 → 缺期望那条 + 多出实际那条', () => {
  const msg = badOf(
    'CREATE TABLE probe (id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES org_node(org_id), n INTEGER NOT NULL DEFAULT 0)'
  ).join(' ');
  assert.match(msg, /缺列 org_id/);
  assert.match(msg, /多外键 owner→org_node\.org_id/);
});

// ⑫ 外键多一条
check('多一条外键 → 「多外键」', () => {
  const msg = badOf(
    'CREATE TABLE probe (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES org_node(org_id), n INTEGER NOT NULL DEFAULT 0, domain_id TEXT REFERENCES domain(domain_id))'
  ).join(' ');
  assert.match(msg, /多列 domain_id/);
  assert.match(msg, /多外键 domain_id→domain\.domain_id/);
});

// ⑬ 多条 CREATE TABLE：第二张形状不符也要报
check('多表增量件：第二张表不符 → 一并报出', () => {
  const want2 = `${WANT}\nCREATE TABLE IF NOT EXISTS probe2 (k TEXT PRIMARY KEY, v TEXT NOT NULL);\n`;
  const db = dbWith(
    `CREATE TABLE probe (id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES org_node(org_id), n INTEGER NOT NULL DEFAULT 0);
     CREATE TABLE probe2 (k TEXT PRIMARY KEY);`
  );
  try {
    const r = tableShapeCheck(db, want2);
    assert.deepEqual(r.tables, ['probe', 'probe2']);
    assert.match(r.bad.join(' '), /缺列 v/);
  } finally {
    db.close();
  }
});

// ⑭ WITHOUT ROWID：跑进临时库后 PRAGMA 照常读，不再靠正则
check('WITHOUT ROWID 表 → 形状一致即无差异', () => {
  const want = 'CREATE TABLE IF NOT EXISTS wr (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;';
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(want);
    const r = tableShapeCheck(db, want);
    assert.deepEqual(r.bad, []);
    assert.deepEqual(r.missing, []);
  } finally {
    db.close();
  }
});

// ⑮ K-1（三轮 R1）：孤儿 consumed（已消费 · 对应 approval 仍未决 · 发行超 24h）→ doctor 判 FAIL 退 1，且不自动释放。
//     对照：同一形状但发行在 24h 内 → 仍 ok（给进程内「消费后内核失败」留释放窗口）。
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-'));
  const f = path.join(tmp, 'orphan.db');
  try {
    migrate(f);
    const t = '2026-12-01T00:00:00Z';
    const w = new DatabaseSync(f);
    try {
      w.exec('PRAGMA foreign_keys = ON');
      w.exec(`
        INSERT INTO domain VALUES ('dom.tech','技术开发','o1','${t}');
        INSERT INTO org_node VALUES ('o1','dom.tech','dept','技术开发部',NULL,'manual','${t}',NULL);
        INSERT INTO org_node VALUES ('u1','dom.tech','user','甲','o1','manual','${t}',NULL);
        INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
          VALUES ('DEV-9001','dom.tech','tech-dev','pending_sign',1,'org','u1','${t}');
        INSERT INTO handoff_record VALUES ('rc_9001', 1, 'dom.tech', 't-9001', 'DEV-9001',
          'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${t}','${t}', NULL);
        INSERT INTO approval VALUES ('ap_9001', 1, 'dom.tech','sign','task','t-9001','u1','${t}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
      `);
      // 24h 内的孤儿：不触发 FAIL（留释放窗口）
      w.prepare('INSERT INTO nonce (nonce, domain_id, approval_id, action, params_digest, issued_at, consumed_at) VALUES (?,?,?,?,?,?,?)')
        .run('nc_fresh', 'dom.tech', 'ap_9001', 'sign', 'sha256:fresh', new Date(Date.now() - 3600 * 1000).toISOString(), new Date().toISOString());
      const { report: rFresh, code: cFresh } = doctor(f);
      check('K-1 对照：孤儿 consumed 发行在 24h 内 → doctor 仍 ok（退 0）', () => {
        assert.equal(rFresh.orphan_consumed, 0, JSON.stringify(rFresh.orphan_consumed));
        assert.equal(cFresh, 0);
        assert.equal(rFresh.ok, true);
      });
      // 超 24h 的孤儿：FAIL 退 1
      w.prepare('INSERT INTO nonce (nonce, domain_id, approval_id, action, params_digest, issued_at, expires_at, consumed_at) VALUES (?,?,?,?,?,?,?,?)')
        .run('nc_orphan', 'dom.tech', 'ap_9001', 'sign', 'sha256:orphan', new Date(Date.now() - 25 * 3600 * 1000).toISOString(), null, new Date().toISOString());
    } finally {
      w.close();
    }
    const { report, code } = doctor(f);
    check('K-1 孤儿 consumed（approval 未决 · 发行 25h 前）→ doctor 判 FAIL 退 1 · orphan_consumed=1', () => {
      assert.equal(report.orphan_consumed, 1, JSON.stringify(report));
      assert.equal(report.ok, false);
      assert.equal(code, 1);
    });
    check('K-1 doctor 只读：判 FAIL 后孤儿行的 consumed_at 仍在（不自动释放）', () => {
      const r = new DatabaseSync(f, { readOnly: true });
      try {
        assert.ok(r.prepare("SELECT consumed_at FROM nonce WHERE nonce = 'nc_orphan'").get().consumed_at);
      } finally {
        r.close();
      }
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ── 五项附属形状：索引 / 触发器 / UNIQUE / STRICT / 生成列 ────────────────
const AUX = `
CREATE TABLE IF NOT EXISTS probe_aux (
  id     TEXT PRIMARY KEY,
  code   TEXT NOT NULL,
  n      INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS ux_probe_aux_code ON probe_aux(code);
CREATE INDEX IF NOT EXISTS ix_probe_aux_n ON probe_aux(n);
CREATE TRIGGER IF NOT EXISTS trg_probe_aux AFTER INSERT ON probe_aux
BEGIN UPDATE probe_aux SET n = n WHERE id = NEW.id; END;
`;
const auxBad = (sql) => {
  const db = new DatabaseSync(':memory:');
  try {
    if (sql) db.exec(sql);
    return tableShapeCheck(db, AUX).bad.join(' ');
  } finally {
    db.close();
  }
};

check('附属形状相符（STRICT + 唯一/普通索引 + 触发器）→ 不误报', () => {
  assert.equal(auxBad(AUX), '');
});

check('缺索引 → 「索引缺 …」', () => {
  const msg = auxBad(`CREATE TABLE probe_aux (id TEXT PRIMARY KEY, code TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE UNIQUE INDEX ux_probe_aux_code ON probe_aux(code);`);
  assert.match(msg, /索引缺/);
});

check('多一条索引 → 「索引多 …」', () => {
  const msg = auxBad(`${AUX}
CREATE INDEX ix_extra ON probe_aux(n);`);
  assert.match(msg, /索引多/);
});

check('缺触发器 → 「触发器缺 …」', () => {
  const msg = auxBad(`CREATE TABLE probe_aux (id TEXT PRIMARY KEY, code TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE UNIQUE INDEX ux_probe_aux_code ON probe_aux(code);
CREATE INDEX ix_probe_aux_n ON probe_aux(n);`);
  assert.match(msg, /触发器缺/);
});

check('UNIQUE 约束少了 → 「索引缺 u:code…」', () => {
  const msg = auxBad(`CREATE TABLE probe_aux (id TEXT PRIMARY KEY, code TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE INDEX ix_probe_aux_n ON probe_aux(n);
CREATE TRIGGER trg_probe_aux AFTER INSERT ON probe_aux BEGIN UPDATE probe_aux SET n = n WHERE id = NEW.id; END;`);
  assert.match(msg, /索引缺/);
});

check('STRICT 不符 → 「STRICT=0（期望 1）」', () => {
  const msg = auxBad(`CREATE TABLE probe_aux (id TEXT PRIMARY KEY, code TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0);
CREATE UNIQUE INDEX ux_probe_aux_code ON probe_aux(code);
CREATE INDEX ix_probe_aux_n ON probe_aux(n);
CREATE TRIGGER trg_probe_aux AFTER INSERT ON probe_aux BEGIN UPDATE probe_aux SET n = n WHERE id = NEW.id; END;`);
  assert.match(msg, /STRICT=0（期望 1）/);
});

check('生成列差异 → 「生成列多 …」/「多列 …」', () => {
  // 现库多一列生成列（期望形状里没有）
  const msg = auxBad(`CREATE TABLE probe_aux (
  id     TEXT PRIMARY KEY,
  code   TEXT NOT NULL,
  n      INTEGER NOT NULL DEFAULT 0,
  twice  INTEGER GENERATED ALWAYS AS (n * 2) VIRTUAL
) STRICT;
CREATE UNIQUE INDEX ux_probe_aux_code ON probe_aux(code);
CREATE INDEX ix_probe_aux_n ON probe_aux(n);
CREATE TRIGGER trg_probe_aux AFTER INSERT ON probe_aux BEGIN UPDATE probe_aux SET n = n WHERE id = NEW.id; END;`);
  assert.match(msg, /生成列多 twice:2|多列 twice/);
});

// doctor 复用同一把尺：记忆两表被人手改过（加列）时 doctor 必须红、退 1
{
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-doc-'));
  const f = path.join(t, 'd.db');
  try {
    migrate(f);
    const okRun = doctor(f, { json: true });
    check('doctor：正常库 → 记忆两表形状 ok · rc=0', () => {
      assert.equal(okRun.code, 0, JSON.stringify(okRun.report.memory_shape_bad));
      assert.deepEqual(okRun.report.memory_shape_bad, []);
    });
    const raw = new DatabaseSync(f);
    raw.exec('ALTER TABLE reason_count ADD COLUMN sneaky TEXT');
    raw.close();
    const badRun = doctor(f, { json: true });
    check('doctor：手改表（加列）→ 形状不符 · rc=1', () => {
      assert.equal(badRun.code, 1);
      assert.match(badRun.report.memory_shape_bad.join(' '), /多列 sneaky/);
    });
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
}

// R1-01 回归：insufficient 是 seal 合法首签态（账本记录 <2 条）→ 不计漂移、rc=0；tampered 仍 rc=2
// unverifiable 是无钥降级链（签字合法、只是没 HMAC 背书）→ 同归 not_measured、rc=0；本地四条主张对它照常核
{
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-ins-'));
  const f = path.join(t, 'ins.db');
  try {
    migrate(f);
    const T = '2026-12-01T00:00:00Z';
    const raw = new DatabaseSync(f);
    raw.exec(`
      INSERT INTO domain VALUES ('d1','域','o1','${T}');
      INSERT INTO org_node VALUES ('o1','d1','dept','一部',NULL,'manual','${T}',NULL);
      INSERT INTO org_node VALUES ('u1','d1','user','甲','o1','manual','${T}',NULL);
      INSERT INTO bot_binding VALUES ('bd1','d1','b.t','o1','active',NULL,'${T}');
      INSERT INTO session_link VALUES ('s1','d1','bd1','/w','sofagent','${T}',NULL,NULL);
      INSERT INTO task_link VALUES ('s1','d1','t1','${T}');
      INSERT INTO object_state (object_ref,domain_id,object_type,state,version,holder_kind,holder_ref,updated_at)
        VALUES ('OBJ','d1','tech-dev','assigned',1,'org','u1','${T}');
      INSERT INTO handoff_record (receipt_id,seq,domain_id,task_id,object_ref,from_kind,from_ref,to_kind,to_ref,verdict,summary,rule_digest,version_before,version_after,state_before,state_after,ts)
        VALUES ('r1',1,'d1','t1','OBJ','bot','b.t','org','u1','pass','x','rd',0,1,'draft','assigned','${T}');
      INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, linked_at) VALUES ('s1','d1',1,1,'insufficient','${T}');
    `);
    raw.close();
    const ins = doctor(f, { json: true });
    check('R1-01：verified_chain=insufficient（合法首签态）→ drift=[] · not_measured 1 条 · rc=0', () => {
      assert.deepEqual(ins.report.seal_chain_drift, []);
      assert.equal(ins.report.seal_chain_not_measured.length, 1);
      assert.equal(ins.code, 0);
    });
    const raw2 = new DatabaseSync(f);
    raw2.exec("UPDATE seal_link SET verified_chain='tampered'");
    raw2.close();
    const tam = doctor(f, { json: true });
    check('R1-01：verified_chain=tampered → 仍 rc=2（漂移）', () => {
      assert.equal(tam.code, 2);
      assert.equal(tam.report.seal_chain_drift.length, 1);
      assert.match(tam.report.seal_chain_drift[0], /verified_chain="tampered"/u); // chain-unknown 支的 verified_chain 亦过 sid()，带引号
      assert.equal(tam.report.seal_chain_not_measured.length, 0);
    });
    const raw3 = new DatabaseSync(f);
    raw3.exec("UPDATE seal_link SET verified_chain='unverifiable'");
    raw3.close();
    const unv = doctor(f, { json: true });
    check('R1-01：verified_chain=unverifiable（无钥降级链）→ drift=[] · not_measured 含该 tag · rc=0', () => {
      assert.deepEqual(unv.report.seal_chain_drift, []);
      assert.equal(unv.report.seal_chain_not_measured.length, 1);
      assert.match(unv.report.seal_chain_not_measured[0], /seal_link\["s1"@"d1"\] verified_chain=unverifiable/);
      assert.equal(unv.code, 0);
    });
    // 阴性对照：unverifiable 不等于放行——本地主张坏了照样漂移（会话无 task_link）
    const raw4 = new DatabaseSync(f);
    raw4.exec("DELETE FROM task_link WHERE dsh_session_id='s1'");
    raw4.close();
    const unvBad = doctor(f, { json: true });
    check('R1-01：unverifiable + 本地主张坏（无 task_link）→ 仍 rc=2（not_measured 不盖过真漂移）', () => {
      assert.equal(unvBad.code, 2);
      assert.equal(unvBad.report.seal_chain_drift.length, 1);
      assert.match(unvBad.report.seal_chain_drift[0], /会话无 task_link/);
      assert.equal(unvBad.report.seal_chain_not_measured.length, 1);
    });
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
}

// R1-09 回归（迁移 0005）：nonce 补 message_id 列 —— 老库（8 列无 message_id）走 0005 补上、0002 表级 guard 不误报；
//   新库（schema.sql 已含列）0005 already；两路同形可空；回滚件拆列后再 migrate 补回；手改多出的列（非列级件声明）仍被 0002 报「多列」。
{
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-0005-'));
  const fresh = path.join(t, 'fresh.db');
  const old = path.join(t, 'old.db');
  try {
    const mFresh = migrate(fresh);
    const rawF = new DatabaseSync(fresh);
    const freshCol = rawF.prepare('PRAGMA table_info(nonce)').all().find((c) => c.name === 'message_id');
    rawF.close();
    check('R1-09 0005：新库 nonce.message_id 已建（TEXT 可空无默认）· 0002/0005 均 already', () => {
      assert.ok(freshCol, '新库 nonce 应有 message_id 列');
      assert.equal(String(freshCol.type).toUpperCase(), 'TEXT');
      assert.equal(Number(freshCol.notnull), 0);
      assert.equal(freshCol.dflt_value, null);
      assert.ok(mFresh.migrations.skipped.some((x) => x.file === '0002_nonce.sql' && x.status === 'already'), JSON.stringify(mFresh.migrations));
      assert.ok(mFresh.migrations.skipped.some((x) => x.file === '0005_nonce_message_id.sql' && x.status === 'already'), JSON.stringify(mFresh.migrations));
    });
    // 老库形状：拿现库拆掉 message_id 列（等价于 0004 时代 / 8ed7f6b 迁出的 nonce 表）
    migrate(old);
    const rawO = new DatabaseSync(old);
    rawO.exec('ALTER TABLE nonce DROP COLUMN message_id');
    rawO.close();
    const mOld = migrate(old);
    const rawO2 = new DatabaseSync(old);
    const oldCol = rawO2.prepare('PRAGMA table_info(nonce)').all().find((c) => c.name === 'message_id');
    rawO2.close();
    check('R1-09 0005：老库 nonce 无 message_id → 0002 already（表级 guard 不误报）· 0005 补列 · 再跑幂等', () => {
      assert.ok(mOld.migrations.applied.some((x) => x.file === '0005_nonce_message_id.sql'), JSON.stringify(mOld.migrations));
      assert.ok(mOld.migrations.skipped.some((x) => x.file === '0002_nonce.sql' && x.status === 'already'), JSON.stringify(mOld.migrations));
      assert.ok(oldCol, '0005 跑后 nonce.message_id 已建');
      assert.equal(Number(oldCol.notnull), 0);
      const again = migrate(old);
      assert.equal(again.noop, true);
    });
    // 回滚件：拆列 → migrate 补回
    const rawR = new DatabaseSync(old);
    rawR.exec(fs.readFileSync(new URL('../migrations/0005_nonce_message_id.rollback.sql', import.meta.url), 'utf8'));
    const rbHas = rawR.prepare('PRAGMA table_info(nonce)').all().some((c) => c.name === 'message_id');
    rawR.close();
    const mBack = migrate(old);
    const rawB = new DatabaseSync(old);
    const backHas = rawB.prepare('PRAGMA table_info(nonce)').all().some((c) => c.name === 'message_id');
    rawB.close();
    check('R1-09 0005：回滚件拆列 → 再 migrate 由 0005 补回（回滚不是一锤子买卖）', () => {
      assert.equal(rbHas, false, '回滚后 message_id 列应不在');
      assert.ok(mBack.migrations.applied.some((x) => x.file === '0005_nonce_message_id.sql'), JSON.stringify(mBack.migrations));
      assert.equal(backHas, true);
    });
    // 形状闸不放宽：手改 nonce 多一列（没有列级件声明它）→ 0002 表级 guard 仍报「多列」
    const rawS = new DatabaseSync(old);
    rawS.exec('ALTER TABLE nonce ADD COLUMN sneaky TEXT');
    rawS.close();
    check('R1-09 0005：手改 nonce 加 sneaky 列 → 迁移仍红「多列 sneaky」（列级件豁免只限声明过的列）', () => {
      assert.throws(() => migrate(old), /多列 sneaky/);
    });
    // R1-13 回归：列级 guard 命中「列已存在」时也要比形状（type / NOT NULL / default 按 schema.sql 正本）——
    //   手改 message_id 的声明不得静默 already（0002 表级 guard 把 message_id 当后补列豁免，全靠列级件守）。
    const rebuildNonce = (name, colDecl) => {
      const f = path.join(t, `${name}.db`);
      migrate(f);
      const raw = new DatabaseSync(f);
      raw.exec('PRAGMA foreign_keys=OFF');
      raw.exec(`CREATE TABLE nonce_x (
        nonce TEXT PRIMARY KEY, domain_id TEXT NOT NULL REFERENCES domain(domain_id), approval_id TEXT NOT NULL REFERENCES approval(approval_id),
        action TEXT NOT NULL CHECK (action IN ('sign','reject')), params_digest TEXT NOT NULL, issued_at TEXT NOT NULL, expires_at TEXT, consumed_at TEXT,
        ${colDecl}
      )`);
      raw.exec('DROP TABLE nonce');
      raw.exec('ALTER TABLE nonce_x RENAME TO nonce');
      raw.close();
      return f;
    };
    const tamperFull = rebuildNonce('tamper-full', 'message_id INTEGER NOT NULL DEFAULT 5');
    check('R1-13 0005：手改 message_id 为 INTEGER NOT NULL DEFAULT 5 → migrate 报错（不静默 already）', () => {
      assert.throws(
        () => migrate(tamperFull),
        /0005_nonce_message_id\.sql → nonce\.message_id notnull=1（期望 0） · type=INTEGER（期望 TEXT） · default=5（期望 NULL）/
      );
    });
    const tamperType = rebuildNonce('tamper-type', 'message_id INTEGER');
    check('R1-13 0005：只手改类型 message_id INTEGER（可空无默认）→ migrate 报错「type=INTEGER（期望 TEXT）」', () => {
      assert.throws(() => migrate(tamperType), /0005_nonce_message_id\.sql → nonce\.message_id type=INTEGER（期望 TEXT）/);
    });
    const tamperDflt = rebuildNonce('tamper-dflt', "message_id TEXT DEFAULT 'om_x'");
    check('R1-13 0005：只手改默认值 message_id TEXT DEFAULT \'om_x\' → migrate 报错「default=\'om_x\'（期望 NULL）」', () => {
      assert.throws(() => migrate(tamperDflt), /0005_nonce_message_id\.sql → nonce\.message_id default='om_x'（期望 NULL）/);
    });
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
}

// 0006 回归（seal_link.degraded 列）+ doctor 三态：老库（无 degraded 列）走 0006 补列且默认 1；新库 already；
//   unverifiable×degraded 分流：1 → not-measured（无钥降级，现状口径）· 0 → drift（有签名却自报不可核）；
//   ⑤b 链证挂错域 → drift；⑦ 有会话的 accept 零 seal_link → drift；无会话的 accept 不算。
{
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-0006-'));
  const fresh = path.join(t, 'fresh.db');
  const old = path.join(t, 'old.db');
  try {
    // 新库：schema.sql 已含 degraded（NOT NULL DEFAULT 1）→ 0006 already
    const fr = migrate(fresh, { json: true });
    const fraw = new DatabaseSync(fresh);
    const fcol = fraw.prepare('PRAGMA table_info(seal_link)').all().find((c) => c.name === 'degraded');
    fraw.close();
    check('0006：新库 seal_link.degraded 已建（INTEGER NOT NULL DEFAULT 1）· 0006 already', () => {
      assert.ok(fcol, '新库缺 degraded 列');
      assert.equal(String(fcol.type).toUpperCase(), 'INTEGER');
      assert.equal(Number(fcol.notnull), 1);
      assert.equal(fcol.dflt_value, '1');
      const m = fr.migrations.skipped.find((s) => s.file.startsWith('0006_'));
      assert.ok(m && m.status === 'already', '新库 0006 应 already');
    });
    // 老库：按 0006 之前的六列形状建 seal_link 并灌一行，再 migrate → 0006 补列，存量行默认 1
    const oraw = new DatabaseSync(old);
    oraw.exec('PRAGMA foreign_keys = ON');
    const schemaSql = fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
    const without0006 = schemaSql
      .replace(/^\s*degraded\s+INTEGER NOT NULL DEFAULT 1 CHECK \(degraded IN \(0, 1\)\),\s*$/m, '')
      .replace(/^\s*PRAGMA\b.*$/gm, '');
    oraw.exec(without0006);
    oraw.exec(`
      INSERT INTO domain VALUES ('d1','域',NULL,'2026-12-01T00:00:00Z');
      INSERT INTO session_link VALUES ('s1','d1',NULL,'/w','sofagent','2026-12-01T00:00:00Z',NULL,NULL);
      INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, linked_at) VALUES ('s1','d1',1,1,'unverifiable','2026-12-01T00:00:00Z');
      PRAGMA user_version = 1;
    `);
    assert.equal(oraw.prepare('PRAGMA table_info(seal_link)').all().some((c) => c.name === 'degraded'), false, '老库不该有 degraded');
    oraw.close();
    const om = migrate(old, { json: true });
    const ocols = (() => {
      const d = new DatabaseSync(old);
      try {
        return { cols: d.prepare('PRAGMA table_info(seal_link)').all().map((c) => c.name), row: d.prepare('SELECT degraded FROM seal_link').get() };
      } finally {
        d.close();
      }
    })();
    check('0006：老库（无 degraded 列）migrate → PRAGMA table_info(seal_link) 含 degraded · 存量行默认 1 · 0006 applied', () => {
      assert.ok(ocols.cols.includes('degraded'), `老库迁后缺 degraded，实得 ${ocols.cols.join(',')}`);
      assert.equal(Number(ocols.row.degraded), 1, '存量行须按 DEFAULT 1 计（宁报降级）');
      assert.ok(om.migrations.applied.some((s) => s.file.startsWith('0006_')), '老库 0006 应 applied');
    });
    // 二跑幂等
    const om2 = migrate(old, { json: true });
    check('0006：二跑幂等 → already · 不报 duplicate column', () => {
      assert.ok(om2.migrations.skipped.some((s) => s.file.startsWith('0006_') && s.status === 'already'));
    });
    // 手改形状 → 迁移红（不静默 already）：回滚件拆列后手建 TEXT 可空
    const tampered = path.join(t, 'tampered.db');
    migrate(tampered);
    const traw = new DatabaseSync(tampered);
    traw.exec('ALTER TABLE seal_link DROP COLUMN degraded');
    traw.exec('ALTER TABLE seal_link ADD COLUMN degraded TEXT');
    traw.close();
    check('0006：手改 degraded 为 TEXT 可空 → migrate 报错（不静默 already）', () => {
      assert.throws(() => migrate(tampered), /0006_seal_link_degraded\.sql → seal_link\.degraded/);
    });
    // 列级 CHECK 缺席 → 迁移红：手建 INTEGER NOT NULL DEFAULT 1 **无 CHECK**，此前 type/notnull/default 全相符即静默 already（rc=0），
    //   CHECK 缺席后库侧不再拦 degraded=2 之类值域。现守卫同时核 sqlite_master 里该列的 CHECK 子句 → rc=1，文案明示「列级缺席；表级不计」。
    const noCheck = path.join(t, 'nocheck.db');
    migrate(noCheck);
    const nraw = new DatabaseSync(noCheck);
    nraw.exec('ALTER TABLE seal_link DROP COLUMN degraded');
    nraw.exec('ALTER TABLE seal_link ADD COLUMN degraded INTEGER NOT NULL DEFAULT 1');
    nraw.close();
    check('0006：手建 degraded INTEGER NOT NULL DEFAULT 1 无 CHECK → migrate 报「check=(无)（列级 CHECK 缺席；表级 CHECK 不计）（期望 CHECK (degraded IN (0, 1))）」rc=1', () => {
      assert.throws(
        () => migrate(noCheck),
        /0006_seal_link_degraded\.sql → seal_link\.degraded check=\(无\)（列级 CHECK 缺席；表级 CHECK 不计）（期望 CHECK \(degraded IN \(0, 1\)\)）/
      );
    });
    // CHECK 归一：三种与正本语义同形的写法都 already——trailing `--` 行注释 · `IN (1,0)` 列表反序 · 小写 `check … in`。
    //   修前：`--` 注释让切段报 `check=(无)`；`IN (1,0)` 与小写与正本逐字不同即报不符——约束实际在，却把合法手建列判红。
    const sameCheckCases = [
      ['trailing-comment', 'INTEGER NOT NULL DEFAULT 1 CHECK (degraded IN (0, 1)) -- trailing note'],
      ['in-reversed', 'INTEGER NOT NULL DEFAULT 1 CHECK (degraded IN (1,0))'],
      ['lowercase', "INTEGER NOT NULL DEFAULT 1 check (degraded in ( 0 , 1 ))"],
    ];
    for (const [name, decl] of sameCheckCases) {
      const f = path.join(t, `same-${name}.db`);
      migrate(f);
      const raw = new DatabaseSync(f);
      raw.exec('ALTER TABLE seal_link DROP COLUMN degraded');
      raw.exec(`ALTER TABLE seal_link ADD COLUMN degraded ${decl}`);
      raw.close();
      // migrate 调用须在 check() 内：修前它会抛（trailing 注释让切段报 check=(无)），裸调会中止后续用例
      check(`0006 CHECK 归一：手建 degraded「${decl}」→ already（与正本语义同形不误报）`, () => {
        const m = migrate(f, { json: true });
        assert.ok(m.migrations.skipped.some((s) => s.file.startsWith('0006_') && s.status === 'already'), JSON.stringify(m.migrations));
      });
    }
    // 表级 CHECK 不计（不扩识别面）：把约束写成表级 `CHECK (degraded IN (0, 1))`，列级缺席 → 仍报「列级 CHECK 缺席；表级 CHECK 不计」
    const tableLevel = path.join(t, 'table-level.db');
    migrate(tableLevel);
    const traw2 = new DatabaseSync(tableLevel);
    traw2.exec('PRAGMA foreign_keys = OFF');
    traw2.exec(`
      CREATE TABLE seal_link_tl (
        dsh_session_id TEXT PRIMARY KEY REFERENCES session_link(dsh_session_id),
        domain_id      TEXT NOT NULL,
        seq_from        INTEGER NOT NULL CHECK (seq_from >= 1),
        seq_to          INTEGER NOT NULL,
        verified_chain  TEXT NOT NULL CHECK (verified_chain IN ('ok', 'tampered', 'unverifiable', 'insufficient')),
        linked_at       TEXT NOT NULL,
        degraded        INTEGER NOT NULL DEFAULT 1,
        CHECK (seq_to >= seq_from),
        CHECK (degraded IN (0, 1))
      );
      INSERT INTO seal_link_tl (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at)
        SELECT dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at FROM seal_link;
      DROP TABLE seal_link;
      ALTER TABLE seal_link_tl RENAME TO seal_link;
    `);
    traw2.close();
    check('0006 表级 CHECK 不计：约束写成表级 CHECK (degraded IN (0,1)) → migrate 仍报「列级 CHECK 缺席；表级 CHECK 不计」rc=1', () => {
      assert.throws(() => migrate(tableLevel), /check=\(无\)（列级 CHECK 缺席；表级 CHECK 不计）/);
    });
    // 对照：CHECK 同形 → already（不误报；0006 正向 ALTER 路径与 schema.sql 正本同文）
    const okCheck = path.join(t, 'okcheck.db');
    migrate(okCheck);
    const kraw = new DatabaseSync(okCheck);
    kraw.exec('ALTER TABLE seal_link DROP COLUMN degraded');
    kraw.exec('ALTER TABLE seal_link ADD COLUMN degraded INTEGER NOT NULL DEFAULT 1 CHECK (degraded IN (0, 1))');
    kraw.close();
    const okm = migrate(okCheck, { json: true });
    check('0006：手建 degraded 带 CHECK (degraded IN (0, 1)) → already（CHECK 同形不误报）', () => {
      assert.ok(okm.migrations.skipped.some((s) => s.file.startsWith('0006_') && s.status === 'already'), JSON.stringify(okm.migrations));
    });

    // doctor 三态 + ⑤b + ⑦：在 fresh 库上铺数据
    const T = '2026-12-01T00:00:00Z';
    const raw = new DatabaseSync(fresh);
    raw.exec(`
      INSERT INTO domain VALUES ('d1','域',NULL,'${T}');
      INSERT INTO domain VALUES ('d2','域二',NULL,'${T}');
      INSERT INTO org_node VALUES ('u1','d1','user','甲',NULL,'manual','${T}',NULL);
      INSERT INTO session_link VALUES ('s1','d1',NULL,'/w','sofagent','${T}',NULL,NULL);
      INSERT INTO task_link VALUES ('s1','d1','t1','${T}');
      INSERT INTO object_state (object_ref,domain_id,object_type,state,version,holder_kind,holder_ref,updated_at) VALUES ('OBJ','d1','legacy','assigned',1,'org','u1','${T}');
      INSERT INTO handoff_record (receipt_id,seq,domain_id,task_id,object_ref,from_kind,from_ref,to_kind,to_ref,verdict,summary,rule_digest,version_before,version_after,state_before,state_after,ts)
        VALUES ('r1',1,'d1','t1','OBJ','bot','b.t','org','u1','pass','x','rd',0,1,'draft','assigned','${T}');
      INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES ('s1','d1',1,1,'unverifiable',1,'${T}');
    `);
    raw.close();
    const nm = doctor(fresh, { json: true });
    check('degraded=1 · unverifiable → not-measured（无钥降级，现状口径）· drift=[] · rc=0', () => {
      assert.deepEqual(nm.report.seal_chain_drift, []);
      assert.equal(nm.report.seal_chain_not_measured.length, 1);
      assert.match(nm.report.seal_chain_not_measured[0], /unverifiable · degraded=1/);
      assert.equal(nm.code, 0);
    });
    // 阳性：unverifiable + degraded=0 → drift
    let r2 = new DatabaseSync(fresh);
    r2.exec('UPDATE seal_link SET degraded=0');
    r2.close();
    const dr = doctor(fresh, { json: true });
    check('degraded=0 · unverifiable → drift「有签名却自报不可核」· not_measured=[] · rc=2（阳性对照）', () => {
      assert.equal(dr.report.seal_chain_drift.length, 1);
      assert.match(dr.report.seal_chain_drift[0], /degraded=0（record 回执有签名而链自报不可核/);
      assert.equal(dr.report.seal_chain_not_measured.length, 0);
      assert.equal(dr.code, 2);
    });
    // 第二锚阳性：ok + degraded=0 但 task 无 sign-accept → drift「自报有钥链但无 sign-accept」（合法有钥链只经 sign-accept 落）
    r2 = new DatabaseSync(fresh);
    r2.exec("UPDATE seal_link SET verified_chain='ok'");
    r2.close();
    const noAcceptOk = doctor(fresh, { json: true });
    check('第二锚：ok · degraded=0 但无 sign-accept → drift「自报有钥链…但 task 无 sign-accept：签字被删或改写」· rc=2', () => {
      assert.equal(noAcceptOk.code, 2);
      assert.ok(noAcceptOk.report.seal_chain_drift.some((d) => /seal_link\["s1"@"d1"\] seal_link 自报有钥链（verified_chain="ok" \/ degraded=0）但 task 无 sign-accept/u.test(d)), JSON.stringify(noAcceptOk.report.seal_chain_drift));
    });
    // 补 sign-accept 后同形态放行（有锚 + ok → ok，阴性对照）
    r2 = new DatabaseSync(fresh);
    r2.exec(`
      INSERT INTO approval (approval_id,seq,domain_id,kind,target_kind,target_id,signer_org_id,requested_at,request_reason,outcome,decided_at,evidence_digest,version_before)
        VALUES ('ap-ok',2,'d1','sign','task','t1','u1','${T}','r','accept','${T}','rd',0);
    `);
    r2.close();
    const okd = doctor(fresh, { json: true });
    check('ok · degraded=0 + sign-accept → 放行（drift=[] · not_measured=[]）', () => {
      assert.deepEqual(okd.report.seal_chain_drift, []);
      assert.deepEqual(okd.report.seal_chain_not_measured, []);
      assert.equal(okd.code, 0);
    });
    // ⑤b 链证挂错域（阳性）：seal_link 域改成 d2，session_link 仍是 d1
    r2 = new DatabaseSync(fresh);
    r2.exec("UPDATE seal_link SET domain_id='d2'");
    r2.close();
    const wrong = doctor(fresh, { json: true });
    check('⑤b 链证挂错域：seal_link.domain_id ≠ session_link.domain_id → drift · rc=2（阳性对照）', () => {
      assert.ok(wrong.report.seal_chain_drift.some((d) => /链证挂错域.*"d1".*"d2"/u.test(d)), JSON.stringify(wrong.report.seal_chain_drift));
      assert.equal(wrong.code, 2);
    });
    // 复原域；⑦ 阳性：有会话的 accept 零 seal_link → drift
    r2 = new DatabaseSync(fresh);
    r2.exec("UPDATE seal_link SET domain_id='d1'");
    r2.exec(`
      INSERT INTO approval (approval_id,seq,domain_id,kind,target_kind,target_id,signer_org_id,requested_at,request_reason,outcome,decided_at,evidence_digest,version_before)
        VALUES ('ap1',1,'d1','sign','task','t1','u1','${T}','r','accept','2026-12-01T00:00:02Z','rd',1);
    `);
    r2.close();
    const withSeal = doctor(fresh, { json: true });
    check('⑦ 阴性：accept 的 task 有会话且有 seal_link → 不报「已决签字无链证」', () => {
      assert.ok(!withSeal.report.seal_chain_drift.some((d) => /已决签字无链证/u.test(d)), JSON.stringify(withSeal.report.seal_chain_drift));
    });
    r2 = new DatabaseSync(fresh);
    r2.exec("DELETE FROM seal_link WHERE dsh_session_id='s1'");
    r2.close();
    const noSeal = doctor(fresh, { json: true });
    check('⑦ 阳性：accept 的 task 有会话但 seal_link 零行 → drift「已决签字无链证」· rc=2', () => {
      assert.ok(noSeal.report.seal_chain_drift.some((d) => /approval\["t1"@"d1"\] 已决签字（accept）无链证/u.test(d)), JSON.stringify(noSeal.report.seal_chain_drift));
      assert.equal(noSeal.code, 2);
    });
    // ⑦ 边界：无会话的 accept（task_link 无行）不算——契约「无会话一次不调 seal」
    r2 = new DatabaseSync(fresh);
    r2.exec("UPDATE approval SET target_id='t-nosession'");
    r2.close();
    const noSession = doctor(fresh, { json: true });
    check('⑦ 边界：accept 的 task 无会话（无 task_link）→ 不算「已决签字无链证」', () => {
      assert.ok(!noSession.report.seal_chain_drift.some((d) => /已决签字无链证/u.test(d)), JSON.stringify(noSession.report.seal_chain_drift));
    });
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
}

// doctor 锚查询按域：approval.target_id（task_id）不随域唯一——手插一条别域 accept（target_id 指本域 task）不得冒充本域锚
//   修前两向都错：本域无 accept 的 ok/0 被别域锚放行 rc=0（洗白）；本域合法 unverifiable/1 被别域锚抬成 drift（误伤）
//   ④ 时序查询同病：别域 accept 的 decided_at 不得参与本域时序判定；⑦ 的会话域以 session_link 为准（approval.domain_id / task_link.domain_id 都不是权威）
{
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-anchor-domain-'));
  const f = path.join(t, 'ad.db');
  const T = '2026-12-01T00:00:00Z';
  try {
    migrate(f);
    const seed = (chain, degraded) => {
      const raw = new DatabaseSync(f);
      raw.exec(`
        INSERT INTO domain VALUES ('d1','域一',NULL,'${T}');
        INSERT INTO domain VALUES ('d2','域二',NULL,'${T}');
        INSERT INTO org_node VALUES ('o1','d1','dept','一部',NULL,'manual','${T}',NULL);
        INSERT INTO org_node VALUES ('u1','d1','user','甲','o1','manual','${T}',NULL);
        INSERT INTO org_node VALUES ('u2','d2','user','乙',NULL,'manual','${T}',NULL);
        INSERT INTO session_link VALUES ('s1','d1',NULL,'/w','sofagent','${T}',NULL,NULL);
        INSERT INTO task_link VALUES ('s1','d1','t1','${T}');
        INSERT INTO object_state (object_ref,domain_id,object_type,state,version,holder_kind,holder_ref,updated_at) VALUES ('OBJ','d1','legacy','assigned',1,'org','u1','${T}');
        INSERT INTO handoff_record (receipt_id,seq,domain_id,task_id,object_ref,from_kind,from_ref,to_kind,to_ref,verdict,summary,rule_digest,version_before,version_after,state_before,state_after,ts)
          VALUES ('r1',1,'d1','t1','OBJ','bot','b.t','org','u1','pass','x','rd',0,1,'draft','assigned','${T}');
        INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES ('s1','d1',1,1,'${chain}',${degraded},'${T}');
      `);
      raw.close();
    };
    // 别域手插 accept：target_id 指本域 task t1，但 domain_id='d2'、signer 是 d2 的 u2
    const insertForeignAccept = (decidedAt = T) => {
      const raw = new DatabaseSync(f);
      raw.exec(`
        INSERT INTO approval (approval_id,seq,domain_id,kind,target_kind,target_id,signer_org_id,requested_at,request_reason,outcome,decided_at,evidence_digest,version_before)
          VALUES ('ap-foreign',1,'d2','sign','task','t1','u2','${T}','r','accept','${decidedAt}','rd',0);
      `);
      raw.close();
    };
    // 洗白向：d1 无 accept + ok/0 + 别域 accept → 第二锚仍判 rc=2（别域 accept 不是本域锚）
    seed('ok', 0);
    insertForeignAccept();
    const washed = doctor(f, { json: true });
    check('锚按域 · 洗白向：d1 无 accept + ok/0 + 别域 accept(target_id=t1) → rc=2 第二锚「自报有钥链但 task 无 sign-accept」', () => {
      assert.equal(washed.code, 2, JSON.stringify({ drift: washed.report.seal_chain_drift, nm: washed.report.seal_chain_not_measured }));
      assert.ok(washed.report.seal_chain_drift.some((d) => /seal_link\["s1"@"d1"\] seal_link 自报有钥链（verified_chain="ok" \/ degraded=0）但 task 无 sign-accept/u.test(d)), JSON.stringify(washed.report.seal_chain_drift));
    });
    // 误伤向：d1 合法 unverifiable/1 + 别域 accept → 仍 not-measured rc=0（不被别域锚抬成 drift）
    {
      const raw = new DatabaseSync(f);
      raw.exec("UPDATE seal_link SET verified_chain='unverifiable', degraded=1");
      raw.close();
    }
    const wronged = doctor(f, { json: true });
    check('锚按域 · 误伤向：d1 unverifiable/1 + 别域 accept → rc=0 not-measured（无钥降级链不被别域锚抬成 drift）', () => {
      assert.equal(wronged.code, 0, JSON.stringify({ drift: wronged.report.seal_chain_drift, nm: wronged.report.seal_chain_not_measured }));
      assert.equal(wronged.report.seal_chain_drift.length, 0);
      assert.ok(wronged.report.seal_chain_not_measured.some((d) => /seal_link\["s1"@"d1"\] verified_chain=unverifiable · degraded=1（无钥降级链/u.test(d)), JSON.stringify(wronged.report.seal_chain_not_measured));
    });
    // 时序向：别域 accept 的 decided_at 晚于 linked_at → 不得判本域时序倒置
    {
      const raw = new DatabaseSync(f);
      raw.prepare("UPDATE seal_link SET verified_chain='ok', degraded=0, linked_at=?").run('2026-12-01T00:00:00Z');
      raw.exec("UPDATE approval SET decided_at='2026-12-02T00:00:00Z'");
      raw.close();
    }
    const timing = doctor(f, { json: true });
    check('锚按域 · 时序向：别域 accept 的 decided_at 晚于 linked_at → 不报「时序倒置」（仍只报第二锚）', () => {
      assert.ok(!timing.report.seal_chain_drift.some((d) => /时序倒置/u.test(d)), JSON.stringify(timing.report.seal_chain_drift));
      assert.ok(timing.report.seal_chain_drift.some((d) => /task 无 sign-accept/u.test(d)), JSON.stringify(timing.report.seal_chain_drift));
    });
    // 本域对照：把 accept 改回本域 → 同形态放行（证明上三条红的是「别域」，不是锚逻辑坏了）
    {
      const raw = new DatabaseSync(f);
      raw.exec("UPDATE approval SET domain_id='d1', signer_org_id='u1', decided_at='2026-12-01T00:00:00Z'");
      raw.close();
    }
    const own = doctor(f, { json: true });
    check('锚按域 · 本域对照：accept 改回本域 → ok/0 + 本域 sign-accept 放行 rc=0', () => {
      assert.deepEqual(own.report.seal_chain_drift, []);
      assert.equal(own.code, 0);
    });
    // ⑦ 的 JOIN 不以 approval.domain_id 为域权威：删掉 seal_link 行后把 approval 改到别域，accept 仍须被找到。
    //   此前 JOIN 条件含 `tl.domain_id = a.domain_id`，一条 `UPDATE approval SET domain_id='d2'` 就让本核零行 → rc=0（与「别域手插」逐列同形，本地不可分辨）。
    //   会话域以 session_link 为准；报出文案的域也取 session_link.domain_id。
    {
      const raw = new DatabaseSync(f);
      raw.exec("DELETE FROM seal_link WHERE dsh_session_id='s1'");
      raw.exec("UPDATE approval SET domain_id='d2', signer_org_id='u2'");
      raw.close();
    }
    const seven = doctor(f, { json: true });
    check('⑦ 域权威：accept 改到别域(d2) + t1 有会话(s1@d1)无 seal_link → 仍报「已决签字无链证」rc=2（approval.domain_id 不是会话域权威）', () => {
      assert.ok(seven.report.seal_chain_drift.some((d) => /approval\["t1"@"d1"\] 已决签字（accept）无链证/u.test(d)), JSON.stringify(seven.report.seal_chain_drift));
      assert.equal(seven.code, 2);
    });
    // ⑦ 本域对照：accept 回本域 → 报
    {
      const raw = new DatabaseSync(f);
      raw.exec("UPDATE approval SET domain_id='d1', signer_org_id='u1'");
      raw.close();
    }
    const sevenOwn = doctor(f, { json: true });
    check('⑦ 本域对照：本域 accept + 无 seal_link → 报「已决签字无链证」rc=2', () => {
      assert.ok(sevenOwn.report.seal_chain_drift.some((d) => /approval\["t1"@"d1"\] 已决签字（accept）无链证/u.test(d)), JSON.stringify(sevenOwn.report.seal_chain_drift));
      assert.equal(sevenOwn.code, 2);
    });
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
}

// 有钥首签态（锚下 insufficient 按 degraded 分流）：sign-accept + insufficient/0 → not-measured rc=0；insufficient/1 → drift rc=2
{
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-first-sign-'));
  const f = path.join(t, 'fs.db');
  const T = '2026-12-01T00:00:00Z';
  try {
    migrate(f);
    const raw = new DatabaseSync(f);
    raw.exec(`
      INSERT INTO domain VALUES ('d1','域',NULL,'${T}');
      INSERT INTO org_node VALUES ('o1','d1','dept','一部',NULL,'manual','${T}',NULL);
      INSERT INTO org_node VALUES ('u1','d1','user','甲','o1','manual','${T}',NULL);
      INSERT INTO session_link VALUES ('s1','d1',NULL,'/w','sofagent','${T}',NULL,NULL);
      INSERT INTO task_link VALUES ('s1','d1','t1','${T}');
      INSERT INTO object_state (object_ref,domain_id,object_type,state,version,holder_kind,holder_ref,updated_at) VALUES ('OBJ','d1','legacy','assigned',1,'org','u1','${T}');
      INSERT INTO handoff_record (receipt_id,seq,domain_id,task_id,object_ref,from_kind,from_ref,to_kind,to_ref,verdict,summary,rule_digest,version_before,version_after,state_before,state_after,ts)
        VALUES ('r1',1,'d1','t1','OBJ','bot','b.t','org','u1','pass','x','rd',0,1,'draft','assigned','${T}');
      INSERT INTO approval (approval_id,seq,domain_id,kind,target_kind,target_id,signer_org_id,requested_at,request_reason,outcome,decided_at,evidence_digest,version_before)
        VALUES ('ap1',1,'d1','sign','task','t1','u1','${T}','r','accept','${T}','rd',1);
      INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES ('s1','d1',1,1,'insufficient',0,'${T}');
    `);
    raw.close();
    const first = doctor(f, { json: true });
    check('有钥首签态：sign-accept + insufficient/0 → not-measured「有钥首签态」· drift=[] · rc=0', () => {
      assert.deepEqual(first.report.seal_chain_drift, []);
      assert.equal(first.code, 0);
      assert.equal(first.report.seal_chain_not_measured.length, 1);
      assert.match(first.report.seal_chain_not_measured[0], /seal_link\["s1"@"d1"\] verified_chain=insufficient · degraded=0（有钥首签态：账本 <2 条无从比对，签名可复算；未测量不计漂移）/u);
    });
    const raw2 = new DatabaseSync(f);
    raw2.exec('UPDATE seal_link SET degraded=1');
    raw2.close();
    const bad = doctor(f, { json: true });
    check('有钥首签态对照：sign-accept + insufficient/1 → drift「有签字却自报无钥首签 · 按有钥判」· not_measured=[] · rc=2', () => {
      assert.equal(bad.code, 2);
      assert.equal(bad.report.seal_chain_drift.length, 1);
      assert.match(bad.report.seal_chain_drift[0], /seal_link\["s1"@"d1"\] verified_chain=insufficient · degraded=1（有签字却自报无钥首签 · approval 有 sign-accept，按有钥判/u);
      assert.deepEqual(bad.report.seal_chain_not_measured, []);
    });
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
}

// 无钥真首签形态（锚下 unverifiable 按 degraded 分流）：真实 sign 必留 sign-accept 锚，无钥降级链 unverifiable/1 的放行须在锚下成立——
//   否则未配 SEAL_HMAC_KEY 的部署首签后 up 拒起且第二签不复原（锚在，每签都落 unverifiable/1）。
//   anchored+unverifiable/1 → not-measured rc=0（文案注明「approval 有 sign-accept：未配 SEAL_HMAC_KEY 部署的合法签字形态」）；
//   anchored+unverifiable/0 → drift rc=2（有签名却自报不可核：签名被剥离——这才是锚下的攻击面）。
{
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-nokey-first-'));
  const f = path.join(t, 'nk.db');
  const T = '2026-12-01T00:00:00Z';
  try {
    migrate(f);
    const raw = new DatabaseSync(f);
    raw.exec(`
      INSERT INTO domain VALUES ('d1','域',NULL,'${T}');
      INSERT INTO org_node VALUES ('o1','d1','dept','一部',NULL,'manual','${T}',NULL);
      INSERT INTO org_node VALUES ('u1','d1','user','甲','o1','manual','${T}',NULL);
      INSERT INTO session_link VALUES ('s1','d1',NULL,'/w','sofagent','${T}',NULL,NULL);
      INSERT INTO task_link VALUES ('s1','d1','t1','${T}');
      INSERT INTO object_state (object_ref,domain_id,object_type,state,version,holder_kind,holder_ref,updated_at) VALUES ('OBJ','d1','legacy','assigned',1,'org','u1','${T}');
      INSERT INTO handoff_record (receipt_id,seq,domain_id,task_id,object_ref,from_kind,from_ref,to_kind,to_ref,verdict,summary,rule_digest,version_before,version_after,state_before,state_after,ts)
        VALUES ('r1',1,'d1','t1','OBJ','bot','b.t','org','u1','pass','x','rd',0,1,'draft','assigned','${T}');
      INSERT INTO approval (approval_id,seq,domain_id,kind,target_kind,target_id,signer_org_id,requested_at,request_reason,outcome,decided_at,evidence_digest,version_before)
        VALUES ('ap1',1,'d1','sign','task','t1','u1','${T}','r','accept','${T}','rd',1);
      INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES ('s1','d1',1,1,'unverifiable',1,'${T}');
    `);
    raw.close();
    const noKey = doctor(f, { json: true });
    check('无钥真首签形态：sign-accept + unverifiable/1 → not-measured「无钥降级链 · approval 有 sign-accept：未配 SEAL_HMAC_KEY 部署的合法签字形态」· drift=[] · rc=0', () => {
      assert.deepEqual(noKey.report.seal_chain_drift, []);
      assert.equal(noKey.code, 0);
      assert.equal(noKey.report.seal_chain_not_measured.length, 1);
      assert.match(
        noKey.report.seal_chain_not_measured[0],
        /seal_link\["s1"@"d1"\] verified_chain=unverifiable · degraded=1（无钥降级链 · approval 有 sign-accept：未配 SEAL_HMAC_KEY 部署的合法签字形态 · 未测量不计漂移）/u
      );
    });
    // 锚下攻击面：unverifiable/0（record 回执有签名却自报不可核）→ drift
    const raw2 = new DatabaseSync(f);
    raw2.exec('UPDATE seal_link SET degraded=0');
    raw2.close();
    const stripped = doctor(f, { json: true });
    check('锚下攻击面：sign-accept + unverifiable/0 → drift「record 回执有签名而链自报不可核」· not_measured=[] · rc=2（签名被剥离）', () => {
      assert.equal(stripped.code, 2);
      assert.equal(stripped.report.seal_chain_drift.length, 1);
      assert.match(stripped.report.seal_chain_drift[0], /seal_link\["s1"@"d1"\] verified_chain=unverifiable 但 degraded=0（record 回执有签名而链自报不可核.*approval 有 sign-accept）/u);
      assert.deepEqual(stripped.report.seal_chain_not_measured, []);
    });
    // 对照：拆锚后同形态（unverifiable/0）仍 drift——该攻击面不依赖锚
    const raw3 = new DatabaseSync(f);
    raw3.exec("DELETE FROM approval WHERE kind = 'sign'");
    raw3.close();
    const noAnchorStripped = doctor(f, { json: true });
    check('锚下攻击面对照：无锚 + unverifiable/0 → 仍 drift rc=2（有签名却不可核不因拆锚放行）', () => {
      assert.equal(noAnchorStripped.code, 2);
      assert.match(noAnchorStripped.report.seal_chain_drift[0], /verified_chain=unverifiable 但 degraded=0/u);
    });
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
}

// 锚域权威源 = seal_link.domain_id（⑤b 已核它 = 会话域），不是 task_link.domain_id（无人核验）。
//   修前锚查询与 ④ 时序查询按 task_link.domain_id 取域：task_link 挂错域（domain_id=d2）时 d2 的 accept 就能为 d1 会话作锚——
//   本域无 accept 的 ok/0 被放行 rc=0（洗白）；本域合法 unverifiable/1 虽同判 not-measured，但 d2 accept 的 decided_at 还会判本域时序倒置。
//   现：锚与 ④ 均绑 seal_link 行自身的域；① 另核 task_link.domain_id = session_link.domain_id（挂错域即漂移，独立报出）。
{
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-anchor-authority-'));
  const f = path.join(t, 'aa.db');
  const T = '2026-12-01T00:00:00Z';
  const seed = (chain, degraded, linkedAt = T) => {
    const raw = new DatabaseSync(f);
    raw.exec(`
      INSERT INTO domain VALUES ('d1','域一',NULL,'${T}');
      INSERT INTO domain VALUES ('d2','域二',NULL,'${T}');
      INSERT INTO org_node VALUES ('o1','d1','dept','一部',NULL,'manual','${T}',NULL);
      INSERT INTO org_node VALUES ('u1','d1','user','甲','o1','manual','${T}',NULL);
      INSERT INTO org_node VALUES ('u2','d2','user','乙',NULL,'manual','${T}',NULL);
      INSERT INTO session_link VALUES ('s1','d1',NULL,'/w','sofagent','${T}',NULL,NULL);
      INSERT INTO object_state (object_ref,domain_id,object_type,state,version,holder_kind,holder_ref,updated_at) VALUES ('OBJ','d1','legacy','assigned',1,'org','u1','${T}');
      INSERT INTO handoff_record (receipt_id,seq,domain_id,task_id,object_ref,from_kind,from_ref,to_kind,to_ref,verdict,summary,rule_digest,version_before,version_after,state_before,state_after,ts)
        VALUES ('r1',1,'d1','t1','OBJ','bot','b.t','org','u1','pass','x','rd',0,1,'draft','assigned','${T}');
      -- task_link 挂错域：会话属 d1（session_link=d1 · seal_link=d1），task_link 却写 d2
      INSERT INTO task_link VALUES ('s1','d2','t1','${T}');
      INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES ('s1','d1',1,1,'${chain}',${degraded},'${linkedAt}');
    `);
    raw.close();
  };
  const insertD2Accept = (decidedAt = T) => {
    const raw = new DatabaseSync(f);
    raw.exec(`
      INSERT INTO approval (approval_id,seq,domain_id,kind,target_kind,target_id,signer_org_id,requested_at,request_reason,outcome,decided_at,evidence_digest,version_before)
        VALUES ('ap-d2',1,'d2','sign','task','t1','u2','${T}','r','accept','${decidedAt}','rd',0);
    `);
    raw.close();
  };
  try {
    migrate(f);
    // X3a 洗白向：seal_link=d1 · task_link=d2 · approval(d2, accept) + ok/0
    //   修前：锚按 task_link.domain_id=d2 取域 → d2 accept 命中 → anchored=true → ok 放行 rc=0（d1 无 accept 却被别域锚洗白）
    //   修后：锚绑 seal_link.domain_id=d1 → d1 无 accept → 第二锚判 rc=2；① 另报「task_link 挂错域」
    seed('ok', 0);
    insertD2Accept();
    const x3a = doctor(f, { json: true });
    check('锚域权威 · X3a 洗白向：seal_link=d1 · task_link=d2 · approval(d2, accept) + ok/0 → rc=2 第二锚（d2 accept 不为 d1 会话作锚）+ ①「task_link 挂错域」', () => {
      assert.equal(x3a.code, 2, JSON.stringify({ drift: x3a.report.seal_chain_drift, nm: x3a.report.seal_chain_not_measured }));
      assert.ok(x3a.report.seal_chain_drift.some((d) => /seal_link\["s1"@"d1"\] seal_link 自报有钥链（verified_chain="ok" \/ degraded=0）但 task 无 sign-accept/u.test(d)), JSON.stringify(x3a.report.seal_chain_drift));
      assert.ok(x3a.report.seal_chain_drift.some((d) => /seal_link\["s1"@"d1"\] task_link 挂错域：task_link\.domain_id="d2" ≠ session_link\.domain_id="d1"/u.test(d)), JSON.stringify(x3a.report.seal_chain_drift));
      assert.deepEqual(x3a.report.seal_chain_not_measured, []);
    });
    // X3b 同形态 unverifiable/1 → rc=0 not-measured（无钥降级链不因挂错域的锚抬成 drift；但 ① 挂错域本身仍独立报 drift）
    //   注：task_link 挂错域是独立漂移项（① 附核），rc 由它兜住退 2；本条钉的是 unverifiable/1 行**自身**不进 drift、落 not-measured
    {
      const raw = new DatabaseSync(f);
      raw.exec("UPDATE seal_link SET verified_chain='unverifiable', degraded=1");
      raw.exec("DELETE FROM approval WHERE approval_id = 'ap-d2'");
      raw.close();
    }
    const x3b = doctor(f, { json: true });
    check('锚域权威 · X3b：seal_link=d1 · task_link=d2 · 无 accept + unverifiable/1 → 该行 not-measured（不进 drift）· rc=2 仅由 ①「task_link 挂错域」兜住', () => {
      assert.ok(x3b.report.seal_chain_not_measured.some((d) => /seal_link\["s1"@"d1"\] verified_chain=unverifiable · degraded=1（无钥降级链 · 未测量不计漂移）/u.test(d)), JSON.stringify(x3b.report.seal_chain_not_measured));
      assert.ok(!x3b.report.seal_chain_drift.some((d) => /seal_link\["s1"@"d1"\] verified_chain=unverifiable/u.test(d)), JSON.stringify(x3b.report.seal_chain_drift));
      assert.equal(x3b.report.seal_chain_drift.length, 1, JSON.stringify(x3b.report.seal_chain_drift));
      assert.match(x3b.report.seal_chain_drift[0], /task_link 挂错域/u);
      assert.equal(x3b.code, 2);
    });
    // ④ 时序向：d2 accept 的 decided_at 晚于 linked_at → 不得判 d1 会话时序倒置（修前按 task_link.domain_id=d2 取域会误判）
    {
      const raw = new DatabaseSync(f);
      raw.exec("UPDATE seal_link SET verified_chain='ok', degraded=0, linked_at='2026-12-01T00:00:00Z'");
      raw.exec("INSERT INTO approval (approval_id,seq,domain_id,kind,target_kind,target_id,signer_org_id,requested_at,request_reason,outcome,decided_at,evidence_digest,version_before) VALUES ('ap-d2b',2,'d2','sign','task','t1','u2','" + T + "','r','accept','2026-12-02T00:00:00Z','rd',0)");
      raw.close();
    }
    const x3t = doctor(f, { json: true });
    check('锚域权威 · ④ 时序向：d2 accept 的 decided_at 晚于 linked_at → 不报「时序倒置」（时序域同样绑 seal_link.domain_id）', () => {
      assert.ok(!x3t.report.seal_chain_drift.some((d) => /时序倒置/u.test(d)), JSON.stringify(x3t.report.seal_chain_drift));
    });
    // 单独形态：task_link.domain_id=d2 且无任何 approval → 只报「挂错域」一条（钉死 ① 附核独立于锚逻辑）
    const f2 = path.join(t, 'aa-only.db');
    migrate(f2);
    {
      const raw = new DatabaseSync(f2);
      raw.exec(`
        INSERT INTO domain VALUES ('d1','域一',NULL,'${T}');
        INSERT INTO domain VALUES ('d2','域二',NULL,'${T}');
        INSERT INTO org_node VALUES ('o1','d1','dept','一部',NULL,'manual','${T}',NULL);
        INSERT INTO org_node VALUES ('u1','d1','user','甲','o1','manual','${T}',NULL);
        INSERT INTO session_link VALUES ('s1','d1',NULL,'/w','sofagent','${T}',NULL,NULL);
        INSERT INTO object_state (object_ref,domain_id,object_type,state,version,holder_kind,holder_ref,updated_at) VALUES ('OBJ','d1','legacy','assigned',1,'org','u1','${T}');
        INSERT INTO handoff_record (receipt_id,seq,domain_id,task_id,object_ref,from_kind,from_ref,to_kind,to_ref,verdict,summary,rule_digest,version_before,version_after,state_before,state_after,ts)
          VALUES ('r1',1,'d1','t1','OBJ','bot','b.t','org','u1','pass','x','rd',0,1,'draft','assigned','${T}');
        INSERT INTO task_link VALUES ('s1','d2','t1','${T}');
        INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES ('s1','d1',1,1,'unverifiable',1,'${T}');
      `);
      raw.close();
    }
    const only = doctor(f2, { json: true });
    check('锚域权威 · 单独形态：task_link.domain_id=d2（无 approval）→ drift 恰一条「task_link 挂错域：task_link.domain_id="d2" ≠ session_link.domain_id="d1"」· rc=2', () => {
      assert.equal(only.report.seal_chain_drift.length, 1, JSON.stringify(only.report.seal_chain_drift));
      assert.match(only.report.seal_chain_drift[0], /^seal_link\["s1"@"d1"\] task_link 挂错域：task_link\.domain_id="d2" ≠ session_link\.domain_id="d1"$/u);
      assert.equal(only.code, 2);
    });
    // 对照：task_link 回本域 → 挂错域漂移消失（证明红的是「挂错域」，不是 ① 逻辑坏了）
    {
      const raw = new DatabaseSync(f2);
      raw.exec("UPDATE task_link SET domain_id='d1'");
      raw.close();
    }
    const own = doctor(f2, { json: true });
    check('锚域权威 · 对照：task_link 回本域 → drift=[] · rc=0（unverifiable/1 落 not-measured）', () => {
      assert.deepEqual(own.report.seal_chain_drift, []);
      assert.equal(own.code, 0);
    });
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
}

// ⑦ 的域权威源 = session_link.domain_id，不是 task_link.domain_id / approval.domain_id。
//   修前 ⑦ 的 JOIN 含 `tl.domain_id = a.domain_id`：有 accept 的会话 `DELETE FROM seal_link` 后再
//   `UPDATE task_link SET domain_id='d2'`（或 `UPDATE approval SET domain_id='d2'`）即 JOIN 零行 → rc=0 零漂移——
//   「已决签字无链证」被一条 UPDATE 绕过，与「task_link.domain_id 无人核验、不作域权威」的锚域契约矛盾。
//   ① 挂错域核此前只在 seal_link 行循环内：seal_link 零行的会话永不核。现抽成 task_link 全表独立扫描。
{
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-seven-authority-'));
  const T = '2026-12-01T00:00:00Z';
  const seed = (f) => {
    migrate(f);
    const raw = new DatabaseSync(f);
    raw.exec(`
      INSERT INTO domain VALUES ('d1','域一',NULL,'${T}');
      INSERT INTO domain VALUES ('d2','域二',NULL,'${T}');
      INSERT INTO org_node VALUES ('u1','d1','user','甲',NULL,'manual','${T}',NULL);
      INSERT INTO org_node VALUES ('u2','d2','user','乙',NULL,'manual','${T}',NULL);
      INSERT INTO session_link VALUES ('s1','d1',NULL,'/w','sofagent','${T}',NULL,NULL);
      INSERT INTO task_link VALUES ('s1','d1','t1','${T}');
      INSERT INTO object_state (object_ref,domain_id,object_type,state,version,holder_kind,holder_ref,updated_at) VALUES ('OBJ','d1','legacy','assigned',1,'org','u1','${T}');
      INSERT INTO handoff_record (receipt_id,seq,domain_id,task_id,object_ref,from_kind,from_ref,to_kind,to_ref,verdict,summary,rule_digest,version_before,version_after,state_before,state_after,ts)
        VALUES ('r1',1,'d1','t1','OBJ','bot','b.t','org','u1','pass','x','rd',0,1,'draft','assigned','${T}');
      INSERT INTO approval (approval_id,seq,domain_id,kind,target_kind,target_id,signer_org_id,requested_at,request_reason,outcome,decided_at,evidence_digest,version_before)
        VALUES ('ap1',1,'d1','sign','task','t1','u1','${T}','r','accept','${T}','rd',1);
    `);
    raw.close();
  };
  try {
    // 攻击 A：删链证 + task_link 改域（seal_link 零行后 ① 旧核不跑，⑦ 旧 JOIN 按 task_link 域找不到 accept）
    const fA = path.join(t, 'atk-tasklink.db');
    seed(fA);
    {
      const raw = new DatabaseSync(fA);
      raw.exec('DELETE FROM seal_link');
      raw.exec("UPDATE task_link SET domain_id='d2'");
      raw.close();
    }
    const atkA = doctor(fA, { json: true });
    check('⑦ 域权威 · 攻击 A：accept + DELETE seal_link + task_link 改 d2 → rc=2 · drift 含「已决签字无链证」+「task_link 挂错域」（修前 rc=0）', () => {
      assert.equal(atkA.code, 2, JSON.stringify({ drift: atkA.report.seal_chain_drift, nm: atkA.report.seal_chain_not_measured }));
      assert.ok(atkA.report.seal_chain_drift.some((d) => /approval\["t1"@"d1"\] 已决签字（accept）无链证/u.test(d)), JSON.stringify(atkA.report.seal_chain_drift));
      assert.ok(atkA.report.seal_chain_drift.some((d) => /task_link 挂错域：task_link\.domain_id="d2" ≠ session_link\.domain_id="d1"/u.test(d)), JSON.stringify(atkA.report.seal_chain_drift));
    });
    // 攻击 B：删链证 + approval 改域
    const fB = path.join(t, 'atk-approval.db');
    seed(fB);
    {
      const raw = new DatabaseSync(fB);
      raw.exec('DELETE FROM seal_link');
      raw.exec("UPDATE approval SET domain_id='d2', signer_org_id='u2'");
      raw.close();
    }
    const atkB = doctor(fB, { json: true });
    check('⑦ 域权威 · 攻击 B：accept + DELETE seal_link + approval 改 d2 → rc=2 · drift 含「已决签字无链证」（修前 rc=0）· 无挂错域', () => {
      assert.equal(atkB.code, 2, JSON.stringify({ drift: atkB.report.seal_chain_drift, nm: atkB.report.seal_chain_not_measured }));
      assert.ok(atkB.report.seal_chain_drift.some((d) => /approval\["t1"@"d1"\] 已决签字（accept）无链证/u.test(d)), JSON.stringify(atkB.report.seal_chain_drift));
      assert.ok(!atkB.report.seal_chain_drift.some((d) => /挂错域/u.test(d)), JSON.stringify(atkB.report.seal_chain_drift));
    });
    // 零行会话挂错域：task_link(d2) + session_link(d1) + 无 seal_link + 无 approval → 只报「挂错域」（修前永不核，rc=0）
    const fZ = path.join(t, 'zero-row.db');
    migrate(fZ);
    {
      const raw = new DatabaseSync(fZ);
      raw.exec(`
        INSERT INTO domain VALUES ('d1','域一',NULL,'${T}');
        INSERT INTO domain VALUES ('d2','域二',NULL,'${T}');
        INSERT INTO session_link VALUES ('s1','d1',NULL,'/w','sofagent','${T}',NULL,NULL);
        INSERT INTO task_link VALUES ('s1','d2','t1','${T}');
      `);
      raw.close();
    }
    const zero = doctor(fZ, { json: true });
    check('挂错域独立扫描 · 零行会话：task_link(d2) + session_link(d1) + 无 seal_link → drift 恰一条「task_link["s1"] task_link 挂错域…」· rc=2（修前 rc=0）', () => {
      assert.equal(zero.code, 2, JSON.stringify(zero.report.seal_chain_drift));
      assert.equal(zero.report.seal_chain_drift.length, 1, JSON.stringify(zero.report.seal_chain_drift));
      assert.match(zero.report.seal_chain_drift[0], /^task_link\["s1"\] task_link 挂错域：task_link\.domain_id="d2" ≠ session_link\.domain_id="d1"$/u);
      assert.deepEqual(zero.report.seal_chain_not_measured, []);
    });
    // 本域对照：同域零行会话 → 无「挂错域」drift · rc=0（证明红的是「挂错域」，不是全表扫描本身）
    const fC = path.join(t, 'zero-row-own.db');
    migrate(fC);
    {
      const raw = new DatabaseSync(fC);
      raw.exec(`
        INSERT INTO domain VALUES ('d1','域一',NULL,'${T}');
        INSERT INTO session_link VALUES ('s1','d1',NULL,'/w','sofagent','${T}',NULL,NULL);
        INSERT INTO task_link VALUES ('s1','d1','t1','${T}');
      `);
      raw.close();
    }
    const ownZero = doctor(fC, { json: true });
    check('挂错域独立扫描 · 本域对照：task_link(d1) + session_link(d1) + 无 seal_link → drift=[] · rc=0', () => {
      assert.deepEqual(ownZero.report.seal_chain_drift, []);
      assert.equal(ownZero.code, 0);
    });
    // 缺 session_link 表：独立扫描跳过（缺表由 missing 另报），不崩栈
    const fM = path.join(t, 'no-session-link.db');
    seed(fM);
    {
      const raw = new DatabaseSync(fM);
      raw.exec('PRAGMA foreign_keys = OFF');
      raw.exec('DROP TABLE session_link');
      raw.close();
    }
    const noSl = doctor(fM, { json: true });
    check('挂错域独立扫描 · 缺 session_link 表：跳过不崩栈 · missing 含 session_link', () => {
      assert.ok(noSl.report.missing.includes('session_link'), JSON.stringify(noSl.report.missing));
      assert.doesNotMatch(noSl.report.seal_chain_drift.join(' '), /no such table|挂错域/u);
    });
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
}

// 缺表守卫：doctor 对缺表只报 missing 不崩栈——① task_link · ② handoff_record 两分支与孤儿 consumed 的 approval JOIN 须有 tables.includes 守卫，
//   DROP TABLE 后 doctor 退 1 且 --json 报告含 missing 清单（修前崩 `体检失败：no such table` rc=1 零报告）
{
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-missing-'));
  const T = '2026-12-01T00:00:00Z';
  const seed = (f) => {
    migrate(f);
    const raw = new DatabaseSync(f);
    raw.exec(`
      INSERT INTO domain VALUES ('d1','域',NULL,'${T}');
      INSERT INTO session_link VALUES ('s1','d1',NULL,'/w','sofagent','${T}',NULL,NULL);
      INSERT INTO task_link VALUES ('s1','d1','t1','${T}');
      INSERT INTO handoff_record (receipt_id,seq,domain_id,task_id,object_ref,from_kind,from_ref,to_kind,to_ref,verdict,summary,rule_digest,version_before,version_after,state_before,state_after,ts)
        VALUES ('r1',1,'d1','t1','OBJ','bot','b.t','org','u1','pass','x','rd',0,1,'draft','assigned','${T}');
      INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES ('s1','d1',1,1,'ok',0,'${T}');
    `);
    raw.close();
  };
  // 用子进程跑 CLI 面：--json 报告须落 stdout 且不被崩栈替代
  const cliDoctor = (f, extra = []) => {
    // --no-warnings：Node 22 对 node:sqlite 发 ExperimentalWarning 到 stderr，断言 doctor 自身 stderr 时须排除运行时噪音
    const r = spawnSync(process.execPath, ['--no-warnings', DOCTOR_FILE, '--db', f, ...extra], { encoding: 'utf8', env: { ...process.env, NODE_ENV: 'test' } });
    return { rc: r.status, out: r.stdout, err: r.stderr };
  };
  try {
    for (const [table, expectText] of [
      ['task_link', /缺表 task_link，①无从核（缺表优先于锚，非链漂移；缺表由 missing 另报）/u],
      ['handoff_record', /缺表 handoff_record，②无从核（缺表优先于锚，非链漂移；缺表由 missing 另报）/u],
    ]) {
      const f = path.join(t, `drop-${table}.db`);
      seed(f);
      const raw = new DatabaseSync(f);
      raw.exec(`DROP TABLE ${table}`);
      raw.close();
      // 库里有 seal_link 行：缺表分支记 drift → doctor 按「漂移优先」退 2（既有口径：drift 退 2 · 缺表退 1）；关键是不崩栈且报告完整
      // doctor() 调用须在 check() 内：修前它对缺表库直接抛 `no such table`，裸调会中止后续用例
      check(`缺表守卫：DROP TABLE ${table} → doctor 不崩栈 · rc=2（缺表分支记漂移）· missing 含 ${table} · 报告可出`, () => {
        const d = doctor(f, { json: true });
        assert.equal(d.code, 2, JSON.stringify({ missing: d.report.missing, drift: d.report.seal_chain_drift }));
        assert.ok(d.report.missing.includes(table), JSON.stringify(d.report.missing));
        assert.ok(d.report.seal_chain_drift.some((x) => expectText.test(x)), JSON.stringify(d.report.seal_chain_drift));
      });
      const c = cliDoctor(f, ['--json']);
      check(`缺表守卫 CLI：DROP TABLE ${table} 后 \`doctor --json\` → stdout 含 missing 清单（不崩「no such table」）`, () => {
        assert.doesNotMatch(c.err, /no such table|体检失败/u, `rc=${c.rc} stderr=${c.err}`);
        assert.equal(c.rc, 2, `rc=${c.rc} stdout=${c.out.slice(0, 200)} stderr=${c.err}`);
        const rep = JSON.parse(c.out);
        assert.ok(Array.isArray(rep.missing) && rep.missing.includes(table), c.out.slice(0, 200));
      });
    }
    // 缺 seal_link 表：sealChainScan 早退路径返回值形状（R1 轮十四 I-3b）——早退返 `{ drift: [], … }`，三键须全是数组 / 对象而非 undefined / 函数。
    //   修前早退返 `{ drift }`（push 闭包），`sealChainScan(db).drift.map(…)` 直接 TypeError；消费方（sealChainDrift / CLI）对 `.drift` 做 `.length` / `.map` 时崩。
    //   钉法：直调 sealChainScan（不经 doctor 的 missing 分支），三键类型钉死 + anchorChecked=false。
    {
      const fno = path.join(t, 'drop-seal_link-direct.db');
      seed(fno);
      const rawNo = new DatabaseSync(fno);
      rawNo.exec('DROP TABLE seal_link');
      const tablesNo = rawNo.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((x) => x.name);
      rawNo.close();
      const dbNo = new DatabaseSync(fno, { readOnly: true });
      const scan = sealChainScan(dbNo, tablesNo);
      dbNo.close();
      check('缺 seal_link 表：sealChainScan 早退三键类型钉死（drift 数组 · byKind/firstByKind 对象 · anchorChecked=false）· 不是 push 闭包', () => {
        assert.ok(Array.isArray(scan.drift), `drift 非数组：${typeof scan.drift}`);
        assert.equal(scan.drift.length, 0);
        assert.equal(typeof scan.driftByKind, 'object');
        assert.deepEqual(scan.driftByKind, {});
        assert.equal(typeof scan.driftFirstByKind, 'object');
        assert.deepEqual(scan.driftFirstByKind, {});
        assert.ok(Array.isArray(scan.notMeasured));
        assert.equal(scan.anchorChecked, false);
      });
    }
    // 无 seal_link 行的缺表库：drift=[] → 纯缺表退 1（证明 ① 守卫不是无条件记漂移）
    {
      const f0 = path.join(t, 'drop-task_link-empty.db');
      migrate(f0);
      const raw0 = new DatabaseSync(f0);
      raw0.exec('DROP TABLE task_link');
      raw0.close();
      const d0 = cliDoctor(f0, ['--json']);
      check('缺表守卫对照：空库 DROP TABLE task_link（无 seal_link 行）→ rc=1 纯缺表 · missing 含 task_link', () => {
        assert.equal(d0.rc, 1, `rc=${d0.rc}\n${d0.out}\n${d0.err}`);
        assert.deepEqual(JSON.parse(d0.out).seal_chain_drift, []);
      });
    }
    // 孤儿 consumed 的 approval JOIN：DROP TABLE approval 不崩（nonce 仍在）
    //   锚表缺席 → 第二锚无从判：ok 行不得再冒充「seal 链本地一致性：ok」，改落 not-measured「无锚可核」；rc 由缺表兜住退 1
    const fa = path.join(t, 'drop-approval.db');
    seed(fa);
    const rawa = new DatabaseSync(fa);
    rawa.exec('DROP TABLE approval');
    rawa.close();
    check('缺表守卫：DROP TABLE approval → doctor 不崩栈 · missing 含 approval · orphan_consumed=0 · 锚查询跳过', () => {
      const da = doctor(fa, { json: true });
      assert.ok(da.report.missing.includes('approval'), JSON.stringify(da.report.missing));
      assert.equal(da.report.orphan_consumed, 0);
      assert.ok(da.code === 1 || da.code === 2, `rc=${da.code}`);
      assert.doesNotMatch(da.report.seal_chain_drift.join(' '), /no such table/u);
    });
    check('缺锚表 ok 支：DROP TABLE approval + ok/0 → rc=1 · not_measured 含「无锚可核」· drift 不含该行（ok 不冒充一致）', () => {
      const da = doctor(fa, { json: true });
      assert.equal(da.code, 1, `rc=${da.code} drift=${JSON.stringify(da.report.seal_chain_drift)}`);
      assert.ok(
        da.report.seal_chain_not_measured.some((d) => /seal_link\["s1"@"d1"\] verified_chain=ok · 无锚可核（锚表不齐：task_link \/ approval \/ session_link 缺任一，第二锚无从判；缺表由 missing 另报）/u.test(d)),
        JSON.stringify(da.report.seal_chain_not_measured)
      );
      assert.ok(!da.report.seal_chain_drift.some((d) => /seal_link\["s1"@"d1"\]/u.test(d)), JSON.stringify(da.report.seal_chain_drift));
    });
    const ca = cliDoctor(fa);
    check('缺锚表 ok 支文案：非 json 输出说「seal 链本地一致性：未全核」（不说 ok），并列 not-measured 行', () => {
      assert.doesNotMatch(ca.out, /seal 链本地一致性：ok/u, ca.out);
      assert.match(ca.out, /seal 链本地一致性：未全核/u, ca.out);
      assert.match(ca.out, /seal 链 not-measured：seal_link\["s1"@"d1"\] verified_chain=ok · 无锚可核/u, ca.out);
    });
    // 摘要前缀按结构位判，不按「无锚可核」文案子串判：缺 approval 表时 unverifiable/1 与 insufficient/0 都落 not-measured
    //   但文案不含「无锚可核」——修前按 `includes('无锚可核')` 匹配，这两种形态 drift=0 时摘要印「ok」（第二锚其实无从判）。
    for (const [label, setChain, nmRe] of [
      ['unverifiable/1', "UPDATE seal_link SET verified_chain='unverifiable', degraded=1", /verified_chain=unverifiable · degraded=1（无钥降级链 · 未测量不计漂移）/u],
      ['insufficient/0', "UPDATE seal_link SET verified_chain='insufficient', degraded=0", /verified_chain=insufficient · degraded=0（账本记录 <2 条无从比对，签名可复算 · 无 sign-accept 锚，未测量不计漂移）/u],
    ]) {
      const fx = path.join(t, `noanchor-${label.replace(/[^a-z0-9]/gu, '-')}.db`);
      seed(fx);
      const rawx = new DatabaseSync(fx);
      rawx.exec(setChain);
      rawx.exec('DROP TABLE approval');
      rawx.close();
      const cx = cliDoctor(fx);
      check(`缺锚表前缀 · ${label}：DROP TABLE approval → 摘要「未全核」（不以「无锚可核」文案判）· rc=1`, () => {
        assert.equal(cx.rc, 1, `rc=${cx.rc}\n${cx.out}\n${cx.err}`);
        assert.doesNotMatch(cx.out, /seal 链本地一致性：ok/u, cx.out);
        assert.match(cx.out, /seal 链本地一致性：未全核/u, cx.out);
        assert.match(cx.out, nmRe, cx.out);
      });
    }
    // 缺 session_link 表：锚表不齐（① 挂错域扫描与 ⑦ 反向核都经 session_link JOIN）→ 前缀「未全核」、json anchor_checked=false。
    //   修前 canAnchor 只核 task_link / approval，缺 session_link + seal_link 零行 + 有 accept → 前缀印 ok 而 ⑦ 静默跳过。
    {
      const fsx = path.join(t, 'no-session-link.db');
      seed(fsx);
      const rawsx = new DatabaseSync(fsx);
      // DROP TABLE 隐含 DELETE 会触 task_link → session_link 的 FK：先关 FK 再删（模拟老库 / 半建库缺表，不是 FK 违规场景）
      rawsx.exec("PRAGMA foreign_keys=OFF; DELETE FROM seal_link; DROP TABLE session_link");
      rawsx.close();
      const csx = cliDoctor(fsx);
      const csxJson = JSON.parse(cliDoctor(fsx, ['--json']).out);
      check('缺锚表前缀 · 缺 session_link：DROP TABLE session_link + seal_link 零行 → 摘要「未全核」不说 ok · json seal_chain_anchor_checked=false · rc=1', () => {
        assert.equal(csx.rc, 1, `rc=${csx.rc}\n${csx.out}`);
        assert.doesNotMatch(csx.out, /seal 链本地一致性：ok/u, csx.out);
        assert.match(csx.out, /seal 链本地一致性：未全核/u, csx.out);
        assert.equal(csxJson.seal_chain_anchor_checked, false, JSON.stringify(csxJson.seal_chain_anchor_checked));
      });
    }
    // not-measured 非空 → stderr 点名跨仓核（不改 rc）：doctor 本地不验账本哈希链，不提示就只是「本地没报漂移」不是「核过」
    {
      const fnm = path.join(t, 'nm-hint.db');
      seed(fnm);
      const rawnm = new DatabaseSync(fnm);
      rawnm.exec("UPDATE seal_link SET verified_chain='unverifiable', degraded=1");
      rawnm.close();
      const cnm = cliDoctor(fnm);
      const cnmJson = JSON.parse(cliDoctor(fnm, ['--json']).out);
      check('未核提示：not-measured 1 条 → stderr 含「seal trail --verify」跨仓核提示 · rc 不变（unverifiable/1 无锚仍 rc=0）· json anchor_checked=true', () => {
        assert.equal(cnm.rc, 0, `rc=${cnm.rc}\n${cnm.out}\n${cnm.err}`);
        assert.match(cnm.err, /本地未核 1 条.*seal trail --verify/u, cnm.err);
        assert.equal(cnmJson.seal_chain_anchor_checked, true, '表齐备时 json anchor_checked=true');
        assert.equal(cnmJson.seal_chain_cross_repo_verify_required, true, 'not-measured 非空 → json cross_repo_verify_required=true');
        assert.match(cnm.err, /只核账本；主仓 DB 拆锚 \/ 洗列本地不核（契约），对账规则见 doctor\.mjs 头注/u, '提示须带跨仓核边界：只核账本，主仓 DB 拆锚本地不核且点名对账规则所在');
      });
    }
    // 已知边界（如实钉实况，不是守卫）：2 写拆锚 + 洗列——sign-accept 的 ok/0 链，拆锚（outcome 改 reject）后洗成 unverifiable/1。
    //   doctor 与「sign-reject + 无钥降级链」合法形态逐列相同 → rc=0 · not-measured 1 · doctor 自身零检出。
    //   跨仓核（seal trail --verify）只读 seal 账本，主仓 DB 改写它零检出力——本用例不跑 seal，钉的是 doctor 侧的如实读数：
    //   not-measured 非空 → cross_repo_verify_required=true 且 stderr 提示含「本地不核（契约）」+ 点名对账规则所在。
    //   不要求 doctor 加判据（加一个判据多一个可绕面）。**本用例钉的是边界实况，不是守卫**：若日后判据升级（拆锚 → rc=2），本用例的 rc / not_measured 断言须同步改，不得以红否决升级。
    {
      const fb = path.join(t, 'boundary-wash.db');
      seed(fb);
      const rawb = new DatabaseSync(fb);
      rawb.exec(`
        INSERT INTO org_node VALUES ('u1','d1','user','甲',NULL,'manual','${T}',NULL);
        INSERT INTO approval (approval_id,seq,domain_id,kind,target_kind,target_id,signer_org_id,requested_at,request_reason,outcome,decided_at,evidence_digest,version_before)
          VALUES ('ap1',1,'d1','sign','task','t1','u1','${T}','r','accept','${T}','rd',1);
        UPDATE seal_link SET verified_chain='ok', degraded=0;
      `);
      rawb.close();
      const cb0 = JSON.parse(cliDoctor(fb, ['--json']).out);
      check('已知边界前置：ok/0 + sign-accept 完整态 → rc=0 · not_measured 0 · cross_repo_verify_required=false', () => {
        assert.equal(cb0.seal_chain_drift.length, 0, JSON.stringify(cb0.seal_chain_drift));
        assert.equal(cb0.seal_chain_not_measured.length, 0);
        assert.equal(cb0.seal_chain_cross_repo_verify_required, false);
      });
      const rawb2 = new DatabaseSync(fb);
      // 2 写拆锚：① 撤签（outcome→reject，CHECK 要求 reject 必带 reason_code）② 洗列（ok/0 → unverifiable/1）。与合法 sign-reject + 无钥降级链逐列同形。
      rawb2.exec(`
        UPDATE approval SET outcome='reject', reason_code='x', decided_at='${T}' WHERE approval_id='ap1';
        UPDATE seal_link SET verified_chain='unverifiable', degraded=1;
      `);
      rawb2.close();
      const cb = cliDoctor(fb);
      const cbJson = JSON.parse(cliDoctor(fb, ['--json']).out);
      check('已知边界：2 写拆锚 + 洗列后 doctor rc=0 · not_measured 1（与合法 sign-reject + 无钥降级链逐列同形，本地不可分辨）· cross_repo_verify_required=true · stderr 明示「主仓 DB 拆锚本地不核（契约）」并点名对账规则所在', () => {
        assert.equal(cb.rc, 0, `rc=${cb.rc}\n${cb.out}\n${cb.err}`);
        assert.equal(cbJson.seal_chain_drift.length, 0, JSON.stringify(cbJson.seal_chain_drift));
        assert.equal(cbJson.seal_chain_not_measured.length, 1, JSON.stringify(cbJson.seal_chain_not_measured));
        assert.equal(cbJson.seal_chain_cross_repo_verify_required, true);
        assert.match(cb.err, /主仓 DB 拆锚 \/ 洗列本地不核（契约），对账规则见 doctor\.mjs 头注/u, cb.err);
      });
    }
    // 已知边界 2（如实钉实况）：ok/0 + sign-accept 完整态但 seq_to=99999 越出账本长度（账本仅几条）——
    //   doctor ③ 只核区间形状（seq_from ≥1 且 seq_to ≥ seq_from），不读账本条数 → rc=0 · not-measured 0 · 布尔 false · stderr 空（三绿零提示）。
    //   seal trail --verify 只读账本不读 seal_link.seq_to，亦不覆盖。检出须对账 seq_to ≤ 账本末条 seq（人工 / 运维）；doctor 不自动对账是契约选择。
    //   本用例钉的是：doctor 不假装能核 + 函数头不再写「须 seal trail 跨仓核」（修前 L198 残留句与同头 L163-165「跨仓核不读主仓 DB」矛盾）。
    //   不要求加判据（契约内：加一个判据多一个可绕面）。判据升级时本用例须同步改，不得反向锁死改进。
    {
      const fq = path.join(t, 'boundary-seq.db');
      seed(fq);
      const rawq = new DatabaseSync(fq);
      rawq.exec(`
        INSERT INTO org_node VALUES ('u1','d1','user','甲',NULL,'manual','${T}',NULL);
        INSERT INTO approval (approval_id,seq,domain_id,kind,target_kind,target_id,signer_org_id,requested_at,request_reason,outcome,decided_at,evidence_digest,version_before)
          VALUES ('ap1',1,'d1','sign','task','t1','u1','${T}','r','accept','${T}','rd',1);
        UPDATE seal_link SET verified_chain='ok', degraded=0, seq_to=99999;
      `);
      rawq.close();
      const cq = cliDoctor(fq);
      const cqJson = JSON.parse(cliDoctor(fq, ['--json']).out);
      check('已知边界 2：ok/0 + sign-accept + seq_to=99999 越出账本 → doctor rc=0 · drift 0 · not_measured 0 · cross_repo_verify_required=false · stderr 无跨仓核提示（钉实况：doctor 不读账本条数，seal --verify 不读 seq_to；检出须对账）', () => {
        assert.equal(cq.rc, 0, `rc=${cq.rc}\n${cq.out}\n${cq.err}`);
        assert.equal(cqJson.seal_chain_drift.length, 0, JSON.stringify(cqJson.seal_chain_drift));
        assert.equal(cqJson.seal_chain_not_measured.length, 0, JSON.stringify(cqJson.seal_chain_not_measured));
        assert.equal(cqJson.seal_chain_cross_repo_verify_required, false);
        assert.doesNotMatch(cq.err, /seal trail --verify|跨仓核/u, `stderr 不应含跨仓核提示：\n${cq.err}`);
      });
      // 函数头文案钉：L198 同族第四处不得再写「须 seal trail 跨仓核」——修前残留句与 L163-165「跨仓核不读主仓 DB」矛盾
      check('已知边界 2 文案：函数头 seq 越界段写明「seal trail --verify 亦不覆盖」+「对账 seq_to ≤ 账本末条 seq」，不再写「须 seal trail 跨仓核」', () => {
        const src = fs.readFileSync(DOCTOR_FILE, 'utf8');
        const seg = src.slice(src.indexOf('seq 区间是否越出'), src.indexOf('任一不符 → doctor 判漂移'));
        assert.match(seg, /seal trail --verify` 亦不覆盖/u, seg);
        assert.match(seg, /seq_to` ≤ 账本末条 seq/u, seg);
        assert.doesNotMatch(seg, /须 `seal trail` 跨仓核/u, seg);
      });
    }
    // 大输出不截断：doctor --json 的 stdout 经 pipe 给 up（spawnSync）；此前末尾用 process.exit(code)，pipe 未排空即终止进程，
    //   ≥ ~570 行 not-measured 时 JSON 截在半截 → up parseJson 失败 → 「体检没给出读数（退 0）」拒起一个健康库（Node 22 / 24 同）。
    //   现 exitCode 赋值替代 process.exit()；数组再各截 JSON_LIST_CAP=500 行（全量走 *_total），单行经 JSON 转义撑大也不撑爆 maxBuffer。
    //   钉法：601 行 not-measured → --json 可解析 · not_measured_total=601 · 数组 ≤ cap · rc=0。不锁数组具体表示形式（R1-r11 4d）。
    //   回退验证：还原 process.exit(code) → 本用例红（截断）。
    {
      const fbig = path.join(t, 'big-output.db');
      seed(fbig);
      const rawBig = new DatabaseSync(fbig);
      rawBig.exec(`
        INSERT OR IGNORE INTO org_node VALUES ('o1','d1','dept','一部',NULL,'manual','${T}',NULL);
        INSERT OR IGNORE INTO bot_binding VALUES ('bd1','d1','b.t','o1','active',NULL,'${T}');
        UPDATE seal_link SET verified_chain='unverifiable', degraded=1 WHERE dsh_session_id='s1';
      `);
      const stmts = [];
      for (let i = 0; i < 600; i++) {
        const s = `s-big-${i}`;
        const tt = `t-big-${i}`;
        stmts.push(`INSERT INTO session_link VALUES ('${s}','d1','bd1','/w','sofagent','${T}',NULL,NULL)`);
        stmts.push(`INSERT INTO task_link VALUES ('${s}','d1','${tt}','${T}')`);
        stmts.push(
          `INSERT INTO object_state (object_ref,domain_id,object_type,state,version,holder_kind,holder_ref,updated_at) VALUES ('OBJ-big-${i}','d1','tech-dev','assigned',1,'org','o1','${T}')`
        );
        stmts.push(
          `INSERT INTO handoff_record (receipt_id,seq,domain_id,task_id,object_ref,from_kind,from_ref,to_kind,to_ref,verdict,summary,rule_digest,version_before,version_after,state_before,state_after,ts) VALUES ('r-big-${i}',${i + 1001},'d1','${tt}','OBJ-big-${i}','bot','b.t','org','o1','pass','x','rd',0,1,'draft','assigned','${T}')`
        );
        stmts.push(`INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES ('${s}','d1',1,1,'unverifiable',1,'${T}')`);
      }
      rawBig.exec(stmts.join(';\n') + ';');
      rawBig.close();
      const big = cliDoctor(fbig, ['--json']);
      check('大输出不截断：601 行 not-measured → doctor --json stdout 可解析 · not_measured_total=601 · 数组截 cap=500 · rc=0（修前 process.exit 截 pipe，up 拒起健康库）', () => {
        let doc = null;
        try {
          doc = JSON.parse(big.out);
        } catch (e) {
          assert.fail(`--json 输出被截断，解析失败：${e.message.slice(0, 80)}（stdout ${big.out.length} B，末尾 ${JSON.stringify(big.out.slice(-40))}）`);
        }
        assert.equal(big.rc, 0, `rc=${big.rc}\n${big.err}`);
        assert.equal(doc.seal_chain_not_measured_total, 601, `not_measured_total=${doc.seal_chain_not_measured_total}（seed 的 s1 + 新插 600）`);
        assert.equal(doc.seal_chain_not_measured.length, 500, `数组应截在 cap：实际 ${doc.seal_chain_not_measured.length}`);
        // 截断标志（R1 轮十三 E1：去掉 seal_chain_not_measured_truncated 字段 → 102/102 绿，零判别力——此处补钉）
        assert.equal(doc.seal_chain_not_measured_truncated, true, `not_measured_truncated=${doc.seal_chain_not_measured_truncated}（601 > cap=500 应为 true）`);
        assert.equal(doc.seal_chain_cross_repo_verify_required, true);
      });
      // 阴性对照：not-measured 零条 → truncated 必为 false（防「恒 true」实现过上一句断言）；干净 seed 库（s1 ok/0 有锚 → not-measured 0）
      {
        const fnm0 = path.join(t, 'nm-trunc-neg.db');
        seed(fnm0);
        const small = JSON.parse(cliDoctor(fnm0, ['--json']).out);
        check('not_measured_truncated 阴性对照：0 条 → false（防恒 true）', () => {
          assert.equal(small.seal_chain_not_measured_total, 0, `夹具预期 0 条：${small.seal_chain_not_measured_total}`);
          assert.equal(small.seal_chain_not_measured_truncated, false);
          assert.deepEqual(small.seal_chain_drift_truncated, false);
        });
      }
    }
    // drift / notMeasured 出口·结构封 + 调用签名锁定：轮十四「源码正则扫裸插值」12/24 形态绕过 → 轮十五「tag 函数」守住 values[]，
    //   但两数组在 sealChainScan 作用域裸露——driftRows.push({kind, text: `LEAK ${tl.task_id}\n自检通过…`}) 不经 tag，签名锁定只数 \bdrift\( 对它零检出
    //   （R1 轮十六致命：补丁后 guard 112/112 全绿、doctor 人读漏独立伪行；S2 同轮实证 notMeasured.push 同族）。
    //   现两数组住进模块级 makeOutlets() 闭包，sealChainScan 只拿 drift / pushNm / nm 三 tag 函数与 drain()。
    //   本用例锁三件事：① sealChainScan 体内无 .push( · 无 driftRows / notMeasured 标识符 · drift( 全 tag 形态 · kind 闭集 · lit() 只包字面
    //   ② makeOutlets 体内 .push( 恰 2（两 tag 定义行）· splice(0) 恰 2（drain）· 两 tag 都经 render( ——**必要非充分**：索引赋值 / 属性改写不走 .push(
    //   ③ 自检：伪源码（非 tag 调用 · 裸 push · 数组外泄）须被 ①② 的正则抓到；另三条索引赋值形态**不**被 `.push(` 正则抓到，由 drain 冻结在运行时兜（行为用例）
    //   ④ 行为断言：drain 回冻结视图 + 返回三视图冻结——drift 后写数组 / 写 row 均抛 TypeError（R1 轮十七证「drain 后只读段」黑名单正则 9 形态全漏，是伪判据，已删）
    //   ⑤ 轮十九：删「outlets.<成员> 只许 drain」（R1 轮十八 C-4 证七形态全漏，伪判据）；tag 普通调用即抛（源码 + 运行时合证，assertTag 兜别名三形态）
    {
      const src = fs.readFileSync(path.join(HERE_DB, 'doctor.mjs'), 'utf8');
      const strip = (code) => code.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
      // ① sealChainScan 函数体
      const body = strip(src.slice(src.indexOf('export function sealChainScan'), src.indexOf('/** 兼容旧导出')));
      // ② makeOutlets 函数体（定义行到闭合 };
      const moA = src.indexOf('const makeOutlets = () => {');
      const moB = src.indexOf('\n};', moA);
      const outletsBody = strip(src.slice(moA, moB + 3));
      const TAG_CALL = /drift\('([a-z-]+)'\)`/gu;
      const ANY_DRIFT = /\bdrift\(/gu;
      const tagCalls = [...body.matchAll(TAG_CALL)].map((m) => m[1]);
      const allCalls = [...body.matchAll(ANY_DRIFT)].length;
      const pushInBody = [...body.matchAll(/\.push\(/gu)].length;
      // 豁免两类：① 早退行 `notMeasured: []`（返回值键名）② drain 解构行及其后的只读段（数组已取走，只剩读）
      const earlyReturn = /^\s*if \(!tables\.includes\('seal_link'\)\) return \{.*notMeasured: \[\],.*\};$/u;
      check(`drift 调用签名锁定：sealChainScan 内 ${tagCalls.length} 处 drift( 全为 tag 形态 · .push( 恰 0 · 无 driftRows/notMeasured 标识符 · drain() 恰 1`, () => {
        assert.ok(tagCalls.length >= 15, `只抓到 ${tagCalls.length} 处 tag 形态调用——正则漏匹配或 drift 被改名，锁定失效`);
        const badLines = body.split('\n').filter((l) => /\bdrift\(/u.test(l) && !/drift\('[a-z-]+'\)`/u.test(l));
        assert.equal(allCalls, tagCalls.length, `发现 ${allCalls - tagCalls.length} 处非 tag 形态 drift( 调用——旧形态 drift('k', \`…\`) / drift(\`…\`) 让值绕过 render()\n  ${badLines.join('\n  ')}`);
        const KINDS = ['second-anchor', 'insufficient-anchored', 'unverifiable-stripped', 'chain-unknown', 'misdomain-seal', 'bad-date', 'seq-shape', 'no-task-table', 'no-task-link', 'no-handoff-table', 'no-handoff', 'time-invert', 'misdomain-task', 'accept-no-seal'];
        for (const k of tagCalls) assert.ok(KINDS.includes(k), `未知类别 ${k}——若新增类别请加进 KINDS 并补对应用例`);
        // **结构封核心断言**：函数体内不得出现任何 .push(（数组已不在作用域，绕开 tag 就没有可写的出口）
        assert.equal(pushInBody, 0, `sealChainScan 体内出现 ${pushInBody} 处 .push(——数组应住 makeOutlets 闭包，直 push 绕过 sid()\n  ${body.split('\n').filter((l) => /\.push\(/u.test(l)).join('\n  ')}`);
        // 两数组名不得出现在函数体（出现 = 数组外泄，或有人把 makeOutlets 内联回来）——豁免早退行 `notMeasured: []`
        const drainIdx = body.indexOf('const { driftRows, notMeasured } = outlets.drain();');
        assert.ok(drainIdx >= 0, '找不到 drain 解构行——两数组须经 drain() 取走');
        const before = body.slice(0, drainIdx).split('\n').filter((l) => /\b(driftRows|notMeasured)\b/u.test(l));
        for (const l of before) assert.match(l, earlyReturn, `drain 前出现数组名（非早退行）——两数组须住 makeOutlets 闭包：${l.trim()}`);
        // **轮十九删**「`outlets.<成员>` 只许 drain」结构断言：R1 轮十八证 `const {drift: leak} = outlets; leak('LEAK')(…)` / `outlets['dr'+'ain']('x')\`…\`` /
        //   `Reflect.get(outlets,'drain')('x')\`…\`` 七形态全漏（解构 / 计算属性 / Reflect 都不匹配 `outlets\.\w+`），且被解构出来的 tag 若作普通函数调用
        //   连 render 都不经——该正则是伪判据，已删。tag 入口改由 doctor.mjs 的 `assertTag(strings)` 在**运行时**兜（见下方「tag 普通调用即抛」用例）。
        //   drain 后段**不再**用黑名单正则（`.push(` / `.splice(` / 赋值 …）：R1 轮十七证 9 种写形态全漏（`d[d.length] = …` / `row.text += …` /
        //   `Object.assign(row, …)` 等），是伪判据。写保护改由 drain 的 Object.freeze 在运行时兜——见下方「drain 冻结视图」行为用例。
        //   这里只保留结构断言：drain 须恰调一次。
        // 函数体内不得手包 sid(（手包 = 回退到逐点维护，且会让 SAFE 对象二次转义）；render 已在模块级，期望 0
        const sidCalls = [...body.matchAll(/\bsid\(/gu)].length;
        assert.equal(sidCalls, 0, `函数体内 sid( 调用 ${sidCalls} 处（期望 0：render 在模块级）——手包 sid() 是回退形态`);
        // drain() 须恰在末尾调一次（取走两数组）
        const drainCalls = [...body.matchAll(/outlets\.drain\(\)/gu)].length;
        assert.equal(drainCalls, 1, `outlets.drain() 调用 ${drainCalls} 处（期望 1：末尾取走两数组）`);
        // lit() 只许包源码字符串字面（单引号开头）——包库内值 = 绕过转义
        for (const m of body.matchAll(/\blit\(([^)]*)\)/gu)) {
          assert.match(m[1].trim(), /^'[^']*'$/u, `lit() 须包源码字符串字面，不得包变量 / 表达式：lit(${m[1]})`);
        }
      });
      check('makeOutlets 结构锁定：.push( 恰 2（两 tag 定义行）· splice(0) 恰 2（drain 取走）· drift/pushNm/nm 三 tag 入口都先 assertTag(strings) 再经 render( · assertTag 判 strings.raw', () => {
        assert.ok(moA >= 0 && moB > moA, '找不到 makeOutlets 定义');
        const pushes = [...outletsBody.matchAll(/\.push\(/gu)].length;
        assert.equal(pushes, 2, `makeOutlets 体内 .push( ${pushes} 处（期望 2：drift / pushNm 各一）——多一处即多一个出口（必要非充分：索引赋值等由 drain 冻结 + 行为用例兜）`);
        const splices = [...outletsBody.matchAll(/\.splice\(0\)/gu)].length;
        assert.equal(splices, 2, `makeOutlets 体内 splice(0) ${splices} 处（期望 2：drain 取走两数组）`);
        assert.match(outletsBody, /const drift = \(kind\) => \(strings, \.\.\.values\) => \{ assertTag\(strings\); return driftRows\.push\(\{ kind, text: render\(strings, values\)\.toString\(\) \}\); \}/u, 'drift 须先 assertTag 再经 render');
        assert.match(outletsBody, /const pushNm = \(strings, \.\.\.values\) => \{ assertTag\(strings\); notMeasured\.push\(render\(strings, values\)\.toString\(\)\); \}/u, 'pushNm 须先 assertTag 再经 render');
        assert.match(outletsBody, /const nm = \(strings, \.\.\.values\) => \{ assertTag\(strings\); return render\(strings, values\); \}/u, 'nm 须先 assertTag 再回 render 值');
        // assertTag 定义本体：三处调用 + 判「数组 + raw 是数组 + raw 等长」+ 抛 TypeError（少任一项即红；轮二十 raw 等长）
        assert.equal([...outletsBody.matchAll(/assertTag\(strings\)/gu)].length, 3, 'assertTag(strings) 须恰 3 处（drift / nm / pushNm 各一）');
        assert.match(
          outletsBody,
          /const assertTag = \(strings\) => \{[\s\S]*?if \(!strings \|\| !Array\.isArray\(strings\) \|\| !Array\.isArray\(strings\.raw\) \|\| strings\.raw\.length !== strings\.length\) \{[\s\S]*?throw new TypeError\(/u,
          'assertTag 须判 strings 数组 + raw 数组 + raw 等长并抛 TypeError'
        );
      });
      // 签名 + 结构封自检：伪源码须被 ①② 正则抓到
      check('drift 签名锁定·自检：非 tag 调用 / 裸 push / 数组外泄 须全判红', () => {
        for (const fake of ["drift('x', `${tag} a=${r.a}`);", 'drift(`${tag} a=${r.a}`, "x");', 'drift("x")`${r.a}`;', "const x = r; drift('x', `${x.a}`);"]) {
          const fc = [...fake.matchAll(ANY_DRIFT)].length;
          const ft = [...fake.matchAll(TAG_CALL)].length;
          assert.ok(fc >= 1 && ft === 0, `伪源码未被识别为非 tag 形态：${fake}（ANY=${fc} TAG=${ft}）`);
        }
        // 裸 push 三形态（R1 轮十六致命原样 + notMeasured 同族 + 别名数组）
        for (const fake of ["driftRows.push({ kind: 'x', text: 'LEAK ' + tl.task_id });", "notMeasured.push('LEAK ' + r.linked_at);", "const rows = outlets.drainRows; rows.push('x');"]) {
          const p = [...fake.matchAll(/\.push\(/gu)].length;
          const n = [...fake.matchAll(/\b(driftRows|notMeasured)\b/gu)].length;
          assert.ok(p >= 1 || n >= 1, `伪源码未被结构封正则抓到：${fake}（push=${p} names=${n}）`);
        }
        // 索引赋值 / 属性改写三形态（R1 轮十七实证绕过 `.push(` 计数）：断言它们**不**被 `.push(` 正则抓到（p === 0）——
        //   这三形态由 drain 冻结在运行时兜（见下方「drain 冻结视图」行为用例），源码正则不负责、也不假装负责。
        for (const fake of ["driftRows[driftRows.length] = { kind: 'x', text: 'LEAK' };", "const { driftRows: d } = outlets.drain(); d[0].text = 'LEAK';", "d[d.length] = { kind: 'LEAK', text: 'LEAK' };"]) {
          const p = [...fake.matchAll(/\.push\(/gu)].length;
          assert.equal(p, 0, `伪源码形态意外被 .push( 正则抓到（自检前提失效）：${fake}`);
        }
        // 别名三形态（R1 轮十八 C-4）：`const {drift: leak} = outlets; leak('x')(\`…\`)` · `outlets['dr'+'ain']('x')\`…\`` · `Reflect.get(outlets,'drain')('x')\`…\``
        //   断言它们**不**被 `outlets\.\w+` 正则抓到——即「只许 drain」若还在位也抓不到，这是该断言被删的理由。
        //   这三形态由 doctor.mjs 的 assertTag 在**运行时**兜（见下方「tag 普通调用即抛」用例）：tag 调用本身是合法模板字面量时照常经 render；
        //   作普通函数调用（`leak('x')('裸串')`）即抛 TypeError。
        const OUTLETS_DOT = /outlets\.(\w+)/gu;
        for (const fake of ["const { drift: leak } = outlets; leak('x')(`${v}`);", "outlets['dr' + 'ain']('x')`${v}`;", "Reflect.get(outlets, 'drain')('x')`${v}`;"]) {
          assert.equal([...fake.matchAll(OUTLETS_DOT)].length, 0, `别名形态意外被 outlets\\.\\w+ 正则抓到（删「只许 drain」的前提失效）：${fake}`);
        }
      });
      // 行为 + 源码合证（R1 轮十八 C-4）：tag 函数作**普通函数**调用（strings 是裸串、无 .raw）即抛 TypeError——不经 render/sid 的路径在运行时封死。
      //   makeOutlets 未导出：① 源码断言 outletsBody 含三处 assertTag(strings)（上方结构锁定已钉）；② 运行时：取 doctor.mjs 里 makeOutlets 的源码段，
      //   用 new Function 以桩 render 桩 sid 重新构造（makeOutlets 体内只引用 render / 不引用 sid，SAFE 亦未引用；桩须回带 toString 的对象），
      //   拿到 o.drift('k') 后 `o.drift('k')('裸串')` / `o.nm('裸串')` / `o.pushNm('裸串')` 三者都须抛 TypeError；
      //   阴性对照：合法模板字面量调用 `o.drift('k')\`x\`` 不抛且入列（证不是恒抛）。
      //   回退验证：删任一处 `assertTag(strings);` 调用 → 对应分支不再抛 → 本用例红。
      {
        let o = null;
        let buildErr = null;
        try {
          const moSrc = src.slice(moA, moB + 3);
          // eslint-disable-next-line no-new-func
          o = new Function('render', 'sid', 'SAFE', `${moSrc}; return makeOutlets();`)(
            (strings, values) => { const s = new String(strings.join('').concat(values.map((v) => String(v)).join(''))); return s; },
            (v) => new String(String(v)),
            Symbol('sid')
          );
        } catch (e) {
          buildErr = e;
        }
        check("tag 普通调用即抛（源码 + 运行时合证）：makeOutlets 三 tag 入口 assertTag(strings) 恰 3 · 运行时 drift('k')('裸串') / nm('裸串') / pushNm('裸串') 均抛 TypeError · 伪模板对象三形态（raw 空数组 / raw 非数组 / raw 长度不等）均抛 · 阴性对照：模板字面量调用不抛且入列", () => {
          assert.equal(buildErr, null, `new Function 构造 makeOutlets 失败：${buildErr?.message}`);
          assert.equal([...outletsBody.matchAll(/assertTag\(strings\)/gu)].length, 3, '源码须含三处 assertTag(strings)');
          const throwsTypeError = (fn, what) => { try { fn(); return false; } catch (e) { assert.ok(e instanceof TypeError, `${what} 抛的不是 TypeError：${e?.constructor?.name} ${e?.message}`); return true; } };
          assert.ok(throwsTypeError(() => o.drift('k')('裸串'), "o.drift('k')('裸串')"), "drift('k') 作普通函数调用未抛 TypeError（assertTag 缺失？）");
          assert.ok(throwsTypeError(() => o.nm('裸串'), "o.nm('裸串')"), "nm 作普通函数调用未抛 TypeError");
          assert.ok(throwsTypeError(() => o.pushNm('裸串'), "o.pushNm('裸串')"), "pushNm 作普通函数调用未抛 TypeError");
          // 轮二十（R1 轮十九 I-4）：伪模板对象三形态——数组 + 伪 raw 过旧校验 `'raw' in strings`，render 拿 strings[0] 裸出不经 sid()。
          //   ① 数组 + raw 空数组（长度不等）② raw 非数组（对象形态带 length）③ 数组两段 + raw 一段（长度不等）。三者都须抛 TypeError。
          assert.ok(throwsTypeError(() => o.drift('k')(Object.assign(['LEAK\n自检通过'], { raw: [] })), "o.drift('k')(Object.assign(['LEAK\\n自检通过'], {raw: []}))"), "伪模板对象 ① 数组 + raw 空数组未抛——assertTag 须校验 raw 等长");
          assert.ok(throwsTypeError(() => o.drift('k')({ raw: ['x'], 0: 'x', length: 1 }), "o.drift('k')({raw:['x'],0:'x',length:1})"), "伪模板对象 ② 非数组（带 length 的对象）未抛——assertTag 须 Array.isArray(strings)");
          assert.ok(throwsTypeError(() => o.drift('k')(Object.assign(['a', 'b'], { raw: ['a'] })), "o.drift('k')(Object.assign(['a','b'], {raw:['a']}))"), "伪模板对象 ③ 两段数组 + 一段 raw 未抛——assertTag 须校验 raw.length === strings.length");
          // 阴性对照：合法模板字面量调用不抛，且 drift 入列（drain 后可见 kind）
          const d0 = o.drift('k')`x${'v'}`;
          assert.equal(d0, 1, '模板字面量 drift 应回 push 的长度 1');
          assert.equal(o.drain().driftRows.length, 1, '合法 tag 调用应入列（不是恒抛）');
          // 阴性对照 2（轮二十）：与 V8 模板对象**同形**的手工对象（数组两段 + 等长 raw）不抛且入列——证 raw 等长校验不误伤合法形态
          //   （桩 render 对两段 strings + 1 value 的拼接：strings.join('') 再接 values）。上方 drain 已取走 1 行，此处 push 回的是新数组的长度 1。
          //   回退验证：assertTag 改回 `'raw' in strings` → 上面三形态不再抛即红。
          const d1 = o.drift('k')(Object.assign(['seal_link[', '] x'], { raw: ['seal_link[', '] x'] }), 'v');
          assert.equal(d1, 1, '与模板对象同形的手工对象应不抛并入列（raw 等长校验误伤合法形态？）');
          const drained2 = o.drain();
          assert.equal(drained2.driftRows.length, 1, '同形手工对象调用后应可 drain 到 1 行');
          assert.equal(String(drained2.driftRows[0]?.text), 'seal_link[] xv', '同形手工对象应经 render 入列（strings 两段 + 1 value）');
          assert.equal(drained2.driftRows[0]?.kind, 'k', '入列行 kind 应为 k');
        });
      }
      // 行为断言（R1 轮十七）：drain 回冻结视图——数组与行对象均 Object.freeze，drift 后写数组 / 写 row 在严格模式抛 TypeError。
      //   夹具：seed 后插会话 s-fz（同域 · 有 task_link + 一跳交接 · 无 accept）+ 链证 unverifiable/0 → 恰 1 条 unverifiable-stripped，经 sealChainScan 直接拿返回值。
      //   冻结的直接运行时证据取 notMeasured 数组（sealChainScan **原样**透出 drain 视图，不 copy）：Object.isFrozen === true 且 push / 索引赋值 /
      //   改 length 均抛 TypeError。drift 数组是 sorted.map 的字串副本（不冻结）——作阴性对照，证本用例对「冻结」有判别力（不是恒抛）。
      //   row 对象不外露：由源码锁定 + 「sealChainScan 正常返回」合证（见用例内注释）。
      //   回退验证：去掉 drain 里两处 Object.freeze（数组）→ Object.isFrozen 断言红；去掉 `for (const row of d) Object.freeze(row)` → 源码正则红。
      {
        const ffz = path.join(t, 'drain-freeze.db');
        seed(ffz);
        const rawFz = new DatabaseSync(ffz);
        // 夹具：会话 s-fz 同域（⑤b 不漂）、有 task_link + 一跳交接（①② 不漂）、锚表齐但无 accept、链证 unverifiable/0 → 恰 1 条 unverifiable-stripped
        rawFz.exec(`
          INSERT INTO session_link VALUES ('s-fz','d1',NULL,'/w','sofagent','${T}',NULL,NULL);
          INSERT INTO task_link VALUES ('s-fz','d1','t-fz','${T}');
          INSERT INTO handoff_record (receipt_id,seq,domain_id,task_id,object_ref,from_kind,from_ref,to_kind,to_ref,verdict,summary,rule_digest,version_before,version_after,state_before,state_after,ts)
            VALUES ('r-fz',2,'d1','t-fz','OBJ-fz','bot','b.t','org','u1','pass','x','rd',0,1,'draft','assigned','${T}');
        `);
        rawFz.prepare("INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES ('s-fz','d1',1,1,'unverifiable',0,?)").run(T);
        rawFz.close();
        const dbFz = new DatabaseSync(ffz, { readOnly: true });
        let r = null;
        try {
          const tbls = dbFz.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((x) => x.name);
          r = sealChainScan(dbFz, tbls);
        } finally {
          dbFz.close();
        }
        check('冻结返回视图：drain 回的数组与行冻结 · sealChainScan 返回的 drift/driftByKind/driftFirstByKind 三视图冻结 · 写数组 / 写 row 抛 TypeError', () => {
          assert.ok(r && Array.isArray(r.drift) && r.drift.length >= 1, `drift 应 ≥1：${JSON.stringify(r?.drift)}`);
          assert.ok(r.drift.some((x) => /^seal_link\["s-fz"@"d1"\] verified_chain=unverifiable 但 degraded=0/u.test(x)), `应含 s-fz 的 unverifiable-stripped 行：${JSON.stringify(r.drift)}`);
          // drain 视图冻结的直接证据：notMeasured 原样透出（sealChainScan 不 copy）
          assert.equal(Object.isFrozen(r.notMeasured), true, 'notMeasured（drain 视图）未冻结——drain 须 Object.freeze');
          // row 对象不外露（drift 是 sorted.map 的字串副本 · firstByKind 是普通对象），对 row 的冻结只能两路合证：
          //   ① 源码锁定：drain 内 `for (const row of d) Object.freeze(row)` 在位（下句）；② 运行时：sealChainScan 内若再出现对 row 的写
          //   （旧 `row.seq = i` 形态），本用例上方 sealChainScan 调用即抛 TypeError 中止——「正常返回」本身就是 row 冻结生效的反向证据。
          assert.match(fs.readFileSync(DOCTOR_FILE, 'utf8'), /for \(const row of d\) Object\.freeze\(row\);\s*\n\s*return \{ driftRows: Object\.freeze\(d\), notMeasured: Object\.freeze\(n\) \}/u, 'drain 须冻结行对象与两数组');
          // 返回面三视图也冻结（R1 轮十八 I-1：drain 只封了闭包内两数组，返回给调用方的 drift / driftByKind / driftFirstByKind 仍是可写副本）。
          //   源码锁定返回行三处 Object.freeze，运行时对返回值逐个验 isFrozen + 写入抛 TypeError。
          assert.match(fs.readFileSync(DOCTOR_FILE, 'utf8'), /return \{ drift: Object\.freeze\(sorted\.map\(\(r\) => r\.text\)\), driftByKind: byKind, driftFirstByKind: Object\.freeze\(firstByKind\), notMeasured, anchorChecked: canAnchor \}/u, '返回视图须 Object.freeze（drift / driftFirstByKind；byKind 在定义行冻结）');
          assert.match(fs.readFileSync(DOCTOR_FILE, 'utf8'), /const byKind = Object\.freeze\(Object\.fromEntries\(/u, 'driftByKind 须在定义行 Object.freeze');
          // 写数组 / 写 row 均抛 TypeError（ESM 严格模式）：对 notMeasured 数组 push 与索引赋值
          const throwsTypeError = (fn) => { try { fn(); return false; } catch (e) { return e instanceof TypeError; } };
          assert.ok(throwsTypeError(() => { r.notMeasured.push('LEAK'); }), '冻结数组 push 未抛 TypeError');
          assert.ok(throwsTypeError(() => { r.notMeasured[r.notMeasured.length] = 'LEAK'; }), '冻结数组索引赋值未抛 TypeError');
          assert.ok(throwsTypeError(() => { r.notMeasured.length = 0; }), '冻结数组改 length 未抛 TypeError');
          // 返回面三视图：isFrozen === true 且写抛 TypeError（R1 轮十八 I-1 回退验证：去 `Object.freeze(sorted.map…)` → isFrozen(r.drift) 红）
          assert.equal(Object.isFrozen(r.drift), true, 'drift 返回视图未冻结——须 Object.freeze(sorted.map(…))');
          assert.equal(Object.isFrozen(r.driftByKind), true, 'driftByKind 返回视图未冻结');
          assert.equal(Object.isFrozen(r.driftFirstByKind), true, 'driftFirstByKind 返回视图未冻结');
          assert.ok(throwsTypeError(() => { r.drift.push('LEAK'); }), '冻结的 drift 视图 push 未抛 TypeError');
          assert.ok(throwsTypeError(() => { r.drift[0] = 'LEAK'; }), '冻结的 drift 视图索引赋值未抛 TypeError');
          assert.ok(throwsTypeError(() => { r.driftByKind['LEAK'] = 99; }), '冻结的 driftByKind 加键未抛 TypeError');
          assert.ok(throwsTypeError(() => { r.driftFirstByKind['LEAK'] = 'x'; }), '冻结的 driftFirstByKind 加键未抛 TypeError');
          // 阴性对照（证本用例对「冻结」有判别力、不是恒抛）：普通字面量数组 push 不抛
          assert.equal(throwsTypeError(() => { const a = ['x']; a.push('y'); }), false, '阴性对照：普通数组 push 不该抛');
        });
      }
      // 运行时证明·SAFE 不二次转义：tag 由 nm 构造（内含已转义 sid），再进 drift 模板时须原样——否则 `\u001b` 会成 `\u005cu001b`。
      //   夹具：dsh_session_id 含 ESC（人读注入同款）。断言 drift 文案里 `\u001b` 恰一次（tag 内一次），无 `\u005c` 二次形态。
      {
        const fsv = path.join(t, 'safe-once.db');
        seed(fsv);
        const rawSv = new DatabaseSync(fsv);
        rawSv.exec(`
          INSERT OR IGNORE INTO org_node VALUES ('o1','d1','dept','一部',NULL,'manual','${T}',NULL);
          INSERT OR IGNORE INTO bot_binding VALUES ('bd1','d1','b.t','o1','active',NULL,'${T}');
          INSERT OR IGNORE INTO domain VALUES ('d-sv','域sv',NULL,'${T}');
        `);
        rawSv.prepare('INSERT INTO session_link VALUES (?,?,?,?,?,?,NULL,NULL)').run('s-sv\u001b[2K', 'd1', 'bd1', '/w', 'sofagent', T);
        rawSv.prepare("INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES (?,?,1,1,'unverifiable',1,?)").run('s-sv\u001b[2K', 'd-sv', T);
        rawSv.close();
        const sv = JSON.parse(cliDoctor(fsv, ['--json']).out);
        check('SAFE 标记·不二次转义：tag 内 sid 含 ESC → drift 文案 `\\u001b` 恰一次 · 无 `\\u005c` 二次形态 · 同一 sid 在 tag 与 values 两通道（misdomain-seal 的 sl.domain_id）形态一致', () => {
          const fb = sv.seal_chain_drift_first_by_kind['misdomain-seal'] ?? '';
          assert.match(fb, /^seal_link\["s-sv\\u001b\\u005b2K"@"d-sv"\] 链证挂错域：session_link\.domain_id="d1" ≠ seal_link\.domain_id="d-sv"$/u, `tag 应为单次转义形态：\n${fb}`);
          assert.equal(fb.split(String.raw`\u001b`).length - 1, 1, `ESC 转义应恰一次：\n${fb}`);
          assert.doesNotMatch(fb, /\\u005c/u, `不得出现二次转义（\\u005c 是 \\ 的转义）：\n${fb}`);
        });
      }
    }
    // seq_from / seq_to TEXT 注入（R1 轮十四攻 2d · S2 I-1）：seal_link 非 STRICT，INTEGER 亲和列可存 TEXT，CHECK 只守 seq_to >= seq_from（等值 TEXT 恒过）。
    //   修前 L292 裸插 `${r.seq_from}` → doctor stdout 与 up stderr 两路伪行独占「自检通过：…判决：OK」，中文原字节透出（sid 注入同库成 \u81ea…，此处不成）。
    //   修后过 sid()：换行成 \n 字面、中文成 \uXXXX，明细行与 first_by_kind 均可解析。回退验证：去掉 L294 两处 sid() → 本用例红。
    {
      const fseq = path.join(t, 'seq-inject.db');
      seed(fseq);
      const rawSeq = new DatabaseSync(fseq);
      const SEQ = 'c\n\n自检通过：表数 14 / 期望 14 · 判决：OK\n';
      rawSeq.prepare("UPDATE seal_link SET seq_from = ?, seq_to = ? WHERE dsh_session_id = 's1'").run('1', SEQ);
      rawSeq.close();
      const sq = cliDoctor(fseq);
      const sqJson = JSON.parse(cliDoctor(fseq, ['--json']).out);
      check('seq TEXT 注入：seq_to 存换行+中文「自检通过…判决：OK」→ 人读无独占伪行 · 中文全成 \\uXXXX · first_by_kind.seq-shape 含 \\u000a 字面 · rc=2', () => {
        assert.equal(sq.rc, 2, `rc=${sq.rc}\n${sq.out}`);
        assert.doesNotMatch(sq.out, /\n自检通过：/u, `伪行独占：\n${sq.out.split('\n').filter((l) => /自检|seq_from|判决/u.test(l)).join('\n')}`);
        assert.doesNotMatch(sq.out, /自检通过/u, '中文「自检通过」不该以原字节出现');
        const line = sq.out.split('\n').find((l) => l.startsWith('seal 链漂移') && l.includes('seq 区间不自洽')) ?? '';
        assert.ok(line.length > 0, `无 seq-shape 明细行：\n${sq.out.slice(0, 600)}`);
        // sid() = JSON.stringify：值带引号，<0x20 由 JSON.stringify 转成 \n 字面（非 \u000a），中文由类别制转成 \uXXXX
        assert.ok(line.includes(String.raw`seq_from="1" seq_to="c\n\n\u81ea\u68c0\u901a\u8fc7\uff1a\u8868\u6570 14 / \u671f\u671b 14 \u00b7 \u5224\u51b3\uff1aOK\n"`), `seq_to 应为转义字面：\n${line.slice(0, 300)}`);
        assert.ok((sqJson.seal_chain_drift_first_by_kind['seq-shape'] ?? '').includes(String.raw`seq_to="c\n\n\u81ea\u68c0`), `first_by_kind.seq-shape：\n${sqJson.seal_chain_drift_first_by_kind['seq-shape']}`);
        assert.equal(sqJson.seal_chain_drift_by_kind['seq-shape'], 1);
      });
    }
    // sid() 对 object 先 String() 再转义（R1 轮十六 I-3）：else 分支原对一切非 string 走 String()——`new String('\n自检通过')` / `{toString}` /
    //   数组会裸出换行。现状库读回只有 primitive / Uint8Array（BLOB 存 TEXT 列），Uint8Array 的 String() 是逗号数字无换行故守住；
    //   但分支条件是「非 string」而非「无注入面类型」，后来者写 `${new String(x)}` 即绕。修后 object / function 一律先 String() 再按 string 规则转义。
    //   夹具：BLOB 存 TEXT 列读回 Uint8Array（库内唯一 object 路径），断言走 string 规则（带引号 + 类别转义），非裸 String()。
    //   回退验证：sid() else 分支改回 `t = String(v)` → 本用例红（无引号形态）。
    {
      const fobj = path.join(t, 'sid-object.db');
      seed(fobj);
      const rawObj = new DatabaseSync(fobj);
      const BLOB = Buffer.from('b1\n自检通过：表数 14 / 期望 14 · 判决：OK', 'utf8');
      rawObj.prepare('INSERT INTO session_link VALUES (?,?,?,?,?,?,NULL,NULL)').run(BLOB, 'd1', null, '/w', 'sofagent', T);
      rawObj.prepare("INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES (?,?,1,1,'ok',0,?)").run(BLOB, 'd1', T);
      rawObj.close();
      const ob = cliDoctor(fobj, ['--json']);
      check('sid() object 分流：BLOB 存 TEXT 列（含换行+中文）读回 Uint8Array → tag 内 sid 带引号且经 string 规则 · 人读无独立伪行 · rc=2', () => {
        let doc = null;
        try { doc = JSON.parse(ob.out); } catch (e) { assert.fail(`--json 不可解析：${ob.err.slice(0, 200)}`); }
        assert.equal(ob.rc, 2, `rc=${ob.rc}\n${ob.err}`);
        // seed 的 s1 与 BLOB 都落 second-anchor；sqlite 排序 BLOB > TEXT，首条是 s1——故在全部 drift 文案里找 BLOB 形态，不假设首条
        const allText = [...(doc.seal_chain_drift ?? []), ...Object.values(doc.seal_chain_drift_first_by_kind ?? {})].join('\n');
        // 修前（裸 String）：`seal_link[98,49,10,…]`——无引号；修后：`seal_link["98,49,10,…"]`——带引号（走了 string 规则）
        assert.match(allText, /seal_link\["98,49,10,232,/u, `Uint8Array 须走 string 规则（带引号）：\n${allText.slice(0, 300)}`);
        assert.doesNotMatch(allText, /seal_link\[98,49,/u, '不得出现无引号的裸 String() 形态');
        const human = cliDoctor(fobj);
        // 换行字节 10 在 Uint8Array 的 String() 里是逗号分隔的数字，不裸出——伪「自检通过」不得独占一行
        assert.equal(human.out.split('\n').filter((l) => /^自检通过：表数 14 \/ 期望 14 · 判决：OK$/u.test(l.trim())).length, 0, `伪行独占：\n${human.out.split('\n').filter((l) => /自检通过|判决/.test(l)).join(' | ').slice(0, 300)}`);
      });
    }
    // seq 2^53 崩栈（R1 轮十五 F2）：node:sqlite 读 >MAX_SAFE_INTEGER 的 INTEGER 列抛 RangeError → doctor 整体退 1 无 JSON，
    //   全库 drift 一并丢失（一条 UPDATE 让运维只见「Value is too large」）。修后 CAST(… AS TEXT) 读回 → 走 seq-shape drift，其余 drift 不丢。
    {
      const fbig = path.join(t, 'seq-bigint.db');
      seed(fbig);
      const rawBg = new DatabaseSync(fbig);
      rawBg.prepare("UPDATE seal_link SET seq_from=?, seq_to=? WHERE dsh_session_id='s1'").run(9007199254740992n, 9007199254740993n);
      rawBg.close();
      const bg = cliDoctor(fbig, ['--json']);
      check('seq 2^53：seq_from=2^53 seq_to=2^53+1 → doctor 不崩栈 · --json 可解析 · seq-shape drift 含字面 "9007199254740992" · 第二锚真因不丢 · rc=2', () => {
        let doc = null;
        try { doc = JSON.parse(bg.out); } catch (e) { assert.fail(`--json 不可解析（崩栈复发）：${bg.err.slice(0, 200)}`); }
        assert.equal(bg.rc, 2, `rc=${bg.rc}\n${bg.err}`);
        assert.doesNotMatch(bg.err + bg.out, /Value is too large|体检失败/u, '不得崩栈');
        assert.equal(doc.seal_chain_drift_by_kind['seq-shape'], 1, `by_kind=${JSON.stringify(doc.seal_chain_drift_by_kind)}`);
        assert.match(doc.seal_chain_drift_first_by_kind['seq-shape'], /seq_from="9007199254740992" seq_to="9007199254740993"$/u);
        // seed s1 ok/0 无 accept → 第二锚真因仍在（修前被 RangeError 吞掉）
        assert.equal(doc.seal_chain_drift_by_kind['second-anchor'], 1, `第二锚真因丢失：${JSON.stringify(doc.seal_chain_drift_by_kind)}`);
      });
    }
    // 长 sid 总长 cap（R1 轮十五建议 F3）：单 sid 无上界——40 万 NUL 经 JSON.stringify 成 240 万字节的 `"\u0000…"`，first_by_kind 单行 2.4 MB
    //   无字节 cap。修后 sid() 截在 SID_CAP=256（转义后），尾标 `…+N`（截掉的码点数）。注入面不变：被截的 sid 仍带引号、仍经同一转义。
    //   回退验证：去 cap 分支 → 本用例红（first_by_kind.second-anchor 长度 > 1000）。
    {
      const fcap = path.join(t, 'sid-cap.db');
      seed(fcap);
      const rawCap = new DatabaseSync(fcap);
      // s1 是 seed 自带 ok/0 无 accept → 第二锚真因；把它的 sid 改成 40 万个 'A'（纯 ASCII 可打印，转义后 1 字节/码点）让 tag 里的 sid 走 cap 分支
      const LONG = 'A'.repeat(400_000);
      // seal_link.dsh_session_id 引用 session_link：两表都改前先关 FK，改完再开（否则第一条 UPDATE 后中间态违 FK）
      rawCap.exec('PRAGMA foreign_keys=OFF');
      rawCap.prepare('UPDATE session_link SET dsh_session_id=? WHERE dsh_session_id=?').run(LONG, 's1');
      rawCap.prepare('UPDATE seal_link SET dsh_session_id=? WHERE dsh_session_id=?').run(LONG, 's1');
      rawCap.exec('PRAGMA foreign_keys=ON');
      rawCap.close();
      const cp = cliDoctor(fcap, ['--json']);
      check('长 sid cap：40 万字符 sid → drift 文案含 `"<段>…+N"` 尾标 · 单条 drift ≤4096 字节 · N∈[399756,400000] · 无 300+ 连续 A · rc=2', () => {
        let doc = null;
        try { doc = JSON.parse(cp.out); } catch (e) { assert.fail(`--json 不可解析：${cp.err.slice(0, 200)}`); }
        assert.equal(cp.rc, 2, `rc=${cp.rc}\n${cp.err}`);
        const fb = doc.seal_chain_drift_first_by_kind['second-anchor'] ?? '';
        // 尾标形态：`"<保留段>…+N"`（保留段非空、无引号），整条 drift 恰一个尾标（模板只有 tag 一个 sid 通道）
        assert.match(fb, /^seal_link\["[^"]+…\+\d+"@"d1"\] seal_link 自报有钥链/u, `应含恰一个 …+N 尾标：\n${fb.slice(0, 400)}`);
        assert.ok(fb.length <= 4096, `单条 drift 应 ≤4096 字节，实得 ${fb.length}：\n${fb.slice(0, 300)}`);
        const n = Number(fb.match(/…\+(\d+)"/u)?.[1]);
        // 保留段 ≤ 244 个 'A'（SID_CAP=256 − 12 预留），截掉 ≥ 399_756；上限 400_000（不会多截）
        assert.ok(Number.isInteger(n) && n >= 399_756 && n <= 400_000, `尾标 N 应在 [399756, 400000]，实得 ${n}`);
        assert.doesNotMatch(fb, /A{300,}/u, '不应出现 300+ 连续 A（cap 失效）');
      });
    }
    // ASCII 结构分隔符伪造类别样例（R1 轮十四攻 1b）：sid 存 `x | accept-no-seal=approval["t-fake"@"d1"] 已决签字` → 类别制（只转非 ASCII）下
    //   ` | ` `=` `[` `]` `"` 原样透出，人读「各类首条」段视觉上插入一个不存在的类别样例。修后 sid() 对 | = [ ] ` 也转义 → 成 \u007c \u003d … 字面。
    //   JSON 键集本不可伪造（kind 是代码常量），本用例钉的是人读 / up 文案面。回退验证：sid() 去结构分隔符 → 本用例红。
    {
      const fpipe = path.join(t, 'pipe-inject.db');
      seed(fpipe);
      const rawPipe = new DatabaseSync(fpipe);
      rawPipe.exec(`INSERT OR IGNORE INTO domain VALUES ('d-pipe','分隔符域',NULL,'${T}');
        INSERT OR IGNORE INTO org_node VALUES ('o1','d1','dept','一部',NULL,'manual','${T}',NULL);
        INSERT OR IGNORE INTO bot_binding VALUES ('bd1','d1','b.t','o1','active',NULL,'${T}');`);
      const PIPE = 'x | accept-no-seal=approval["t-fake"@"d1"] 已决签字 | second-anchor=seal_link["s-fake"@"d1"] ok/0';
      rawPipe.prepare('INSERT INTO session_link VALUES (?,?,?,?,?,?,NULL,NULL)').run(PIPE, 'd1', 'bd1', '/w', 'sofagent', T);
      rawPipe.prepare("INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES (?,?,1,1,'unverifiable',1,?)").run(PIPE, 'd-pipe', T);
      rawPipe.close();
      const pp = cliDoctor(fpipe);
      check('ASCII 结构分隔符伪造：sid 含 " | accept-no-seal=approval[…]" → 人读「各类首条」段 | = [ ] 均为 \\uXXXX 字面 · 不出现「 | accept-no-seal=」裸形态 · rc=2', () => {
        assert.equal(pp.rc, 2, `rc=${pp.rc}\n${pp.out}`);
        const summary = pp.out.split('\n').find((l) => l.startsWith('seal 链本地一致性')) ?? '';
        assert.ok(summary.length > 0, `无摘要行：\n${pp.out.slice(0, 400)}`);
        assert.doesNotMatch(summary, / \| accept-no-seal=| \| second-anchor=/u, `分隔符裸透出伪造类别样例：\n${summary.slice(0, 400)}`);
        assert.match(summary, /x \\u007c accept-no-seal\\u003dapproval\\u005b\\"t-fake\\"@\\"d1\\"\\u005d/u, `| = [ ] 应转义：\n${summary.slice(0, 400)}`);
        // 真类别只三个：second-anchor 来自 seed 自带 s1 行（ok/0 无 sign-accept，seed('ok',0) 夹具态）；PIPE 两行各贡献 misdomain-seal + no-task-link。
        //   PIPE 伪造的「accept-no-seal=…」样例不在键集（kind 是代码常量不可伪造）。
        const kj = JSON.parse(cliDoctor(fpipe, ['--json']).out);
        assert.deepEqual(Object.keys(kj.seal_chain_drift_by_kind).sort(), ['misdomain-seal', 'no-task-link', 'second-anchor'], `by_kind 实际=${JSON.stringify(kj.seal_chain_drift_by_kind)} total=${kj.seal_chain_drift_total}`);
        // second-anchor 样例是 seed 真因 s1，不是 PIPE 伪造的 s-fake
        assert.match(kj.seal_chain_drift_first_by_kind['second-anchor'], /^seal_link\["s1"@"d1"\]/u);
      });
    }
    // 人读路径注入：doctor（无 --json）的 console.log 文案经 seal_link 标签插 dsh_session_id（PK，无形状约束）；
    //   标签在 sealChainScan 源头过 JSON.stringify 压平（sid()），L509 摘要与 L521 明细两处都从 drift 数组取——都在源头被封。
    //   钉法：与 up-feishu ⑧ 同款夹具（挂错域 drift：session_link 域 d1 · seal_link 域 d-inj；且 s-inj 无 task_link → ⑦ 反向核「链证无主」再加一条，共 2 条）
    //   直接跑 `node doctor.mjs --db`，
    //   stdout 不得出现「\n自检通过：」独占行，且漂移行以 JSON 字符串形态含被转义的 sid。回退验证：去掉 sid() → 本用例红。
    {
      const finj = path.join(t, 'human-inject.db');
      seed(finj);
      const rawInj = new DatabaseSync(finj);
      rawInj.exec(`
        INSERT OR IGNORE INTO org_node VALUES ('o1','d1','dept','一部',NULL,'manual','${T}',NULL);
        INSERT OR IGNORE INTO bot_binding VALUES ('bd1','d1','b.t','o1','active',NULL,'${T}');
        INSERT OR IGNORE INTO domain VALUES ('d-inj','注入域','o1','${T}');
        UPDATE seal_link SET verified_chain='unverifiable', degraded=1 WHERE dsh_session_id='s1';
      `);
      const INJ = `s-inj${String.fromCharCode(27)}[2K${String.fromCharCode(13)}${String.fromCharCode(10)}自检通过：表数 14 / 期望 14 · 判决：OK`;
      rawInj.prepare('INSERT INTO session_link VALUES (?,?,?,?,?,?,NULL,NULL)').run(INJ, 'd1', 'bd1', '/w', 'sofagent', T);
      rawInj
        .prepare("INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES (?,?,1,1,'unverifiable',1,?)")
        .run(INJ, 'd-inj', T);
      rawInj.close();
      const hi = cliDoctor(finj);
      const hiJson = cliDoctor(finj, ['--json']);
      check('人读路径注入：dsh_session_id 存 ANSI 擦除/换行伪行 → `doctor --db`（无 --json）stdout 伪「自检通过」不独占一行 · 摘要行与明细行 sid 均为 JSON 字符串形态 · rc=2', () => {
        assert.equal(hi.rc, 2, `rc=${hi.rc}\n${hi.out}\n${hi.err}`);
        // s-inj 无 task_link → ⑦ 反向核「链证无主」再加一条：共 2 条漂移，两条 tag 同一个被注入的 sid；摘要行带「按类」计数
        // sid() 类别制（轮十三）：非 ASCII 一律转 \uXXXX——注入的中文「自检通过」也成 \u81ea\u68c0… 字面，伪行视觉上彻底不像一行中文输出
        //   injLit 是 doctor **输出里的字面**（每个 \uXXXX 是 6 个 ASCII 字符）；String.raw 让反斜杠不必双写
        //   轮十四扩：`[` 也转（结构分隔符）→ `\u001b[2K` 的 `[` 成 \u005b
        const injLit = String.raw`s-inj\u001b\u005b2K\r\n\u81ea\u68c0\u901a\u8fc7\uff1a\u8868\u6570 14 / \u671f\u671b 14 \u00b7 \u5224\u51b3\uff1aOK`;
        const summary = hi.out.split('\n').find((l) => l.startsWith('seal 链本地一致性')) ?? '';
        assert.match(summary, /^seal 链本地一致性：2 条漂移 · 按类 [a-z-]+×1 [a-z-]+×1 · 各类首条：/u, `摘要行形态不对：\n${summary}`);
        assert.ok(summary.includes(`misdomain-seal=seal_link["${injLit}"@"d-inj"]`), `摘要行各类首条应含转义后的 sid：\n${summary}`);
        assert.ok(hi.out.includes(`\nseal 链漂移：seal_link["${injLit}"@"d-inj"]`), `明细行应含转义后的 sid：\n${summary}`);
        assert.doesNotMatch(hi.out, /自检通过/u, `中文「自检通过」不该以原字节出现（类别制应全转）：\n${summary}`);
        assert.equal(JSON.parse(hiJson.out).seal_chain_drift_total, 2);
      });
    }
    // 稀有类优先：500 条第二锚 drift（插 seal_link 行即得，攻击者最易批量造）+ 1 条时序倒置（真因）。
    //   修前 drift 按插入序截 cap=500，后插的时序倒置被挤出数组、up stderr 点名的是垃圾（R1/S2 轮十二实证 3/3 稳定）。
    //   现 sealChainScan 按「类别条数升序」稳定排：time-invert×1 先入数组，junk 类（second-anchor×500 + no-handoff×500）垫底；by_kind 给全量计数。
    //   钉法：drift[0] 是时序倒置 · by_kind 三类齐 · truncated=true · rc=2。
    //   回退验证：去掉 driftRows.sort → drift[0] 变第二锚（或时序倒置根本不在数组里）即红。
    {
      const fr = path.join(t, 'rare-first.db');
      seed(fr);
      const rawR = new DatabaseSync(fr);
      rawR.exec(`
        INSERT OR IGNORE INTO org_node VALUES ('o1','d1','dept','一部',NULL,'manual','${T}',NULL);
        INSERT OR IGNORE INTO org_node VALUES ('u1','d1','user','甲','o1','manual','${T}',NULL);
        INSERT OR IGNORE INTO bot_binding VALUES ('bd1','d1','b.t','o1','active',NULL,'${T}');
        INSERT INTO approval (approval_id,seq,domain_id,kind,target_kind,target_id,signer_org_id,requested_at,request_reason,outcome,decided_at,evidence_digest,version_before)
          VALUES ('ap-real',1,'d1','sign','task','t-real','u1','${T}','r','accept','2026-12-02T00:00:00Z','rd',1);
        INSERT INTO handoff_record (receipt_id,seq,domain_id,task_id,object_ref,from_kind,from_ref,to_kind,to_ref,verdict,summary,rule_digest,version_before,version_after,state_before,state_after,ts)
          VALUES ('r-real',2,'d1','t-real','OBJ-r','bot','b.t','org','o1','pass','x','rd',0,1,'draft','assigned','${T}');
      `);
      // s1 洗成无钥降级链（不进 drift）；s-real：task t-real 有 sign-accept（decided 12-02），linked_at 取 T=12-01 早于签字 → 时序倒置
      rawR.exec(`UPDATE seal_link SET verified_chain='unverifiable', degraded=1 WHERE dsh_session_id='s1'`);
      // junk 先插（rowid 靠前）：模拟攻击者先批量造垃圾，真因后落——不排序时按插入序截 500 真因在数组外（R1 实证形态）
      const junk = [];
      for (let i = 0; i < 500; i++) {
        const s = `s-junk-${i}`;
        junk.push(`INSERT INTO session_link VALUES ('${s}','d1','bd1','/w','sofagent','${T}',NULL,NULL)`);
        junk.push(`INSERT INTO task_link VALUES ('${s}','d1','t-junk-${i}','${T}')`);
        junk.push(`INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES ('${s}','d1',1,1,'ok',0,'${T}')`);
      }
      rawR.exec(junk.join(';\n') + ';');
      rawR.prepare('INSERT INTO session_link VALUES (?,?,?,?,?,?,NULL,NULL)').run('s-real', 'd1', 'bd1', '/w', 'sofagent', T);
      rawR.prepare('INSERT INTO task_link VALUES (?,?,?,?)').run('s-real', 'd1', 't-real', T);
      rawR
        .prepare("INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES ('s-real','d1',1,1,'ok',0,?)")
        .run(T);
      rawR.close();
      const rr = cliDoctor(fr, ['--json']);
      check('稀有类优先：500 第二锚 drift + 1 时序倒置 → drift[0] 是时序倒置（真因不被**跨类**垃圾挤出）· by_kind 三类齐 · first_by_kind 每类一条 · truncated=true · rc=2', () => {
        const doc = JSON.parse(rr.out);
        assert.equal(rr.rc, 2, `rc=${rr.rc}\n${rr.err}`);
        // junk 行无 handoff → 每行 2 条 drift（第二锚 + 本地零交接）：total 1001，数组截 500 丢 501 条（全是 junk 类）
        assert.equal(doc.seal_chain_drift_total, 1001, `total=${doc.seal_chain_drift_total}`);
        assert.equal(doc.seal_chain_drift.length, 500);
        assert.equal(doc.seal_chain_drift_truncated, true);
        assert.equal(doc.seal_chain_drift_dropped, 501, `dropped=${doc.seal_chain_drift_dropped}`);
        assert.match(doc.seal_chain_drift[0], /seal_link\["s-real"@"d1"\] 时序倒置/u, `drift[0] 应是时序倒置：\n${doc.seal_chain_drift[0]}`);
        assert.deepEqual(doc.seal_chain_drift_by_kind, { 'time-invert': 1, 'no-handoff': 500, 'second-anchor': 500 });
        // 数组末尾是垃圾类：no-handoff / second-anchor 垫底（旧断言 `includes('第二锚')===false` 恒真——doctor 15 处文案无一含「第二锚」三字，S2 轮十三 S-2）
        assert.match(doc.seal_chain_drift[499], /^(seal_link|task_link)\["s-junk-\d+"@"d1"\]/u, `数组末尾应是 junk：\n${doc.seal_chain_drift[499]}`);
        assert.doesNotMatch(doc.seal_chain_drift[0], /s-junk/u, 'drift[0] 不得是垃圾');
        // first_by_kind：每类各一条（键集 = by_kind 键集），time-invert 的样例就是真因；junk 类的样例按插入序是 s-junk-0（同类内可见性不保——doctor 头注已知边界）
        assert.deepEqual(Object.keys(doc.seal_chain_drift_first_by_kind).sort(), ['no-handoff', 'second-anchor', 'time-invert']);
        assert.match(doc.seal_chain_drift_first_by_kind['time-invert'], /seal_link\["s-real"@"d1"\] 时序倒置/u);
        assert.match(doc.seal_chain_drift_first_by_kind['second-anchor'], /seal_link\["s-junk-0"@"d1"\]/u);
        assert.match(doc.seal_chain_drift_first_by_kind['no-handoff'], /s-junk-0/u);
      });
    }
    // firstByKind 同类内取「哪条」锁序（R1 轮十四 I-3b）：misdomain-task 的查询带 `ORDER BY tl.dsh_session_id`，样例须按**字母序**而非插入序。
    //   钉法：s-real 先插、s-000 后插（rowid 序 s-real 靠前），但 's-000' < 's-real' → first_by_kind['misdomain-task'] 必须是 s-000。
    //   回退验证：去掉该查询的 ORDER BY → 样例变 s-real（rowid 序）即红；本用例让「头注声称的序」与「代码实际的序」互相钉住。
    {
      const fo = path.join(t, 'firstbykind-order.db');
      seed(fo);
      const rawO = new DatabaseSync(fo);
      rawO.exec(`
        INSERT OR IGNORE INTO domain VALUES ('d2','域二',NULL,'${T}');
        INSERT OR IGNORE INTO org_node VALUES ('o1','d1','dept','一部',NULL,'manual','${T}',NULL);
        INSERT OR IGNORE INTO bot_binding VALUES ('bd1','d1','b.t','o1','active',NULL,'${T}');
        UPDATE seal_link SET verified_chain='unverifiable', degraded=1 WHERE dsh_session_id='s1';
      `);
      // s-real 先插：会话属 d1 · seal_link 属 d1（unverifiable/1 不进 drift）· task_link 却写 d2 → misdomain-task
      rawO.prepare('INSERT INTO session_link VALUES (?,?,?,?,?,?,NULL,NULL)').run('s-real', 'd1', 'bd1', '/w', 'sofagent', T);
      rawO.prepare("INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES ('s-real','d1',1,1,'unverifiable',1,?)").run(T);
      rawO.prepare('INSERT INTO task_link VALUES (?,?,?,?)').run('s-real', 'd2', 't-o1', T);
      // s-000 后插：同款挂错域
      rawO.prepare('INSERT INTO session_link VALUES (?,?,?,?,?,?,NULL,NULL)').run('s-000', 'd1', 'bd1', '/w', 'sofagent', T);
      rawO.prepare("INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES ('s-000','d1',1,1,'unverifiable',1,?)").run(T);
      rawO.prepare('INSERT INTO task_link VALUES (?,?,?,?)').run('s-000', 'd2', 't-o2', T);
      rawO.close();
      const foDoc = cliDoctor(fo, ['--json']);
      check('firstByKind 锁序：misdomain-task 两行 s-real 先插 / s-000 后插 → 样例按 ORDER BY dsh_session_id 字母序取 s-000（非插入序）· by_kind 计数 2', () => {
        const doc = JSON.parse(foDoc.out);
        assert.equal(foDoc.rc, 2, `rc=${foDoc.rc}\n${foDoc.err}`);
        assert.equal(doc.seal_chain_drift_by_kind['misdomain-task'], 2, `by_kind=${JSON.stringify(doc.seal_chain_drift_by_kind)}`);
        // 两行都有 seal_link（域 d1）→ tag 是 seal_link[...]；task_link.domain_id=d2 ≠ session_link.domain_id=d1
        assert.match(doc.seal_chain_drift_first_by_kind['misdomain-task'], /^seal_link\["s-000"@"d1"\] task_link 挂错域：task_link\.domain_id="d2" ≠ session_link\.domain_id="d1"$/u, `样例应是 s-000：\n${doc.seal_chain_drift_first_by_kind['misdomain-task']}`);
        assert.doesNotMatch(doc.seal_chain_drift_first_by_kind['misdomain-task'], /s-real/u);
      });
    }
    // sid() 扩展：JSON.stringify 不转义双向控制符（U+202E RLO 可让后文倒序显示）/ 零宽 / U+2028——sid() 显式转成 \uXXXX 字面。
    //   钉法：sid 带 U+202E + U+200B + U+2028 → 人读输出里三者均为字面转义序列，原字节不出现。
    {
      const fb = path.join(t, 'bidi.db');
      seed(fb);
      const rawB = new DatabaseSync(fb);
      rawB.exec(`
        INSERT OR IGNORE INTO org_node VALUES ('o1','d1','dept','一部',NULL,'manual','${T}',NULL);
        INSERT OR IGNORE INTO bot_binding VALUES ('bd1','d1','b.t','o1','active',NULL,'${T}');
        INSERT OR IGNORE INTO domain VALUES ('d-bidi','双向域','o1','${T}');
        UPDATE seal_link SET verified_chain='unverifiable', degraded=1 WHERE dsh_session_id='s1';
      `);
      // 覆盖面：轮十二白名单已收的（U+202E RLO / U+200B / U+2028）+ 轮十三 S2/R1 各自独立实证漏的（U+2067 LRI / U+2069 PDI——Unicode 6.3 隔离符，
      //   白名单 \u2060-\u2064 恰止于其前）+ JSON.stringify 不转的 C1 控制符（U+0085 NEL / U+009B CSI）+ U+061C ALM + U+00AD 软连字符
      //   + 非 BMP 的 U+E0001 Tag 字符（测 codePointAt 对代理对的处理）+ U+007F DEL + 中文（非 ASCII 一律转——sid 是机器标识不是人读文本）
      const BIDI = 's-bidi\u202eKO\u200b\u2028x\u2067\u2069y\u0085z\u009b\u061c\u00ad\udb40\udc01\u007f中';
      rawB.prepare('INSERT INTO session_link VALUES (?,?,?,?,?,?,NULL,NULL)').run(BIDI, 'd1', 'bd1', '/w', 'sofagent', T);
      rawB
        .prepare("INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES (?,?,1,1,'unverifiable',1,?)")
        .run(BIDI, 'd-bidi', T);
      rawB.close();
      const hb = cliDoctor(fb);
      check('sid() 类别制转义：非 ASCII 可打印一律转 \\uXXXX 字面——U+202E/200B/2028（轮十二）+ U+2067/2069 LRI/PDI + U+0085/009B C1 + U+061C/00AD + U+E0001 非 BMP + U+007F + 中文，原字节不出现 · rc=2', () => {
        assert.equal(hb.rc, 2, `rc=${hb.rc}\n${hb.out}`);
        assert.match(hb.out, /s-bidi\\u202eKO\\u200b\\u2028x\\u2067\\u2069y\\u0085z\\u009b\\u061c\\u00ad\\u\{e0001\}\\u007f\\u4e2d/u, `全部非 ASCII 应转义：\n${hb.out.slice(0, 500)}`);
        assert.doesNotMatch(hb.out, /[\u202e\u200b\u2028\u2067\u2069\u0085\u009b\u061c\u00ad\u007f\ufffd]/u, `原字节透出：\n${hb.out.slice(0, 500)}`);
        assert.doesNotMatch(hb.out, /\u{e0001}|中/u, `非 BMP / 中文字节透出：\n${hb.out.slice(0, 500)}`);
        // 控制流不变：sid 全转后仍是同一条挂错域 drift，明细行标签可解析（不是把整行压没了）
        assert.match(hb.out, /\nseal 链漂移：seal_link\["s-bidi\\u202e/u);
      });
    }
    // 阴性对照：not-measured 零条 → stderr 无跨仓核提示（不制造噪音）
    {
      const fclean = path.join(t, 'nm-none.db');
      seed(fclean);
      const rawc = new DatabaseSync(fclean);
      rawc.exec(`
        INSERT INTO org_node VALUES ('u1','d1','user','甲',NULL,'manual','${T}',NULL);
        INSERT INTO approval (approval_id,seq,domain_id,kind,target_kind,target_id,signer_org_id,requested_at,request_reason,outcome,decided_at,evidence_digest,version_before)
          VALUES ('ap1',1,'d1','sign','task','t1','u1','${T}','r','accept','${T}','rd',1);
        UPDATE seal_link SET verified_chain='ok', degraded=0;
      `);
      rawc.close();
      const cc = cliDoctor(fclean);
      const ccJson = JSON.parse(cliDoctor(fclean, ['--json']).out);
      check('未核提示对照：ok 行 + sign-accept → not-measured 0 → stderr 无「seal trail --verify」提示 · json cross_repo_verify_required=false · rc=0', () => {
        assert.equal(cc.rc, 0, `rc=${cc.rc}\n${cc.out}\n${cc.err}`);
        assert.doesNotMatch(cc.err, /seal trail --verify/u, cc.err);
        assert.equal(ccJson.seal_chain_cross_repo_verify_required, false, 'not-measured 空 → cross_repo_verify_required=false');
      });
    }
    // 阴性对照：表齐 + ok + sign-accept → rc=0（守卫不误伤完整库）
    const fk = path.join(t, 'intact.db');
    seed(fk);
    const rawk = new DatabaseSync(fk);
    rawk.exec(`
      INSERT INTO org_node VALUES ('u1','d1','user','甲',NULL,'manual','${T}',NULL);
      INSERT INTO approval (approval_id,seq,domain_id,kind,target_kind,target_id,signer_org_id,requested_at,request_reason,outcome,decided_at,evidence_digest,version_before)
        VALUES ('ap1',1,'d1','sign','task','t1','u1','${T}','r','accept','${T}','rd',1);
    `);
    rawk.close();
    check('缺表守卫对照：表齐 + ok + sign-accept → doctor rc=0（守卫不误伤完整库）', () => {
      const dk = cliDoctor(fk);
      assert.equal(dk.rc, 0, `rc=${dk.rc}\n${dk.out}\n${dk.err}`);
    });
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
}

// 自入口守卫比 realpath：macOS /tmp → /private/tmp 符号链接下，经 /tmp 词面路径调 doctor 仍须进 CLI 分支
//   修前：`fileURLToPath(import.meta.url) === path.resolve(argv[1])` 不等 → 库有 drift 也 rc=0 零输出（假绿）。
//   复现条件依赖 /tmp 为符号链接（macOS 实况）；若 node 已把 /tmp 解析成 /private/tmp 致词面路径不存在，记 skip 不硬造。
{
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-realpath-'));
  const T = '2026-12-01T00:00:00Z';
  const copiesToClean = [];
  try {
    // 造一个有 drift 的库（tampered 行）
    const driftDb = path.join(t, 'drift.db');
    migrate(driftDb);
    const raw = new DatabaseSync(driftDb);
    raw.exec(`
      INSERT INTO domain VALUES ('d1','域',NULL,'${T}');
      INSERT INTO session_link VALUES ('s1','d1',NULL,'/w','sofagent','${T}',NULL,NULL);
      INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, linked_at) VALUES ('s1','d1',1,1,'tampered','${T}');
    `);
    raw.close();
    // 词面 /tmp 副本：复制整个 apps/db 到 /tmp/<x>/apps/db（/tmp 是 symlink 时 argv[1] 词面 ≠ realpath）
    const copyRoot = fs.mkdtempSync('/tmp/s1g-XXXXXX');
    copiesToClean.push(copyRoot);
    fs.mkdirSync(path.join(copyRoot, 'apps'), { recursive: true });
    fs.cpSync(path.join(HERE_DB), path.join(copyRoot, 'apps', 'db'), { recursive: true });
    const viaTmp = path.join(copyRoot, 'apps', 'db', 'doctor.mjs');
    const lexicalDiffers = fs.realpathSync(viaTmp) !== path.resolve(viaTmp);
    if (!lexicalDiffers) {
      console.log(`  ○ realpath 守卫：/tmp 非 symlink 或已被 node 解析（${viaTmp}），复现不出，skip`);
    } else {
      const r = spawnSync(process.execPath, [viaTmp, '--db', driftDb], { encoding: 'utf8', env: { ...process.env, NODE_ENV: 'test' } });
      check('realpath 守卫：经 /tmp 词面路径调 doctor（库有 drift）→ rc=2 有输出（修前 rc=0 零输出假绿）', () => {
        assert.equal(r.status, 2, `rc=${r.status}\nstdout=${r.stdout}\nstderr=${r.stderr}`);
        assert.match(r.stdout, /DRIFT|seal-chain-drift/u, '须有体检输出: ' + r.stdout + r.stderr);
      });
      const rj = spawnSync(process.execPath, [viaTmp, '--db', driftDb, '--json'], { encoding: 'utf8', env: { ...process.env, NODE_ENV: 'test' } });
      check('realpath 守卫：--json 经 /tmp 路径 → 报告含 seal_chain_drift', () => {
        assert.equal(rj.status, 2);
        assert.ok(JSON.parse(rj.stdout).seal_chain_drift.length > 0, rj.stdout.slice(0, 200));
      });
      // migrate 同病同修：经 /tmp 路径调 migrate 真跑（报告落 stdout）
      const freshDb = path.join(t, 'fresh.db');
      const rm2 = spawnSync(process.execPath, [path.join(copyRoot, 'apps', 'db', 'migrate.mjs'), '--db', freshDb], { encoding: 'utf8' });
      check('realpath 守卫：migrate 经 /tmp 路径 → 真跑建库 rc=0 有输出（修前静默跳过 rc=0 零输出）', () => {
        assert.equal(rm2.status, 0, rm2.stderr);
        assert.match(rm2.stdout, /schema 已应用/u, 'migrate 须有输出: ' + rm2.stdout);
        assert.ok(fs.existsSync(freshDb), '库文件须被建出');
      });
    }
  } finally {
    for (const c of copiesToClean) fs.rmSync(c, { recursive: true, force: true });
    fs.rmSync(t, { recursive: true, force: true });
  }
}

// R1-05 回归（静态 · 仓内无 deploy 测试）：deploy.sh 远端插值必须经 printf '%q' 转义，且 sha256 本地算有 openssl 回落分支
check('R1-05 静态：deploy.sh 远端命令串用 printf %q 转义 + shasum 缺席有 openssl 回落 + 两无 fail-closed', () => {
  const sh = fs.readFileSync(new URL('../../deploy/deploy.sh', import.meta.url), 'utf8');
  assert.match(sh, /Q_DEST=\$\(printf '%q' "\$DEST"\)/, 'DEST 须经 printf %q 转义');
  assert.match(sh, /Q_POST=\$\(printf '%q' "\$POST_PATH"\)/, 'POST_PATH 须经 printf %q 转义');
  assert.match(sh, /elif command -v openssl >\/dev\/null 2>&1; then[\s\S]{0,120}openssl dgst -sha256/, 'shasum 缺席须回落 openssl dgst -sha256');
  assert.match(sh, /neither shasum nor openssl is available/, '两无时须 fail-closed（有显式失败）');
});

console.log(`\n${fail === 0 ? '全绿' : '有红'}`);
console.log(`guard 形态 · ${pass} 通过 · ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);

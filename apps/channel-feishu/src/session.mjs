// apps/channel-feishu/src/session.mjs · 会话绑定：飞书会话 ↔ task
// M1 遗留 #4（task_link 生产零写入）的唯一闭环点：这里写进去之后，sign 里的
// sessionOfTask 才查得到会话，sealAfterSign 才会真落 seal_link。
// 幂等：同一 task 重复绑定不新增行（ON CONFLICT(task_id) DO NOTHING）。

/**
 * @param {object} db openDb 打开的连接
 * @param {{dsh_session_id:string, domain_id:string, task_id:string, cwd?:string, profile?:string}} bind
 * @returns {{ok:true, dsh_session_id:string, created:boolean}|{ok:false, code:string, message:string}}
 */
export function bindSession(db, { dsh_session_id: sessionId, domain_id: domainId, task_id: taskId, cwd = 'feishu', profile = 'feishu' } = {}) {
  if (!sessionId || !domainId || !taskId) {
    return { ok: false, code: 'INVALID_ARG', message: 'bindSession 缺 dsh_session_id / domain_id / task_id' };
  }
  const domain = db.prepare('SELECT domain_id FROM domain WHERE domain_id = ?').get(domainId);
  if (!domain) {
    // R12：内部 domain_id 不进回执；细节进日志，ANCHOR_NOT_FOUND code 保留
    console.error(`域不存在: ${domainId}`);
    return { ok: false, code: 'ANCHOR_NOT_FOUND', message: '域不存在' };
  }

  // 已结束的会话不复活：会话关了就关（否则等于让一条关闭的会话继续吃到新 task 的链证）
  const existing = db.prepare('SELECT ended_at FROM session_link WHERE dsh_session_id = ?').get(sessionId);
  if (existing && existing.ended_at) {
    return { ok: false, code: 'STATE_CONFLICT', message: `会话已结束：${sessionId}` };
  }

  const bound = db.prepare('SELECT task_id FROM task_link WHERE dsh_session_id = ?').get(sessionId);
  if (bound && bound.task_id !== taskId) {
    // 一个会话只绑一个 task（task_link 主键是 dsh_session_id）：换绑要显式收口旧会话
    return { ok: false, code: 'STATE_CONFLICT', message: `会话已绑定另一个 task：${bound.task_id}` };
  }

  const now = new Date().toISOString();
  // 两条 INSERT 同一事务：session_link 补了、task_link 没写成的话，不能留下半条绑定
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO session_link (dsh_session_id, domain_id, binding_id, cwd, profile, started_at)
       VALUES (?,?,NULL,?,?,?)
       ON CONFLICT(dsh_session_id) DO NOTHING`
    ).run(sessionId, domainId, cwd, profile, now);

    const res = db
      .prepare(
        `INSERT INTO task_link (dsh_session_id, domain_id, task_id, linked_at)
         VALUES (?,?,?,?)
         ON CONFLICT(task_id) DO NOTHING`
      )
      .run(sessionId, domainId, taskId, now);

    if (res.changes === 0) {
      // 没写成有两种：同会话同 task（幂等）· 该 task 已绑了别的会话（冲突）
      const owner = db.prepare('SELECT dsh_session_id FROM task_link WHERE task_id = ?').get(taskId);
      if (!owner || owner.dsh_session_id !== sessionId) {
        db.exec('ROLLBACK');
        return { ok: false, code: 'STATE_CONFLICT', message: `task 已绑会话 ${owner?.dsh_session_id ?? '(无)'}` };
      }
    }
    db.exec('COMMIT');
    return { ok: true, dsh_session_id: sessionId, created: res.changes > 0 };
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 事务已结束 */
    }
    throw e;
  }
}

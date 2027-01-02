// apps/bridge/src/gate-hold-card.mjs · W-GATE 挂起卡发送 / 人审通过重放（K-11）
// 从 console/src/server.mjs 抽出，console 与桥共用一份；桥不经手 HTTP，不调 console。
import { handoff } from './lib.mjs';
import { resolveFeishuReceive, buildCard, newNonce, toFeishuCard, sendFeishuCard } from '../../channel-feishu/src/card.mjs';

/**
 * 挂起发卡：两按钮 gate_pass / gate_deny；飞书未配置或收件人未映射一律 fail-closed 回 not-ok，
 * 由 gate-hold.mjs 把挂起单置 expired，不挂空单。
 * 经 channel-feishu 通用发送器 sendFeishuCard 过 consultGate 出域闸；非 ok 回执原样透传。
 */
export function createHoldCardSender(db) {
  return async ({ hold, card }) => {
    const appId = (process.env.FEISHU_APP_ID || '').trim();
    const appSecret = (process.env.FEISHU_APP_SECRET || '').trim();
    if (!appId || !appSecret) {
      return { ok: false, code: 'FEISHU_NOT_CONFIGURED', message: '缺 FEISHU_APP_ID / FEISHU_APP_SECRET' };
    }
    const receive = resolveFeishuReceive(db, hold.requester_org_id, hold.domain_id);
    if (!receive?.receive_id) {
      return { ok: false, code: 'ANCHOR_NOT_FOUND', message: '待签人无飞书映射' };
    }
    const gateCard = buildCard({
      object_ref: hold.object_ref,
      version: hold.expected_version,
      actions: [
        { action: 'gate_pass', label: '同意放行' },
        { action: 'gate_deny', label: '拒绝退回' },
      ],
      nonce: newNonce(),
      title: hold.summary,
      note: hold.reason_code ?? null,
      gate: { hold_id: hold.hold_id, consume_token: hold.consume_token },
    });
    const sent = await sendFeishuCard({
      receive_id: receive.receive_id,
      receive_id_type: receive.receive_id_type,
      card: toFeishuCard(gateCard),
    });
    if (!sent.ok) return { ok: false, code: sent.code, message: sent.message };
    return { ok: true, message_id: sent.message_id };
  };
}

/**
 * 人审通过后的内部可信重放：replayCtx 按 snap.bot_id 互斥构造（bot/org 绝不同放），
 * 只带内部 approvedHoldId，绝不接纳外部请求体的重放凭据。
 */
export function createReplayHandoff(db, ontology, handoffImpl = handoff) {
  return async (snap, { approvedHoldId }) => {
    const replayCtx = snap.bot_id && typeof snap.bot_id === 'string' && snap.bot_id !== ''
      ? { bot_id: snap.bot_id, domain_id: snap.domain_id, task_id: snap.task_id, approvedHoldId }
      : { org_id: snap.requester_org_id, domain_id: snap.domain_id, task_id: snap.task_id, approvedHoldId };
    const replayArgs = {
      object_ref: snap.object_ref,
      action_id: snap.action_id,
      to: snap.to,
      verdict: snap.verdict,
      summary: snap.summary,
      reason_code: snap.reason_code ?? undefined,
      expected_version: snap.expected_version,
      task_id: snap.task_id,
    };
    return handoffImpl(db, ontology, replayCtx, replayArgs);
  };
}

#!/usr/bin/env node
/**
 * dsh → sofagent 宿主转发器
 *
 * 订阅 lark-cli 事件总线（UDS 广播，多消费者共享同一 bus daemon，不抢飞书长连接），
 * 把两类事件再送一份给主仓 POST /feishu/host-event：
 *   · im.message.receive_v1 —— 只转发「我认 <domain>/<ref> <nonce>」的文本，其余不转发（省主仓噪声）
 *   · card.action.trigger   —— 卡片按钮点击（主仓 handleEvent 吃 action.value）
 *
 * 边界与依赖：
 *   · 凭据只有 SOFAGENT_HOST_TOKEN（与主仓 env 同值），从 env 读，不落任何文件，不打日志。
 *   · 不修改 dsh 任何文件；只是一个旁路订阅者，dsh 挂了它重启，它挂了 dsh 照跑。
 *   · lark-cli 一条 consume 只订一个 EventKey（官方契约「one consume, one EventKey」），
 *     所以两个 key = 两个子进程，各自独立重连，互不拖累。
 *
 * 与主仓协议的实测对齐（lark-cli 1.0.100 · jq_root_path 均为 "."，字段顶层直取）：
 *   · 入口是 /root/.local/bin/lark-bot（内设 LARKSUITE_CLI_CONFIG_DIR=~/.lark-cli-dsh-superagent）
 *   · im.message.receive_v1：content 已是 lark-cli 预渲染的可读文本；只有 sender_id，没有 user_id
 *   · card.action.trigger：operator_id / action_value（按钮 value = 卡片信封）/ chat_id / message_id
 *   · 身份串字段名叫 user_id，但值是网关塞的（可能是 user_id，也可能是 open_id）；
 *     主仓按 identity 表判，表里存什么认什么，本进程不解释它的形态
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';

const LARK_BOT = process.env.LARK_BOT_BIN ?? '/root/.local/bin/lark-bot';
const EVENT_MSG = 'im.message.receive_v1';
const EVENT_CARD = 'card.action.trigger';
const TARGET = process.env.SOFAGENT_HOST_URL ?? 'http://127.0.0.1:8787/feishu/host-event';
const TOKEN = process.env.SOFAGENT_HOST_TOKEN ?? '';
const ACCEPT_RE = /^\s*我认\s+\S+\/\S+\s+\S+/;
const RETRY_DELAYS = [1000, 3000, 9000];
const RESTART_DELAY = 5000;

// E：bus 心跳。活性 = `event status` 报 running 且 bus 进程有飞书 443 ESTAB；探不通才 TERM。「只看我 match」会误杀，「只看 bus.log」空闲时会误杀。
// bus 目录无公开缺省：真实路径含部署方 lark-cli 配置目录与 App ID，属部署现场事实，不进仓——未设 LARK_BUS_DIR 则不读 bus.pid / bus.log（心跳仍探 `event status`，探针拿到 pid 仍可 TERM）。
const BUS_DIR = process.env.LARK_BUS_DIR ?? '';
const BUS_PID = `${BUS_DIR}/bus.pid`;
const BUS_LOG = `${BUS_DIR}/bus.log`;
const HEARTBEAT_MS = 60_000;
const STALE_MS = 5 * 60_000;
// consumer 卡死自愈：只看本进程自己拉起的 consume 子进程（children），按 /proc/<pid>/stat 的 state 判「T」= 被挂起。
// 连续 CONSUMER_STUCK_TICKS 跳都是 T 才动手（避开瞬时调试/ptrace 态）；处置是 SIGKILL 换新——它会自动重连，不 TERM bus
// （consumer 卡死时 bus 多半是健康的，杀 bus 会殃及 dsh 主进程那条 consumer）。
const CONSUMER_STUCK_TICKS = 3;
const consumerStuckTicks = new Map();

const stamp = () => new Date().toISOString();
const log = (msg) => console.log(`[${stamp()}] ${msg}`);

/** 本进程最后一次成功转发的时刻（E 用它判「bus 有事件但我没收到」） */
let lastMatchAt = Date.now(); // 从启动时刻起算：否则刚起来就会拿 bus 里的历史事件误判自己「漏收」

/** im.message.receive_v1 → 主仓 host-event 体（主仓 handleEvent 自解一层 outer.event，故须带壳） */
function buildMessageBody(ev) {
  return {
    schema: '2.0',
    event: {
      type: EVENT_MSG,
      // 身份：lark-cli 只给 sender_id。这里不伪造 user_id——填什么就是什么，主仓按 identity 表判
      operator: { user_id: ev.sender_id ?? null },
      // 宿主塞入位：只塞主仓推导锚需要的三元组。
      // 不塞 dsh_session_id——独立进程看不到 dsh 内部会话 id，硬编是假锚；
      // 主仓 anchorOf 已能按 {chat_id, root_id ?? message_id} 推导（⑰/⑰-c 用例覆盖）。
      context: {
        open_chat_id: ev.chat_id ?? null,
        root_id: ev.root_id ?? null,
        open_message_id: ev.message_id ?? null,
      },
      message: { text: typeof ev.content === 'string' ? ev.content : '' },
    },
  };
}

/** 按钮值：lark-cli 的 action_value 是 JSON 字符串（见 event schema），须先 parse 再取 .action；解析不了按 null 并留日志 */
function parseActionValue(ev) {
  const raw = ev?.action_value;
  if (raw == null) return null;
  if (typeof raw === 'object') return raw;
  try {
    const v = JSON.parse(String(raw));
    return v && typeof v === 'object' ? v : null;
  } catch {
    log('action_value 非合法 JSON，按 null：msg=' + String(ev?.message_id));
    return null;
  }
}

/**
 * 只把「主仓审批信封卡」（按钮 value 带非空 nonce）转给主仓；
 * 非主仓卡（如手工演示卡、其他系统卡片）不塞给主仓制造 400，也不误改别家卡面。
 */
export function isLedgerCardValue(val) {
  return Boolean(val && typeof val === 'object' && typeof val.nonce === 'string' && val.nonce.trim() !== '');
}

/** card.action.trigger → 主仓 host-event 体；按钮的 value 就是卡片信封，主仓 handleCard 直接吃 */
function buildCardBody(ev, val = parseActionValue(ev)) {
  return {
    schema: '2.0',
    event: {
      type: EVENT_CARD,
      operator: { user_id: ev.operator_id ?? null },
      context: {
        open_chat_id: ev.chat_id ?? null,
        // 按钮事件不带 root_id；话题靠 message_id 定位（主仓 anchorOf 的回落路径）
        root_id: null,
        open_message_id: ev.message_id ?? null,
      },
      action: { value: val },
    },
  };
}

/** 转发一次；4xx（除 429）不重试——重试改不了身份/参数问题 */
async function forward(body, label) {
  const payload = JSON.stringify(body);
  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    try {
      const res = await fetch(TARGET, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-host-token': TOKEN },
        body: payload,
        signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text();
      if (res.ok) {
        log(`forward ok status=${res.status} ${label} ${text.slice(0, 300)}`);
        return true;
      }
      log(`forward fail attempt=${attempt + 1} status=${res.status} ${label} body=${text.slice(0, 300)}`);
      if (res.status < 500 && res.status !== 429) return false;
    } catch (e) {
      log(`forward error attempt=${attempt + 1} ${label} ${e?.message ?? e}`);
    }
    if (attempt < RETRY_DELAYS.length) {
      await new Promise((r) => setTimeout(r, RETRY_DELAYS[attempt]));
    }
  }
  log(`forward give up after ${RETRY_DELAYS.length + 1} attempts ${label}`);
  return false;
}

function parseLine(line, key) {
  let ev;
  try {
    ev = JSON.parse(line);
  } catch {
    log(`非 JSON 行，跳过：${line.slice(0, 120)}`);
    return;
  }
  if (key === EVENT_CARD) {
    const who = ev.operator_id ?? null;
    const val = parseActionValue(ev);
    const btn = val?.action ?? ev.action_name ?? '?';
    lastMatchAt = Date.now();
    if (!isLedgerCardValue(val)) {
      log(`skip non-ledger card action=${btn} chat=${ev.chat_id} msg=${ev.message_id}`);
      return;
    }
    log(`match card=${btn} chat=${ev.chat_id} msg=${ev.message_id} who=${who}`);
    forward(buildCardBody(ev, val), `card=${btn}`).catch((e) => log(`forward threw ${e?.message ?? e}`));
    return;
  }
  const text = typeof ev.content === 'string' ? ev.content : '';
  if (!ACCEPT_RE.test(text)) return;
  log(`match chat=${ev.chat_id} msg=${ev.message_id} root=${ev.root_id ?? '-'} text=${text.slice(0, 80)}`);
  lastMatchAt = Date.now();
  forward(buildMessageBody(ev), 'text').catch((e) => log(`forward threw ${e?.message ?? e}`));
}

const children = new Map();

function startConsume(key) {
  const child = spawn(LARK_BOT, ['event', 'consume', key, '--as', 'bot'], {
    // stdin 必须是打开的 pipe：lark-cli 把 stdin EOF 当退出信号（给 AI 子进程用的约定），
    // 用 'ignore' 会连上就被判 EOF、秒退。这里只开不关，靠 SIGTERM 停。
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env,
  });
  children.set(key, child);

  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) parseLine(line, key);
    }
  });
  child.stderr.on('data', (d) => log(`lark[${key}] ${String(d).trim().slice(0, 300)}`));
  child.on('exit', (code, sig) => {
    log(`lark-cli[${key}] exited code=${code} signal=${sig}，${RESTART_DELAY / 1000}s 后重连`);
    setTimeout(() => startConsume(key), RESTART_DELAY);
  });
  log(`subscribed ${key} → ${TARGET}`);
}

/** 读 bus.log 末行的时间（Go 日志格式 `2026/12/07 04:01:38 ...`）；读不到、LARK_BUS_DIR 未设或解析不出返回 0 */
function lastBusLogAt() {
  if (!BUS_DIR) return 0;
  let text;
  try {
    text = fs.readFileSync(BUS_LOG, 'utf8');
  } catch {
    return 0;
  }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    // 从末行往上找第一条带时间戳的行：Bus started / Consumer connected / Event received 都算 bus 写入
    const m = lines[i].match(/^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
    if (!m) continue;
    const t = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+08:00`);
    return Number.isFinite(t) ? t : 0;
  }
  return 0;
}

/**
 * 心跳：探 bus 活性，探不通才 TERM 它让它自愈。
 * 活性信号按可靠度排序：
 *   ① `lark-cli event status` 能连上 bus.sock 并报 running（不依赖有没有事件）
 *   ② bus 进程对飞书有 ESTAB 的 443 连接（12-07/12-08 两次僵死都是「TCP 在、零投递」，所以 ① 过了还要 ②）
 *   ③ 兜底：bus.log 近 STALE_MS 有写入 OR 我近 STALE_MS match 过
 * ①② 都过 ⇒ 健康；① 探不通（bus.sock 无响应）⇒ TERM；① 过 ② 不过 ⇒ 再看 ③，③ 也不满足 ⇒ TERM。
 * 绝不删 bus.sock / bus.pid——12-08 踩过：删了 consumer 永远 `local bus not found`，只能重建 bus。
 */
const LARK_CLI = process.env.LARK_CLI_BIN ?? 'lark-cli';

/** 探 bus：返回 {responding, pid}；3s 内 `event status` 报 running 即 responding */
function probeBus() {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const fin = (v) => { if (!done) { done = true; resolve(v); } };
    let child;
    try {
      child = spawn(LARK_CLI, ['event', 'status'], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    } catch {
      return fin({ responding: false, pid: null });
    }
    const timer = setTimeout(() => { child.kill('SIGKILL'); fin({ responding: false, pid: null }); }, 3000);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { out += d.toString('utf8'); });
    child.on('error', () => { clearTimeout(timer); fin({ responding: false, pid: null }); });
    child.on('exit', () => {
      clearTimeout(timer);
      const m = out.match(/Bus:\s+running\s+\(PID (\d+)/);
      fin({ responding: Boolean(m), pid: m ? Number(m[1]) : null });
    });
  });
}

/** bus 进程是否有对飞书的 ESTAB 443 连接（`ss -tnp` 按 pid 过滤） */
function busHasWss(pid) {
  try {
    const out = execFileSync('ss', ['-tnp'], { encoding: 'utf8', timeout: 3000 });
    return new RegExp(`pid=${pid},`).test(out) && /:443\s/.test(out.split('\n').filter((l) => l.includes(`pid=${pid},`)).join('\n'));
  } catch {
    return false;
  }
}

/**
 * 读一个进程的调度状态字母（/proc/<pid>/stat 第 3 字段）。进程不在返回 null。
 * 只读 /proc，不起子进程——心跳每跳都调，不能有 spawn 开销。
 */
function procState(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // comm 可能含空格与括号，取最后一个 ')' 之后再切
    const after = stat.slice(stat.lastIndexOf(')') + 2);
    return after.split(' ')[0] || null;
  } catch {
    return null;
  }
}

/**
 * consumer 卡死自愈：本进程拉起的 consume 子进程若处于 T（被 STOP/挂起），事件投给它不会被处理，
 * 而 bus 三项活性全绿——心跳只探 bus 就看不见它。连续 CONSUMER_STUCK_TICKS 跳都是 T ⇒ SIGKILL 换新。
 * 返回被处置的 [{ pid, key }]（无则空数组）。
 */
function healStuckConsumers() {
  const acted = [];
  for (const [key, child] of children.entries()) {
    const pid = child?.pid;
    if (!pid || child.exitCode !== null || child.signalCode !== null) {
      consumerStuckTicks.delete(key);
      continue;
    }
    const state = procState(pid);
    if (state === 'T' || state === 't') {
      const n = (consumerStuckTicks.get(key) ?? 0) + 1;
      consumerStuckTicks.set(key, n);
      if (n >= CONSUMER_STUCK_TICKS) {
        log(`consumer-stuck: ${key} pid=${pid} 连续 ${n} 跳处于 ${state} 态，SIGKILL 换新`);
        consumerStuckTicks.delete(key);
        try {
          child.kill('SIGKILL');
          acted.push({ pid, key });
        } catch (e) {
          log(`consumer-stuck: SIGKILL ${pid} 失败 ${e?.message ?? e}`);
        }
      } else {
        log(`consumer-stuck: ${key} pid=${pid} 处于 ${state} 态（第 ${n}/${CONSUMER_STUCK_TICKS} 跳），先观察`);
      }
    } else {
      consumerStuckTicks.delete(key);
    }
  }
  return acted;
}

function heartbeat() {
  const tick = async () => {
    healStuckConsumers();
    const now = Date.now();
    const meFresh = now - lastMatchAt < STALE_MS; // 我近 5 分钟 match 过 ⇒ 链路通
    const bus = await probeBus();
    if (bus.responding && bus.pid) {
      const hasWss = busHasWss(bus.pid);
      if (hasWss || meFresh) return; // bus 应答 + 链路在 ⇒ 健康
      // bus 应答但 wss 不在：可能正在重连，看兜底信号
      const busAt = lastBusLogAt();
      if (busAt > 0 && now - busAt < STALE_MS) return; // bus.log 近 5 分钟有写入（重连中）⇒ 先不杀
      log(`bus-idle: bus ${bus.pid} 应答但无飞书 443 连接（bus.log 末行 ${new Date(busAt).toISOString()}），TERM`);
      return termBus(String(bus.pid), busAt, 'no-wss');
    }
    // ① 探不通：bus.sock 无响应或 bus not running
    const busAt = lastBusLogAt();
    if (meFresh) return; // 我刚 match 过，可能只是探针抖动，不动
    log(`bus-stale: event status 探不通（${bus.pid ?? 'no-pid'}）· bus.log 末行 ${busAt ? new Date(busAt).toISOString() : '无'}`);
    return termBus(null, busAt, 'no-response');
  };
  setInterval(tick, HEARTBEAT_MS).unref();
}

/** TERM bus：优先用探针拿到的 pid，其次 bus.pid 首行；不盲杀 */
function termBus(pid, busAt, why) {
  let target = pid;
  if (!target) {
    if (!BUS_DIR) {
      log('bus-stale: LARK_BUS_DIR 未设，读不到 bus.pid，不盲 TERM');
      return;
    }
    try {
      target = fs.readFileSync(BUS_PID, 'utf8').trim().split('\n')[0].trim();
    } catch {
      log('bus-stale: 读不到 bus.pid，不盲 TERM');
      return;
    }
    if (!/^\d+$/.test(target)) {
      log(`bus-stale: bus.pid 内容非数字（${JSON.stringify(target)}），不盲 TERM`);
      return;
    }
  }
  log(`bus-stale, TERM ${target}（原因 ${why} · bus.log 末行 ${busAt ? new Date(busAt).toISOString() : '无'} · 我末次 match ${lastMatchAt ? new Date(lastMatchAt).toISOString() : '从未'}）`);
  try {
    process.kill(Number(target), 'SIGTERM');
  } catch (e) {
    log(`bus-stale: TERM ${target} 失败 ${e?.message ?? e}`);
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      log(`${sig} received，停子进程后退出`);
      for (const c of children.values()) c.kill('SIGTERM');
      setTimeout(() => process.exit(0), 1500);
    });
  }

  if (!TOKEN) {
    log('SOFAGENT_HOST_TOKEN 未设——转发会被主仓 503 拒，先配密钥再起');
  }

  if (!BUS_DIR) {
    log('LARK_BUS_DIR 未设——bus 心跳不读 bus.pid / bus.log（仍探 `event status`）；要启用日志兜底与 bus.pid 回落 TERM 请设 LARK_BUS_DIR');
  }

  startConsume(EVENT_MSG);
  startConsume(EVENT_CARD);
  heartbeat();
}

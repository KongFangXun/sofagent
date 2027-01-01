// apps/channel-feishu/test/fake-gate.mjs · Gate 本机服务测试桩（RP-17 M2 dev-pass）
//
// 环回假 Gate：POST /egress 回固定档位；默认 strip 放行。
// 回包 `text`：合成夹具无敏感片段，脱敏后文本即说明行（payload 第二行，等价真实非边缘态）；
// 显式 `setText('')` 可压出空文本，供客户端 fail-closed 收口用例复核。
// 桩只用于仓内回归，不接真链；档位 / 回包可现场切换（deny() / down() / setText()），fail-closed 路径另测。
import http from 'node:http';

/** 从 payload 取说明行（首行为标题，余行为卡面说明）/ extract the note line from the payload */
function noteLine(payload) {
  if (typeof payload !== 'string') return '';
  return payload.split('\n').slice(1).join('\n').trim();
}

export function startFakeGate(options = {}) {
  // null = 未显式设置：回包说明行（等价合成夹具的脱敏后文本）；'' = 显式空文本（fail-closed 用例）
  const state = { band: options.band || 'strip', text: options.text ?? null, down: false };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (state.down) {
        res.writeHead(503);
        return res.end('upstream down');
      }
      if (req.method !== 'POST' || req.url !== '/egress') {
        res.writeHead(404);
        return res.end();
      }
      let input = {};
      try { input = JSON.parse(raw); } catch { input = {}; }
      const text = state.text === null ? noteLine(input.payload) : state.text;
      const reply = state.band === 'block'
        ? { band: 'block', text: '', trace_id: 'gtrace-fake', reasons: ['fake block'], seal: { recorded: false, code: 'fake' } }
        : {
            band: state.band,
            text,
            trace_id: 'gtrace-fake',
            reasons: ['fake allow'],
            seal: { recorded: true, code: 'fake', seq: 1 },
          };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        server,
        url: `http://127.0.0.1:${port}`,
        setBand: (band) => { state.band = band; },
        setText: (text) => { state.text = text; },
        deny: () => { state.band = 'block'; },
        allow: () => { state.band = 'strip'; },
        setDown: (down) => { state.down = down; },
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

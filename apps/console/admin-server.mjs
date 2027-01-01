#!/usr/bin/env node
// admin-server.mjs · Admin BFF 独立入口 / Standalone Admin BFF server entry
// 启动：ADMIN_BFF_TOKENS_JSON='{"<secret>":{"actorId":"ops1","role":"platform_admin"}}' node apps/console/admin-server.mjs
// 只绑回环地址（默认 127.0.0.1:8790）；非回环 host 直接拒启动；SIGTERM/SIGINT 优雅关闭。
// Loopback-only bind; graceful shutdown on SIGTERM/SIGINT; zero external npm dependencies.

import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './src/admin/config.mjs';
import { handleAdminRequest } from './src/admin/router.mjs';

export function createAdminServer(options = {}) {
  const config = loadConfig(options);
  const server = http.createServer((req, res) => {
    handleAdminRequest(req, res, config).catch(() => {
      if (!res.writableEnded) res.destroy();
    });
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  return { server, config };
}

export function closeServer(server, graceMs = 3000) {
  return new Promise((resolve) => {
    if (!server.listening) { resolve(); return; }
    const timer = setTimeout(() => {
      try { server.closeAllConnections(); } catch { /* ignore */ }
      resolve();
    }, graceMs);
    timer.unref();
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
    try { server.closeIdleConnections(); } catch { /* ignore */ }
  });
}

export function startAdminServer(options = {}) {
  const { server, config } = createAdminServer(options);
  return new Promise((resolve, reject) => {
    const onError = (err) => { server.off('listening', onListen); reject(err); };
    const onListen = () => {
      server.off('error', onError);
      resolve({
        server,
        config,
        address: () => server.address(),
        close: () => closeServer(server),
      });
    };
    server.once('error', onError);
    server.once('listening', onListen);
    server.listen(config.port, config.host);
  });
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--host') out.host = argv[++i];
    else if (a === '--port') out.port = argv[++i];
    else if (a === '--config') out.configFile = argv[++i];
  }
  return out;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const selfPath = fileURLToPath(import.meta.url);
if (invokedPath === selfPath) {
  try {
    const running = await startAdminServer(parseCliArgs(process.argv.slice(2)));
    const addr = running.address();
    let shuttingDown = false;
    const shutdown = async (sig) => {
      if (shuttingDown) return;
      shuttingDown = true;
      await running.close();
      process.exit(0);
    };
    process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
    process.on('SIGINT', () => { void shutdown('SIGINT'); });
    process.stdout.write(`admin-bff listening on http://${addr.address}:${addr.port}\n`);
  } catch (err) {
    process.stderr.write(`admin-bff failed to start: ${String(err?.message || 'ERROR').slice(0, 160)}\n`);
    process.exit(1);
  }
}

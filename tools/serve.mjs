#!/usr/bin/env node
// Tiny static file server for local preview.
//   node tools/serve.mjs [port]
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PORT = Number(process.argv[2] || process.env.PORT || 5173);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.lrc': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

async function handle(req, res) {
  try {
    const url = new URL(req.url, 'http://localhost');
    let rel = decodeURIComponent(url.pathname);
    if (rel.endsWith('/')) rel += 'index.html';
    const file = resolve(join(ROOT, normalize(rel)));
    if (file !== ROOT && !file.startsWith(ROOT + sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Forbidden');
      return;
    }
    const info = await stat(file);
    if (info.isDirectory()) {
      res.writeHead(302, { Location: `${url.pathname}/` }).end();
      return;
    }
    const body = await readFile(file);
    res.writeHead(200, {
      'Content-Type': TYPES[extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch (err) {
    const missing = err && (err.code === 'ENOENT' || err.code === 'ENOTDIR');
    res.writeHead(missing ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(missing ? 'Not found' : 'Server error');
  }
}

// Loopback only, on both address families, so "localhost" works however it resolves.
let announced = false;
for (const host of ['127.0.0.1', '::1']) {
  const server = createServer(handle);
  server.on('error', (err) => {
    if (host === '127.0.0.1') {
      console.error(`포트 ${PORT}번을 열지 못했어요 (${err.message}). 다른 번호를 붙여 보세요: node tools/serve.mjs ${PORT + 1}`);
      process.exit(1);
    }
    // A machine without IPv6 is fine. Another program on this port is not: "localhost" may lead there.
    if (err.code === 'EADDRINUSE') {
      console.warn(`포트 ${PORT}번을 다른 프로그램도 쓰고 있어요. localhost 말고 http://127.0.0.1:${PORT} 주소로 열어 주세요.`);
    }
  });
  server.listen(PORT, host, () => {
    if (!announced) {
      announced = true;
      console.log(`small stage: http://localhost:${PORT} (끝낼 때는 Ctrl+C)`);
    }
  });
}

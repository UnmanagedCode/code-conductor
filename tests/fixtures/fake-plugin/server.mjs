// Dependency-free fake plugin backend (node:http only) — the conductor
// plugin epic's acceptance fixture. Exercises every proxy/MCP surface:
// health, relative-asset HTML, streaming echo, redirect (Location rewrite),
// a 500 route (transport-failure mapping), a /headers route that sets each
// query param as a response header, a hand-rolled WS echo, an env
// dump, and the pinned child-MCP contract (HTTP 200 for every well-formed
// tool invocation with {result} or {error}; non-200 = transport failure), and a
// scriptable dynamic tools report (GET /tools, driven by ./tools-report.json).
import http from 'node:http';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';

const PORT = Number(process.env.PORT ?? 0); // standalone-runnable: defaults its own (ephemeral) port

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

// GET /tools: the dynamic tools report. Re-reads ./tools-report.json (in the
// plugin checkout, the backend's cwd) on every request:
//   { status = 200, location, body, rawBody, bytes, declaredBytes, chunked, hold,
//     ignoreTerm, breakConnection }
// `rawBody` is sent verbatim; `bytes: n` sends {"tools":[]} space-padded to n
// bytes; `declaredBytes: n` declares a content-length of n but sends only
// {"tools":[]} and then drops the connection; `breakConnection` drops the
// connection without answering; `chunked` sends the body without a
// content-length; `location` adds that
// header (GET /tools-elsewhere answers a valid empty report); `hold` parks the
// reply until GET /tools-release; `ignoreTerm` makes the process ignore SIGTERM
// from then on, so a stop leaves it running through the kill grace. A missing
// file answers 404.
let toolsHits = 0;
let mcpHits = 0;
let rawOpen = 0;
const parked = [];

function sendToolsReport(res, spec) {
  if (spec.declaredBytes !== undefined) {
    res.writeHead(spec.status ?? 200, { 'content-type': 'application/json', 'content-length': String(spec.declaredBytes) });
    res.write('{"tools":[]}');
    setTimeout(() => res.socket?.destroy(), 50);
    return;
  }
  let text;
  if (spec.rawBody !== undefined) text = spec.rawBody;
  else if (spec.bytes !== undefined) text = '{"tools":[]}'.padEnd(spec.bytes, ' ');
  else text = JSON.stringify(spec.body);
  const headers = { 'content-type': 'application/json', ...(spec.location ? { location: spec.location } : {}) };
  if (spec.chunked) {
    res.writeHead(spec.status ?? 200, headers);
    const half = Math.floor(text.length / 2);
    res.write(text.slice(0, half));
    res.end(text.slice(half));
    return;
  }
  res.writeHead(spec.status ?? 200, { ...headers, 'content-length': String(Buffer.byteLength(text)) });
  res.end(text);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/tools') {
    toolsHits++;
    let spec;
    try { spec = JSON.parse(readFileSync('tools-report.json', 'utf8')); }
    catch {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'no tools-report.json' }));
      return;
    }
    if (spec.ignoreTerm && process.listenerCount('SIGTERM') === 0) process.on('SIGTERM', () => {});
    if (spec.breakConnection) { req.socket.destroy(); return; }
    if (spec.hold) parked.push(() => sendToolsReport(res, spec));
    else sendToolsReport(res, spec);
    return;
  }
  if (url.pathname === '/tools-elsewhere') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"tools":[]}');
    return;
  }
  if (url.pathname === '/tools-hits') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ hits: toolsHits }));
    return;
  }
  if (url.pathname === '/tools-release') {
    const n = parked.length;
    parked.splice(0).forEach(send => send());
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ released: n }));
    return;
  }
  if (url.pathname === '/mcp-hits') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ hits: mcpHits }));
    return;
  }
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, plugin: 'fake-plugin' }));
    return;
  }
  if (url.pathname === '/say') {
    // n lines to stdout and to stderr through DIRECT stream writes (what a
    // dependency does; console.* swallows a dead pipe's EPIPE, a direct write
    // does not), answering only once both writes completed. No stdio 'error'
    // listener: a write into a pipe whose reader is gone must kill this
    // process, exactly as it would a real backend.
    const n = Number(url.searchParams.get('n') ?? 1);
    const lines = (tag) => Array.from({ length: n }, (_, i) => `say-${tag}-${i}\n`).join('');
    let pending = 2;
    const done = () => {
      if (--pending > 0) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ said: n }));
    };
    process.stdout.write(lines('out'), done);
    process.stderr.write(lines('err'), done);
    return;
  }
  if (url.pathname === '/exit') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ exiting: true }), () => process.exit(Number(url.searchParams.get('code') ?? 0)));
    return;
  }
  if (url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html' });
    // Base-safe host URLs: relative, so they resolve under any hosting prefix.
    res.end('<!doctype html><html><head><link rel="stylesheet" href="../../pluginTheme.css">'
      + '<script src="../../pluginBridge.js" defer></script></head>'
      + '<body><h1>fake plugin</h1><img src="asset.svg" alt="asset"></body></html>');
    return;
  }
  if (url.pathname === '/legacy') {
    // Root-absolute host URLs: under a base path they pass through untouched, so this page loses the bridge and theme there.
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><html><head><link rel="stylesheet" href="/pluginTheme.css">'
      + '<script src="/pluginBridge.js" defer></script></head>'
      + '<body><h1>legacy plugin</h1><p>/pluginBridge.js stays text</p></body></html>');
    return;
  }
  if (url.pathname === '/abort-html') {
    // Declares more than it sends, then drops the connection mid-body.
    res.writeHead(200, { 'content-type': 'text/html', 'content-length': url.searchParams.get('declared') });
    res.write(Buffer.alloc(Number(url.searchParams.get('sent')), 0x61));
    setTimeout(() => res.socket.destroy(), 50);
    return;
  }
  if (url.pathname === '/oversend-html') {
    // Finishes its declared Content-Length, then sends more bytes than it declared.
    const body = '<!doctype html><script src="/pluginBridge.js"></script>';
    res.writeHead(200, { 'content-type': 'text/html', 'content-length': String(Buffer.byteLength(body)) });
    res.write(body);
    res.write(Buffer.alloc(80, 0x62));
    setTimeout(() => res.end(), 20);
    return;
  }
  if (url.pathname === '/raw') {
    // Answers with the bytes of ?bytes (latin1) and leaves the connection open.
    rawOpen++;
    req.socket.on('close', () => { rawOpen--; });
    req.socket.write(Buffer.from(url.searchParams.get('bytes'), 'latin1'));
    return;
  }
  if (url.pathname === '/raw-open') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ open: rawOpen }));
    return;
  }
  if (url.pathname === '/request-headers') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.headers));
    return;
  }
  if (url.pathname === '/asset.svg') {
    res.writeHead(200, { 'content-type': 'image/svg+xml' });
    res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    return;
  }
  if (url.pathname === '/headers') {
    res.writeHead(200, { 'content-type': 'text/html', ...Object.fromEntries(url.searchParams) });
    res.end('<!doctype html><html><body><h1>headers</h1></body></html>');
    return;
  }
  if (url.pathname === '/env') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      port: PORT,
      conductorUrl: process.env.CONDUCTOR_URL ?? null,
      mcpUrl: process.env.CONDUCTOR_MCP_URL ?? null,
      sessionId: process.env.CC_SESSION_ID ?? null,
      sessionKind: process.env.CC_SESSION_KIND ?? null,
      pluginId: process.env.CONDUCTOR_PLUGIN_ID ?? null,
      projectsRoot: process.env.PROJECTS_ROOT ?? null,
      conductorProjectDir: process.env.CONDUCTOR_PROJECT_DIR ?? null,
      pluginDataDir: process.env.CONDUCTOR_PLUGIN_DATA_DIR ?? null,
      query: url.search,
    }));
    return;
  }
  if (url.pathname === '/echo' && req.method === 'POST') {
    // Streaming echo: each request chunk is flushed back immediately.
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    req.on('data', (c) => res.write(c));
    req.on('end', () => res.end());
    return;
  }
  if (url.pathname === '/redirect') {
    res.writeHead(302, { location: '/somewhere' });
    res.end();
    return;
  }
  if (url.pathname === '/redirect-absolute') {
    res.writeHead(302, { location: 'https://example.com/elsewhere' });
    res.end();
    return;
  }
  if (url.pathname === '/boom') {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'deliberate transport-level failure' }));
    return;
  }
  if (url.pathname === '/api/mcp' && req.method === 'POST') {
    mcpHits++;
    let body;
    try { body = JSON.parse((await readBody(req)).toString('utf8')); }
    catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'malformed envelope' }));
      return;
    }
    const reply = (obj) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const args = body.arguments ?? {};
    if (body.tool === 'echo') {
      if (typeof args.message !== 'string') return reply({ error: 'echo: message (string) is required' });
      return reply({ result: { message: args.message, caller: body.caller ?? null } });
    }
    if (body.tool === 'sleep') {
      const ms = Number.isInteger(args.ms) ? args.ms : 0;
      setTimeout(() => reply({ result: { slept: ms } }), ms);
      return;
    }
    if (body.tool === 'typed') {
      return reply(body.format === 'json' ? { structured: { ok: true } } : { text: 'ok' });
    }
    if (body.tool === 'typed-bad') return reply({ structured: { ok: 'no' } });
    if (body.tool === 'transport-bug') {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('deliberate 500 from the mcp endpoint');
      return;
    }
    // 'fail' (and anything undeclared) lands here: tool-level failure.
    return reply({ error: `unknown tool '${body.tool}'` });
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found', path: url.pathname }));
});

// Hand-rolled WebSocket echo on /ws-echo — enough of RFC 6455 for small
// single-frame text messages, keeping the fixture dependency-free.
server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/ws-echo') { socket.destroy(); return; }
  const key = req.headers['sec-websocket-key'];
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.on('data', (buf) => {
    if (buf.length < 2) return;
    const opcode = buf[0] & 0x0f;
    if (opcode === 0x8) { socket.end(); return; } // close frame
    if (opcode !== 0x1) return; // text frames only
    let len = buf[1] & 0x7f;
    let off = 2;
    if (len === 126) { len = buf.readUInt16BE(2); off = 4; }
    else if (len === 127) { len = Number(buf.readBigUInt64BE(2)); off = 10; }
    const masked = (buf[1] & 0x80) !== 0;
    let payload;
    if (masked) {
      const mask = buf.subarray(off, off + 4);
      payload = Buffer.from(buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    } else {
      payload = Buffer.from(buf.subarray(off, off + len));
    }
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x81, payload.length]);
    } else {
      header = Buffer.alloc(4);
      header[0] = 0x81; header[1] = 126;
      header.writeUInt16BE(payload.length, 2);
    }
    socket.write(Buffer.concat([header, payload]));
  });
  socket.on('error', () => socket.destroy());
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`fake-plugin listening on ${server.address().port}`);
});

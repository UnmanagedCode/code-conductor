// A reverse proxy that forwards the way code-hub's share proxy (startAuthProxy)
// does, without its auth: HTTP through `http.request` with the client's headers,
// an upgrade by replaying `rawHeaders` upstream and piping the raw sockets.
import http from 'node:http';
import net from 'node:net';

export async function startReplayProxy(targetPort) {
  /** Per upgrade, in order: the bytes sent to the client. */
  const upgrades = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const up = http.request(
      { host: '127.0.0.1', port: targetPort, method: req.method, path: req.url, headers: req.headers },
      (upRes) => { res.writeHead(upRes.statusCode, upRes.headers); upRes.pipe(res); },
    );
    up.on('error', () => res.destroy());
    req.pipe(up);
  });
  server.on('upgrade', (req, socket, head) => {
    const sent = [];
    upgrades.push({ sent });
    const up = net.connect(targetPort, '127.0.0.1', () => {
      let lines = '';
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n${lines}\r\n`);
      if (head.length) up.write(head);
      up.on('data', (d) => sent.push(d));
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
    up.on('close', () => socket.destroy());
    socket.on('close', () => up.destroy());
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    upgrades,
    close() {
      for (const s of sockets) s.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

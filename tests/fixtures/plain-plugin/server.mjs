// A plugin backend without WebSockets, dependency-free: Node answers an upgrade
// as the plain request it also is. It never closes an idle connection by
// itself, so one that ends was ended by whoever opened it.
import http from 'node:http';

http.createServer({ keepAliveTimeout: 0 }, (_req, res) => { res.end('plain'); }).listen(Number(process.env.PORT ?? 0), '127.0.0.1');

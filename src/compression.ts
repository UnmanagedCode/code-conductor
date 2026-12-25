// What cc compresses on its way to the browser: large /api text bodies and
// large /ws frames. The built UI is compressed at build time (web/precompress.ts).
import { gzip } from 'node:zlib';
import type { RequestHandler } from 'express';

/** Bodies and frames below this are sent as they are. */
export const COMPRESS_MIN_BYTES = 16 * 1024;

// `ws` applies `threshold` only with serverNoContextTakeover. No numeric
// clientMaxWindowBits: `ws` would reject the offer of a client that does not
// advertise it, and that socket would run uncompressed.
export const WS_DEFLATE = { threshold: COMPRESS_MIN_BYTES, serverNoContextTakeover: true };

/**
 * Gzips a large string body given to `res.send` / `res.json`. Streamed and
 * piped responses never go through `res.send` with a string, so they stay as
 * they are.
 */
export function compressApiBodies(): RequestHandler {
  return (req, res, next) => {
    const send = res.send.bind(res);
    res.send = ((body?: unknown) => {
      const type = res.get('Content-Type');
      if (typeof body !== 'string' || !type || Buffer.byteLength(body) < COMPRESS_MIN_BYTES) return send(body);
      res.vary('Accept-Encoding');
      if (req.method === 'HEAD' || !req.acceptsEncodings('gzip')) return send(body);
      res.setHeader('Content-Encoding', 'gzip');
      // headersSent turns true here, as with a plain send: src/hookBroker.ts
      // reads it to avoid answering twice.
      res.writeHead(res.statusCode);
      gzip(body, (err, out) => { if (err) res.destroy(err); else res.end(out); });
      return res;
    }) as typeof res.send;
    next();
  };
}

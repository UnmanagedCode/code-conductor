// Answers Node's http client accepts from an upstream but no proxy can pass on,
// as raw bytes, for the tests of both proxies over src/httpRelay.ts. Each body
// is unfinished and each connection stays open, so only the proxy can end it.

const body = 'x-upstream: leaked\r\ncontent-length: 1000\r\n\r\npart';

export const BAD_ANSWERS = {
  'a status below 100': `HTTP/1.1 099 Weird\r\n${body}`,
  'status 000': `HTTP/1.1 000 Zero\r\n${body}`,
  'a 101 that names no protocol': 'HTTP/1.1 101 Switching Protocols\r\nx-upstream: leaked\r\n\r\n',
  'a head that is not HTTP': `HTTP/1.1 200 OK\r\nbad name: x\r\n${body}`,
};
/** Bad only as the answer to a request that asked for no upgrade. */
export const UNASKED_101 = 'HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: other\r\nx-upstream: leaked\r\n\r\n';
/** A Trailer header is refused without a chunked body. */
export const TRAILER = {
  'a Trailer without a chunked body': `HTTP/1.1 200 OK\r\ntrailer: x-t\r\n${body}`,
  'a Trailer on an answer that has no body': 'HTTP/1.1 204 No Content\r\ntrailer: x-t\r\nx-upstream: leaked\r\n\r\n',
};

/** Runs `fn` and answers what was thrown outside it meanwhile. */
export async function uncaughtDuring(fn) {
  const seen = [];
  const on = (e) => seen.push(e);
  process.on('uncaughtException', on);
  try { await fn(); } finally { process.off('uncaughtException', on); }
  return seen;
}

/** `promise`, or a failure naming `label` when it has not settled in time. */
export function settles(promise, label, ms = 8000) {
  let timer;
  const late = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`${label}: no answer in ${ms} ms`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

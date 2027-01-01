// Valid answers whose Content-Disposition names a file in bytes beyond ASCII,
// before and after their Content-Length, for the tests of both proxies. Every
// string holds bytes (latin1), read from the socket: a client that parses the
// head hides what crossed the wire. Each says `connection: close`, as a server
// asked to close must, or the proxy would send its next request on it.
import net from 'node:net';
import assert from 'node:assert/strict';

const utf8 = (s) => Buffer.from(s).toString('latin1');
const NAMES = {
  'a Latin-1 name': 'caf\xe9.txt',
  'a CJK name': utf8('日本.txt'),
  // The low bytes of these characters' code points are LF and CR.
  'a CJK name that cut to its low bytes would break the line': utf8('上不.txt'),
};

/** Every answer: a label, its bytes, and the header line the browser must get. */
export function fileNameAnswers(status = '200 OK') {
  return Object.entries(NAMES).flatMap(([name, file]) => {
    const line = `content-disposition: attachment; filename="${file}"`;
    const length = 'content-length: 4';
    return [[length, line], [line, length]].map((order) => ({
      label: `${name}, ${order[0] === line ? 'before' : 'after'} the Content-Length`,
      bytes: `HTTP/1.1 ${status}\r\nconnection: close\r\n${order.join('\r\n')}\r\n\r\nbody`,
      line,
    }));
  });
}

/** The whole answer to a GET of `url` as it crossed the socket. */
export function socketAnswer(url, headers = ['Connection: close']) {
  const { hostname, port, host, pathname, search } = new URL(url);
  return new Promise((resolve, reject) => {
    let got = '';
    const socket = net.connect(port, hostname, () => { socket.write(`GET ${pathname}${search} HTTP/1.1\r\nHost: ${host}\r\n${headers.join('\r\n')}\r\n\r\n`); });
    socket.on('data', (d) => { got += d.toString('latin1'); });
    socket.on('error', reject);
    socket.on('close', () => resolve(got));
  });
}

/** `got` has the status, the header line byte for byte, no line break inside any line of its head, and the whole body. */
export function assertPassedOn(got, { label, line }, status = 200) {
  const end = got.indexOf('\r\n\r\n');
  const head = got.slice(0, end).split('\r\n');
  assert.match(head[0], new RegExp(`^HTTP/1\\.1 ${status} `), label);
  assert.deepEqual(head.filter(l => l.startsWith('content-disposition')), [line], label);
  assert.deepEqual(head.filter(l => /[\r\n]/.test(l)), [], label);
  assert.equal(got.slice(end + 4), 'body', label);
}

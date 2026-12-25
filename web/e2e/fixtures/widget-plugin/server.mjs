// Backend of the chat widget probe (web/e2e/harness/widgetPlugin.ts): one `ask`
// tool, the page it shows, and a page that draws the call's own `html` (auto.html).
// It keeps nothing: a page draws itself from the call and the replies cc hands it. The widget's path, fit and size come from the
// tool's arguments, so one plugin covers every case.
import http from 'node:http';
import { readFileSync } from 'node:fs';

const page = (file) => readFileSync(new URL(file, import.meta.url));
const PAGES = { '/widget/ask': page('./ask.html'), '/widget/auto': page('./auto.html') };

const json = (res, body) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  if (pathname === '/health') return json(res, { ok: true });
  if (PAGES[pathname]) {
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
    return res.end(PAGES[pathname]);
  }
  if (pathname === '/api/mcp' && req.method === 'POST') {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { arguments: a, widgetVersion } = JSON.parse(raw);
    const { question, path = '/widget/ask', fit = 'stretch', width, height = 90 } = a;
    const text = `Asked the user: ${question} The answer arrives as their next message.`;
    return json(res, widgetVersion === 1 ? { text, widget: { version: 1, path, title: question, fit, width, height } } : { text });
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{"error":"not found"}');
}).listen(Number(process.env.PORT ?? 0), '127.0.0.1');

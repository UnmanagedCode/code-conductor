import { humanizeDuration } from '../duration.ts';
import { validateToolsReport, type PluginMcpTool } from './manifest.ts';
import { errMsg } from '../../shared/basics.ts';

// A dynamic-tools plugin's report: `GET http://127.0.0.1:<port><toolsEndpoint>`
// → HTTP 200 `{"tools": [ … ]}` (docs/plugins/tools.md → "Dynamic tools
// (reported by the backend)"). Fetched, bounded and validated here; the
// registry decides what a rejection does to the start.
//
// The reply is untrusted, and the parsed set is persisted and served to every
// session, so its size is capped while it is read — a `content-length` over the
// cap is refused up front, and the streamed byte count is enforced whatever
// the header said.
export const TOOLS_REPORT_MAX_BYTES = 512 * 1024;

// The rejection reasons this module produces itself, told apart from a
// transport failure in the catch below.
class ToolsReportRejected extends Error {}

// Resolves to the validated set or throws an Error whose message is the reason.
export async function fetchToolsReport({ port, endpoint, timeoutMs, runCodeMemberNames }: {
  port: number;
  endpoint: string;
  timeoutMs: number;
  runCodeMemberNames: readonly string[];
}): Promise<PluginMcpTool[]> {
  // One controller and one timer cleared in `finally` — not AbortSignal.any,
  // which leaks its listeners on Node 24.
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs);
  let text: string;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, { signal: ac.signal });
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      throw new ToolsReportRejected(`tools report answered HTTP ${res.status}`);
    }
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > TOOLS_REPORT_MAX_BYTES) {
      ac.abort();
      throw new ToolsReportRejected(`tools report exceeds TOOLS_REPORT_MAX_BYTES (${declared} bytes)`);
    }
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    if (res.body) {
      for await (const chunk of res.body) {
        bytes += chunk.byteLength;
        if (bytes > TOOLS_REPORT_MAX_BYTES) {
          ac.abort();
          throw new ToolsReportRejected(`tools report exceeds TOOLS_REPORT_MAX_BYTES (${bytes} bytes)`);
        }
        chunks.push(chunk);
      }
    }
    text = Buffer.concat(chunks).toString('utf8');
  } catch (e) {
    if (e instanceof ToolsReportRejected) throw e;
    if (timedOut) throw new Error(`tools report timed out after ${humanizeDuration(timeoutMs)}`);
    throw new Error(`tools report unreachable: ${errMsg(e)}`);
  } finally {
    clearTimeout(timer);
  }
  let body: unknown;
  try { body = JSON.parse(text); }
  catch (e) { throw new Error(`tools report is not JSON: ${errMsg(e)}`); }
  const result = validateToolsReport(body, runCodeMemberNames);
  if ('errors' in result) throw new Error(`tools report invalid: ${result.errors.join('; ')}`);
  return result.tools;
}

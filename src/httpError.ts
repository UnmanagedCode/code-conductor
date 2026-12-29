// The statusCode-bearing Error the REST and MCP surfaces consume.
//
// The express error handler (src/routes/errors.ts) picks the response code from
// `err.statusCode`, and `codeForStatus` (src/toolContent.ts) maps it to an MCP
// result's `code`. `extra` merges further fields onto the error for handlers
// that render more than a message, as src/plugins/proxy.ts does for a crashed or
// backed-off plugin. Construct it here rather than declaring a local copy.
export function httpError(
  statusCode: number,
  message: string,
  extra: Record<string, unknown> = {},
): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode }, extra);
}

// The message a REST error body carries — the trailing error middleware's and a
// streamed result line's (src/ndjsonAction.ts). `e` may be any thrown value;
// one without a string `message` reads 'internal error'.
export function errMessage(e: unknown): string {
  if (e && typeof e === 'object' && 'message' in e) {
    const m = (e as { message?: unknown }).message;
    if (typeof m === 'string') return m;
  }
  return 'internal error';
}

// A thrown error's `code` reaches the body only on a deliberate refusal — one that
// carries a `statusCode` (httpError, systemRefusal); a raw fs/OS errno stays internal.
export function errorBody(err: unknown): { error: string; code?: string } {
  const e = err as { statusCode?: unknown; code?: unknown } | null;
  const code = e && typeof e === 'object' && typeof e.statusCode === 'number' && typeof e.code === 'string' ? e.code : undefined;
  return { error: errMessage(err), ...(code !== undefined ? { code } : {}) };
}

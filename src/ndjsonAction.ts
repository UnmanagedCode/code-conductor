import type express from 'express';
import { errMessage } from './httpError.ts';

// Runs a long action that reports progress via onChunk and flips into
// streaming mode via onValidated.
// Before onValidated fires, a rejection goes to the trailing error middleware
// via `next`, which keeps the status codes of validation failures (404/409/400).
// After it fires, the response is already committed as 200 NDJSON, so success
// and failure each end in one terminal {type:'result', ...} line instead of an
// HTTP status.
export function streamNdjsonAction(res: express.Response, next: express.NextFunction, run: (onChunk: (phase: string, text: string) => void, onValidated: () => void) => Promise<unknown>): void {
  let streaming = false;
  const write = (obj: unknown) => { if (!res.writableEnded) res.write(`${JSON.stringify(obj)}\n`); };
  const onValidated = () => {
    streaming = true;
    res.setHeader('Content-Type', 'application/x-ndjson');
    res.setHeader('Cache-Control', 'no-store');
    res.flushHeaders();
  };
  const onChunk = (phase: string, text: string) => write({ type: 'chunk', phase, text });
  run(onChunk, onValidated).then(
    (result) => {
      if (streaming) { write({ type: 'result', ok: true, result }); res.end(); }
      else res.json(result);
    },
    (e) => {
      if (streaming) { write({ type: 'result', ok: false, error: errMessage(e), tail: (e as { tail?: unknown } | null)?.tail }); res.end(); }
      else next(e);
    },
  );
}

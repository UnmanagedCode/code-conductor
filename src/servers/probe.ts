// One check of another cc: what answers at its address, and how many of its
// sessions wait on the user. Contract: docs/protocol/servers.md → States.

import type http from 'node:http';
import { BOOT_ID } from '../bootId.ts';
import { isRecord } from '../../shared/basics.ts';
import { deriveConductors } from '../../shared/conductors.ts';
import type { InstanceFields } from '../../shared/conductors.ts';
import { stripCounts } from '../../shared/needsYou.ts';
import { ALL_SCOPE } from '../../shared/topics.ts';
import type { ServerState, ServerStatus } from '../../shared/wireRows.ts';
import { isServerTimeout, openServerRequest, serverErrorDetail, serverTimeout } from './outbound.ts';
import { SERVER_TIMING, type ServerTiming } from './timing.ts';
import type { ServerAddress } from './store.ts';

const OUTDATED_DETAIL = 'This cc is too old to be shown here, or is still building its interface. Update that cc.';

export interface ProbeResult {
  state: Exclude<ServerState, 'checking'>;
  detail: string | null;
  /** Nothing came back in time, which is weaker evidence than a refusal (src/servers/monitor.ts). */
  timedOut: boolean;
}
export type CheckResult = ProbeResult & Pick<ServerStatus, 'waiting'>;

interface ReadOptions {
  agent?: http.Agent;
  timing?: ServerTiming;
  /** On performance.now()'s clock; the reads of one check share it. */
  deadline?: number;
}

const deadlineFrom = (timing: ServerTiming): number => performance.now() + timing.probeTimeoutMs;

// GET `path`; `body` is null unless the answer was a 200 within the size cap.
// Redirects are never followed.
function read(address: ServerAddress, path: string, { agent, timing = SERVER_TIMING, deadline = deadlineFrom(timing) }: ReadOptions): Promise<{ status: number; body: string | null }> {
  return new Promise((resolve, reject) => {
    const req = openServerRequest(address, { path, headers: { accept: 'application/json' }, agent, connectTimeoutMs: timing.connectTimeoutMs });
    const fail = (e: Error) => { clearTimeout(timer); reject(e); req.destroy(); };
    const timer = setTimeout(() => fail(serverTimeout(timing.probeTimeoutMs)), Math.max(0, deadline - performance.now()));
    req.on('error', fail);
    req.on('response', (res) => {
      res.on('error', fail);
      const status = res.statusCode ?? 0;
      const done = (body: string | null) => { clearTimeout(timer); resolve({ status, body }); };
      if (status !== 200) { done(null); req.destroy(); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > timing.probeMaxBytes) { done(null); req.destroy(); return; }
        chunks.push(chunk);
      });
      res.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
    });
    req.end();
  });
}

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/** What answers `GET /api/health` at `address`. Never throws. */
export async function probeServer(address: ServerAddress, opts: ReadOptions = {}): Promise<ProbeResult> {
  const result = (state: ProbeResult['state'], detail: string | null, timedOut = false): ProbeResult => ({ state, detail, timedOut });
  let answer: Awaited<ReturnType<typeof read>>;
  try { answer = await read(address, '/api/health', opts); }
  catch (e) { return result('unreachable', serverErrorDetail(e), isServerTimeout(e)); }
  const { status, body } = answer;
  if (status === 401 || status === 403) return result('login_refused', `HTTP ${status}`);
  // What a front answers while the cc behind it is down.
  if (status === 502 || status === 503 || status === 504) return result('unreachable', `HTTP ${status}`);
  if (status !== 200) return result('not_cc', `HTTP ${status}`);
  const health = parseJson(body);
  if (!isRecord(health) || health.app !== 'code-conductor' || typeof health.bootId !== 'string') return result('not_cc', "the answer is not a cc's");
  if (health.bootId === BOOT_ID) return result('self', 'this address is this cc itself');
  if (health.canBeServer !== true) return result('outdated', OUTDATED_DETAIL);
  return result('ok', null);
}

/** The number a server's own sidebar header shows as waiting on the user; null when it cannot be read. Never throws. */
export async function readWaiting(address: ServerAddress, opts: ReadOptions = {}): Promise<number | null> {
  try {
    const rows = parseJson((await read(address, '/api/instances', opts)).body);
    if (!Array.isArray(rows) || !rows.every(r => isRecord(r) && typeof r.status === 'string' && typeof r.project === 'string')) return null;
    const instances = rows as InstanceFields[];
    return stripCounts({ conductors: deriveConductors({ instances }).live, instances })[ALL_SCOPE].waiting;
  } catch { return null; }
}

/** One whole check, both reads under one deadline. Never throws. */
export async function checkServer(address: ServerAddress, { agent, timing = SERVER_TIMING }: Omit<ReadOptions, 'deadline'> = {}): Promise<CheckResult> {
  const opts = { agent, timing, deadline: deadlineFrom(timing) };
  const probe = await probeServer(address, opts);
  return { ...probe, waiting: probe.state === 'ok' ? await readWaiting(address, opts) : null };
}

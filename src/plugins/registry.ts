import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  projectsRoot, selfProjectDir, orchStoreRoot, listProjects, projectStoreDir,
  tryResolveProject, resolveProjectDir,
  readProjectRecord, writeProjectMeta, addWorkspace,
} from '../projects.ts';
import {
  readManifest, dynamicToolsEndpoint,
  type PluginManifest, type ReadManifestResult, type ManifestSource, type ResolvedPluginMcp,
} from './manifest.ts';
import { fetchToolsReport, isToolsReportUnreachable } from './toolsReport.ts';
import { httpError } from '../httpError.ts';
import { hostPlatform, type Platform } from '../platform/index.ts';
import { createSupervisor, httpOk, type ChildRuntime, type ChildExitInfo } from './supervisor.ts';
import {
  backendLogPaths, readLogTail, trimLog, LOG_MAX_BYTES, LOG_KEEP_BYTES, LOG_TAIL_BYTES, type LogTail,
} from './backendLog.ts';
import { createMcpBridge } from './mcpBridge.ts';
import { createContributions, type LookedUpEntry, type PluginPlacement } from './contributions.ts';
import { createPluginStore, pluginDataDir, type PersistedPluginRecord, type RuntimeRecord } from './store.ts';
import { buildPluginRow, type PluginRow } from './row.ts';
import { pidAlive, waitForPort } from './ports.ts';
import type { InstanceManagerLike } from '../instanceTypes.ts';
import type { WorktreeMeta } from '../worktrees.ts';
import { LOCAL_SYSTEM_ID, resolveSystem } from '../systems/registry.ts';
import type { System } from '../systems/system.ts';
import { errCode, errMsg } from '../../shared/basics.ts';

// Plugin registry — the single service layer behind the REST api
// (src/plugins/api.ts), the reverse proxy (src/plugins/proxy.ts) and MCP
// forwarding (src/plugins/mcpBridge.ts). Owns discovery, active-version
// resolution, lifecycle state and lazy starts. Two more composed collaborators
// own the rest:
// src/plugins/contributions.ts (conventions/roles/playbooks/claudePlugin roots, and the
// caches behind them) and src/plugins/store.ts (the persisted registry.json /
// runtime.json / exits.json / tools.json, their load-notice policy, and the adopt pass) — the
// matching public members point straight at them. A backend's stdout+stderr is a
// per-plugin log file (src/plugins/backendLog.ts), and every exit cc can observe
// is recorded durably in exits.json.
//
// activeVersion = {type:'main'} | {type:'worktree', name} — drives the
// supervisor cwd; the manifest is re-read from the active checkout on
// every start (id must match).
//
// Dynamic MCP tools (a manifest with `mcp.toolsEndpoint`): every start asks
// the backend for its tool set once it is ready, and counts as `ready` only
// once that report is accepted and cached in tools.json (learnTools). The set
// is fixed for the start's lifetime; the cached set is what lists while the
// backend is stopped. docs/plugins/tools.md → "Dynamic tools (reported by the
// backend)" is the contract.
//
// Stop ownership: a Stop, Disable or stopAll takes the plugin over from any
// start in flight (`preempt`). Each start attempt captures the plugin's start
// generation; preempt bumps it, fires the attempt's abort signal and retires
// its promise from the dedupe slot. The signal stops a child the supervisor
// has spawned but not yet returned, and ends every wait the attempt is in (the
// settle window, `git rev-parse`, the report fetch, the exit grace), so a
// superseded attempt settles promptly. `owns()` is checked after every await
// and before any visible write: a superseded attempt never writes status, tail,
// crash record, runtime record, the entry's manifest or tool cache again, and
// the next start waits for it to settle before spawning. Restart and a version
// switch do not preempt: they wait for the in-flight start, then stop and start.
//
// Restart semantics: adopt, don't drain. Children are detached process
// groups, so they survive the conductor's self-respawn; init() re-adopts
// any recorded child whose pid is alive and answering, else clears the
// record. Health monitoring is passive (child exit events, proxy upstream
// errors, on-demand probes) — no periodic poller (battery). The passive touches
// that see an ADOPTED child (one with no exit event) are: the boot adopt pass,
// the status() probe, a proxy upstream failure, and the ensureStarted fast path
// (every proxied request and MCP call). Each records a death it finds as a
// 'gone' exit; adoption, status() and the fast path also bump `lastAliveAt`
// when they find the pid alive, which bounds when a later-found death happened. The same touches trim an over-cap log.

const CRASH_LIMIT = 3;
const CRASH_WINDOW_MS = 60_000;
const BACKOFF_UNIT_MS = 1000;   // backoff = min(2^n, BACKOFF_CAP_UNITS) * unit
const BACKOFF_CAP_UNITS = 30;
// How long a report fetch that lost its connection waits for the spawned
// backend's exit event before reading the failure as a rejected report rather
// than a crash.
const REPORT_EXIT_GRACE_MS = 2000;
// Exported so server.ts can reuse the same literal for the conductor's own
// boot-time self-seed instead of duplicating it.
export const WORKSPACE_AUTO_ASSIGN = 'CC-Dev';

// First-class placement: an unassigned project joins the CC-Dev workspace
// (same primitives as set_project_workspace). Never overrides a workspace
// the user has deliberately assigned. Non-fatal — a failure here must never
// block discovery or enable.
async function autoAssignToCcDev(projectName: string): Promise<void> {
  try {
    const record = await readProjectRecord(projectName);
    if (record && record.workspace == null) {
      await writeProjectMeta(projectName, { workspace: WORKSPACE_AUTO_ASSIGN });
      await addWorkspace(WORKSPACE_AUTO_ASSIGN);
    }
  } catch (e) {
    console.warn(`plugins: workspace auto-assign for '${projectName}' failed: ${errMsg(e)}`);
  }
}

// A discovered plugin project: either usable (manifest + id) or broken
// (invalid/conflicting/incompatible manifest). `id` is null only for an
// invalid manifest that carried no id; `dir` stays '' for the synthetic rows
// describe()/list() build for registry entries whose project vanished (their
// dir is never read). `manifestSource` is optional only because those
// synthetic rows don't carry one (describeRow falls back to {type:'main'}).
interface PluginEntry {
  id: string | null;
  project: string;
  dir: string;
  // The System the plugin's project lives on, and which TARGET of it. A plugin
  // is discovered wherever its project is, but two of its capabilities are
  // LOCAL-ONLY (a backend is a process cc talks to on a local port; a
  // `--plugin-dir` root must be an absolute local directory), so every consumer
  // needs to know. The target comes with it because a fragment body is only a
  // file together with the machine it is on.
  system: string;
  remoteId: string | null;
  manifest: PluginManifest | null;
  manifestSource?: ManifestSource;
  discoveryState: 'ok' | 'invalid' | 'incompatible' | 'conflict';
  errors: string[];
  // Non-fatal manifest findings; empty unless the entry is `ok`.
  warnings: string[];
}

// The slice of a PluginEntry that active-version resolution reads. Named
// separately so the accessors injected into collaborators (which declare their
// own narrow entry shapes) stay assignable without importing PluginEntry.
//
// It carries NEITHER `dir` NOR `system`: both are stamped once per rescan, and a
// placement read from that copy is the defect card 2026-0263 fixed. Where a
// checkout actually is comes from resolvePlacement below.
type VersionedEntry = { id: string | null; project: string };

type PluginRuntimeStatus = 'stopped' | 'starting' | 'ready' | 'crashed' | 'failed';

interface RuntimeState {
  status: PluginRuntimeStatus;
  crashTimes: number[];
  backoffUntil: number;
  startPromise: Promise<PluginRow | null> | null;
  // Stop ownership (see the header): the start generation preempt() bumps, the
  // current attempt's abort controller, and the superseded attempts a new
  // start waits out.
  gen: number;
  abort: AbortController | null;
  draining: Promise<void>;
  tail: string | null;
  adopted: boolean;
  // Last passive touch that saw the pid alive (in memory only: a boot-time
  // death therefore reports null, bounded by startedAt alone).
  lastAliveAt: string | null;
  // Log-size check bookkeeping: when it last ran and whether a trim is in flight.
  lastLogCheck: number;
  trimming: boolean;
}

// The ensureStarted fast path runs on every proxied request; its log-size check
// is a timestamp compare against this.
const LOG_CHECK_MIN_MS = 60_000;

export function createPluginHost(opts: {
  instances?: InstanceManagerLike | null;
  _crashWindowMs?: number;
  _backoffUnitMs?: number;
  _supervisorOpts?: Omit<Parameters<typeof createSupervisor>[0], 'onExit' | 'onChildExit' | 'platform'>;
  _logMaxBytes?: number;
  _logKeepBytes?: number;
  _logCheckMinMs?: number;
  _reportExitGraceMs?: number;
  // Test seams at the points a Stop can land inside a start. Each is awaited
  // there, except exitGraceStarted, which runs as the exit grace begins.
  _seams?: {
    afterReadManifest?: (id: string) => void | Promise<void>;
    afterCrashClear?: (id: string) => void | Promise<void>;
    exitGraceStarted?: (id: string) => void | Promise<void>;
    beforeToolsCommit?: (id: string) => void | Promise<void>;
    afterToolsWrite?: (id: string) => void | Promise<void>;
    afterRejectStop?: (id: string) => void | Promise<void>;
  };
  platform?: Platform;
} = {}) {
  const {
    instances = null,
    _crashWindowMs = CRASH_WINDOW_MS,
    _backoffUnitMs = BACKOFF_UNIT_MS,
    _supervisorOpts = {},
    _logMaxBytes = LOG_MAX_BYTES,
    _logKeepBytes = LOG_KEEP_BYTES,
    _logCheckMinMs = LOG_CHECK_MIN_MS,
    _reportExitGraceMs = REPORT_EXIT_GRACE_MS,
    _seams = {},
    platform = hostPlatform,
  } = opts;
  // Discovery catalog: rebuilt by rescan(). `entries` keeps every
  // manifest-bearing dir (including invalid ones, for listing); `byId`
  // indexes only usable ids (states ok/conflict).
  let entries: PluginEntry[] = [];
  let byId = new Map<string, PluginEntry>();
  // The third piece of that same catalog: projects the LAST COMPLETED scan
  // could not resolve through their System, keyed by project name, valued with
  // the resolver's own reason. Read by discoveryDegraded() and by the
  // store-only row; swapped in with `entries`/`byId`.
  let unreachableAtScan = new Map<string, string>();

  // In-memory runtime per id: status stopped|starting|ready|crashed|failed,
  // crash bookkeeping for backoff, the in-flight start dedupe promise, and
  // the last crash tail for 503 bodies.
  const rt = new Map<string, RuntimeState>();

  let serverPort: number | null = null;
  let initPromise: Promise<void> | null = null;
  let initedFor: string | null = null; // projectsRoot() the current state was built for (test roots swap)

  // Convention/role/claudePlugin contributions live in their own collaborator;
  // the registry hands it narrow accessors over its discovery + persisted state
  // and keeps no cache of its own. Declared before its first use — the injected
  // accessors are hoisted `function` declarations, and nothing runs during
  // construction.
  const contributions = createContributions({ ensureInit, contributingEntries, resolvePlacement, discoveryDegraded, lookupEntry });
  // Persisted state, loaded by init(). Every registry.json write signals the
  // contributions cache from the store's single save path.
  const store = createPluginStore({ onRegistryChange: () => contributions.noteRegistryChange(), _afterToolsWrite: _seams.afterToolsWrite });

  const supervisor = createSupervisor({
    onExit: handleChildExit,
    // Every observed exit of a child this host spawned, whatever settled it.
    onChildExit: (id: string, info: ChildExitInfo) => {
      void store.recordExit(id, { ...info, how: 'exit', lastAliveAt: null });
    },
    platform,
    ..._supervisorOpts,
  });

  function runtimeState(id: string): RuntimeState {
    let s = rt.get(id);
    if (!s) { s = { status: 'stopped', crashTimes: [], backoffUntil: 0, startPromise: null, gen: 0, abort: null, draining: Promise.resolve(), tail: null, adopted: false, lastAliveAt: null, lastLogCheck: 0, trimming: false }; rt.set(id, s); }
    return s;
  }

  // ── init / discovery ────────────────────────────────────────────────
  // Memoized per projectsRoot() — but NOT on rejection: caching a rejected
  // promise here would mean one transient init failure (e.g. a boot-time
  // EMFILE/EIO inside adoptRunning()) permanently poisons every subsequent
  // plugin-host call for the life of the process, with no retry. The `.catch`
  // clears `initPromise` before rethrowing so the NEXT call reinitializes;
  // it does not swallow or alter the rejection itself.
  function ensureInit(): Promise<void> {
    if (initPromise && initedFor === projectsRoot()) return initPromise;
    initedFor = projectsRoot();
    rt.clear();
    initPromise = (async () => {
      await store.load();
      await rescanInternal();
      await adoptRunning();
    })().catch(e => { initPromise = null; throw e; });
    return initPromise;
  }

  async function rescanInternal(): Promise<void> {
    contributions.invalidate();
    const projects = await listProjects();
    const found: Array<{ project: string; dir: string; system: string; remoteId: string | null; result: Exclude<ReadManifestResult, null>; manifestSource: ManifestSource }> = [];
    // Built locally and swapped in below, like `next`/`nextById` — never
    // filled in place. The two halves of the discovery state must flip
    // together: invalidate() above lets a conventions() call land inside this
    // scan's window, and what it must see there is the PREVIOUS scan's `byId`
    // and the PREVIOUS scan's unreachable set, which are a consistent pair
    // describing one catalog. An in-place map is empty at that moment while
    // the resolution failure is already known — the reverse of the guarantee
    // this exists to add — and a scan that throws part-way would leave a
    // half-built answer standing instead of the last complete one.
    const unreachable = new Map<string, string>();
    for (const p of projects) {
      // Through the project's System. A project whose system cannot be reached
      // contributes no plugin — and, critically, does NOT fall back to reading
      // cc's own disk at the same path, which would register whatever happens
      // to sit there as this project's plugin.
      const { system, unreachable: reason } = await tryResolveProject(p.name);
      if (!system) {
        console.warn(`plugins: skipped '${p.name}' — ${reason}`);
        // `reason` is `string | null` and the pair tryResolveProject returns is
        // not a discriminated union, so TS does not narrow it here — the
        // fallback is required, not defensive.
        unreachable.set(p.name, reason ?? 'unknown error');
        continue;
      }
      let result = await readManifest(system, p.path);
      let manifestSource: ManifestSource = { type: 'main' };
      // Bootstrap fallback: a project whose main checkout has NO manifest
      // file at all may still be a plugin-in-progress living in an unmerged
      // worktree (first-time plugin-ification). A present-but-invalid main
      // manifest keeps its `invalid` state — never masked by a worktree.
      if (result === null) {
        const fallback = await worktreeManifestFallback(system, p.name);
        if (fallback) ({ result, manifestSource } = fallback);
      }
      if (result === null) continue;
      found.push({ project: p.name, dir: p.path, system: system.id, remoteId: system.remoteId, result, manifestSource });
    }
    // Every discovered plugin project (valid, invalid, or conflicting
    // manifest — being discovered at all is what matters here) joins
    // CC-Dev if it isn't assigned anywhere yet. Runs on every rescan/boot;
    // the workspace==null guard inside makes repeats a no-op.
    for (const f of found) {
      await autoAssignToCcDev(f.project);
    }
    // Deterministic conflict resolution: first alphabetical project wins.
    found.sort((a, b) => a.project.localeCompare(b.project));
    const next: PluginEntry[] = [];
    const nextById = new Map<string, PluginEntry>();
    for (const f of found) {
      const { result, manifestSource } = f;
      if ('errors' in result) {
        next.push({
          id: result.id ?? null, project: f.project, dir: f.dir, system: f.system, remoteId: f.remoteId,
          manifest: null, manifestSource,
          discoveryState: result.incompatible ? 'incompatible' : 'invalid',
          errors: result.errors, warnings: [],
        });
        continue;
      }
      const m = result.manifest;
      const existing = nextById.get(m.id);
      if (existing) {
        next.push({ id: m.id, project: f.project, dir: f.dir, system: f.system, remoteId: f.remoteId, manifest: m, manifestSource, discoveryState: 'conflict', errors: [`duplicate id '${m.id}' — already provided by project '${existing.project}'`], warnings: [] });
        continue;
      }
      const entry: PluginEntry = { id: m.id, project: f.project, dir: f.dir, system: f.system, remoteId: f.remoteId, manifest: m, manifestSource, discoveryState: 'ok', errors: [], warnings: result.warnings };
      next.push(entry);
      nextById.set(m.id, entry);
    }
    entries = next;
    byId = nextById;
    unreachableAtScan = unreachable;
  }

  // First VALID manifest among the project's worktrees, in sorted-name order.
  // Reads the worktree store metadata directly (no git spawns — this runs
  // for every manifest-less project on every rescan); a stale entry's
  // worktreePath has no manifest and is skipped.
  async function worktreeManifestFallback(system: System, projectName: string): Promise<{ result: Exclude<ReadManifestResult, null>; manifestSource: ManifestSource } | null> {
    const wtDir = path.join(projectStoreDir(projectName), 'worktrees');
    let names: string[];
    try { names = (await fs.readdir(wtDir)).sort((a, b) => a.localeCompare(b)); }
    catch (e) { if (errCode(e) === 'ENOENT') return null; throw e; }
    if (names.length === 0) return null;
    const { readWorktreeMeta } = await import('../worktrees.ts');
    for (const name of names) {
      const meta = await readWorktreeMeta(projectName, name).catch(() => null);
      if (!meta?.worktreePath) continue;
      const result = await readManifest(system, meta.worktreePath);
      if (result && !('errors' in result)) {
        return { result, manifestSource: { type: 'worktree', name } };
      }
    }
    return null;
  }

  // Adopt-don't-drain: a recorded child whose pid is alive and answering on
  // its recorded port is adopted as ready; anything else is cleared.
  // The store owns the record pruning + its single write; the liveness test and
  // the lifecycle mutation stay here, where the discovery catalog and the
  // runtime state live. The predicate's && order is load-bearing: probeAnswers
  // does real I/O with a 1 s timeout, so it must stay last.
  async function adoptRunning(): Promise<void> {
    const adopted = await store.adopt({
      isAdoptable: async (id, rec) => {
        // A dead pid died while no cc was watching: record it before the adopt
        // pass prunes the runtime record. A live record that is merely not
        // adoptable (disabled, undiscovered, not answering) is cleared unrecorded.
        if (!pidAlive(rec.pid)) {
          await store.recordExit(id, goneRecord(rec, null));
          await tailFromLog(id);
          return false;
        }
        const entry = byId.get(id);
        return store.isEnabled(id) && !!entry && await probeAnswers(rec.port, entry.manifest);
      },
    });
    for (const id of adopted) {
      const s = runtimeState(id);
      s.adopted = true;
      s.lastAliveAt = new Date().toISOString();
      const manifest = byId.get(id)?.manifest;
      const rec = store.runtimeRecord(id);
      if (manifest && rec && dynamicToolsEndpoint(manifest)) refreshAdoptedTools(id, rec, manifest);
      else s.status = 'ready';
    }
  }

  // An adopted dynamic-tools backend is asked for its set again — in the
  // BACKGROUND. ensureInit gates every tools/list (core tools included), so a
  // hung backend must never hold it: init() returns at once and the cached set
  // lists meanwhile. The refresh IS the plugin's start: status `starting`, its
  // promise installed as `startPromise`, so ensureStarted callers (tool calls,
  // proxied requests) wait for it through doStart's dedupe and then run against
  // the refreshed set; autoStartAll, restart and setActiveVersion already treat
  // `starting` that way.
  function refreshAdoptedTools(id: string, rec: RuntimeRecord, manifest: PluginManifest): void {
    const s = runtimeState(id);
    s.status = 'starting';
    const attempt = newAttempt(id, false);
    const p = (async () => {
      await learnTools(id, rec, manifest, attempt);
      if (!attempt.owns()) throw supersededError(id);
      s.status = 'ready';
      s.tail = null;
      return describe(id);
    })();
    installStart(s, p, attempt);
    p.catch(e => console.warn(`plugins: refreshing ${id}'s tools after adoption failed: ${errMsg(e)}`));
  }

  // ── stop ownership ──────────────────────────────────────────────────
  interface StartAttempt {
    // This attempt still owns the plugin: no Stop, Disable or stopAll since it began.
    owns: () => boolean;
    signal: AbortSignal;
    // cc spawned this backend (it has an exit event), as opposed to adopting it.
    spawned: boolean;
  }

  function newAttempt(id: string, spawned: boolean): StartAttempt & { ac: AbortController } {
    const s = runtimeState(id);
    const gen = s.gen;
    const ac = new AbortController();
    s.abort = ac;
    return { owns: () => rt.get(id) === s && s.gen === gen, signal: ac.signal, spawned, ac };
  }

  // The dedupe slot holds `p` until it settles — and only `p`: a preempt may
  // have retired it and a newer start taken the slot.
  function installStart(s: RuntimeState, p: Promise<PluginRow | null>, attempt: { ac: AbortController }): void {
    s.startPromise = p;
    p.finally(() => {
      if (s.startPromise === p) s.startPromise = null;
      if (s.abort === attempt.ac) s.abort = null;
    }).catch(() => {});
  }

  function supersededError(id: string): Error {
    return httpError(409, `plugin '${id}' was stopped while starting`);
  }

  // A Stop, Disable or stopAll takes the plugin over: the in-flight start, if
  // any, is superseded — its report fetch aborted, its promise out of the
  // dedupe slot (a new start waits for it to settle, then spawns afresh).
  function preempt(id: string): void {
    const s = runtimeState(id);
    s.gen++;
    s.abort?.abort();
    s.abort = null;
    if (s.startPromise) {
      const old = s.startPromise;
      s.draining = Promise.all([s.draining, old.then(() => {}, () => {})]).then(() => {});
      s.startPromise = null;
    }
  }

  // Ask a dynamic-tools backend that just became ready (spawned, or adopted)
  // for its tool set, and commit it to the cache. Outcomes, checked against
  // the attempt's ownership at every resumption:
  //  - preempted (Stop, Disable, stopAll): 409, and nothing more is written —
  //    not status, not tail, not the cache (the commit is all or nothing under
  //    ownership, see commitReportedTools);
  //  - the spawned backend exited on its own: a crash, already recorded by
  //    handleChildExit with its tail — 502, never read as a stop or a bad report;
  //  - a rejected report: deterministic, so `failed` rather than a crash with
  //    backoff — the backend is stopped, the reason becomes the tail, the cached
  //    set is kept, 502.
  async function learnTools(id: string, rec: RuntimeRecord, manifest: PluginManifest, attempt: StartAttempt): Promise<void> {
    const endpoint = dynamicToolsEndpoint(manifest);
    if (!endpoint || !manifest.mcp) return;
    // Only handleChildExit clears this start's record while the attempt owns the plugin.
    const exitedOnItsOwn = () => store.runtimeRecord(id)?.pid !== rec.pid;
    const crashed = () => httpError(502, `plugin '${id}' failed to start`, { tail: runtimeState(id).tail });
    let tools;
    try {
      tools = await fetchToolsReport({
        port: rec.port, endpoint, timeoutMs: manifest.mcp.timeoutMs, signal: attempt.signal,
        runCodeMemberNames: (manifest.runCode?.members ?? []).map(m => m.name),
      });
    } catch (e) {
      if (!attempt.owns()) throw supersededError(id);
      // A broken connection may be the backend dying: its socket can close
      // before its exit event lands, so give that event the chance to decide.
      const exited = attempt.spawned && isToolsReportUnreachable(e) && !exitedOnItsOwn() ? supervisor.exited(id) : null;
      if (exited) {
        // Ends on the exit, the grace timer, or a Stop (the attempt's signal).
        let timer: NodeJS.Timeout | undefined;
        let onAbort = () => {};
        const stopped = new Promise<void>(resolve => {
          onAbort = resolve;
          if (attempt.signal.aborted) resolve();
          else attempt.signal.addEventListener('abort', onAbort, { once: true });
        });
        const grace = new Promise<void>(resolve => { timer = setTimeout(resolve, _reportExitGraceMs); });
        Promise.resolve(_seams.exitGraceStarted?.(id)).catch(err => console.warn(`plugins: exitGraceStarted seam failed: ${errMsg(err)}`));
        await Promise.race([exited, grace, stopped]);
        clearTimeout(timer);
        attempt.signal.removeEventListener('abort', onAbort);
        if (!attempt.owns()) throw supersededError(id);
      }
      if (exitedOnItsOwn()) throw crashed();
      const reason = errMsg(e);
      const tail = `tools report rejected: ${reason}`;
      console.warn(`plugins: ${id}'s ${tail}`);
      await stopInternal(id);
      await _seams.afterRejectStop?.(id);
      if (!attempt.owns()) throw supersededError(id);
      const s = runtimeState(id);
      s.status = 'failed';
      s.tail = tail;
      throw httpError(502, `plugin '${id}' failed to start: its tools report was rejected — ${reason}`, { tail });
    }
    if (!attempt.owns()) throw supersededError(id);
    if (exitedOnItsOwn()) throw crashed();
    await _seams.beforeToolsCommit?.(id);
    if (!await store.commitReportedTools(id, tools, attempt.owns)) throw supersededError(id);
    if (!attempt.owns()) throw supersededError(id);
    if (exitedOnItsOwn()) throw crashed();
  }

  // The tool set a plugin serves now: its manifest's static list, or the set
  // its backend last reported (none before the first report).
  function effectiveMcp(id: string, manifest: PluginManifest): ResolvedPluginMcp | null {
    const mcp = manifest.mcp;
    if (!mcp) return null;
    if ('tools' in mcp) return mcp;
    return { endpoint: mcp.endpoint, timeoutMs: mcp.timeoutMs, tools: store.reportedTools(id) ?? [] };
  }

  async function probeAnswers(port: number, manifest: PluginManifest | null | undefined): Promise<boolean> {
    if (!port) return false;
    if (manifest?.backend?.healthPath) return httpOk(port, manifest.backend.healthPath);
    try { await waitForPort(port, { timeoutMs: 1000, intervalMs: 200 }); return true; }
    catch { return false; }
  }

  // ── crash bookkeeping ───────────────────────────────────────────────
  function recordCrash(id: string, tail: string | null): void {
    const s = runtimeState(id);
    const now = Date.now();
    s.crashTimes = s.crashTimes.filter(t => now - t < _crashWindowMs);
    s.crashTimes.push(now);
    s.tail = tail ?? s.tail;
    if (s.crashTimes.length >= CRASH_LIMIT) {
      s.status = 'failed';
    } else {
      s.status = 'crashed';
      s.backoffUntil = now + Math.min(2 ** s.crashTimes.length, BACKOFF_CAP_UNITS) * _backoffUnitMs;
    }
  }

  // Supervisor exit callback. Pre-ready crashes ('crashed') are observed by
  // the in-flight doStart() poll — handling them here too would double-count.
  // Post-ready exits ('exited') have no watcher, so this is where they land.
  function handleChildExit(id: string, info: ChildRuntime): void {
    if (info.status !== 'exited') return;
    store.clearRuntimeDetached(id);
    recordCrash(id, `${info.error}\n${(info.output ?? '').slice(-2000)}`);
  }

  // The backend's own last log lines become the row's crash tail (when it wrote any).
  async function tailFromLog(id: string): Promise<void> {
    try {
      const log = await readLogTail(backendLogPaths(id).current, 2000);
      if (log.text.trim()) runtimeState(id).tail = log.text;
    } catch (e) { console.warn(`plugins: could not read ${id}'s backend log: ${errMsg(e)}`); }
  }

  // The exit record of a backend cc did not spawn and found dead: its exit code
  // and signal are unknowable (cc is not its parent), so both are null.
  function goneRecord(rec: RuntimeRecord, lastAliveAt: string | null) {
    return {
      pid: rec.pid, startedAt: rec.startedAt, at: new Date().toISOString(), how: 'gone' as const,
      code: null, signal: null, stopRequested: false, lastAliveAt,
    };
  }

  // A dead child discovered passively (status probe, proxy upstream error,
  // ensureStarted on an adopted child). Idempotent per death: only the
  // transition out of `ready` counts, so a toucher that checked `ready` before
  // an await (status() parked in its probe) and arrives after another has
  // flipped the state does nothing — a second recordCrash would count one death
  // twice toward `failed` and double the backoff. The flip happens before the
  // first await; the crash tail then becomes the backend's own last log lines. An
  // adopted child gets its 'gone' record here (a spawned child's exit event
  // records its own — guarding on `adopted` prevents a double record when a
  // probe sees the dead pid before that event lands).
  async function markDead(id: string, reason: string): Promise<void> {
    const s = runtimeState(id);
    if (s.status !== 'ready') return;
    const rec = store.runtimeRecord(id);
    const wasAdopted = s.adopted;
    const cleared = store.clearRuntimeDetached(id);
    recordCrash(id, reason);
    await tailFromLog(id);
    if (wasAdopted && rec) await store.recordExit(id, goneRecord(rec, s.lastAliveAt));
    // The runtime record is gone from disk before the death is reported, so a
    // host that starts right after (a cc restart) cannot adopt or re-record it.
    await cleared;
  }

  // Bounds a running backend's log on a passive touch (there is no timer). The
  // trim is fire-and-forget behind a per-id flag; `throttleMs` > 0 makes the
  // call a timestamp compare, for the ensureStarted hot path.
  function maybeTrimLog(id: string, throttleMs: number): void {
    const s = runtimeState(id);
    const now = Date.now();
    if (s.trimming || now - s.lastLogCheck < throttleMs) return;
    s.lastLogCheck = now;
    s.trimming = true;
    trimLog(backendLogPaths(id).current, { maxBytes: _logMaxBytes, keepBytes: _logKeepBytes })
      .catch(e => console.warn(`plugins: could not trim ${id}'s backend log: ${errMsg(e)}`))
      .finally(() => { s.trimming = false; });
  }

  // ── lookups ─────────────────────────────────────────────────────────
  function requireEntry(id: string): PluginEntry {
    const entry = byId.get(id);
    if (entry) return entry;
    // byId indexes only usable ids — a known-but-unusable manifest still
    // deserves a 409 with its errors rather than a bare 404.
    const broken = entries.find(e => e.id === id);
    if (broken) throw httpError(409, `plugin '${id}' is not usable (${broken.discoveryState}): ${broken.errors.join('; ')}`);
    throw httpError(404, `unknown plugin '${id}'`);
  }

  function requireEnabled(id: string): PluginEntry {
    const entry = requireEntry(id);
    if (!store.isEnabled(id)) throw httpError(409, `plugin '${id}' is not enabled`);
    return entry;
  }

  // A persisted worktree activeVersion can outlive the worktree itself
  // (deleted via removeWorktree, or its store entry pruned). Detect that
  // here — the one place both describeRow (status) and resolveCwd (start)
  // read activeVersion — and self-heal back to main so neither has to
  // special-case staleness, and a plugin stuck on a dead worktree recovers
  // without hand-editing registry.json.
  async function reconcileActiveVersion(entry: VersionedEntry): Promise<{ activeVersion: ManifestSource; worktreeMeta: WorktreeMeta | null }> {
    const id = entry.id;
    const reg = id ? store.get(id) : undefined;
    const av = reg?.activeVersion ?? { type: 'main' };
    if (av.type !== 'worktree') return { activeVersion: av, worktreeMeta: null };
    // Never string-assemble worktree paths — resolve via the store metadata.
    const { getWorktree } = await import('../worktrees.ts');
    const meta = await getWorktree(entry.project, av.name);
    if (meta?.worktreePath) return { activeVersion: av, worktreeMeta: meta };
    // Reaching here means `av` came from a record, so `id` is non-null.
    if (id) await store.setActiveVersion(id, { type: 'main' });
    return { activeVersion: { type: 'main' }, worktreeMeta: null };
  }

  // The active version's cwd, given the checkout it is relative to. Pure, no
  // I/O — one copy, because resolveCwd, describeRow and resolvePlacement all
  // need it and three copies is three chances to disagree.
  function versionCwd(activeVersion: ManifestSource, worktreeMeta: WorktreeMeta | null, base: string): string {
    return activeVersion.type === 'worktree' && worktreeMeta ? worktreeMeta.worktreePath : base;
  }

  async function resolveCwd(entry: VersionedEntry & { dir: string }): Promise<string> {
    const { activeVersion, worktreeMeta } = await reconcileActiveVersion(entry);
    return versionCwd(activeVersion, worktreeMeta, entry.dir);
  }

  // The hoisted guard, and its safe direction is the OPPOSITE one: any failure
  // to see the store root reads as absent, which sends the classification to the
  // degrade branch. Deliberate rather than incidental — a root cc cannot see is
  // cc having lost its own bookkeeping, and answering "then every project is
  // unregistered" would drop every contribution in the catalog at once.
  async function storeRootPresent(): Promise<boolean> {
    try { await fs.stat(orchStoreRoot()); return true; }
    catch { return false; }
  }

  // WHERE A CONTRIBUTING PLUGIN'S CHECKOUT IS RIGHT NOW — resolved on every
  // read, never captured. A plugin's project can move between two rescans
  // (a target change, a delete, a system re-pointed at another machine) and
  // NOTHING tells this host about it, so a placement stamped at the last rescan
  // serves one tree's bytes as another's and reports the catalog healthy
  // (card 2026-0263).
  //
  // TWO ANSWERS:
  //
  //   'ok'           — resolved: the System to read through, the project dir,
  //                    and the active version's cwd.
  //   'unregistered' — no record names the project. That is authoritative and
  //                    entirely LOCAL, so the plugin simply contributes nothing
  //                    and the catalog stays healthy — a referencing project
  //                    regenerates without the slug instead of freezing until
  //                    someone presses Rescan.
  //
  // A THROW is what an unreachable system, unreadable worktree metadata or an
  // unreadable store root produces; the caller degrades the catalog, which
  // freezes writes rather than blanking them. The store-root guard is not
  // decoration: without it a vanished store root reads as "every project is
  // unregistered" and silently drops every contribution at once.
  async function resolvePlacement(entry: VersionedEntry): Promise<PluginPlacement> {
    const resolved = await resolveProjectDir(entry.project);
    if (!resolved) {
      if (await storeRootPresent()) return { kind: 'unregistered' };
      throw httpError(503, `project '${entry.project}' does not resolve and cc's own store root is not readable`);
    }
    const { activeVersion, worktreeMeta } = await reconcileActiveVersion(entry);
    const cwd = versionCwd(activeVersion, worktreeMeta, resolved.path);
    // THE CHECKOUT ITSELF, probed here and deliberately NOT in the resolver:
    // resolution is a record read, so a project whose tree is temporarily gone
    // (an unmounted volume, a checkout deleted out-of-band) still RESOLVES.
    // For a contributing plugin that is not the same as "contributes nothing" —
    // blanking a convention on a transient absence is the one direction this
    // design must not fail in — so it throws and the caller degrades.
    //
    // BOTH PATHS, AND `cwd` IS THE LOAD-BEARING ONE: every fragment and
    // scaffold body is read from the ACTIVE VERSION's cwd, which is the
    // worktree checkout whenever `activeVersion` is a worktree — the shape
    // `worktreeManifestFallback` and `enable`'s `defaultVersion` routinely
    // produce. A deleted worktree checkout is still reported by
    // `git worktree list --porcelain` (as `prunable`, not pruned), so
    // `reconcileActiveVersion` keeps a truthy `worktreePath` and a probe of the
    // main checkout alone passes on a perfectly healthy directory nothing is
    // being read from. `dir` is probed too: it is what `claudePluginDirs`
    // resolves its `--plugin-dir` roots against.
    for (const probe of cwd === resolved.path ? [resolved.path] : [resolved.path, cwd]) {
      if ((await resolved.system.stat(probe))?.kind !== 'dir') {
        throw httpError(404, `the checkout of project '${entry.project}' is not at ${probe}, `
          + `but cc still holds a record for it`);
      }
    }
    return { kind: 'ok', system: resolved.system, dir: resolved.path, cwd };
  }

  // ── lifecycle ───────────────────────────────────────────────────────
  async function enable(id: string): Promise<PluginRow | null> {
    await ensureInit();
    const entry = requireEntry(id);
    const prev = store.get(id);
    // A worktree-sourced plugin (manifest only in an unmerged worktree)
    // must default its active version to that worktree — the main checkout
    // has nothing to start.
    const defaultVersion: ManifestSource = entry.manifestSource?.type === 'worktree'
      ? { type: 'worktree', name: entry.manifestSource.name }
      : { type: 'main' };
    await store.upsert(id, {
      project: entry.project,
      enabled: true,
      activeVersion: prev?.activeVersion ?? defaultVersion,
      // Carried over: a re-enable (or a Library install's enable) must not
      // reset the flag a disable deliberately kept.
      autoStart: prev?.autoStart ?? false,
    });
    // A fragment edited while this plugin was disabled must not keep serving
    // its pre-edit body now that enable makes it contribute again.
    contributions.invalidate();
    // Manual re-enable is the recovery path out of `failed`.
    const s = runtimeState(id);
    if (s.status === 'failed' || s.status === 'crashed') { s.status = 'stopped'; s.crashTimes = []; s.backoffUntil = 0; }
    // The one exception to enable being start-neutral: a dynamic-tools plugin
    // cc holds no reported set for starts once, so its tools list from the
    // first tools/list on. A failed learning start never fails the enable —
    // the row carries the state and the tail.
    if (dynamicToolsEndpoint(entry.manifest) && !store.reportedTools(id) && entry.system === LOCAL_SYSTEM_ID) {
      await start(id).catch(e => console.warn(`plugins: learning ${id}'s tools on enable failed: ${errMsg(e)}`));
    }
    await autoAssignToCcDev(entry.project);
    return describe(id);
  }

  async function disable(id: string): Promise<PluginRow | null> {
    await ensureInit();
    if (!store.has(id)) throw httpError(404, `plugin '${id}' has no registry entry`);
    preempt(id);
    await stopInternal(id);
    await store.setEnabled(id, false);
    return describe(id);
  }

  // Deduped start: concurrent callers (proxy requests, MCP calls) share one
  // in-flight promise; it resolves once the child is ready or throws with
  // the crash tail.
  function doStart(id: string): Promise<PluginRow | null> {
    const s = runtimeState(id);
    if (s.startPromise) return s.startPromise;
    const attempt = newAttempt(id, true);
    const p = (async () => {
      // A superseded start settles before this one spawns: the two never run
      // the supervisor for one id at once.
      await s.draining;
      if (!attempt.owns()) throw supersededError(id);
      contributions.invalidate();
      const entry = requireEnabled(id);
      // BUCKET 3. A plugin backend is a long-lived process started in the
      // project dir, talking to cc on a LOCAL port. Crossing to a system needs
      // remote process lifecycle plus a port forwarded back here, neither of
      // which exists — so this is refused with its own code rather than started
      // in a directory that belongs to another machine. The row carries the same
      // code, so the UI hides the control instead of offering a button that
      // always fails.
      if (entry.system !== LOCAL_SYSTEM_ID) {
        throw httpError(
          501,
          `PLUGIN_BACKEND_LOCAL_ONLY: plugin '${id}' lives in project '${entry.project}' on system `
          + `'${entry.system}', and a plugin backend runs only on the machine cc runs on`,
        );
      }
      const cwd = await resolveCwd(entry);
      if (!attempt.owns()) throw supersededError(id);
      // Re-read the manifest from the active checkout — contributions follow
      // the running version, and a checkout that stopped being this plugin
      // must not start under its id.
      const result = await readManifest(await resolveSystem(entry.project), cwd);
      await _seams.afterReadManifest?.(id);
      if (!attempt.owns()) throw supersededError(id);
      if (!result) throw httpError(400, `no ${path.basename(cwd)}/conductor.plugin.json in the active checkout`);
      if ('errors' in result) throw httpError(400, `manifest in active checkout is invalid: ${result.errors.join('; ')}`);
      if (result.manifest.id !== id) throw httpError(400, `manifest id '${result.manifest.id}' in active checkout does not match plugin '${id}'`);
      // The manifest and the warnings read from it change together: the row's icon, category and warnings all come from this one read.
      entry.manifest = result.manifest;
      entry.warnings = result.warnings;
      // Not covered by the contributions.invalidate() at the top of this body:
      // the manifest is REASSIGNED here, ten lines later, and its `conventions`
      // list is exactly what conventions() reads.
      contributions.noteRegistryChange();
      const backend = result.manifest.backend;
      if (!backend) throw httpError(400, `plugin '${id}' has no backend to start`);

      s.status = 'starting';
      s.adopted = false;
      // Inject the conductor's *resolved* projects root + its own checkout dir
      // explicitly (not via inheritance): a plugin reads projectsRoot()'s
      // authoritative value even in the default case where the conductor's own
      // env never set PROJECTS_ROOT, and locates the conductor even when its
      // checkout lives outside projectsRoot(). The plugin's store data dir is
      // handed over the same way, keyed by the verified manifest id.
      const env: Record<string, string> = {
        PROJECTS_ROOT: projectsRoot(),
        CONDUCTOR_PROJECT_DIR: selfProjectDir(),
        CONDUCTOR_PLUGIN_DATA_DIR: pluginDataDir(id),
        ...(serverPort ? {
          CONDUCTOR_URL: `http://127.0.0.1:${serverPort}`,
          // The MCP server, anonymous and JSON by default
          // (docs/mcp-applications.md).
          CONDUCTOR_MCP_URL: `http://127.0.0.1:${serverPort}/mcp`,
        } : {}),
      };
      let rec;
      try { rec = await supervisor.start({ id, manifest: { backend }, cwd, env, log: backendLogPaths(id), signal: attempt.signal }); }
      catch (e) {
        if (!attempt.owns()) throw supersededError(id);
        // The spawn itself failed (e.g. the host shell cannot be resolved):
        // the same failure as a backend that never became ready.
        const tail = e instanceof Error ? e.message : String(e);
        await store.clearRuntime(id);
        await _seams.afterCrashClear?.(id);
        if (!attempt.owns()) throw supersededError(id);
        recordCrash(id, tail);
        throw httpError(502, `plugin '${id}' failed to start`, { tail });
      }
      if (!attempt.owns()) {
        // A stop that landed after supervisor.start returned found no record to kill.
        supervisor.stop({ id, pgid: rec.pgid });
        throw supersededError(id);
      }
      await store.recordStart(id, rec);

      const settled = await waitSettled(id, attempt);
      if (!attempt.owns()) throw supersededError(id);
      if (settled.status !== 'ready') {
        await store.clearRuntime(id);
        await _seams.afterCrashClear?.(id);
        if (!attempt.owns()) throw supersededError(id);
        const tail = settled.error ?? settled.output?.slice(-2000) ?? '';
        recordCrash(id, tail);
        throw httpError(502, `plugin '${id}' failed to start`, { tail });
      }
      // Still `starting` until the tools report is in: callers keep waiting on this promise.
      if (dynamicToolsEndpoint(result.manifest)) await learnTools(id, rec, result.manifest, attempt);
      if (!attempt.owns()) throw supersededError(id);
      s.status = 'ready';
      s.tail = null;
      return describe(id);
    })();
    installStart(s, p, attempt);
    return p;
  }

  // Persists the boot-time auto-start flag and nothing else: it starts and
  // stops nothing now. Refused for anything autoStartAll() could never start —
  // a plugin that is not enabled, has no backend, or lives on another system.
  async function setAutoStart(id: string, value: unknown): Promise<PluginRow | null> {
    await ensureInit();
    if (typeof value !== 'boolean') throw httpError(400, "'autoStart' must be a boolean");
    const entry = requireEnabled(id);
    if (!entry.manifest?.backend) throw httpError(400, `plugin '${id}' has no backend to start`);
    if (entry.system !== LOCAL_SYSTEM_ID) {
      throw httpError(
        501,
        `PLUGIN_BACKEND_LOCAL_ONLY: plugin '${id}' lives in project '${entry.project}' on system `
        + `'${entry.system}', and a plugin backend runs only on the machine cc runs on`,
      );
    }
    await store.setAutoStart(id, value);
    return describe(id);
  }

  // The boot pass: start every enabled plugin whose auto-start flag is on and
  // whose backend is neither running nor starting. Runs after ensureInit, so a
  // child adopted from runtime.json is already `ready` and is left alone, and a
  // lazy start that got there first is `starting`. Each start goes through
  // start(), the Start button's path; one failure blocks no other and never
  // rejects this call — doStart already records the crash on the row.
  async function autoStartAll(): Promise<{ started: string[]; failed: Array<{ id: string; error: string }> }> {
    await ensureInit();
    const targets = store.entries()
      .map(([id]) => id)
      .filter(id => store.autoStart(id) && store.isEnabled(id)
        && runtimeState(id).status !== 'ready' && runtimeState(id).status !== 'starting');
    const results = await Promise.allSettled(targets.map(id => start(id)));
    const started: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];
    results.forEach((r, i) => {
      const id = targets[i];
      if (r.status === 'fulfilled') { started.push(id); return; }
      const error = errMsg(r.reason);
      console.warn(`plugins: auto-start of '${id}' failed: ${error}`);
      failed.push({ id, error });
    });
    return { started, failed };
  }

  // Poll the supervisor runtime until readiness settles one way or the other.
  async function waitSettled(id: string, attempt: StartAttempt, { timeoutMs = 35_000 }: { timeoutMs?: number } = {}): Promise<ChildRuntime | { status: 'crashed'; error: string; output?: string }> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      // The caller re-checks ownership; a superseded start stops polling at once.
      if (!attempt.owns()) return { status: 'crashed', error: 'superseded' };
      const r = supervisor.runtime(id);
      if (!r) return { status: 'crashed', error: 'child record vanished' };
      if (r.status !== 'starting') return r;
      if (Date.now() >= deadline) return { status: 'crashed', error: 'readiness poll timed out', output: r.output };
      await new Promise(res => setTimeout(res, 50));
    }
  }

  async function start(id: string): Promise<PluginRow | null> {
    await ensureInit();
    requireEnabled(id);
    const s = runtimeState(id);
    if (s.status === 'ready') return describe(id);
    // Explicit start is a manual recovery action — clear crash history.
    s.crashTimes = []; s.backoffUntil = 0;
    if (s.status === 'failed' || s.status === 'crashed') s.status = 'stopped';
    return doStart(id);
  }

  // Kills the backend and drops its record, then reports `stopped` — all
  // synchronously, before any persistence is awaited, so no caller can see a
  // stopped backend as `starting` or `ready`. Ownership is the caller's:
  // stop/disable/stopAll preempt first; restart and a version switch wait for
  // the in-flight start instead.
  async function stopInternal(id: string): Promise<void> {
    const rec = store.runtimeRecord(id);
    const s = runtimeState(id);
    const wasAdopted = s.adopted;
    const lastAliveAt = s.lastAliveAt;
    let cleared: Promise<void> | null = null;
    if (rec) {
      supervisor.stop({ id, pgid: rec.pgid });
      cleared = store.clearRuntime(id); // drops the record synchronously, then writes
    }
    if (s.status !== 'failed') s.status = 'stopped';
    if (!rec) return;
    await cleared;
    // An adopted child has no exit event to carry this; a spawned one's does.
    if (wasAdopted) {
      await store.recordExit(id, {
        pid: rec.pid, startedAt: rec.startedAt, at: new Date().toISOString(), how: 'stopped',
        code: null, signal: null, stopRequested: true, lastAliveAt,
      });
    }
  }

  async function stop(id: string): Promise<PluginRow | null> {
    await ensureInit();
    if (!byId.get(id) && !store.has(id)) throw httpError(404, `unknown plugin '${id}'`);
    preempt(id);
    await stopInternal(id);
    return describe(id);
  }

  // The lazy-start gate used by the proxy and the MCP bridge. Resolves once
  // the plugin is ready (requests wait through the readiness poll window in `waitSettled`);
  // throws 503 when the plugin can't serve.
  async function ensureStarted(id: string): Promise<void> {
    await ensureInit();
    const entry = byId.get(id);
    if (!entry || !store.isEnabled(id)) throw httpError(404, `unknown or disabled plugin '${id}'`);
    const s = runtimeState(id);
    if (s.status === 'ready') {
      // An adopted child has no exit event: one kill(pid, 0), no I/O, tells
      // whether it is still there. A spawned child's event is authoritative.
      const rec = s.adopted ? store.runtimeRecord(id) : undefined;
      if (rec) {
        if (pidAlive(rec.pid)) s.lastAliveAt = new Date().toISOString();
        else await markDead(id, `process ${rec.pid} exited while adopted`);
      }
      if (s.status === 'ready') { maybeTrimLog(id, _logCheckMinMs); return; }
    }
    if (s.status === 'failed') {
      throw httpError(503, `plugin '${id}' is failed (${CRASH_LIMIT} crashes in ${Math.round(_crashWindowMs / 1000)}s) — re-enable or start it manually`, { status: 'failed', tail: s.tail });
    }
    if (s.status === 'crashed' && Date.now() < s.backoffUntil) {
      const retryAfter = Math.ceil((s.backoffUntil - Date.now()) / 1000);
      throw httpError(503, `plugin '${id}' crashed — restarting is backed off, retry in ${retryAfter}s`, { status: 'crashed', tail: s.tail, retryAfter });
    }
    await doStart(id);
  }

  // ── views ───────────────────────────────────────────────────────────
  function describe(id: string): Promise<PluginRow> | null {
    const entry = byId.get(id) ?? entries.find(e => e.id === id) ?? null;
    if (entry) return describeRow(entry);
    const reg = store.get(id);
    if (!reg) return null;
    return storeOnlyRow(id, reg);
  }

  // The row for a registry record with no discovery entry behind it — its
  // project/manifest vanished, OR its project simply did not resolve at the
  // last scan, which used to be reported as the former. ONE STRING covers both
  // resolution failures the scan can see (an unreachable System, and a remote
  // record with no systemPath): the resolver's own message is carried verbatim
  // and already distinguishes them in its text, and a wrapper naming a cause
  // would assert one cc has not established. Clause by clause it says only
  // what the `!system` branch knows — the project did not RESOLVE, so its
  // manifest was not read, and Rescan is the retry. It does not say the project
  // is present, does not say a box is down, and promises no transience.
  // `discoveryState` stays 'invalid': what the row's state should be is a
  // separate question.
  function storeOnlyRow(id: string, reg: PersistedPluginRecord): Promise<PluginRow> {
    const reason = unreachableAtScan.get(reg.project);
    return describeRow({
      id, project: reg.project, dir: '', system: LOCAL_SYSTEM_ID, remoteId: null,
      manifest: null, discoveryState: 'invalid',
      errors: [reason
        ? `project '${reg.project}' did not resolve at the last discovery scan, so its manifest was not read: ${reason}. Rescan to retry.`
        : 'project or manifest no longer present'],
      warnings: [],
    });
  }

  // Gathers the five owners the projection reads (discovery entry, persisted
  // record, runtime state, runtime record, resolved active version) and hands
  // them to the pure view-model in row.ts.
  async function describeRow(entry: PluginEntry): Promise<PluginRow> {
    const id = entry.id;
    const { activeVersion, worktreeMeta } = await reconcileActiveVersion(entry);
    // Pure, no I/O — hoisting it out of the staleness branch it used to sit in
    // costs nothing; the git spawn itself stays behind that branch, in row.ts.
    const cwd = versionCwd(activeVersion, worktreeMeta, entry.dir);
    const status = id ? runtimeState(id).status : 'stopped';
    const toolsPending = !!id && store.isEnabled(id) && !!dynamicToolsEndpoint(entry.manifest)
      && !store.reportedTools(id) && status !== 'ready' && status !== 'starting';
    return buildPluginRow({
      entry,
      reg: id ? store.get(id) ?? null : null,
      runtime: id ? runtimeState(id) : null,
      record: id ? store.runtimeRecord(id) ?? null : null,
      exits: id ? store.exits(id) : [],
      activeVersion,
      cwd,
      platform,
      toolsPending,
    });
  }

  async function list(): Promise<PluginRow[]> {
    await ensureInit();
    const rowPromises: Array<Promise<PluginRow>> = entries.map(describeRow);
    // Registry entries whose project/manifest vanished still deserve a row
    // (they hold state the user may want to disable).
    for (const [id, reg] of store.entries()) {
      if (!entries.some(e => e.id === id)) {
        rowPromises.push(storeOnlyRow(id, reg));
      }
    }
    return Promise.all(rowPromises);
  }

  async function rescan(): Promise<PluginRow[]> {
    await ensureInit();
    await rescanInternal();
    return list();
  }

  // Merged row + live probe: catches children that died silently (Doze,
  // OOM-kill) since the last event we saw.
  async function status(id: string): Promise<PluginRow | null> {
    await ensureInit();
    if (!byId.get(id) && !store.has(id)) throw httpError(404, `unknown plugin '${id}'`);
    const s = runtimeState(id);
    const rec = store.runtimeRecord(id);
    if (s.status === 'ready' && rec) {
      const entry = byId.get(id);
      const answers = await probeAnswers(rec.port, entry?.manifest);
      if (!answers && !pidAlive(rec.pid)) {
        await markDead(id, s.tail ?? `process ${rec.pid} died silently`);
      } else if (pidAlive(rec.pid)) {
        s.lastAliveAt = new Date().toISOString();
        maybeTrimLog(id, 0);
      }
    }
    return describe(id);
  }

  // Proxy hook: an upstream connection error may mean the child is gone.
  function reportUpstreamFailure(id: string): void {
    const rec = store.runtimeRecord(id);
    const s = rt.get(id);
    if (!rec || !s || s.status !== 'ready') return;
    if (!pidAlive(rec.pid)) {
      markDead(id, s.tail ?? `process ${rec.pid} died (upstream connection failed)`)
        .catch(e => console.warn(`plugins: recording ${id}'s death failed: ${errMsg(e)}`));
    }
  }

  // The tail of a backend's log file for GET /api/plugins/:id/log.
  async function backendLog(id: string, which: 'current' | 'previous'): Promise<LogTail> {
    await ensureInit();
    if (!byId.get(id) && !store.has(id)) throw httpError(404, `unknown plugin '${id}'`);
    return readLogTail(backendLogPaths(id)[which], LOG_TAIL_BYTES);
  }

  // Worktree-version activation: which checkout the supervisor cwd points
  // at. Guard: the target checkout must contain a valid manifest with a
  // matching id, else 400 and the previous state is kept. Restarts the
  // child when it was running so the switch takes effect immediately.
  async function setActiveVersion(id: string, v: unknown): Promise<PluginRow | null> {
    await ensureInit();
    const entry = requireEntry(id);
    if (!store.has(id)) throw httpError(409, `plugin '${id}' has no registry entry — enable it first`);
    const ver = v as { type?: unknown; name?: unknown } | null | undefined;
    let next: ManifestSource;
    if (ver?.type === 'main') {
      // Same pre-validation as the worktree target: the main checkout must
      // actually BE this plugin (a worktree-sourced plugin's main checkout
      // has no manifest until the worktree lands).
      const result = await readManifest(await resolveSystem(entry.project), entry.dir);
      if (!result) throw httpError(400, `the main checkout of '${entry.project}' has no conductor.plugin.json`);
      if ('errors' in result) throw httpError(400, `manifest in the main checkout is invalid: ${result.errors.join('; ')}`);
      if (result.manifest.id !== id) throw httpError(400, `manifest id '${result.manifest.id}' in the main checkout does not match plugin '${id}'`);
      next = { type: 'main' };
    } else if (ver?.type === 'worktree') {
      if (typeof ver.name !== 'string' || ver.name === '') throw httpError(400, "worktree version requires a 'name'");
      // A miss is a 404 listing the project's worktrees by exact name.
      const { requireWorktree } = await import('../worktrees.ts');
      const meta = await requireWorktree(entry.project, ver.name);
      const result = await readManifest(await resolveSystem(entry.project), meta.worktreePath);
      if (!result) throw httpError(400, `no conductor.plugin.json in worktree '${ver.name}'`);
      if ('errors' in result) throw httpError(400, `manifest in worktree '${ver.name}' is invalid: ${result.errors.join('; ')}`);
      if (result.manifest.id !== id) throw httpError(400, `manifest id '${result.manifest.id}' in worktree '${ver.name}' does not match plugin '${id}'`);
      // Persist the canonical name: reconcileActiveVersion re-resolves this
      // on load, and the GUI matches its option values on it.
      next = { type: 'worktree', name: meta.worktreeName };
    } else {
      throw httpError(400, "version must be {type:'main'} or {type:'worktree', name}");
    }
    await store.setActiveVersion(id, next);
    contributions.invalidate();
    const s = runtimeState(id);
    if (s.status === 'ready' || s.status === 'starting') {
      if (s.startPromise) await s.startPromise.catch(() => {});
      await stopInternal(id);
      await doStart(id);
    }
    return describe(id);
  }

  // Manual pick-up of new code in the active checkout: stop the running
  // child and start it again (re-reads the manifest + recomputes gitHead via
  // doStart/supervisor.start, same as setActiveVersion's restart branch).
  async function restart(id: string): Promise<PluginRow | null> {
    await ensureInit();
    requireEnabled(id);
    const s = runtimeState(id);
    if (s.status !== 'ready' && s.status !== 'starting') {
      throw httpError(409, `plugin '${id}' is not running`);
    }
    if (s.startPromise) await s.startPromise.catch(() => {});
    await stopInternal(id);
    return doStart(id);
  }

  // MCP forwarding lives in a composed collaborator; the registry only
  // hands it narrow accessors over its own state.
  const mcpBridge = createMcpBridge({
    instances,
    listMcpPlugins: () => [...byId.values()]
      .filter((e): e is PluginEntry & { id: string; manifest: PluginManifest } =>
        e.discoveryState === 'ok' && typeof e.id === 'string' && e.manifest !== null && e.manifest.mcp != null
          && store.isEnabled(e.id))
      .map(e => ({ id: e.id, mcp: effectiveMcp(e.id, e.manifest) })),
    ensureStarted,
    portFor: (id: string) => store.runtimeRecord(id)?.port ?? null,
    reportUpstreamFailure,
  });
  const toolsFor = () => mcpBridge.toolsFor();

  function runtimeInfo(id: string): { status: string; port: number | null } {
    const rec = store.runtimeRecord(id);
    const s = rt.get(id);
    return { status: s?.status ?? 'stopped', port: rec?.port ?? null };
  }

  // ── convention contributions ────────────────────────────────────────
  // The registry's half of the contributions collaborator: which plugins get to
  // contribute at all. Only enabled + `ok` plugins do — a crashed/disabled/
  // invalid plugin never surfaces its conventions, roles, playbooks or claudePlugin roots.
  // Stays here because it reads BOTH the discovery catalog and the persisted
  // records, neither of which the collaborator owns.
  function contributingEntries(): Array<PluginEntry & { id: string; manifest: PluginManifest }> {
    return [...byId.values()].filter((e): e is PluginEntry & { id: string; manifest: PluginManifest } =>
      e.discoveryState === 'ok' && typeof e.id === 'string' && e.manifest !== null && store.isEnabled(e.id));
  }

  // A plugin by id for the run_code module lookup. `byId` holds only `ok`
  // entries, so a duplicate-id loser is never returned; a broken row is found
  // by scanning `entries`. Enabled is store.isEnabled, never a row's field.
  function lookupEntry(id: string): LookedUpEntry | null {
    const ok = byId.get(id);
    if (ok && ok.manifest) {
      return { kind: 'ok', entry: { id, project: ok.project, manifest: ok.manifest, backend: !!ok.manifest.backend }, enabled: store.isEnabled(id) };
    }
    const bad = entries.find(e => e.id === id && e.discoveryState !== 'ok' && e.discoveryState !== 'conflict');
    return bad ? { kind: 'broken', state: bad.discoveryState, errors: bad.errors } : null;
  }

  // The registry's other half of that collaborator: did the LAST COMPLETED
  // scan fail to reach a project an ENABLED plugin lives in? A skipped project
  // contributes nothing for the whole life of that catalog, so a catalog built
  // over one is INCOMPLETE and must not be read as "that slug is confirmed
  // absent" (contributions.ts's conventions() seeds `degraded` with this).
  //
  // COMPUTED ON EVERY CALL, NEVER LATCHED INTO A BOOLEAN. The scan records only
  // which projects it could not reach; whether that still matters is a question
  // about the store, asked fresh each time. A stored flag would outlive the
  // reason for it — the same defect wearing the other hat.
  //
  // THE NARROWING IS SOUND, NOT MERELY QUIET. A project the store holds no
  // ENABLED record for contributes nothing to conventions() at all
  // (contributingEntries below filters on the same store.isEnabled), so its
  // absence from a scan cannot drop a line from any committed CONVENTIONS.md —
  // and flagging on it would freeze every referencing project over a project
  // that contributes nothing. Deliberately store.isEnabled(id) rather than
  // reg.enabled: identical data today, and calling the predicate the compose
  // path calls is what stops the two diverging later.
  //
  // AND THE CONVERSE, WHICH IS THE HONEST LIMIT: an enabled record does NOT
  // establish that the plugin would have contributed anything. The manifest is
  // exactly the file the scan never got to read — the project did not RESOLVE,
  // which is all cc has established, and which covers a box that is down and a
  // remote record with no systemPath alike — so for a project that does not
  // resolve, this flags a strict SUPERSET of what the compose path flags — see
  // the policy block above conventions() in contributions.ts (card 2026-0272).
  //
  // Both terms are read live, so neither can go stale into a MISSED degrade.
  // The one stale direction that exists — a deleted project's name reused by an
  // unrelated new one — over-flags, costing a freeze the next Rescan clears
  // rather than a rewrite.
  function discoveryDegraded(): boolean {
    if (unreachableAtScan.size === 0) return false;
    return store.entries().some(([id, reg]) => store.isEnabled(id) && unreachableAtScan.has(reg.project));
  }

  function setServerPort(p: number | null): void { serverPort = p; }

  // Test/shutdown teardown: kill every child this host started or adopted.
  // No `!initPromise` early return: a FAILED init still clears `initPromise`
  // to null (see ensureInit) but can leave the store's runtime records already
  // loaded with live backends from a previous process (store.load() runs before
  // rescanInternal()/adoptRunning()) — "never initialized" is no longer the only
  // reason `initPromise` can be null. The record set starts empty, so skipping
  // the await when init never ran is just as correct as awaiting it.
  async function stopAll(): Promise<void> {
    try { if (initPromise) await initPromise; } catch { /* init failed; stop whatever was already recorded */ }
    // Every id with a record or a runtime state: a start still before its
    // spawn has no record yet, and must not spawn after this.
    for (const id of new Set([...rt.keys(), ...store.runtimeIds()])) {
      preempt(id);
      try { await stopInternal(id); } catch { /* best-effort */ }
    }
  }

  return {
    init: ensureInit,
    list, rescan, enable, disable, start, stop, restart, status,
    ensureStarted, setActiveVersion, setAutoStart, autoStartAll, toolsFor, runtimeInfo,
    conventions: contributions.conventions,
    roles: contributions.roles,
    playbooks: contributions.playbooks,
    claudePluginDirs: contributions.claudePluginDirs,
    runCodeModule: contributions.runCodeModule,
    runCodeMembers: contributions.runCodeMembers,
    linkHandlers: contributions.linkHandlers,
    reportUpstreamFailure, setServerPort, stopAll, backendLog,
    notices: store.notices,
  };
}

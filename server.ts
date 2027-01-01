import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { WS_DEFLATE } from './src/compression.ts';
import type { RealClaudeLauncher } from './src/claudeLauncher.ts';
import { hostPlatform, type Platform } from './src/platform/index.ts';
import { buildRoutes } from './src/routes.ts';
import { restartStatusFor } from './src/restartStatus.ts';
import type { ServerRestartState } from './shared/wireRows.ts';
import type { RelaunchOptions } from './src/routes/admin.ts';
import { buildMcpRouter } from './src/mcp/server.ts';
import type { ProgressTiming } from './src/codeMode/ctx.ts';
import { createPlaybookGate } from './src/mcp/playbookGate.ts';
import type { WriteLease } from './src/eventLog.ts';

import { InstanceManager, sweepSessionTmpDirs } from './src/instances.ts';
import { sweepConventionSkillDirs } from './src/conventionSkills.ts';
import { sweepFuseSessions } from './src/systems/fuse/sweep.ts';
import { attachWsHub } from './src/wsHub.ts';
import { initCostTracking } from './src/costTracking.ts';
import { projectsRoot, orchStoreRoot, ensureSelfProjectWorkspace } from './src/projects.ts';
import { loadSessions } from './src/sessionStore.ts';
import { runMigrations } from './migrations/index.mjs';
import { checkClaudeReadiness, formatReadiness } from './src/health.ts';
import { createClaudeLoginFlow } from './src/claudeLogin.ts';
import { createClaudeAuthStatusReader } from './src/claudeAuthStatus.ts';
import { invalidateAccountUsage } from './src/accountUsage.ts';
import { sweepPendingArchive } from './src/pendingArchive.ts';
import { cleanupSessionsWithoutTranscripts } from './src/sessionCleanup.ts';
import { pruneUnrecordedTopicMembers } from './src/topics.ts';
import { ensureConductProject } from './src/conduct.ts';
import { regenerateAllProjectConventions } from './src/projectClaudeMd.ts';
import { createRunningRecorder } from './src/runningRecord.ts';
import { createPendingContinue } from './src/pendingContinue.ts';
import { prepareResumeBoot, startResumeLifecycle } from './src/resumeBoot.ts';
import { createPluginHost, WORKSPACE_AUTO_ASSIGN } from './src/plugins/registry.ts';
import { createPluginLibrary } from './src/plugins/library.ts';
import { buildPluginProxy } from './src/plugins/proxy.ts';
import { basePathMiddleware, parseBasePath, stripBasePath } from './src/basePath.ts';
import { pluginThemeRouter } from './src/pluginTheme.ts';
import { setPluginConventionsProvider } from './src/projectConventions.ts';
import { setPluginConductorConventionsProvider } from './src/conductorConventions.ts';
import { setPluginPlaybooksProvider } from './src/playbooks.ts';
import { setPluginRolesProvider, setLiveBackendsProvider } from './src/appSettings.ts';
import { warnIfNodeUnsupported } from './src/nodeEngines.ts';
import { WEB_ROOT, ensureWebBuild, servedPageCanBeServer, webBuildRunning, webHandler, webInputs } from './src/webBuild.ts';
import { bootCommitHookVars, bootSwapGuard, measureBootCommit, type BootCommit } from './src/bootCommit.ts';
import { setMergeHookVarsProvider } from './src/worktrees.ts';
import { hostSecurityHeaders } from './src/securityHeaders.ts';
import { createServerMonitor } from './src/servers/monitor.ts';
import { buildServerProxy } from './src/servers/proxy.ts';
import { createServerLinks } from './src/servers/links.ts';
import { LINK_PATH } from './src/servers/linkSession.ts';
import { createServerUplink } from './src/servers/uplink.ts';
import { onServersChanged } from './src/servers/store.ts';
import type { ServerTiming } from './src/servers/timing.ts';
import { createUpgradeOriginGuard } from './src/upgradeOrigin.ts';
import { createTerminalEndpoint } from './src/hostTerminal.ts';
import { takeRestartSupervisor } from './src/restartSupervisor.ts';
import { acquireRootLock, RootLockHeldError, RootLockUnreadableError, ROOT_LOCK_HELD_EXIT, type RootLock } from './src/rootLock.ts';
import { parseEntryArgs, ENTRY_SYNOPSIS } from './src/headless/args.ts';
import { headlessMain } from './src/headless/entry.ts';
import { replayMain, REPLAY_NO_LAUNCH } from './src/headless/replay.ts';
import type { HealthFocus } from './shared/focus.ts';
import type { UiMode } from './shared/uiMode.ts';
import { DEFAULT_PORT } from './src/env.ts';
import type { ServerFrame } from './shared/wsFrames.ts';

// The event-log lease of a server built without the projects-root lock.
const NO_ROOT_LOCK_LEASE: WriteLease = { check: () => 'this server holds no projects-root lock' };

// The child side of the plugin bridge, beside its parent side (plugins.ts).
const PLUGIN_BRIDGE = path.join(WEB_ROOT, 'src', 'features', 'views', 'pluginBridge.js');

// The shared mutable handle server.ts populates with the http server + wss once
// they exist (route handlers read them at request time). Structural match for
// src/routes/shared.ts's ServerCtx.
interface ServerCtx {
  server?: http.Server | null;
  wss?: WebSocketServer | null;
  stopServers?: () => void;
}

// `uiMode`: what GET /api/health advertises (shared/uiMode.ts); `interact`
// needs a focus cell. `launchless`: a `--replay` under `--ui view`, whose
// manager refuses every create().
export function createServer({ withInstances = true, claudeLauncher, platform = hostPlatform, webDistDir, relaunch, eventLogLease, codeModeTiming, serverTiming, restartStatus, basePath, uiMode = 'full', focus = null, launchless = false }: { focus?: HealthFocus | null; launchless?: boolean; uiMode?: UiMode; basePath?: string; restartStatus?: () => Promise<ServerRestartState>; withInstances?: boolean; claudeLauncher?: RealClaudeLauncher; platform?: Platform; webDistDir?: string; relaunch?: RelaunchOptions; eventLogLease?: WriteLease; codeModeTiming?: ProgressTiming; serverTiming?: ServerTiming } = {}) {
  if (uiMode === 'interact' && focus === null) throw new Error("--ui interact needs a focused session: only a headless run or a --replay has one");
  const app = express();
  app.disable('x-powered-by');
  app.use(hostSecurityHeaders());
  // CC_BASE_PATH: strip the hosting prefix before routing (src/basePath.ts); an
  // invalid value throws here, so start() fails loudly.
  const base = parseBasePath(basePath);
  app.use(basePathMiddleware(base));
  const instances = withInstances ? new InstanceManager({ claudeLauncher, platform, refuseCreates: launchless ? REPLAY_NO_LAUNCH : null }) : null;
  // Which backends live sessions are on — lets removeBackend refuse (409) rather
  // than delete a backend out from under a running/respawnable instance, whose next
  // relaunch would otherwise fall through to the real `claude`.
  setLiveBackendsProvider(instances ? () => instances.liveBackendUsage() : null);
  const pluginHost = withInstances ? createPluginHost({ instances, platform }) : null;
  const pluginLibrary = withInstances ? createPluginLibrary({ pluginHost, platform }) : null;
  // ── The provider wiring block ───────────────────────────────────────────
  //
  // The module-global provider setters converge here, and this is the only src
  // site that calls any of them: `setPluginConventionsProvider`
  // (src/projectConventions.ts), `setPluginConductorConventionsProvider`
  // (src/conductorConventions.ts), `setPluginPlaybooksProvider`
  // (src/playbooks.ts), `setPluginRolesProvider` and `setLiveBackendsProvider`
  // (both src/appSettings.ts). Measured, so a reader deciding to add another
  // doesn't have to re-derive it:
  //
  //  - They use divergent reset idioms — the conventions pair and the playbooks
  //    setter take `fn ?? default` with no runtime type guard; the appSettings pair takes
  //    `typeof fn === 'function'` plus a try/Array.isArray wrapper at the read.
  //  - They are process-wide ACROSS createServer() calls. A torn-down test
  //    server leaves its dead closure installed for the next importer; nothing
  //    resets them globally, only each test's own `finally`.
  //  - `instances.setClaudePluginDirsResolver` below is the instance-scoped
  //    shape and the target end state.
  //
  // Consolidating them into one `setHostProviders({…})` object was
  // considered and DECLINED: it is the same process-wide module-global state
  // under a new name, at ~40 mechanical test call sites across 8 files, for no
  // measurable win. The fix worth making is instance-scoping, not renaming.
  //
  // Enabled plugins contribute project conventions (each optionally carrying a
  // one-time scaffold facet) and conductor conventions through these providers
  // (the host is a runtime singleton, wired after construction).
  // `conventions()` is grouped by scope; `project` and `conductor` are routed
  // today (`workspace` isn't accepted yet — see manifest.ts). Both providers
  // below now share ONE memoized scan (see registry.ts's `conventions()`), so
  // keeping them as two providers costs nothing.
  // pluginHost and instances are set together (both derive from withInstances);
  // the && guard is what lets TS see that here.
  if (pluginHost && instances) {
    setPluginConventionsProvider(async () => (await pluginHost.conventions()).project);
    setPluginConductorConventionsProvider(async () => (await pluginHost.conventions()).conductor);
    // Plugin-owned roles are live-derived from enabled plugins (sync — a role
    // binding is inline in the manifest, no fragment file). This lets spawn
    // resolution recognise <plugin-id>/<slug> roles and drops them on disable.
    setPluginRolesProvider(() => pluginHost.roles());
    // Plugin-contributed playbook graphs join the definition catalog here, so
    // every governed call, resume and read tool sees them; disabling a plugin
    // drops them. Async: it awaits discovery, so a call at boot cannot see an
    // empty set and refuse a good binding.
    setPluginPlaybooksProvider(() => pluginHost.playbooks());
    // Enabled plugins' Claude Code plugin roots (skills et al.) → one
    // `--plugin-dir` per root at every claude launch. Resolved + validated
    // (a missing .claude-plugin/plugin.json warns + drops the flag) in
    // _doCreate and frozen on the Instance.
    instances.setClaudePluginDirsResolver(() => pluginHost.claudePluginDirs());
  }

  // serverCtx is a shared mutable handle so route handlers (POST
  // /admin/restart) can reach the http server + wss without those
  // existing at route-build time. Populated below once they do.
  const serverCtx: ServerCtx = {};
  // A hint to every /ws client.
  const broadcast = (frame: ServerFrame): void => {
    const msg = JSON.stringify(frame);
    for (const ws of serverCtx.wss?.clients ?? []) {
      if (ws.readyState === ws.OPEN) { try { ws.send(msg); } catch { /* ignore */ } }
    }
  };
  // The running record's writer, started by startResumeLifecycle once the port
  // is bound (src/resumeBoot.ts), and the resume banner's notices, whose every
  // change nudges each client to re-fetch /api/resume-notices.
  const runningRecorder = instances ? createRunningRecorder({ instances, platform }) : null;
  const pendingContinue = instances ? createPendingContinue({
    onChange: () => broadcast({ t: 'resume_notices' }),
  }) : null;
  // The user's other ccs: their status (/api/servers) and whether this cc, the portal, forwards to them (/servers/<id>/).
  // Some dial in, and are reached over their link (/api/servers/link).
  const serverLinks = createServerLinks({ timing: serverTiming });
  const serverMonitor = createServerMonitor({ timing: serverTiming, links: serverLinks });
  serverMonitor.onStatus(() => broadcast({ t: 'servers' }));
  // The other way round: the cc this one dials, so that one can show it.
  const serverUplink = createServerUplink({ timing: serverTiming, own: () => server.address() as AddressInfo });
  serverUplink.onStatus(() => broadcast({ t: 'servers' }));
  const stopServers = () => { serverLinks.stop(); serverUplink.stop(); };
  // ONE gate, shared by the MCP and REST routers: it holds the folded playbook
  // projection and records the manager's session stream into the event log, so
  // a second instance would double-append those and read a projection the
  // other router's writes never reach. It writes only while this server holds
  // the projects-root lock (src/eventLog.ts → WriteLease); `eventLogLease` is a
  // test seam, and a server built without the lock writes nothing, loudly.
  const rootLock = relaunch?.rootLock;
  const lease: WriteLease = eventLogLease ?? (rootLock ? { check: () => rootLock.writerCheck() } : NO_ROOT_LOCK_LEASE);
  const playbookGate = createPlaybookGate({ instances, lease });
  // Settings → Account's Claude login. Starting one drops the cached auth status
  // (the CLI can rewrite credentials at start); a success also drops the usage
  // cache, which would otherwise serve the previous account's usage.
  const claudeAuthStatus = createClaudeAuthStatusReader({ platform });
  const claudeLogin = createClaudeLoginFlow({
    platform,
    onStart: claudeAuthStatus.invalidate,
    onSuccess: () => { claudeAuthStatus.invalidate(); invalidateAccountUsage(); },
  });
  app.use('/api', buildRoutes({
    instances, serverCtx, relaunch, recorder: runningRecorder, pending: pendingContinue, pluginHost, pluginLibrary, playbookGate, capabilities: platform.capabilities,
    claudeLogin, claudeAuthStatus: claudeAuthStatus.get, restartStatus, uiMode, focus,
    canBeServer: () => servedPageCanBeServer(webDistDir), serverMonitor, serverUplink,
  }));
  app.use('/mcp', buildMcpRouter({ instances, pluginHost, playbookGate, capabilities: platform.capabilities, codeModeTiming }));
  const pluginProxy = buildPluginProxy({ pluginHost, basePath: base });
  app.use('/plugins', pluginProxy.handler);
  const serverProxy = buildServerProxy({ monitor: serverMonitor, basePath: base });
  app.use('/servers', serverProxy.handler);
  // Plugin pages load the bridge and the host theme (/pluginTheme.css + its
  // fonts) from here. Both are served from their sources, not the web build, so
  // they answer with no build in place.
  app.get('/pluginBridge.js', (_req, res) => res.sendFile(PLUGIN_BRIDGE));
  app.use(pluginThemeRouter());
  // The web UI at the root. `webDistDir` is for tests; it defaults to web/dist.
  app.use(webHandler(webDistDir ? { distDir: webDistDir } : {}));

  const server = http.createServer(app);
  // noServer + manual dispatch: every upgrade first passes the Origin check
  // (a cross-origin browser upgrade gets a 403 before any handler or plugin
  // child sees it), then the wsHub keeps /ws, /api/terminal opens a host
  // terminal for a plugin backend (src/hostTerminal.ts, which refuses ANY
  // Origin), plugin and other ccs' WebSockets pipe through their reverse
  // proxies, anything else is refused. (With noServer the ws lib never touches `server`, so no error
  // forwarding to guard against.)
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: WS_DEFLATE });
  const admitOrigin = createUpgradeOriginGuard();
  const terminalEndpoint = createTerminalEndpoint({ capabilities: platform.capabilities });
  server.on('upgrade', (req, socket, head) => {
    if (!admitOrigin(req, socket)) return;
    let pathname: string | null = null;
    const stripped = stripBasePath(base, req.url ?? '');
    if ('redirect' in stripped) { socket.destroy(); return; }
    req.url = stripped.url;
    try { pathname = new URL(req.url, 'http://placeholder').pathname; }
    catch { socket.destroy(); return; }
    if (pathname === '/ws') {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    } else if (pathname === LINK_PATH) {
      void serverLinks.handleUpgrade(req, socket, head);
    } else if (pathname === '/api/terminal') {
      terminalEndpoint.handleUpgrade(req, socket, head);
    } else if (pathname !== null && pathname.startsWith('/plugins/')) {
      pluginProxy.handleUpgrade(req, socket, head);
    } else if (pathname !== null && pathname.startsWith('/servers/')) {
      serverProxy.handleUpgrade(req, socket, head);
    } else {
      socket.destroy();
    }
  });
  if (instances) attachWsHub({ wss, instances });
  if (instances) initCostTracking(instances);
  serverCtx.server = server;
  serverCtx.wss = wss;
  serverCtx.stopServers = stopServers;
  server.on('close', () => claudeLogin.dispose());
  server.on('close', () => runningRecorder?.stop());
  server.on('listening', () => {
    const unsubscribe = onServersChanged(() => broadcast({ t: 'servers' }));
    server.on('close', unsubscribe);
    // A headless-family server shows one session and forwards nothing.
    if (focus !== null) return;
    serverLinks.start();
    serverMonitor.start();
    serverUplink.start();
  });
  server.on('close', () => { stopServers(); serverMonitor.stop(); });

  return { app, server, instances, wss, pluginHost, pluginLibrary, runningRecorder, pendingContinue, serverMonitor, serverLinks, serverUplink, stopServers };
}

// `listen` with retry-on-EADDRINUSE — the self-respawn restart path
// (POST /api/admin/restart → src/restart.ts) exits the parent and
// immediately spawns a replacement. The kernel can take a moment to
// release the listening socket, so the child polls until it can bind.
// Other listen errors (EACCES etc.) propagate on the first attempt.
async function listenWithRetry(server: http.Server, port: number, host: string, { tries = 40, delayMs = 100 } = {}) {
  for (let i = 0; i < tries; i++) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onErr = (e: Error) => { server.off('listening', onOk); reject(e); };
        const onOk = () => { server.off('error', onErr); resolve(); };
        server.once('error', onErr);
        server.once('listening', onOk);
        server.listen(port, host);
      });
      return;
    } catch (e) {
      if (errCode(e) !== 'EADDRINUSE' || i === tries - 1) throw e;
      process.stderr.write(`server: EADDRINUSE on port ${port}, retrying (${i + 1}/${tries})...\n`);
      await new Promise<void>(r => setTimeout(r, delayMs));
    }
  }
}

// The boot sweep of FUSE-union mounts a previous process left behind; skipped
// where the host cannot run the union. `sweep` is a parameter so a test can
// observe the call.
export async function sweepFuseLeftovers(platform: Platform, sweep: () => Promise<unknown> = sweepFuseSessions): Promise<void> {
  if (!platform.capabilities.fuseUnion) return;
  try { await sweep(); }
  catch (e) { console.warn('fuse sweep failed:', e); }
}

// What the entry block passes to start(), read from the environment. Only
// CC_SKIP_WEB_BUILD=1 turns the web build off (at boot and before a restart),
// and only CC_SKIP_DEPS_SYNC=1 the dependency install before a restart;
// tests/run.mjs sets both so the `node server.ts` children the suite spawns
// never build web/dist or install into the shared node_modules. Only the real
// entry captures the boot commit (src/bootCommit.ts) and hands it to merge
// hooks into its own checkout.
export function entryStartOptions(env: NodeJS.ProcessEnv): { port: number; host: string; buildWeb: boolean; syncDeps: boolean; recordBootCommit: boolean; basePath: string } {
  return {
    port: Number(env.PORT ?? DEFAULT_PORT),
    host: env.HOST ?? '127.0.0.1',
    buildWeb: env.CC_SKIP_WEB_BUILD !== '1',
    syncDeps: env.CC_SKIP_DEPS_SYNC !== '1',
    recordBootCommit: true,
    basePath: env.CC_BASE_PATH ?? '',
  };
}

const SERVER_ROOT = path.dirname(fileURLToPath(import.meta.url));

export async function start({
  port = DEFAULT_PORT, host = '127.0.0.1', platform = hostPlatform, buildWeb = true, syncDeps = true, webBuild,
  recordBootCommit = false, checkoutRoot = SERVER_ROOT, headless = false, launchless = false, basePath = '', uiMode = 'full',
}: {
  // `--ui` (src/headless/args.ts): what GET /api/health advertises.
  uiMode?: UiMode;
  // CC_BASE_PATH, raw: parsed (and refused when invalid) by createServer.
  basePath?: string;
  port?: number; host?: string; platform?: Platform; buildWeb?: boolean; syncDeps?: boolean; webBuild?: () => Promise<unknown>;
  // `checkoutRoot` is the checkout this server runs from; a test points it at a fixture.
  recordBootCommit?: boolean; checkoutRoot?: string;
  // A headless run (src/headless/): the restart route refuses.
  headless?: boolean;
  // A `--replay` under `--ui view` (src/headless/replay.ts): the boot starts no session, plugin backend or CLI probe.
  launchless?: boolean;
} = {}) {
  warnIfNodeUnsupported();
  // One server per projects root, taken BEFORE anything reads or rewrites the
  // root: a refused server must not consume the holder's restart manifests,
  // sweep its session-tmp dirs or FUSE mounts, or touch its plugins.
  const supervised = takeRestartSupervisor();
  const rootLock = await acquireRootLock({ storeDir: orchStoreRoot(), platform });
  try {
    return await startHolding(rootLock, { port, host, platform, buildWeb, syncDeps, webBuild, recordBootCommit, checkoutRoot, headless, launchless, supervised, basePath, uiMode });
  } catch (e) {
    rootLock.releaseSync();
    throw e;
  }
}

async function startHolding(rootLock: RootLock, {
  port, host, platform, buildWeb, syncDeps, webBuild, recordBootCommit, checkoutRoot, headless, launchless, supervised, basePath, uiMode,
}: {
  basePath: string; uiMode: UiMode;
  port: number; host: string; platform: Platform; buildWeb: boolean; syncDeps: boolean; webBuild?: () => Promise<unknown>;
  recordBootCommit: boolean; checkoutRoot: string; headless: boolean; launchless: boolean; supervised: boolean;
}) {
  // What this process runs, measured first: the boot below regenerates files
  // in every project, this checkout included. Never throws.
  let bootCommit: BootCommit | undefined;
  if (recordBootCommit) {
    bootCommit = await measureBootCommit(checkoutRoot);
    console.log(`boot commit: ${'sha' in bootCommit ? bootCommit.sha : `unknown — ${bootCommit.unknown}`}`);
  }
  const restartStatus = bootCommit && restartStatusFor({ checkoutRoot, boot: bootCommit });
  // Apply any pending on-disk migrations before we accept traffic. Each
  // migration is idempotent and a no-op on an already-migrated workspace,
  // so this is fast in steady state. A migration that throws aborts boot.
  await runMigrations({ root: projectsRoot() });
  // Diagnostic: log the resolved store path + archived count at boot so a
  // path-divergence reset (a relaunch with a different PROJECTS_ROOT/cwd
  // reading a *different*, empty store) is visible in the logs. Non-fatal.
  try {
    let n = 0;
    for (const rec of (await loadSessions()).byPublic.values()) n += rec.segments.filter(s => s.archived).length;
    const src = process.env.PROJECTS_ROOT ? 'PROJECTS_ROOT env' : 'default (repo parent)';
    console.log(`store: ${orchStoreRoot()} [${src}] — ${n} archived session(s)`);
  } catch { /* diagnostic only */ }
  // Archive the normal sessions a pending-archive.json lists, then remove
  // the file. No current path writes one; the sweep consumes a file a build
  // whose restart wrote it leaves behind on the restart into this one.
  try { sweepPendingArchive({ log: console }); }
  catch (e) { console.warn('pending-archive sweep failed:', e); }
  // Reclaim session-tmp directories a previous process left behind. They hold
  // redirected sessions' backgrounded-command output, and a KILLED orchestrator
  // runs none of the teardown paths that normally reap them. No session is live
  // yet, so every entry is dead by construction.
  try { await sweepSessionTmpDirs([]); }
  catch (e) { console.warn('session-tmp sweep failed:', e); }
  // Convention skill dirs (src/conventionSkills.ts), by the same argument.
  try { await sweepConventionSkillDirs([]); }
  catch (e) { console.warn('convention-skills sweep failed:', e); }
  // And every FUSE-union mount a previous process left behind, for the same
  // reason and by the same argument: an instance id is a fresh uuid per
  // process, so every record under systems/fuse/run/ is dead by construction.
  // This one is LOAD-BEARING rather than belt-and-braces — the synchronous
  // shutdown path every restart and shutdown ends with cannot run the (async)
  // mount teardown at all, so a mount and a root-owned daemon would otherwise
  // survive the orchestrator that created them.
  await sweepFuseLeftovers(platform);
  // Terminate every CLI the previous process left running (an unclean stop:
  // a CLI is not tied to cc's lifetime), before any instance exists, so no
  // session is respawned — and no conductor can resume a worker — while its
  // old CLI may still be writing the transcript. Every mode, headless included.
  await prepareResumeBoot({ platform, log: console });
  // Drop session records with no transcript left anywhere in their lineage
  // (pre-image: <store>/sessions.json.startup.bak). ORDER IS LOAD-BEARING: after
  // migrations and the pending-archive sweep (whose store write it queues behind), before
  // createServer() so no instance is live, and before startResumeLifecycle
  // unlinks pending-resume.json and running-sessions.json, which name the
  // sessions it must keep (as does pending-continue.json).
  try { await cleanupSessionsWithoutTranscripts({ log: console }); }
  catch (e) { console.warn('session cleanup failed:', e); }
  // Topic memberships of sessions no longer recorded (a reaped pristine
  // conductor, a record the cleanup above dropped). A failed load prunes nothing.
  try { await pruneUnrecordedTopicMembers({ log: console }); }
  catch (e) { console.warn('topic membership prune failed:', e); }
  // Every headless-family server tells the client which session to focus on; null until a root spawns.
  const focus: HealthFocus | null = headless ? { sessionId: null } : null;
  const { server, instances, wss, pluginHost, runningRecorder, pendingContinue } = createServer({ platform, restartStatus, basePath, uiMode, focus, launchless, relaunch: { flags: { buildWeb, syncDeps }, rootLock, headless, supervised } });
  // The two app-owned regenerations below both run here, before listen: neither
  // needs the bound port. (What DOES gate on ordering is called out at
  // regenerateAllProjectConventions further down.)
  // Ensure the hidden `.conduct` project dir exists (the cwd of every conductor
  // session) and that its CLAUDE.md imports the role doc. The doc ITSELF is
  // composed fresh and written by the pre-spawn materializer, not here, so
  // there is nothing to regenerate at boot.
  // Strictly non-fatal — the Conduct-dialog-open path re-ensures anyway.
  try { await ensureConductProject(); }
  catch (e) { console.warn('.conduct project ensure failed:', e); }
  // ORDERING CONSTRAINT — this call, and only this call, must run AFTER
  // createServer(), which wires the plugin convention providers. It composes
  // the PROJECT catalog, the one that carries an `extraProvider`
  // (setPluginConventionsProvider). Unwired, that provider is a no-op stub
  // returning [], and the failure is SILENT, not a throw: ensureProjectConventionsMd
  // computes `missing` from the catalog and filters those slugs out BEFORE
  // compose, so every plugin-namespaced slug is demoted to the
  // "> Convention unavailable: `<slug>`." note and that demoted body is WRITTEN
  // into each project's in-tree CONVENTIONS.md. Nothing errors; the corruption
  // is only visible in the files. Pinned by tests/boot-plugin-conventions-order.test.mjs.
  //
  // Only the PROJECT part of each file is at risk: the workspace conventions
  // folded into the same document compose from the WORKSPACE catalog, which
  // passes no extraProvider at all (see src/workspaceConventions.ts), so a
  // plugin-namespaced slug can never enter it.
  //
  // Regenerate every project's in-tree CONVENTIONS.md — the composed workspace
  // conventions plus whatever that project's own marker selects — so existing
  // projects pick up improved convention text. An unresolvable slug drops out
  // of the body (named in a note) while the rest still refreshes. The file is
  // left as-is only when the catalog is degraded and a marker slug is
  // unresolvable (can't tell "gone" from "temporarily unreachable"). Strictly
  // non-fatal, same as the ensure above.
  try { await regenerateAllProjectConventions({ log: console }); }
  catch (e) { console.warn('project CONVENTIONS.md regenerate failed:', e); }
  // Seed the conductor's own project into CC-Dev, same placement plugins get
  // on discovery — the conductor itself isn't a plugin so it never hits that
  // path. Once-per-boot; no-op if already assigned or self can't be found.
  try { await ensureSelfProjectWorkspace(WORKSPACE_AUTO_ASSIGN); }
  catch (e) { console.warn('self workspace seed failed:', e); }
  // Handed to merge hooks before listen, so no merge can land ahead of it.
  if (bootCommit) {
    setMergeHookVarsProvider(bootCommitHookVars({ checkoutRoot, boot: bootCommit, webBuildRunning }));
    server.on('close', () => setMergeHookVarsProvider(null));
  }
  await listenWithRetry(server, port, host);
  const addr = server.address();
  // listenWithRetry only resolves after the 'listening' event, so the bound
  // address is a TCP AddressInfo (never the string/pipe form). Guard fail-closed
  // anyway — this is a boot-fatal invariant, not something to limp past.
  if (!addr || typeof addr === 'string') throw new Error(`server.listen bound to unexpected address: ${addr}`);
  // Instance subprocesses need the actual bound port to construct the
  // PreToolUse http hook URL — feed it back into the manager now that
  // listen has resolved (port may have been auto-assigned via 0).
  if (instances) instances.setServerPort(addr.port);
  // Restore the sessions the previous process carried over (a drained stop's
  // manifest, or an unclean stop's running record) and start recording this
  // one's. Synchronous up to the fire-and-forget restore, with no await since
  // setServerPort: create() builds the per-instance hook/MCP URLs from the
  // port. A headless run skips it, leaving both files for the next
  // interactive boot.
  if (instances && runningRecorder && pendingContinue && !headless) {
    startResumeLifecycle({ instances, recorder: runningRecorder, pending: pendingContinue, log: console });
  }
  // Plugin children get CONDUCTOR_URL from the bound port; init() runs the
  // adopt-don't-drain reconciliation of children that survived a restart.
  // Auto-start runs after it, so an adopted child is already `ready` and is
  // left alone. Fire-and-forget like the resume restore — boot must not gate
  // on it.
  if (pluginHost) {
    pluginHost.setServerPort(addr.port);
    // A launchless replay starts no plugin backend at boot (one a user opens explicitly starts lazily).
    if (!launchless) pluginHost.init()
      .then(() => pluginHost.autoStartAll())
      .catch((e) => console.warn('plugin registry init failed:', errText(e)));
  }
  // Start the server-side usage poller (overage auto-stop's second trigger
  // source). Its timer lifecycle tracks the server's, like the bound port; the
  // monitor itself stays unit-testable without a server (tests call _tick()
  // directly). Stopped in both manager shutdown paths.
  if (instances && !launchless) instances._usageMonitor.start();
  // Build the web UI if its sources changed. Fire-and-forget: the API is
  // already answering, and / serves a "building" page until a build exists.
  // Guarded against the boot commit: a merge landing while it builds must not
  // put its sources live in front of this backend (bootSwapGuard). The build
  // and its guard hash one `inputs` value, so they cannot judge different trees.
  const bootWebInputs = webInputs(checkoutRoot);
  if (buildWeb) void (webBuild ?? (() => ensureWebBuild({ inputs: bootWebInputs, guard: bootCommit && bootSwapGuard(checkoutRoot, bootCommit, bootWebInputs) })))();
  // Readiness is informational only (a stderr warning banner). Run it AFTER
  // we're listening — never gate port availability on a `claude --version`
  // spawn that can be slow or CPU-starved under concurrent startup. (Awaiting
  // it here delays listen() past test poll deadlines under load.)
  // A launchless replay forks no `claude` at all.
  if (!launchless) {
    checkClaudeReadiness({ platform })
      .then((readiness) => process.stderr.write(formatReadiness(readiness) + '\n'))
      .catch((e) => process.stderr.write(`claude readiness check failed: ${errText(e)}\n`));
  }
  return { server, instances, wss, pluginHost, port: addr.port, host: addr.address, bootCommit, rootLock, focus };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.title = 'code-conductor';
  // One UI mode per boot (`--ui`). A headless flag anywhere in argv makes this
  // a headless run or a replay (src/headless/), which owns its own output and
  // exit code; any other argv is an ordinary server, its unknown arguments
  // ignored and a refused `--ui` printed before anything boots.
  const entryArgs = parseEntryArgs(process.argv.slice(2));
  switch (entryArgs.kind) {
    case 'server_usage':
      process.stderr.write(`${entryArgs.message}\n${ENTRY_SYNOPSIS}\n`);
      process.exit(2);
      break;
    case 'replay': {
      const args = entryArgs;
      void replayMain(args, {
        start: () => start({ ...entryStartOptions(process.env), buildWeb: false, syncDeps: false, headless: true, uiMode: args.ui, launchless: args.ui === 'view' }),
      });
      break;
    }
    case 'headless':
    case 'usage': {
      const args = entryArgs;
      void headlessMain(args, {
        start: () => start({ ...entryStartOptions(process.env), buildWeb: false, syncDeps: false, headless: true, uiMode: args.kind === 'headless' ? args.ui : 'view' }),
      });
      break;
    }
    case 'server': {
      const ui = entryArgs.ui;
      start({ ...entryStartOptions(process.env), uiMode: ui }).then(({ port, host }) => {
        console.log(`code-conductor listening on http://${host}:${port}${parseBasePath(process.env.CC_BASE_PATH)}`);
        if (ui !== 'full') console.log(`UI mode: ${ui}`);
      }).catch(e => {
        if (e instanceof RootLockHeldError || e instanceof RootLockUnreadableError) {
          console.error(e.message);
          process.exit(ROOT_LOCK_HELD_EXIT);
        }
        console.error('failed to start:', e);
        process.exit(1);
      });
      break;
    }
  }
}

// The `code` on a thrown Node error (e.g. 'EADDRINUSE'), or undefined — the
// narrowing point for error-code checks (catch variables are `unknown` under
// strict). Same idiom as storeLock.ts et al.
function errCode(e: unknown): string | undefined {
  if (typeof e !== 'object' || e === null) return undefined;
  const code = (e as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

// `e?.message || e` from the JS original, typed: an Error's message when
// truthy, else the thrown value itself (for a non-Error, or an empty
// message). Preserves the exact log text of the untyped boot path.
function errText(e: unknown): unknown {
  if (typeof e === 'object' && e !== null && 'message' in e) {
    const m = (e as { message?: unknown }).message;
    return m || e;
  }
  return e;
}

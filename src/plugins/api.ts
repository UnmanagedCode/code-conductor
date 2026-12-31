import express from 'express';
import { regenerateAllProjectConventions } from '../projectClaudeMd.ts';
import { streamNdjsonAction } from '../ndjsonAction.ts';

// REST surface for the plugin system — thin delegations to the registry
// (src/plugins/registry.ts), which is the shared service layer for REST,
// the reverse proxy and MCP forwarding. Mounted from src/routes.ts at
// /plugins (⇒ /api/plugins), inheriting its JSON body parser and its
// trailing error middleware (err.statusCode → JSON).

// The plugin-host / plugin-library surfaces these routes delegate to. Typed as
// the read subset (registry.PluginRow and library's return types are internal
// to those modules — the actual return values flow through res.json untouched).
export interface PluginHostApiLike {
  list(): Promise<unknown>;
  rescan(): Promise<unknown>;
  enable(id: string): Promise<unknown>;
  disable(id: string): Promise<unknown>;
  start(id: string): Promise<unknown>;
  stop(id: string): Promise<unknown>;
  restart(id: string): Promise<unknown>;
  status(id: string): Promise<unknown>;
  backendLog(id: string, which: 'current' | 'previous'): Promise<unknown>;
  setActiveVersion(id: string, input: unknown): Promise<unknown>;
  setAutoStart(id: string, value: unknown): Promise<unknown>;
  // Non-ENOENT load failures from the last init pass — see registry.ts loadJson.
  notices(): Array<{ file: string; reason: string; backup: string | null }>;
}

export interface PluginLibraryApiLike {
  list(): Promise<unknown>;
  info(id: string): Promise<unknown>;
  infoImage(id: string, name: string, commit: string): Promise<{ type: string; bytes: Buffer }>;
  install(id: string, opts: { onChunk: (phase: string, text: string) => void; onValidated: () => void }): Promise<unknown>;
  update(id: string, opts: { onChunk: (phase: string, text: string) => void; onValidated: () => void }): Promise<unknown>;
  setup(id: string, opts: { onChunk: (phase: string, text: string) => void; onValidated: () => void }): Promise<unknown>;
}

// Regenerating project CONVENTIONS.md is plumbing on top of a mutation that
// already succeeded and is already persisted — it must never turn a successful
// rescan/enable/disable/restart/version/install/update/setup response into an error.
// A referencing project's other, resolvable conventions still refresh even
// when this plugin's slug goes unresolvable; `{ log: console }` surfaces the
// server log for every case where a write is declined instead (nothing
// resolves at all; every slug resolves but none carries a body; or — exactly
// how e.g. a disable route can reach this — the catalog is degraded while a
// slug is unresolvable) — see docs/plugins/rest.md's known limitations.
async function refreshProjectConventions(): Promise<void> {
  try { await regenerateAllProjectConventions({ log: console }); }
  catch (e) { console.warn('plugins: project CONVENTIONS.md regenerate failed:', e); }
}

export function buildPluginApi({ pluginHost, pluginLibrary }: { pluginHost?: PluginHostApiLike | null; pluginLibrary?: PluginLibraryApiLike | null } = {}): express.Router {
  const r = express.Router();

  r.use((_req, res, next) => {
    if (!pluginHost) return res.status(404).json({ error: 'plugins are not available' });
    next();
  });
  // Every route below runs only after the guard above has passed, so the host
  // (and the library, which server.ts constructs alongside it) is non-null
  // there. `!` captures that; a null library would have crashed the original
  // routes identically (the guard never checked it).
  const host = pluginHost!;
  const lib = pluginLibrary!;

  // Plugin Library — installable catalog (git repo URLs) + clone-to-install.
  // Constructed alongside pluginHost (same withInstances gate in server.ts),
  // so the guard above already covers these too.
  r.get('/library', async (_req, res, next) => {
    try { res.json(await lib.list()); } catch (e) { next(e); }
  });

  r.get('/library/:id/info', async (req, res, next) => {
    try { res.json(await lib.info(req.params.id)); } catch (e) { next(e); }
  });

  // `v` is the page's commit, so an image URL's bytes never change.
  r.get('/library/:id/info/images/:name', async (req, res, next) => {
    try {
      const { type, bytes } = await lib.infoImage(req.params.id, req.params.name, String(req.query.v ?? ''));
      res.set({ 'Content-Type': type, 'Cache-Control': 'private, max-age=31536000, immutable' }).send(bytes);
    } catch (e) { next(e); }
  });

  r.post('/library/:id/install', (req, res, next) => streamNdjsonAction(res, next, async (onChunk, onValidated) => {
    const result = await lib.install(req.params.id, { onChunk, onValidated });
    await refreshProjectConventions();
    return result;
  }));

  r.post('/library/:id/update', (req, res, next) => streamNdjsonAction(res, next, async (onChunk, onValidated) => {
    const result = await lib.update(req.params.id, { onChunk, onValidated });
    await refreshProjectConventions();
    return result;
  }));

  r.post('/library/:id/setup', (req, res, next) => streamNdjsonAction(res, next, async (onChunk, onValidated) => {
    const result = await lib.setup(req.params.id, { onChunk, onValidated });
    await refreshProjectConventions();
    return result;
  }));

  // `notices` carries any non-ENOENT registry.json/runtime.json load failure from
  // the init this call triggers — read AFTER awaiting list(), which is what runs
  // ensureInit and therefore what populates them.
  r.get('/', async (_req, res, next) => {
    try {
      const rows = await host.list();
      res.json({ rows, notices: host.notices() });
    } catch (e) { next(e); }
  });

  // A route that can change which project conventions the catalog offers (a
  // plugin contributes them through setPluginConventionsProvider), or which
  // fragment bodies are cached, calls refreshProjectConventions() after its
  // host/library mutation succeeds. /start is the exception: doStart re-reads the
  // manifest and drops the cached bodies, but the route does not refresh.
  r.post('/rescan', async (_req, res, next) => {
    try {
      const result = await host.rescan();
      await refreshProjectConventions();
      res.json(result);
    } catch (e) { next(e); }
  });

  r.post('/:id/enable', async (req, res, next) => {
    try {
      const result = await host.enable(req.params.id);
      await refreshProjectConventions();
      res.json(result);
    } catch (e) { next(e); }
  });

  r.post('/:id/disable', async (req, res, next) => {
    try {
      const result = await host.disable(req.params.id);
      await refreshProjectConventions();
      res.json(result);
    } catch (e) { next(e); }
  });

  r.post('/:id/start', async (req, res, next) => {
    try { res.json(await host.start(req.params.id)); } catch (e) { next(e); }
  });

  r.post('/:id/stop', async (req, res, next) => {
    try { res.json(await host.stop(req.params.id)); } catch (e) { next(e); }
  });

  // {autoStart: boolean} — persists the boot-time flag only; starts and stops
  // nothing, and changes no contribution, so no conventions refresh.
  r.post('/:id/autostart', async (req, res, next) => {
    try { res.json(await host.setAutoStart(req.params.id, req.body?.autoStart)); } catch (e) { next(e); }
  });

  // Stop + start the running child in place — the pick-up path for a plugin
  // whose active checkout moved past the sha it was started at.
  r.post('/:id/restart', async (req, res, next) => {
    try {
      const result = await host.restart(req.params.id);
      await refreshProjectConventions();
      res.json(result);
    } catch (e) { next(e); }
  });

  // Live probe: also flips a silently-dead child to crashed.
  r.get('/:id/status', async (req, res, next) => {
    try { res.json(await host.status(req.params.id)); } catch (e) { next(e); }
  });

  // The tail of the backend's stdout+stderr file: this run's, or the previous run's.
  r.get('/:id/log', async (req, res, next) => {
    try {
      const file = req.query.file ?? 'current';
      if (file !== 'current' && file !== 'previous') {
        return res.status(400).json({ error: "'file' must be 'current' or 'previous'" });
      }
      res.json({ file, ...(await host.backendLog(req.params.id, file) as object) });
    } catch (e) { next(e); }
  });

  // {type:'main'} | {type:'worktree', name} — restarts the child if running.
  r.post('/:id/version', async (req, res, next) => {
    try {
      const result = await host.setActiveVersion(req.params.id, req.body ?? {});
      await refreshProjectConventions();
      res.json(result);
    } catch (e) { next(e); }
  });

  return r;
}

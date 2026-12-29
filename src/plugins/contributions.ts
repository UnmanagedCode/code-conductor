import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { SUPPORTED_CONVENTION_SCOPES, claudePluginPaths, type PluginManifest } from './manifest.ts';
import type { BackendBinding, TierBinding } from '../modelVersions.ts';
import { LOCAL_SYSTEM_ID, projectPlacement, systemHandleGeneration } from '../systems/registry.ts';
import { placementToken } from '../projects.ts';
import type { System } from '../systems/system.ts';
import { splitSkillPart, type SkillPart } from '../../shared/skillPart.ts';
import type { RunCodeMember } from '../codeMode/ctx.ts';
import { errMsg } from '../../shared/basics.ts';
import type { LinkKind } from '../../shared/linkKinds.ts';
import type { LinkHandlerEntry } from '../links/handlers.ts';

// What enabled plugins contribute to the conductor beyond an HTTP backend:
// convention fragments, role bindings, playbook graphs and Claude Code plugin
// roots. Composed by the registry (src/plugins/registry.ts), which hands it
// narrow accessors over its own discovery/persistence state and keeps the
// matching public members (conventions/roles/playbooks/claudePluginDirs)
// pointing straight at this module.
//
// Owns the fragment-body cache, the memoized conventions() result and the
// generation counter that invalidates the latter. The registry holds no cache
// state; it only signals change through invalidate() / noteRegistryChange().

// The shape `conventions()` returns: one array per SUPPORTED_CONVENTION_SCOPES
// key, each optionally flagged `degraded` (see fragmentCatalog.ts's CatalogList).
export type ConventionGroups = Record<string, Array<ConventionContribution> & { degraded?: boolean }>;
type ConventionContribution = { slug: string; name: string; description: string; body: string; scaffold?: string; skill?: SkillPart; plugin: string };

// The registry's PluginEntry, narrowed to what contributions actually reads —
// declared locally so neither module has to import the other's types.
//
// IT CARRIES NO PLACEMENT (`dir`, `system`, `remoteId`), and must not be given
// one. A copy stamped at the last rescan yields an internally consistent cache
// key that can be for the WRONG machine, so a stale body is served as healthy.
// Placement comes from resolvePlacement, live, per read.
interface ContributingEntry {
  id: string;
  project: string;
  manifest: PluginManifest;
}

// Where a contributing plugin's checkout is, resolved live by the registry. See
// resolvePlacement (src/plugins/registry.ts) for the three answers and why the
// third one is a throw rather than a value.
export type PluginPlacement =
  | { kind: 'ok'; system: System; dir: string; cwd: string }
  | { kind: 'unregistered' };

// What `lookupEntry` answers for a plugin id: the `ok` entry (with whether the
// store has it enabled), or a discovered-but-unusable row's state and errors.
export type LookedUpEntry =
  | { kind: 'ok'; entry: ContributingEntry & { backend: boolean }; enabled: boolean }
  | { kind: 'broken'; state: string; errors: string[] };

// `runCodeModule`'s answer. `unknown.reason` and `unavailable.reason` are what
// the program's TOOL_UNKNOWN / TOOL_UNAVAILABLE refusals carry.
export type RunCodeModuleResult =
  | { kind: 'ok'; path: string; hasBackend: boolean; members: Array<{ name: string; inputSchema: unknown }> }
  | { kind: 'unknown'; reason: string }
  | { kind: 'unavailable'; reason: string };

export interface ContributionsDeps {
  ensureInit: () => Promise<void>;
  // Enabled + `ok` plugins only: a crashed/disabled/invalid plugin never
  // surfaces its contributions.
  contributingEntries: () => ContributingEntry[];
  resolvePlacement: (entry: ContributingEntry) => Promise<PluginPlacement>;
  // The last completed discovery scan could not reach a project an ENABLED
  // plugin lives in, so the catalog built over it is incomplete. See
  // discoveryDegraded (src/plugins/registry.ts) for what that read narrows on
  // and what it deliberately cannot.
  discoveryDegraded: () => boolean;
  // A plugin by id, whatever its state; null when no discovered plugin has it.
  lookupEntry: (id: string) => LookedUpEntry | null;
}

export function createContributions({ ensureInit, contributingEntries, resolvePlacement, discoveryDegraded, lookupEntry }: ContributionsDeps) {
  // Bumped by every state change that could alter what conventions() computes;
  // see the cache below for what reads it.
  let registryGeneration = 0;

  // Bodies are resolved from the active checkout; a fragment path that vanished
  // after load is skipped with a warning (manifest load already rejects missing
  // files).
  // Keyed by (system, remoteId, abs path): a path is only a file together with
  // the machine it is on, and one registered system can BE many machines.
  // NUL-separated because a remote id may contain `:`.
  //
  // THE KEY IS TAKEN OFF THE HANDLE THE READ GOES THROUGH, never from a copy of
  // the placement stored somewhere else: a key derived from a second source can
  // be a correct key for a machine this read never spoke to, which is a stale
  // body served as healthy.
  //
  // THE INVARIANT, and it is the whole of this cache's correctness:
  //
  //   A CACHED BODY IS SERVED ONLY UNDER THE EXACT STATE IT WAS READ UNDER.
  //
  // It is enforced by giving every ENTRY its own label rather than by tracking
  // one label for the map, because a per-map label is a claim made at ONE
  // INSTANT while a scan reads and inserts over its whole DURATION. There is
  // exactly ONE insert site and ONE lookup site (both below), and the insert
  // always writes the label its caller was handed, so a scan whose label is
  // voided while it runs cannot contribute a SERVABLE entry.
  //
  // TWO GUARDS KEEP A RETIRED ENTRY OUT, AND THE REDUNDANCY IS DELIBERATE: the
  // lookup refuses an entry whose label does not match, and the start-of-scan
  // sweep in conventions() deletes it. NEITHER IS "THE" GUARD — mutation proof
  // measured that removing either one ALONE leaves the whole suite green,
  // because each is sufficient on its own; what breaks the invariant is removing
  // BOTH. They are kept together because they cover it from opposite ends (one
  // refuses to serve, one refuses to retain) for the price of a string compare,
  // so a future edit that drops one has not silently created a hole.
  const fragmentBodyCache = new Map<string, { label: string; body: string }>();

  // Bumped by invalidate(). The label's two halves answer two different
  // questions, and neither implies the other:
  //   * `cacheEpoch` — "the BYTES at this path may have changed" under a
  //     placement that did not move: a `git pull` into the same checkout, an
  //     active-version switch, a fragment edited while its plugin sat disabled.
  //   * the placement fingerprint — "the PATH may name a different tree": the
  //     project moved, or the machine behind its system id did. No invalidate()
  //     is called on either (setProjectRemote and updateSystem are outside this
  //     host entirely), which is why the fingerprint cannot be folded into the
  //     epoch.
  let cacheEpoch = 0;

  // The label a scan stamps on everything it inserts, captured ONCE at the top
  // of that scan so every body it caches is attributed to the state the scan
  // actually resolved placements under.
  function cacheLabel(fp: string): string { return `${cacheEpoch}\u0001${fp}`; }

  async function readFragment(system: System, abs: string, label: string): Promise<string> {
    const key = `${system.id}\0${system.remoteId ?? ''}\0${abs}`;
    const cached = fragmentBodyCache.get(key);
    // GUARD 1 of the deliberately redundant pair above: an entry whose label
    // does not match is not a hit — it is a body read under state that no longer
    // holds, and re-reading is the only correct answer.
    if (cached !== undefined && cached.label === label) return cached.body;
    const body = (await system.readFile(abs)).replace(/\s+$/, '');
    fragmentBodyCache.set(key, { label, body });
    return body;
  }

  // Bodies above are keyed by absolute path and otherwise live for the whole
  // process — a `git pull` into the same checkout leaves the key unchanged.
  // Every explicit "the checkout on disk moved, or a disabled plugin's
  // fragments are about to matter again" event therefore drops the whole map:
  // rescanInternal (and with it a projectsRoot() swap), doStart,
  // setActiveVersion, and enable (a fragment can be edited while its plugin
  // sits disabled).
  // Bumps the generation too: a stale fragment body must never survive inside a
  // cached conventions() result.
  //
  // And bumps the cache EPOCH: an in-flight scan can repopulate the cleared map,
  // and those late inserts carry the epoch their scan started with, so they can
  // never be served afterwards.
  function invalidate(): void { fragmentBodyCache.clear(); cacheEpoch++; registryGeneration++; }

  // Registry state changed in a way that can alter what conventions() computes,
  // but the fragment BODIES on disk did not: every registry.json write (the
  // store calls this from its save path, which is what makes the set provably
  // complete — every mutation of the persisted records goes through a save),
  // and doStart's manifest reassignment.
  function noteRegistryChange(): void { registryGeneration++; }

  // WHICH MACHINES THE CACHED SCAN WAS ABOUT, as one string. Two terms:
  //
  //   * each contributing plugin's placement, via placementToken
  //     (src/projectRegistry.ts), which deliberately reaches no system.
  //   * systemHandleGeneration() — the one term the per-plugin tokens cannot
  //     carry. Re-pointing a system's provider command leaves the project
  //     record, the fragment path and the fragment cache key byte-identical
  //     while the machine behind them changes, so the ONLY signal is that the
  //     live handle was dropped (src/systems/registry.ts).
  async function placementFingerprint(): Promise<string> {
    const parts = [String(systemHandleGeneration())];
    for (const entry of contributingEntries()) {
      parts.push(`${entry.id}\0${await placementToken(entry.project)}`);
    }
    return parts.join('\u0001');
  }

  // Convention entries contributed by enabled plugins, GROUPED BY SCOPE so
  // each scope routes to its own catalog. `project` and `conductor` are both
  // wired today (server.ts routes each into its own catalog); `workspace` is
  // rejected at manifest load (manifest.ts's SUPPORTED_CONVENTION_SCOPES), so
  // its group here stays empty.
  // If an entry's placement cannot be RESOLVED, that is transient infra (e.g. a
  // worktree checkout not yet mounted, or a system that is down) rather than
  // "this plugin genuinely contributes nothing here": the entry is silently
  // absent from every scope's list unless a reader checks `.degraded` on the
  // returned array (fragmentCatalog.ts's CatalogList). EVERY scope array is
  // flagged, including empty ones: the failure isn't attributable to a single
  // scope, and an empty-and-unflagged array is exactly what "no plugin
  // contributes to this scope" looks like. A vanished fragment/scaffold FILE is
  // a different, accepted case: it is skipped with a warning, not degraded.
  //
  // `degraded` is also seeded from discoveryDegraded(): the SCAN that built the
  // catalog (rescanInternal) skips a project it cannot resolve through its
  // System, and then its plugin is not in the catalog at all. The two sites
  // agree on REACHABILITY CLASS and on nothing else: the discovery drop fires on
  // any throw out of resolveProjectDir, and resolvePlacement lets every such
  // throw propagate to the catch below.
  //
  // So the scan-time flag is a strict SUPERSET of the compose-time one. Every
  // compose-path filter except store.isEnabled is read out of the manifest,
  // which the scan never got to read. Only store.isEnabled is answerable, off
  // cc's own disk, and the persisted record it reads is `{project, enabled,
  // activeVersion}` and nothing else, identically for a plugin declaring
  // conventions and one declaring none. An enabled plugin in an unresolvable
  // project therefore degrades the catalog even if its manifest would have
  // turned out invalid, incompatible, id-less, or free of any conventions
  // entry. That direction is deliberate: over-flagging costs a freeze, which
  // the next Rescan clears; under-flagging rewrites a committed CONVENTIONS.md.
  //
  // An UNREGISTERED project is the third case and NOT degraded: cc's own record
  // and the artefact registering the project are both gone (resolvePlacement in
  // registry.ts owns that test), which is the most authoritative answer in the
  // system and is read locally. So the plugin's fragments are simply absent, and
  // a referencing project regenerates without them — rather than freezing until
  // someone presses Rescan, which in a running server is the ONLY thing that
  // retires a discovery entry.
  //
  // MEMOIZED, because this is not a cheap read: it resolves every contributing
  // plugin's placement, and server.ts wires TWO providers onto it (project +
  // conductor).
  //
  // The invalidation signal has THREE parts, and all three are load-bearing:
  //
  //   1. `registryGeneration` — every mutation of the host's own state (see
  //      invalidate() and noteRegistryChange() above).
  //   2. A per-call liveness re-check of the checkout dirs the cached scan
  //      actually read. A checkout deleted from under a running server mutates
  //      NO registry state, so (1) alone cannot see it — and answering "still
  //      here" would silently disable the `.degraded` flag, which the
  //      never-blanks decline in projectClaudeMd.ts's
  //      ensureProjectConventionsMd depends on. A vanished dir falls through to
  //      the real scan, which degrades exactly as it does uncached.
  //   3. A per-call PLACEMENT FINGERPRINT — placementFingerprint() below.
  //      A project's PLACEMENT is state this host does not own, like its tree,
  //      so (1) cannot see it either.
  //
  // The re-check in (2) is deliberately on the DIRS, not on the store metadata
  // that resolves them: a worktree pin going stale in the store is registry
  // state, self-healed by reconcileActiveVersion on the next recomputation, and
  // is covered by (1).
  //
  // The discovery-sourced degrade adds no fourth part. It is a memo BYPASS, not
  // an invalidation: it does not mark a memo stale, it declines to serve one
  // that may be perfectly valid for the scan that produced it. And it is
  // redundant by construction today, on both of its terms: the unreachable set
  // only gains entries in rescanInternal, which calls invalidate() first, and a
  // record only becomes enabled either through the store's single save path
  // (which calls noteRegistryChange()) or through the boot load, which
  // ensureInit follows with that same rescanInternal. So no memo written by a
  // healthy scan can still be live while this reads true. It is kept for the
  // same reason the second guard at fragmentBodyCache is kept: it makes "a memo
  // may not be served while the scan that produced it is known to have been
  // incomplete" structural, rather than an argument spanning two modules.
  // Redundant, kept — not necessary.
  //
  // A COMPOSE-SOURCED DEGRADED RESULT IS NOT MEMOIZED: a remote system coming
  // back up changes neither the generation nor the fingerprint, so a cached one
  // would keep declaring itself degraded (and keep every referencing
  // CONVENTIONS.md frozen) until the next rescan.
  //
  // The DISCOVERY-sourced one is the other way round: latching until the next
  // rescan IS the design (the catalog really is missing that project's plugins
  // until something rebuilds it), and not-memoizing is not what clears it. It
  // is kept out of the memo by the bypass above, and it clears when
  // discoveryDegraded() goes false — a clean rescan, or the affected plugin
  // being disabled.
  //
  // The RETURNED OBJECT IS SHARED BY REFERENCE — callers must treat it as
  // read-only.
  let conventionsCache: { gen: number; fp: string; dirs: string[]; value: ConventionGroups } | null = null;
  async function conventions(): Promise<ConventionGroups> {
    await ensureInit();
    // Snapshotted BEFORE the loop on purpose: resolvePlacement →
    // reconcileActiveVersion can call saveRegistry() mid-computation when it
    // self-heals a vanished worktree, bumping the generation. Tagging the result
    // with the pre-loop value marks it stale, so the next call recomputes once —
    // and that second run finds the self-heal already applied, so it does not
    // bump again. Self-limiting.
    const gen = registryGeneration;
    // The DISCOVERY-sourced degrade, read once for this call: the scan that
    // built the catalog could not reach a project an enabled plugin lives in,
    // so what follows is composed over a catalog known to be incomplete.
    const scanDegraded = discoveryDegraded();
    const fp = await placementFingerprint();
    if (!scanDegraded && conventionsCache && conventionsCache.gen === gen && conventionsCache.fp === fp
        && conventionsCache.dirs.every(d => existsSync(d))) {
      return conventionsCache.value;
    }
    // The sweep below is GUARD 2 of the deliberately redundant pair documented
    // at fragmentBodyCache. Do not read either half as merely decorative —
    // measured, each is sufficient alone and only removing both reopens the
    // hole — and the sweep additionally reclaims the memory of entries that can
    // never be served again, over a map holding a handful of small .md files.
    const label = cacheLabel(fp);
    for (const [k, v] of fragmentBodyCache) {
      if (v.label !== label) fragmentBodyCache.delete(k);
    }
    const byScope: Record<string, ConventionContribution[]>
      = Object.fromEntries(SUPPORTED_CONVENTION_SCOPES.map(s => [s, []]));
    // Every checkout dir this scan read, for the liveness re-check above. Both
    // the resolved project dir AND the active version's cwd: for a
    // worktree-pinned plugin they differ, and losing EITHER changes what a fresh
    // scan would produce (the project dir is what the resolution itself needs).
    const dirs = new Set<string>();
    let degraded = scanDegraded;
    for (const entry of contributingEntries()) {
      const list = entry.manifest.conventions ?? [];
      if (list.length === 0) continue;
      let place: PluginPlacement;
      try { place = await resolvePlacement(entry); }
      catch (e) { console.warn(`plugins: conventions placement for '${entry.id}' failed: ${errMsg(e)}`); degraded = true; continue; }
      // Authoritatively unregistered: not a failure to report, just a plugin
      // whose project cc no longer tracks. Skipped, catalog stays healthy.
      if (place.kind !== 'ok') continue;
      dirs.add(place.dir);
      dirs.add(place.cwd);
      for (const g of list) {
        let body = '';
        let skill: SkillPart | undefined;
        if (g.file) {
          let raw: string;
          try { raw = await readFragment(place.system, path.join(place.cwd, g.file), label); }
          catch (e) { console.warn(`plugins: convention '${entry.id}/${g.slug}' body unreadable: ${errMsg(e)}`); continue; }
          // Load already refused a malformed marker (checkFragmentFiles); one
          // edited in since drops the entry WHOLE, so neither part ships.
          try { ({ inline: body, skill } = splitSkillPart(raw)); }
          catch (e) { console.warn(`plugins: convention '${entry.id}/${g.slug}' file '${g.file}': ${errMsg(e)}; dropped`); continue; }
        }
        let scaffold: string | undefined;
        if (g.scaffold) {
          if ('text' in g.scaffold) scaffold = g.scaffold.text;
          else {
            try { scaffold = await readFragment(place.system, path.join(place.cwd, g.scaffold.file), label); }
            catch (e) { console.warn(`plugins: convention '${entry.id}/${g.slug}' scaffold unreadable: ${errMsg(e)}`); continue; }
          }
        }
        byScope[g.scope].push({ slug: `${entry.id}/${g.slug}`, name: g.name, description: g.description, body, ...(scaffold !== undefined ? { scaffold } : {}), ...(skill ? { skill } : {}), plugin: entry.id });
      }
    }
    if (degraded) {
      for (const arr of Object.values(byScope)) Object.assign(arr, { degraded: true });
      // Deliberately NOT memoized — see the note above the cache.
      conventionsCache = null;
      return byScope;
    }
    conventionsCache = { gen, fp, dirs: [...dirs], value: byScope };
    return byScope;
  }

  // Roles contributed by enabled plugins. SYNCHRONOUS — unlike conventions(),
  // a role binding is inline in the manifest (no fragment file to resolve), so
  // spawn-time resolution (appSettings.resolveRoleBackend) stays synchronous.
  // Each entry: { role:'<plugin-id>/<slug>', label, binding, plugin:id }. Only
  // enabled+ok plugins contribute, so disabling/removing a plugin drops its
  // roles automatically (no purge, mirroring conductor conventions).
  function roles(): Array<{ role: string; label: string; binding: BackendBinding | TierBinding; plugin: string }> {
    const out: Array<{ role: string; label: string; binding: BackendBinding | TierBinding; plugin: string }> = [];
    for (const entry of contributingEntries()) {
      for (const r of entry.manifest.roles ?? []) {
        // A null binding means the manifest failed role validation, which
        // excludes it from contributingEntries (discoveryState must be 'ok');
        // skip defensively so the provider's binding type holds without a cast.
        if (!r.binding) continue;
        out.push({ role: `${entry.id}/${r.slug}`, label: r.name, binding: r.binding, plugin: entry.id });
      }
    }
    return out;
  }

  // Playbook graphs contributed by enabled plugins, as raw bodies for the shared
  // loader (loadPlaybooks in src/playbooks.ts) to parse and validate. The body
  // was read with the manifest (readManifest), so there is no placement to
  // resolve and nothing to cache here.
  //
  // ASYNC AND INIT-AWAITING, unlike roles(). Its consumer is already async, and
  // it is read by every governed MCP call and every resume: one arriving at boot
  // before discovery has run would otherwise see no plugin playbooks and refuse
  // a perfectly good binding PLAYBOOK_UNKNOWN.
  async function playbooks(): Promise<Array<{ id: string; slug: string; plugin: string; body: string }>> {
    await ensureInit();
    const out: Array<{ id: string; slug: string; plugin: string; body: string }> = [];
    for (const entry of contributingEntries()) {
      for (const p of entry.manifest.playbooks ?? []) {
        // readManifest attaches every body or rejects the manifest; a manifest
        // that reached here through validateManifest alone carries none.
        if (p.body === undefined) continue;
        out.push({ id: `${entry.id}/${p.slug}`, slug: p.slug, plugin: entry.id, body: p.body });
      }
    }
    return out;
  }

  // Claude Code plugin roots contributed by enabled + `ok` plugins whose manifest
  // declares `claudePlugin`. Each resolved root is validated HERE (at launch/
  // resolve time) — the target must directly contain `.claude-plugin/plugin.json`
  // for Claude Code's `--plugin-dir` to load it. A missing/unreadable one is
  // warned loudly and dropped (adding a broken --plugin-dir would make claude
  // itself fail to start), never silently swallowed. Returns absolute dir paths;
  // Instance.spawn() turns each into a repeated `--plugin-dir <root>` flag.
  async function claudePluginDirs(): Promise<string[]> {
    await ensureInit();
    const out: string[] = [];
    for (const entry of contributingEntries()) {
      const rels = claudePluginPaths(entry.manifest);
      if (rels.length === 0) continue;
      // LOCAL PLUGINS ONLY, decided from the RECORD: live, but without reaching
      // the system. `--plugin-dir` takes an absolute LOCAL directory, and a
      // plugin dir is unbounded in size, so pulling one across is not on the
      // table either. Passing the remote path through would load whatever sits
      // at that path on THIS machine into every session. The row carries
      // PLUGIN_DIR_LOCAL_ONLY so the UI says so.
      //
      // The record, not resolvePlacement, because resolving first would CONNECT
      // to a system only to conclude cc will not use it — a connect attempt and
      // a log line on every session launch while that system is down. It also
      // keeps this skip silent, which is by design.
      //
      // INSIDE THE SAME PER-ENTRY CATCH as the resolution below, because the
      // record read THROWS on a record it cannot parse. Left outside, one
      // unreadable `project.json` rejects this whole function — and its only
      // consumer (`src/instances.ts`) catches with a bare warn and spawns with
      // no plugin's `--plugin-dir` at all.
      let place: PluginPlacement;
      try {
        if ((await projectPlacement(entry.project))?.system !== LOCAL_SYSTEM_ID) continue;
        // Local from here, so this resolution never leaves cc's own machine. No
        // memo to fingerprint either — the placement above and the cwd below are
        // both read fresh on every call, which is all this member needs.
        place = await resolvePlacement(entry);
      } catch (e) { console.warn(`plugins: claudePlugin placement for '${entry.id}' failed: ${errMsg(e)}`); continue; }
      if (place.kind !== 'ok') continue; // unregistered: nothing to contribute
      for (const rel of rels) {
        const root = path.join(place.cwd, rel);
        try {
          await fs.access(path.join(root, '.claude-plugin', 'plugin.json'));
          out.push(root);
        } catch {
          console.warn(`plugins: '${entry.id}' claudePlugin '${rel}' — no .claude-plugin/plugin.json at ${root}; skipping --plugin-dir`);
        }
      }
    }
    return out;
  }

  // Every enabled, valid plugin's declared run_code members. Sync, like the
  // other catalog reads: the MCP server calls it per request after init().
  function runCodeMembers(): Array<{ id: string; members: RunCodeMember[] }> {
    const out: Array<{ id: string; members: RunCodeMember[] }> = [];
    for (const entry of contributingEntries()) {
      const rc = entry.manifest.runCode;
      if (rc) out.push({ id: entry.id, members: rc.members });
    }
    return out;
  }

  // Where plugin `id`'s run_code module is (the absolute path in its ACTIVE
  // checkout) and which members it declares, or why there is none. `unknown`:
  // the plugin provides no members right now (absent, broken, disabled, or no
  // `runCode`); `unavailable`: it does, but not here (another system, or no
  // checkout to locate). Local-only like claudePluginDirs (the module runs in a
  // child on cc's own machine), read live per call. The backend's runtime state
  // deliberately does not gate this.
  async function runCodeModule(id: string): Promise<RunCodeModuleResult> {
    await ensureInit();
    const found = lookupEntry(id);
    if (!found) return { kind: 'unknown', reason: `no plugin '${id}' provides run_code members` };
    if (found.kind === 'broken') {
      return { kind: 'unknown', reason: `plugin '${id}' is ${found.state}: ${found.errors.join('; ')}` };
    }
    const { entry, enabled } = found;
    const rc = entry.manifest.runCode;
    if (!rc) return { kind: 'unknown', reason: `plugin '${id}' provides no run_code members` };
    if (!enabled) return { kind: 'unknown', reason: `plugin '${id}' is disabled` };
    let place: PluginPlacement;
    try {
      if ((await projectPlacement(entry.project))?.system !== LOCAL_SYSTEM_ID) {
        return { kind: 'unavailable', reason: `plugin '${id}' lives on another system; its run_code members are local-only` };
      }
      place = await resolvePlacement(entry);
    } catch (e) {
      return { kind: 'unavailable', reason: `plugin '${id}' checkout cannot be located: ${errMsg(e)}` };
    }
    if (place.kind !== 'ok') return { kind: 'unavailable', reason: `plugin '${id}' checkout cannot be located: its project is not registered` };
    return {
      kind: 'ok',
      path: path.join(place.cwd, rc.module),
      hasBackend: entry.backend,
      members: rc.members.map(({ name, inputSchema }) => ({ name, inputSchema })),
    };
  }

  // The plugins that declared they open `kind` links (manifest `handles`), in
  // catalog order, with what the "Open with…" picker shows. Sync, like roles():
  // the declaration is inline in the manifest. A plugin on another system is
  // listed too; its backend cannot start there, so its query answers "can't".
  function linkHandlers(kind: LinkKind): LinkHandlerEntry[] {
    const out: LinkHandlerEntry[] = [];
    for (const entry of contributingEntries()) {
      const h = entry.manifest.handles?.find(x => x.kind === kind);
      if (!h) continue;
      const fe = entry.manifest.frontend;
      out.push({ id: entry.id, name: entry.manifest.name, navLabel: fe?.navLabel ?? null, icon: fe?.icon ?? null, endpoint: h.endpoint });
    }
    return out;
  }

  return { conventions, roles, playbooks, claudePluginDirs, runCodeModule, runCodeMembers, linkHandlers, invalidate, noteRegistryChange };
}

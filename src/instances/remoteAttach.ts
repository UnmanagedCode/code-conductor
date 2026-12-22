// The remote-backed session's redirect and FUSE-union attach, run by
// InstanceManager._doCreateResolved for each new Instance (`this: InstanceManager`):
// the session's tier table, its SessionRedirect and, off the in-process launcher,
// its FuseSession. Synchronous, and called before the instance's first launch().
import os from 'node:os';
import path from 'node:path';
import { toolResultsDirPath, claudeProjectsRoot, claudeConfigFarmRoot, remoteConfigDir, projectsRoot, selfProjectDir, type TranscriptPlacement } from '../projects.ts';
import { claudeConfigDir } from '../claudeConfigDir.ts';
import { attachmentsDir, type WorktreeMeta } from '../worktrees.ts';
import { BOOT_ID } from '../bootId.ts';
import type { MirrorScope } from '../systems/mirror.ts';
import { buildFusePlan, fuseRunDir } from '../systems/fuse/plan.ts';
import { buildTierTable, type LocalRoot } from '../systems/fuse/tierTable.ts';
import { FuseSession } from '../systems/fuse/session.ts';
import { localDirSource } from '../systems/fuse/remoteSource.ts';
import { systemSource } from '../systems/fuse/systemSource.ts';
import { SessionRedirect } from '../systems/toolRedirect.ts';
import type { Instance, InstanceManager, RedirectPlacement } from '../instances.ts';
import { sessionTmpDir } from './sessionTmp.ts';
import { segmentsOf } from './segments.ts';

interface AttachRemoteInput {
  redirectPlacement: RedirectPlacement | null;
  mirrorInert: string[];
  inst: Instance;
  mirrorScopeForSession: MirrorScope | null;
  id: string;
  project: string;
  worktreeMeta: WorktreeMeta | null;
  transcriptPlace: TranscriptPlacement;
  claudePluginDirs: string[];
  claudeCommand: string;
  cwd: string;
}

export function attachRemote(this: InstanceManager, { redirectPlacement, mirrorInert, inst, mirrorScopeForSession, id, project, worktreeMeta, transcriptPlace, claudePluginDirs, claudeCommand, cwd }: AttachRemoteInput): void {
  // Attached BEFORE launch(): spawn() reads it to widen the injected hook
  // surface, and the hook broker reads it on every tool call.
  if (redirectPlacement) {
    // Diagnostics that are not refusals — an advertised exclude that sits
    // outside the mirror root has no effect, and an operator who wrote it
    // should hear so. They surface on the session's own stream because that
    // is where the rest of this subsystem's non-fatal news goes.
    for (const line of mirrorInert) {
      inst._emitUi({ kind: 'system', subtype: 'stderr', data: { line: `systems: ${line}` } });
    }
    // PINNED FOR THE SESSION. The advertisement is read once, at create, and
    // a relaunch re-reads it only to refuse when it MOVED — see launch(). A
    // moved advertisement is a refusal, not a follow: a session whose remote
    // tier silently changed shape mid-life is a worse outcome than a named
    // refusal.
    inst._mirrorScope = mirrorScopeForSession;
    // THE HOST-LOCAL PREFIXES THIS SESSION MAY REACH, each declaring whether a
    // FILE TOOL may name it. Every one is host-pinned for the daemon whatever
    // the bit says — a local root served from the remote would answer about
    // the wrong machine — so `access` decides the hook and nothing else, and
    // THE ALLOW SET IS THIS ARRAY AND NOWHERE ELSE, with ONE Read-only
    // exception that cannot be declared here: the session's own
    // `tool-results/` dirs (`ownToolResultDirs` below). They are keyed by
    // backing id, which is minted at launch and rotates on /clear, renew and
    // prune, while this array is fixed at create.
    //
    // Each `deny` is a path that holds OTHER sessions' data, and each `allow`
    // is a path a real named tool call has to reach and that Bash — which
    // execs on the system — cannot see, so a deny would make it unreachable
    // through every channel at once.
    const tmpRoot = sessionTmpDir(id);
    const localRoots: LocalRoot[] = [
      { prefix: attachmentsDir(project, worktreeMeta?.worktreeName ?? null), access: 'allow',
        why: "this project's upload channel — Bash execs on the system and cannot see it" },
      { prefix: tmpRoot, access: 'allow',
        why: "this session's own tmp dir (CLAUDE_CODE_TMPDIR), per-session by construction" },
      // Plan mode's `Write` lands under here (src/planFile.ts), so a deny
      // breaks plan mode outright for every remote-backed worker. RESIDUAL,
      // ACCEPTED AND RECORDED (docs/features/projects.md): the directory accumulates
      // other sessions' plan files and cannot be narrowed to "its own" ahead
      // of the write, because the CLI chooses the filename. Longer than the
      // `~/.claude` deny below, so longest-prefix lets it through.
      // THIS SESSION'S OWN CLI CONFIG DIRECTORY — the one it was launched
      // against, which is NOT `~/.claude` for a remote-backed worker. The
      // CLI resolves its plans directory as `<configDir>/plans`, so without
      // the allow below plan mode is denied outright for every remote worker.
      { prefix: path.join(remoteConfigDir(transcriptPlace), 'plans'), access: 'allow',
        why: "plan mode writes its plan file here — this remote's own config dir" },
      { prefix: remoteConfigDir(transcriptPlace), access: 'deny',
        why: "this remote's CLI config and every session on it" },
      // EVERY OTHER REMOTE'S. Shorter than the two above, so longest-prefix
      // lets this session reach its own while refusing its neighbours'. The
      // store prefix already denies these by tier; this entry exists so the
      // refusal names what it is rather than saying "the projects root".
      { prefix: claudeConfigFarmRoot(), access: 'deny',
        why: "every other remote's CLI config and transcripts" },
      // The HOST's config dir, still reachable by name through the farm's
      // symlinks. Plan mode does not write here any more, but the
      // orchestrator forwards plan paths under it between sessions, so the
      // allow stays — with the residual recorded in docs/features/projects.md.
      { prefix: path.join(claudeConfigDir(), 'plans'), access: 'allow',
        why: "a plan file forwarded from another session lives here" },
      { prefix: claudeConfigDir(), access: 'deny',
        why: "the CLI's own settings, credentials, todos and shell snapshots" },
      // Every session on this machine's transcripts. A conductor that
      // legitimately needs one has `get_transcript`, which is not a file tool.
      { prefix: claudeProjectsRoot(), access: 'deny',
        why: "every session on this machine's transcripts" },
      // A skill routinely instructs the model to Read a file under its
      // own root (`references/*.md`) — that is the named tool call the rule
      // asks for. These may live outside `projectsRoot`, so this is also the
      // only entry that adds a host PIN the rest of the table lacks.
      ...claudePluginDirs.map((prefix): LocalRoot => ({ prefix, access: 'allow',
        why: 'a Claude Code plugin root cc loads (built-in or an enabled plugin\'s) — its skills instruct the model to read files under it' })),
    ];
    // ONE TIER TABLE, ONE CONSTRUCTION SITE, TWO CONSUMERS — the hook's deny
    // surface and the daemon's pins file. The SAME array goes to
    // both, so they cannot drift into two artifacts.
    //
    // Built unconditionally, including where `inProcess` means no chroot
    // exists: the hook still has to answer, and a session with a redirect but
    // no table would allow everything.
    // Resolved ONCE. The narrowest mirror root is the project's own path (the
    // no-advertisement case, `noMirror`), and spelling that fallback twice is
    // how the table and the refusals that quote it would come to disagree.
    const mirrorRoot = mirrorScopeForSession?.mirrorRoot ?? redirectPlacement.systemPath;
    const exclude = mirrorScopeForSession?.exclude ?? [];
    // `claudeCommand` was resolved — and, off the in-process launcher,
    // REFUSED if it came back empty — at the top of this `remote` block.
    const tiers = buildTierTable({
      localRoots,
      claudeCommand,
      execPath: process.execPath,
      shellCommand: redirectPlacement.hostShell,
      selfProjectDir: selfProjectDir(),
      projectsRoot: projectsRoot(),
      homeDir: os.homedir(),
      runDir: fuseRunDir(id),
      systemPath: redirectPlacement.systemPath,
      mirrorRoot,
      exclude,
    });
    inst.attachRedirect(new SessionRedirect({
      system: redirectPlacement.system,
      systemId: redirectPlacement.systemId,
      systemPath: redirectPlacement.systemPath,
      forwarderUrl: this.bashForwardUrl(id) ?? '',
      tiers,
      exclude,
      mirrorRoot,
      emit: (ev) => inst._emitUi(ev),
      // THE FAULT SURFACE, READ LAZILY THROUGH THE INSTANCE. The redirect is
      // constructed here and the FuseSession a few lines below it, so a
      // direct reference would capture `null`; and a session that is rewound
      // gets a NEW control server under the SAME redirect, so a captured one
      // would go stale. Both are why these are getters and not values.
      faultAt: (p) => inst._fuse?.controlServer?.faultAt(p) ?? null,
      settle: (p) => inst._fuse?.controlServer?.settle(p) ?? Promise.resolve(),
      invalidateKnowledge: (why) => inst._fuse?.controlServer?.invalidateAll(why),
      revalidate: (p) => inst._fuse?.controlServer?.revalidate(p) ?? Promise.resolve(),
      // THE CLI'S HOST-ONLY OUTPUT DIRS: a Bash naming one is refused, and Read
      // reaches the tool-results ones. Lazy for the same reason as above — the
      // backing ids do not exist yet and rotate.
      sessionTmpDir: tmpRoot,
      ownToolResultDirs: () => segmentsOf(inst).map(b => toolResultsDirPath(inst.transcriptPlace, b)),
    }), redirectPlacement);
    // The FUSE-union chroot, attached in the same block and gated on the same
    // `remote` boolean, so a session cannot end up with one and not the other.
    //
    // MANDATORY FOR A REMOTE-BACKED WORKER, with one structural exemption.
    // The CLI's cwd is the project's path ON ITS SYSTEM, so without a
    // union under it the worker would be working at a path that need not
    // exist on this machine — correct only where the system shares cc's
    // filesystem, which is not the case a remote project is for. A host that
    // cannot mount refuses the spawn by name rather than
    // running somewhere wrong.
    //
    // The exemption is `inProcess`: a launcher that runs the CLI inside cc's
    // own process has no subprocess to put in a namespace. See LauncherLike.
    if (!inst._launcher.inProcess) {
      // THE SOURCE OVERRIDE IS THE LIFECYCLE GATE'S INSTRUMENT, NOT A
      // PRODUCTION KNOB: a session using it is not talking to its system at
      // all. It exists because criteria 3 and 4 are only checkable when the
      // remote's bytes DIFFER from the host's at the same path, and that gate
      // must not need a container. Reported on the session's own stream,
      // loudly, every launch — a silent stand-in for a remote is the worst
      // outcome this whole subsystem has.
      const sourceOverrideRoot = process.env.CC_FUSE_SOURCE_OVERRIDE_ROOT || null;
      if (sourceOverrideRoot) {
        inst._emitUi({ kind: 'system', subtype: 'stderr', data: { line:
          `cc-fuse: CC_FUSE_SOURCE_OVERRIDE_ROOT=${sourceOverrideRoot} — this session's file tools are `
          + `served from a LOCAL DIRECTORY, not from system '${redirectPlacement.systemId}'` } });
      }
      inst.attachFuse(new FuseSession({
        plan: buildFusePlan({
          instanceId: id,
          cwdInside: cwd,
          sourceOverrideRoot,
          markPath: claudeCommand,
          tiers,
        }),
        // ONE SPELLING PER PATH, and it is the system's. `systemSource` takes
        // no root: a path P from the daemon IS the path on the system, so
        // there is no `root + P` arithmetic and no place for one to be wrong.
        source: sourceOverrideRoot
          ? localDirSource(sourceOverrideRoot)
          : systemSource(redirectPlacement.system, {
            // ONTO THE SESSION'S OWN STREAM. Every line here is a reason a
            // control frame was REFUSED, which the worker sees as a bare
            // -EIO; the session's stderr is where someone reading that will
            // be. `FuseSession`'s own `log` sink is not wired at this site.
            log: (line) => inst._emitUi({ kind: 'system', subtype: 'stderr', data: { line } }),
          }),
        ccBootId: BOOT_ID,
        emit: (ev) => inst._emitUi(ev),
        afterTeardown: () => { void this._afterFuseTeardown(); },
      }));
    }
  }
}

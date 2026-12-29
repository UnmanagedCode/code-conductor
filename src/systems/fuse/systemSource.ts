// THE REMOTE SOURCE OVER A REAL `System` HANDLE.
//
// NO ROOT ARGUMENT: a path `P` from the daemon is the path ON THE SYSTEM, so
// there is no `root + P` arithmetic to get wrong.
//
// ABSENT IS NOT UNREACHABLE. Only ENOENT and ENOTDIR may become `null` here;
// ETRANSPORT, EACCES, ETIMEDOUT, EUNKNOWN and every other failure is an error
// the handler turns into a REFUSED reply and no mutation. `SourceError`
// (remoteSource.ts) says what conflating the two destroys.

import { promises as fsp } from 'node:fs';
import { SystemError } from '../protocol.ts';
import { publishesRemoteChanges, type System, type SystemDirent, type SystemLstat } from '../system.ts';
import type { RemoteChild, RemoteDirAnswer, RemoteSource, RemoteStat, SourceError } from './remoteSource.ts';

// The two codes that mean "the source genuinely has nothing at this path", and
// the ONLY two. Named once so a reader can see the whole allow-list at a
// glance rather than finding it spelled three times.
function isAbsence(e: unknown): boolean {
  return e instanceof SystemError && (e.code === 'ENOENT' || e.code === 'ENOTDIR');
}

function reason(op: string, p: string, e: unknown): SourceError {
  const code = e instanceof SystemError ? `${e.code}: ` : '';
  return { error: `${op} '${p}': ${code}${e instanceof Error ? e.message : String(e)}` };
}

// A `SystemLstat` as the mirror can carry it, or null for a kind it cannot. A
// device, fifo or socket has no faithful mirror representation, and a regular
// file standing in for one would answer wrongly about what it is — the same
// judgement `localDirSource` makes, so the two sources agree.
function asRemoteStat(st: SystemLstat): RemoteStat | null {
  if (st.kind === 'symlink') {
    return { kind: 'symlink', size: st.size, mode: st.mode & 0o7777, mtimeMs: st.mtimeMs, target: st.target ?? '' };
  }
  if (st.kind === 'dir') return { kind: 'dir', size: st.size, mode: st.mode & 0o7777, mtimeMs: st.mtimeMs };
  if (st.kind === 'file') return { kind: 'file', size: st.size, mode: st.mode & 0o7777, mtimeMs: st.mtimeMs };
  return null;
}

export function systemSource(system: System, opts: { log?: (line: string) => void } = {}): RemoteSource {
  const note = (line: string): void => opts.log?.(`cc-union source[${system.id}]: ${line}`);

  return {
    ...(publishesRemoteChanges(system)
      ? { onChange: (listener: (paths: readonly string[]) => void) => system.onRemoteChange((c) => listener(c.paths)) }
      : {}),

    // ONE ROUND TRIP. `lstat` already folds ENOENT and ENOTDIR into `null`, so
    // an absence arrives here as a value and only a real failure throws.
    async stat(p) {
      try {
        const st = await system.lstat(p);
        return st === null ? null : asRemoteStat(st);
      } catch (e) {
        note(`stat '${p}' failed: ${String(e)}`);
        return reason('stat', p, e);
      }
    },

    // ONE ROUND TRIP FOR THE WHOLE DIRECTORY, which is what the widened
    // `SystemDirent` exists for: the mode, size, mtime and symlink target of
    // every child ride the same `find`, where a name-and-kind listing would
    // cost a second round trip PER CHILD.
    async list(p) {
      let kids;
      try { kids = await system.readDir(p); }
      catch (e) {
        // ENOENT/ENOTDIR are the source genuinely having no directory here.
        // Anything else is cc failing to ask, and answering "absent" to that
        // would unmirror the whole directory.
        if (isAbsence(e)) return null;
        note(`list '${p}' failed: ${String(e)}`);
        return reason('list', p, e);
      }
      const out: RemoteChild[] = [];
      for (const c of kids) {
        const st = asRemoteStat(c);
        if (st !== null) out.push({ name: c.name, ...st });
      }
      return out;
    },

    // ONE `exec` FOR THE WHOLE CHAIN (`System.readDirs`). Each request keeps
    // its own verdict; only a failure of the call itself is a SourceError.
    async readDirs(reqs) {
      let got;
      try { got = await system.readDirs(reqs); }
      catch (e) {
        note(`readDirs failed: ${String(e)}`);
        return reason('readDirs', reqs.map(r => r.path).join(' '), e);
      }
      const kids = (es: readonly SystemDirent[]): RemoteChild[] => {
        const out: RemoteChild[] = [];
        for (const c of es) {
          const st = asRemoteStat(c);
          if (st !== null) out.push({ name: c.name, ...st });
        }
        return out;
      };
      return got.map((r): RemoteDirAnswer => {
        switch (r.status) {
          case 'ok': return { path: r.path, status: 'listed', self: asRemoteStat(r.self), children: kids(r.entries) };
          case 'absent': return { path: r.path, status: 'listed', self: null, children: null };
          case 'notdir': return { path: r.path, status: 'notdir', self: asRemoteStat(r.self) };
          case 'over-fence': return { path: r.path, status: 'over-fence', self: asRemoteStat(r.self) };
          case 'stat-only': return { path: r.path, status: 'stat-only', stat: r.stat === null ? null : asRemoteStat(r.stat) };
          case 'unreadable': return { path: r.path, status: 'unreadable', code: r.code, error: `readDirs '${r.path}': ${r.code}` };
        }
      });
    },

    async fetch(p, dest) {
      let bytes: Buffer;
      try { bytes = await system.readFileBytes(p); }
      catch (e) {
        if (e instanceof SystemError && e.code === 'ENOENT') return 'absent';
        note(`fetch '${p}' failed: ${String(e)}`);
        return 'refused';
      }
      // The handler has already `#shape`d `dest` to the source's size and mode,
      // so this overwrites IN PLACE and keeps that inode — which is what the
      // revalidate fingerprint is recorded against. For a READ-ONLY stub the
      // handler hands this a scratch path instead and renames it over the stub,
      // since cc never opens a read-only mirror file for write.
      try { await fsp.writeFile(dest, bytes); return 'ok'; }
      catch (e) { note(`fetch '${p}' could not land in the mirror: ${String(e)}`); return 'refused'; }
    },

    // A DECLARED removal, never one inferred from an absent mirror entry.
    // `removeEntry` is non-recursive by contract and resolves on an absent
    // path, so both halves of `localDirSource`'s behaviour come from the
    // interface rather than from a branch here.
    async remove(p) {
      try { await system.removeEntry(p); return 'ok'; }
      catch (e) { note(`remove '${p}' failed: ${String(e)}`); return reason('remove', p, e); }
    },

    // RECONCILE: make the source entry at `p` match the MIRROR entry at `src`.
    async push(src, p, opts) {
      let mirror;
      try { mirror = await fsp.lstat(src); }
      catch {
        // AN ABSENT MIRROR ENTRY IS NOT A DELETION — a removal is declared on
        // the frame. Byte-identical to localDirSource's wording, so a caller
        // (and a test) cannot tell the two sources apart by it.
        return { error: `the mirror holds nothing at '${p}'` };
      }
      const kind = mirror.isSymbolicLink() ? 'symlink' : mirror.isDirectory() ? 'dir' : mirror.isFile() ? 'file' : null;
      if (kind === null) return { error: `'${p}' is a kind the mirror cannot carry` };
      const mode = mirror.mode & 0o7777;
      // `atomic` creates the parent and renames over the target, and `mode` is
      // what makes the write PRESERVING — the rename installs the temp file, so
      // without it an edited script comes back 0644
      // (docs/systems-protocol.md §6).
      const land = async (): Promise<void> => {
        if (kind === 'symlink') return system.symlink(await fsp.readlink(src), p);
        if (kind === 'dir') {
          // A SYMLINK AT `p` IS THE ONE KIND CHANGE THE RETRY BELOW CANNOT REACH,
          // because nothing fails: `mkdir -p` over a symlink-to-directory exits
          // 0 leaving the link, and `chmod` then FOLLOWS it, so the push answers
          // 'ok' with a link where the mirror says directory, and any mode change
          // landed on a directory nobody named. Neither command has a no-follow
          // form, so the kind is asked for, one round trip on the DIR arm only.
          const at = await system.lstat(p);
          if (at !== null && at.kind !== 'dir') await system.removeEntry(p);
          await system.mkdir(p, { recursive: true });
          if (opts.dirMode !== null) await system.chmod(p, opts.dirMode);
          return;
        }
        return system.writeFileBytes(p, await fsp.readFile(src), { atomic: true, mode });
      };
      try {
        await land();
        return 'ok';
      } catch (e) {
        // A SOURCE ENTRY OF THE WRONG KIND IS REPLACED, NOT ADJUSTED, as
        // `localDirSource` does; otherwise the two sources answer differently for
        // one mirror state and the deterministic suite stops standing in for the
        // transport. The first attempt is the probe, so only a kind change costs
        // a second one (a stat-then-branch would cost every push). `removeEntry`
        // is non-recursive, so a non-empty directory refuses ENOTEMPTY, as
        // `localDirSource`'s `rmdir` does.
        //
        // Today a wrong-kind entry at `p` raises EISDIR only (a file or symlink
        // whose source copy is a directory): `ln -sfnT`'s `-f` replaces a
        // non-directory, and the dir arm above pre-cleans. EEXIST and ENOTDIR are
        // kept because they become live if the `-f` or the pre-clean goes.
        const code = e instanceof SystemError ? e.code : null;
        if (code === 'EISDIR' || code === 'EEXIST' || code === 'ENOTDIR') {
          try {
            await system.removeEntry(p);
            await land();
            return 'ok';
          } catch (again) {
            note(`push '${p}' failed after replacing a wrong-kind entry: ${String(again)}`);
            return reason('push', p, again);
          }
        }
        note(`push '${p}' failed: ${String(e)}`);
        return reason('push', p, e);
      }
    },
  };
}

// A CASE-INSENSITIVE, CASE-PRESERVING REMOTE on a case-sensitive host: a Proxy
// around a real `System` whose every path argument is answered at the STORED
// spelling when only the case differs, while listings keep the stored names —
// what a Windows remote does. A path that matches nothing passes through
// unchanged, so creating a new name stores it as spelled.
//
// `root` bounds the folding: the host's own path above it is left alone. The
// wrapped system's far side must be this machine's filesystem (the reference
// provider's is).

import path from 'node:path';
import { readdirSync } from 'node:fs';

const PATH_ARG = {
  lstat: 0, readDir: 0, readFileBytes: 0, writeFileBytes: 0, removeEntry: 0, mkdir: 0, chmod: 0, symlink: 1,
};

export function foldingSystem(system, root) {
  const stored = (p) => {
    const rel = path.posix.relative(root, p);
    if (rel === '' || rel.startsWith('..')) return p;
    let at = root;
    for (const part of rel.split('/')) {
      let names = [];
      try { names = readdirSync(at); } catch { /* nothing there to fold onto */ }
      const hit = names.includes(part) ? part : names.find((n) => n.toLowerCase() === part.toLowerCase());
      at = path.posix.join(at, hit ?? part);
    }
    return at;
  };
  return new Proxy(system, {
    get(target, key) {
      const v = Reflect.get(target, key, target);
      if (typeof v !== 'function') return v;
      if (key === 'readDirs') {
        // Answered under the path ASKED FOR, as the far side echoes it.
        return async (reqs) => (await target.readDirs(reqs.map((r) => ({ ...r, path: stored(r.path) }))))
          .map((r, i) => ({ ...r, path: reqs[i].path }));
      }
      const at = PATH_ARG[key];
      if (at === undefined) return v.bind(target);
      return (...args) => v.apply(target, args.map((a, i) => (i === at ? stored(a) : a)));
    },
  });
}

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { errCode } from '../shared/basics.ts';
import { createKeyedQueue } from './keyedQueue.ts';

// Generic file mechanisms for cc-owned logs. Callers own the policy (paths, caps).

// One generation: `previous` is overwritten. Creates current's parent; a missing current is fine.
export async function rotateFile(current: string, previous: string): Promise<void> {
  await fs.mkdir(path.dirname(current), { recursive: true });
  try { await fs.rename(current, previous); }
  catch (e) { if (errCode(e) !== 'ENOENT') throw e; }
}

// Over `maxBytes`: keep the newest `keepBytes`, behind a marker line. Returns
// whether it trimmed.
//
// Size check, tail read, truncate and rewrite all run on ONE descriptor; never
// re-resolve the path between them. A start that rotates the log mid-trim
// renames the file away, and the trim must then land on that rotated file, not
// truncate the new log or put the old run's tail into it. The mode is 'r+', not
// 'a+': it never creates a missing file, and truncation on Windows needs write
// access, which libuv's 'a'/'a+' (FILE_APPEND_DATA only) lack.
//
// The child writing the log keeps O_APPEND (openBackendLog), so after the
// truncate it writes at the new end of file. This fd does not append, so a line
// the child writes between the truncate and the rewrite is overwritten, and one
// longer than the rewrite can leave its suffix after the tail. Accepted: a
// child cannot be asked to cooperate.
export async function trimLog(file: string, { maxBytes, keepBytes }: { maxBytes: number; keepBytes: number }): Promise<boolean> {
  let fh: fs.FileHandle;
  try { fh = await fs.open(file, 'r+'); }
  catch (e) { if (errCode(e) === 'ENOENT') return false; throw e; }
  try {
    const { size } = await fh.stat();
    if (size <= maxBytes) return false;
    const kept = Buffer.alloc(Math.min(keepBytes, size));
    const { bytesRead } = await fh.read(kept, 0, kept.length, size - kept.length);
    const tail = kept.subarray(0, bytesRead);
    const marker = `[cc ${new Date().toISOString()}: log trimmed, ${size - tail.length} bytes dropped]\n`;
    const out = Buffer.concat([Buffer.from(marker), tail]);
    await fh.truncate(0);
    // FileHandle.write may write less than asked: loop until the whole buffer is out.
    for (let done = 0; done < out.length;) {
      const { bytesWritten } = await fh.write(out, done, out.length - done, done);
      done += bytesWritten;
    }
    return true;
  } finally { await fh.close(); }
}

const appendQueue = createKeyedQueue();

// Appends `data` to `file`. If `file` is already over `maxBytes`, it is first renamed to `previous`
// (rotateFile), so `file` restarts at this call's first byte. All calls for one file are serialised
// in-process, in call order. A failure (stat other than ENOENT, rename, append) rejects to its own
// caller and does not block the next call.
export function appendRotating(file: string, data: Buffer, { maxBytes, previous }: { maxBytes: number; previous: string }): Promise<void> {
  return appendQueue(path.resolve(file), async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    let size = 0;
    try { size = (await fs.stat(file)).size; }
    catch (e) { if (errCode(e) !== 'ENOENT') throw e; }
    if (size > maxBytes) await rotateFile(file, previous);
    await fs.appendFile(file, data);
  });
}

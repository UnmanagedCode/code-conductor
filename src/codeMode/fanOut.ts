// `cc.parallel` and `cc.pipeline`: many calls at once, where a failure fills
// its own slot instead of ending the program. Runs in the child, so it imports
// only shared/basics.ts. Contract: docs/code-mode.md → Many at once.

import { isRecord } from '../../shared/basics.ts';

// `error` holds the thrown error's name, message and own fields, every one of
// them JSON, so a program can return slots as they are.
export type Slot = { ok: true; value: unknown } | { ok: false; error: { name: string; message: string } & Record<string, unknown> };

// `v` as JSON holds it, or as a string when JSON cannot.
function jsonValue(v: unknown): unknown {
  if (typeof v === 'number' && !Number.isFinite(v)) return String(v);
  try {
    const text = JSON.stringify(v);
    if (text !== undefined) return JSON.parse(text) as unknown;
  } catch { /* a cycle or a bigint */ }
  return String(v);
}

function slotError(e: unknown): Extract<Slot, { ok: false }>['error'] {
  if (!isRecord(e)) return { name: 'Error', message: String(e) };
  const own = Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined).map(([k, v]) => [k, jsonValue(v)]));
  return { ...own, name: String(e.name ?? 'Error'), message: String(e.message ?? '') };
}

async function slotOf(run: () => unknown): Promise<Slot> {
  try { return { ok: true, value: await run() }; } catch (e) { return { ok: false, error: slotError(e) }; }
}

// The TypeError for a call that runs nothing. A promise among `args`, or in an
// array there, is already running and nobody will await it: it is handled here,
// because an unhandled rejection ends the whole program.
function refusal(message: string, args: readonly unknown[]): TypeError {
  for (const v of args.flat()) if (v instanceof Promise) v.catch(() => {});
  return new TypeError(message);
}

// Checked before anything runs.
function assertFunctions(fns: readonly unknown[], where: string, args: readonly unknown[]): void {
  fns.forEach((fn, i) => {
    if (typeof fn === 'function') return;
    const got = fn instanceof Promise ? 'a promise, which is already running: wrap the call, `() => cc.agent(...)`' : fn === null ? 'null' : Array.isArray(fn) ? 'an array' : typeof fn;
    throw refusal(`${where} ${i + 1} must be a function, got ${got}`, args);
  });
}

// Runs every function at once. Slots come in input order.
export async function parallel(fns: unknown): Promise<Slot[]> {
  if (!Array.isArray(fns)) throw refusal('cc.parallel takes an array of functions', [fns]);
  assertFunctions(fns, 'cc.parallel: item', [fns]);
  return Promise.all((fns as Array<() => unknown>).map(slotOf));
}

// Runs each item through the stages on its own: no item waits for another, and
// one that fails skips its remaining stages.
export async function pipeline(items: unknown, ...stages: unknown[]): Promise<Slot[]> {
  if (!Array.isArray(items)) throw refusal('cc.pipeline takes an array of items, then its stages', [items, ...stages]);
  if (stages.length === 0) throw refusal('cc.pipeline needs at least one stage', [items]);
  assertFunctions(stages, 'cc.pipeline: stage', [items, ...stages]);
  return Promise.all(items.map((item: unknown, i) => slotOf(async () => {
    let value = item;
    for (const stage of stages as Array<(previousResult: unknown, item: unknown, index: number) => unknown>) value = await stage(value, item, i);
    return value;
  })));
}

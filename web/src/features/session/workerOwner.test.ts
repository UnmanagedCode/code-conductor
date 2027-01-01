import { describe, expect, it } from 'vitest';
import { CI, CI_LABEL, C1, C1_LABEL, C2, C2_LABEL, fleet } from '@/test/workerFleet';
import { isBackToOwnerKey, ownerSendBlock, workerOwnerOf } from './workerOwner';

const conductRows = [{ sessionId: CI, firstPrompt: CI_LABEL, lastActivity: 5 }] as any[];
const ownerOf = (f: ReturnType<typeof fleet>, w: any) => workerOwnerOf(w, { instances: Object.values(f), conductRows });

describe('workerOwnerOf', () => {
  it('conductor and hand-spawned resolve to none', () => {
    const f = fleet();
    expect(ownerOf(f, f.w1).kind).toBe('owned'); // premise: the same context does resolve a worker
    expect(ownerOf(f, f.c1)).toEqual({ kind: 'none' });
    expect(ownerOf(f, f.h)).toEqual({ kind: 'none' });
  });

  // Invariant: a conducted session in the conductor project (a section lead) is a worker of its owner; a non-conducted one is not.
  it('a section lead resolves to its lead as an owned worker; a top-level conductor resolves to none', () => {
    const f = fleet();
    const lead = { ...f.c2, conducted: true, rootSessionId: C1 };
    expect(ownerOf(f, lead)).toMatchObject({ kind: 'owned', sessionId: C1, label: C1_LABEL, target: { kind: 'select', instanceId: f.c1.id } });
    expect(ownerOf(f, f.c1)).toEqual({ kind: 'none' }); // premise: a top-level conductor stays none
  });

  // Invariant: a worker's owner is its direct spawner when that is a live section lead (its sid, label and instance), otherwise the root conductor.
  it('a section lead\'s worker resolves to the section lead; an ordinary worker of the lead still resolves to the lead', () => {
    const f = fleet();
    const lead = { ...f.c2, conducted: true, rootSessionId: C1 }; // sid C2 / label C2_LABEL, distinct from the root C1
    const g = { ...f, c2: lead };
    const sub = { ...f.w1, callerInstanceId: lead.id }; // root owner C1, spawned by the section lead
    expect(ownerOf(g, sub)).toMatchObject({ kind: 'owned', sessionId: C2, label: C2_LABEL, target: { kind: 'select', instanceId: lead.id } });
    const plain = { ...f.w1, callerInstanceId: f.c1.id };
    expect(ownerOf(g, plain)).toMatchObject({ kind: 'owned', sessionId: C1, label: C1_LABEL, target: { kind: 'select', instanceId: f.c1.id } });
  });

  // Invariant: only a live section-lead spawner is the owner; an exited one is skipped and the worker resolves to the root conductor.
  it('a worker whose section-lead spawner has exited resolves to the root conductor', () => {
    const f = fleet();
    const lead = { ...f.c2, conducted: true, rootSessionId: C1, status: 'exited' };
    const sub = { ...f.w1, callerInstanceId: lead.id };
    expect(ownerOf({ ...f, c2: lead }, sub)).toMatchObject({ kind: 'owned', sessionId: C1, label: C1_LABEL, target: { kind: 'select', instanceId: f.c1.id } });
  });

  // Invariant: a conducted spawner outside the conductor project is no owner; the worker resolves to its root conductor.
  it('a worker spawned by an ordinary conducted worker resolves to the root, not to that worker', () => {
    const f = fleet();
    const mid = { ...f.w2, sessionId: 'w-mid', id: 'i-w-mid', title: 'Wmid', rootSessionId: C1 };
    const sub = { ...f.w1, callerInstanceId: mid.id, rootSessionId: C1 };
    const g = { ...f, mid };
    expect(ownerOf(g, sub)).toMatchObject({ kind: 'owned', sessionId: C1, label: C1_LABEL, target: { kind: 'select', instanceId: f.c1.id } });
  });

  // Invariant: a top-level conductor is not a section lead, so a dead worker with no reported root resolves through its listed spawner's own root (that conductor); with no listed spawner it stays unknown.
  it('a dead worker whose caller is a top-level conductor resolves to that conductor; an unlisted caller stays unknown', () => {
    const f = fleet();
    const dead = { ...f.w1, status: 'exited', rootSessionId: null, callerInstanceId: f.c1.id };
    expect(ownerOf(f, dead)).toMatchObject({ kind: 'owned', sessionId: C1, label: C1_LABEL, target: { kind: 'select', instanceId: f.c1.id } });
    expect(ownerOf(f, { ...dead, callerInstanceId: 'i-gone' })).toEqual({ kind: 'unknown' });
  });

  // Invariant: a worker of a restarted conductor resolves to that conductor's listed instance, before and after its row names the new instance.
  it('a worker of a stopped and resumed conductor resolves to it with a stale caller and with the new one', () => {
    const f = fleet();
    const owned = { kind: 'owned', sessionId: C1, label: C1_LABEL, target: { kind: 'select', instanceId: f.c1.id } };
    expect(ownerOf(f, { ...f.w1, callerInstanceId: 'i-before-restart' })).toMatchObject(owned);
    expect(ownerOf(f, { ...f.w1, callerInstanceId: f.c1.id })).toMatchObject(owned);
  });

  it('a live conducted worker resolves its owner\'s label and instance; C1 and C2 workers resolve differently', () => {
    const f = fleet();
    const o1 = ownerOf(f, f.w1);
    const o2 = ownerOf(f, f.w2);
    expect(o1).toMatchObject({ kind: 'owned', sessionId: C1, label: C1_LABEL });
    expect(o2).toMatchObject({ kind: 'owned', sessionId: C2, label: C2_LABEL });
    expect((o1 as any).instance?.id).toBe(f.c1.id);
    expect((o2 as any).instance?.id).toBe(f.c2.id);
  });

  it('rootSessionId null resolves to unknown', () => {
    const f = fleet();
    expect(ownerOf(f, f.wu)).toEqual({ kind: 'unknown' });
  });

  it('owner instance listed → select target; inactive listed conductor → resume-conductor; absent owner → no target', () => {
    const f = fleet();
    expect(ownerOf(f, f.w1)).toMatchObject({ target: { kind: 'select', instanceId: f.c1.id } });
    expect(ownerOf(f, f.wi)).toMatchObject({ kind: 'owned', label: CI_LABEL, instance: null, target: { kind: 'resume-conductor' } });
    expect(ownerOf(f, f.wa)).toMatchObject({ kind: 'owned', instance: null, target: null });
  });
});

describe('ownerSendBlock', () => {
  const owned = (instance: any) => ({ kind: 'owned' as const, sessionId: C1, label: 'Alpha', instance, target: null });
  it('idle and turn owner → null; no instance / spawning / modelSwitch / overageStoppedUnarmed → a reason', () => {
    const f = fleet();
    expect(ownerSendBlock(owned(f.c1))).toBeNull();
    expect(ownerSendBlock(owned({ ...f.c1, status: 'turn' }))).toBeNull();
    const reasons = [owned(null), owned({ ...f.c1, status: 'spawning' }), owned({ ...f.c1, modelSwitch: { to: 'x' } }), owned({ ...f.c1, overageStoppedUnarmed: true }), owned({ ...f.c1, status: 'exited' }), owned({ ...f.c1, status: 'crashed' })].map(ownerSendBlock);
    for (const reason of reasons) {
      expect(typeof reason).toBe('string');
      expect(reason).toContain('Alpha');
    }
    // No instance, exited and crashed all read as not running; spawning, switching and overage each differ.
    expect(reasons[0]).toBe(reasons[4]);
    expect(reasons[4]).toBe(reasons[5]);
    expect(new Set(reasons).size).toBe(4);
  });

  it('an owner under a rewrite hold → a reason naming it', () => {
    // Invariant: the owner path refuses while the owner's prompts are held, with a reason that names the owner.
    const f = fleet();
    expect(ownerSendBlock(owned({ ...f.c1, rewriteBlocksPrompts: true }))).toBe('Alpha is restarting');
  });
});

describe('isBackToOwnerKey', () => {
  const key = (init: KeyboardEventInit = {}, target?: Element) => {
    const e = new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true, ...init });
    if (target) Object.defineProperty(e, 'target', { value: target });
    return e;
  };
  it('Alt+ArrowUp only', () => {
    expect(isBackToOwnerKey(key())).toBe(true);
    expect(isBackToOwnerKey(key({ altKey: false }))).toBe(false);
    expect(isBackToOwnerKey(key({ key: 'ArrowDown' }))).toBe(false);
  });
  it('Shift/Ctrl/Meta, repeat, composing and defaultPrevented are ignored', () => {
    expect(isBackToOwnerKey(key())).toBe(true); // premise: the same event passes unmodified
    for (const init of [{ shiftKey: true }, { ctrlKey: true }, { metaKey: true }, { repeat: true }, { isComposing: true }]) {
      expect(isBackToOwnerKey(key(init))).toBe(false);
    }
    const prevented = key();
    prevented.preventDefault();
    expect(isBackToOwnerKey(prevented)).toBe(false);
  });
  it('a target inside menu/dialog/alertdialog/listbox/combobox or a select is ignored', () => {
    for (const html of ['<div role="menu"><button id="t"></button></div>', '<div role="dialog"><textarea id="t"></textarea></div>', '<div role="alertdialog"><button id="t"></button></div>',
      '<div role="listbox"><div id="t"></div></div>', '<div role="combobox" id="t"></div>', '<select id="t"></select>']) {
      document.body.innerHTML = html;
      expect(isBackToOwnerKey(key({}, document.getElementById('t')!))).toBe(false);
    }
    document.body.innerHTML = '<textarea id="t"></textarea>';
    expect(isBackToOwnerKey(key({}, document.getElementById('t')!))).toBe(true);
    document.body.innerHTML = '';
  });
});

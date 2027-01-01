import * as React from 'react';
import { TOPIC_NAME_MAX } from '@shared/topics';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ColorSwatches, firstUnusedColor } from '@/components/ColorSwatches';
import { useStore } from '@/state/createStore';
import { createTopic, updateTopic } from '@/features/topics';
import { topicsStore } from '@/features/topics/store';
import { closeDialog, dialogStore } from './api';
import { FormError } from './FormError';
import { useOpenKey } from './useOpenKey';

/**
 * New topic (id null) or Edit topic: a name and a palette colour. A new topic takes the first colour no topic uses, and
 * files `conductor` under itself when the dialog was opened from one.
 */
function TopicBody({ id, conductor }: { id: string | null; conductor?: string }) {
  const original = React.useMemo(() => (id ? topicsStore.get().doc.topics.find((t) => t.id === id) ?? null : null), [id]);
  const [name, setName] = React.useState(original?.name ?? '');
  const [color, setColor] = React.useState(() => original?.color ?? firstUnusedColor(topicsStore.get().doc.topics.map((t) => t.color)));
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(false);

  async function save() {
    setBusy(true);
    setError('');
    try {
      if (original) {
        const patch: { name?: string; color?: string } = {};
        if (name !== original.name) patch.name = name;
        if (color !== original.color) patch.color = color;
        if (patch.name !== undefined || patch.color !== undefined) await updateTopic(original.id, patch);
      } else {
        await createTopic(name, color, conductor);
      }
      closeDialog('topic');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <DialogHeader>
        <DialogTitle>{original ? `Edit topic ${original.name}` : 'New topic'}</DialogTitle>
        <DialogDescription>A topic groups conductors; the sidebar can show one topic at a time.</DialogDescription>
      </DialogHeader>
      <div className="grid gap-2">
        <Label htmlFor="topic-name">Topic name</Label>
        <Input id="topic-name" value={name} maxLength={TOPIC_NAME_MAX} onChange={(e) => setName(e.target.value)} autoFocus placeholder="cc sidebar, client-X" />
      </div>
      <div className="grid gap-2">
        <Label id="topic-color-label">Colour</Label>
        <ColorSwatches labelledBy="topic-color-label" value={color} onChange={setColor} />
      </div>
      <FormError>{error}</FormError>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={() => closeDialog('topic')}>Cancel</Button>
        <Button type="submit" disabled={busy}>{original ? 'Save' : 'Create'}</Button>
      </DialogFooter>
    </form>
  );
}

export function TopicDialog() {
  const slot = useStore(dialogStore, (s) => s.topic);
  const key = useOpenKey(slot);
  return (
    <Dialog open={!!slot} onOpenChange={(o) => { if (!o) closeDialog('topic'); }}>
      {slot && <DialogContent className="sm:max-w-md" data-dialog="topic"><TopicBody key={key} id={slot.id} conductor={slot.conductor} /></DialogContent>}
    </Dialog>
  );
}

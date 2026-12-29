// Conduct: spawn a conductor straight away (no dialog) — a pristine session in the
// hidden `.conduct` project, code mode, on the Conductor role (listed
// nowhere until its first prompt; app/pristine.ts). The server
// ensures the project and resolves the role's current model and default effort.
// The created instance is selected as soon as the create answers; the project
// lists refresh behind it. The conductor is filed under `topic` in the same
// request: by default the active topic scope, none on All or Other.
import { apiFetch } from '@shared/http';
import { newConductorSpawnBody } from '@shared/newConductor';
import { createStore } from '@/state/createStore';
import { adoptInstance, refreshProjects, selectInstance } from '@/app/controller';
import { beginGesture, gestureOvertaken } from '@/app/gestures';
import { toast } from '@/ui/feedback';
import { scopeForSpawn } from '@/features/topics/store';
import type { Instance } from '@/state/types';

export const conductStore = createStore({ starting: false });

export async function startConducting(topic: string | undefined = scopeForSpawn()) {
  if (conductStore.get().starting) return;
  conductStore.set({ starting: true });
  const gesture = beginGesture();
  try {
    const inst = await apiFetch<Instance>('/api/instances', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(newConductorSpawnBody('code', topic)),
    });
    adoptInstance(inst);
    if (!gestureOvertaken(gesture)) selectInstance(inst.id, { userGesture: true, gesture });
    refreshProjects().catch((e) => console.warn('refreshProjects after Conduct failed:', e));
  } catch (e: any) {
    toast.error('The conductor failed to start', e.message);
  } finally {
    conductStore.set({ starting: false });
  }
}

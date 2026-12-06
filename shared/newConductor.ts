// The POST /api/instances body that starts a New conductor: a pristine normal
// session in the hidden conduct project, on the Conductor role. One body for
// both callers — the UI's New conductor (web/src/features/dialogs/conduct.ts,
// always code mode) and the headless runner (src/headless/runner.ts) — so a
// headless root is spawned exactly as the UI spawns one. The project literal is
// CONDUCT_PROJECT_NAME's value (shared/ cannot import src/); a node test pins
// the two equal. `topic` (a topic id, shared/topics.ts) files the new conductor
// under that topic in the same request; it is sent only when given.

export interface NewConductorSpawnBody {
  project: string;
  role: 'conductor';
  mode: 'plan' | 'bypassPermissions';
  pristine: true;
  topic?: string;
}

export function newConductorSpawnBody(mode: 'code' | 'plan', topic?: string): NewConductorSpawnBody {
  const body: NewConductorSpawnBody = { project: '.conduct', role: 'conductor', mode: mode === 'plan' ? 'plan' : 'bypassPermissions', pristine: true };
  if (topic !== undefined) body.topic = topic;
  return body;
}

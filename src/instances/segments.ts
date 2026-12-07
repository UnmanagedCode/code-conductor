import type { Instance } from '../instances.ts';

// The backing ids an instance has run under, in memory. Guarded because several
// suites inject bare `{ id, sessionId }` stand-ins straight into `byId`, and the
// session-id resolvers that read it (`answersTo` and `InstanceManager._refOwners`
// in src/instances.ts) sit on the MCP hot path — they must degrade on a partial
// entry, never throw. A real Instance always has the array (its field initializer sets it).
export function segmentsOf(i: Instance): string[] {
  return i._segments ?? [];
}

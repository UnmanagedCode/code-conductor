// The shared topics document (GET /api/topics) and this browser's active scope.
// The scope persists per browser under SCOPE_KEY; a scope naming a topic the
// document no longer lists falls back to All, as does Other while no topic exists.
import { createStore } from '@/state/createStore';
import { ALL_SCOPE, OTHER_SCOPE, isTopicId, resolveScope, type Scope } from '@shared/topics';
import { localStore } from '@shared/pageScope';
import type { TopicsDoc } from '@shared/wireRows';

const SCOPE_KEY = 'code-conductor:topic-scope';

export const topicsStore = createStore<{ doc: TopicsDoc }>({ doc: { topics: [], members: {} } });

function readScope(): Scope {
  try {
    const v = localStore()?.getItem(SCOPE_KEY);
    return v === ALL_SCOPE || v === OTHER_SCOPE || isTopicId(v) ? v : ALL_SCOPE;
  } catch {
    return ALL_SCOPE;
  }
}

export const scopeStore = createStore<{ scope: Scope }>({ scope: readScope() });

export function setScope(scope: Scope): void {
  scopeStore.set({ scope });
  try { localStore()?.setItem(SCOPE_KEY, scope); } catch { /* storage unavailable */ }
}

/** Takes a fetched document; a scope it no longer lists (Other with no topic included) resets to All. */
export function setTopicsDoc(doc: TopicsDoc): void {
  topicsStore.set({ doc });
  const scope = scopeStore.get().scope;
  if (resolveScope(doc, scope) !== scope) setScope(ALL_SCOPE);
}

/** The topic a Conduct spawn files its conductor under: the active topic, none on All or Other. */
export function scopeForSpawn(): string | undefined {
  const scope = resolveScope(topicsStore.get().doc, scopeStore.get().scope);
  return isTopicId(scope) ? scope : undefined;
}

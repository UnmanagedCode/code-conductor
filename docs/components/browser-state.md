# Components: browser state and notifications per cc

Several ccs can share one address: one at the root, others under a path. The browser then gives them one `localStorage`, one `sessionStorage` per tab and one notification tray. This file says how each cc keeps to its own part.

## `shared/pageScope.ts`

The only client module that touches browser storage. `web/src/storageGuard.test.ts` fails on any other use in `web/src/`, `shared/` or `web/public/`, and on an inline script of `web/index.html` that does more than read a shared key.

**A cc's identity is its base path**, `appUrl('/')` (`shared/appUrl.ts`): the directory of `document.baseURI`.

| The page | Base path |
|---|---|
| at the root | `/` |
| under `CC_BASE_PATH=/apps/cc-2` | `/apps/cc-2/` |
| forwarded by another cc ([protocol/servers.md](../protocol/servers.md)) | `<that cc's base path>servers/<id>/` |
| served elsewhere with a `<base href>` (a plugin route that serves cc's document) | the `<base>`'s, so it is the same cc and shares its state |

Never derive it from `location.pathname`: that gives the last row a state of its own.

| Export | Does |
|---|---|
| `pageScoped(name)` | `name` at the root, else `cc@<base>:<name>`, e.g. `cc@/servers/s_ab12cd34/:code-conductor:app-pins`. The scope is in front, so no scoped key starts with a name cc looks for |
| `localStore()`, `tabStore()` | this cc's `localStorage` / `sessionStorage` as a `PageStorage`: `getItem`, `setItem`, `removeItem`, `keys()`, all by the unscoped name. `null` where the page has no storage; the methods throw as `Storage` does, so callers keep their `try`/`catch` |
| `sharedStore()` | `localStorage` with the key as it is, for `SHARED_KEYS` only |
| `SHARED_KEYS` | the keys every cc on the address shares |
| `forgetServer(id)` | deletes both storages' entries of server `id` of this cc, and of the ccs it forwards to. Only for a removal the user confirmed (`removeServer`, `web/src/features/servers/actions.ts`): the entries hold unsent text, so a server missing from a list keeps them |

- `keys()` lists this cc's names. At the root it lists every key of the address, so a caller filters by its own name, as the draft prune does.
- **A new key** goes through `localStore()` or `tabStore()` and is separate per cc with nothing else to do. Sharing one means adding it to `SHARED_KEYS`.
- Every call goes through the real storage object, because the VS Code embed patches `Storage.prototype.getItem` (Theme, below).

### Keys

Key names here and in the rest of the docs are the unscoped names. "Own" is one value per cc.

| Key (`code-conductor:` unless shown) | Owner | |
|---|---|---|
| `theme` | `web/src/app/theme.ts`; read before first paint by `web/index.html` | **shared** |
| `muted-sessions` | `web/src/features/notifications/mutes.ts` | own |
| `app-pins`, `app-recents` | `web/src/features/views/appPrefs.ts` | own |
| `topic-scope` | `web/src/features/topics/store.ts` | own |
| `topics-collapsed`, `workspaces-expanded`, `other-projects-collapsed` | `web/src/features/sidebar/state.ts` | own |
| `strip-folded` | `web/src/features/sidebar/Strip.tsx` | own |
| `sidebar-lens` | `web/src/app/ui.ts` | own |
| `sidebar-width`, `plugin-dock-width` | `web/src/lib/useResizableWidth.ts`; named in `web/src/features/sidebar/derive.ts` and `web/src/features/views/dock.ts` | own |
| `plugin-dock`, `plugin-dock-collapsed` | `web/src/features/views/dock.ts` | own |
| `session-column` | `web/src/app/sessionWidth.ts` | own |
| `plugins-group-by` | `web/src/features/settings/PluginsSection.tsx` | own |
| `diff-mode` | `web/src/features/views/diffMode.ts` | own |
| `workers-show-ended` | `web/src/features/session/endedWorkers.ts` | own |
| `worker-send-ack` | `web/src/features/composer/workerSendAck.ts` | own |
| `draft:<sessionId>` | `web/src/features/composer/drafts.ts` | own |
| `unread` (only removed, at page load) | `web/src/app/viewedMarker.ts` | own |
| `cc:session-stash` | `shared/anchor.ts` | own |
| `view-params` (`sessionStorage`) | `web/src/features/views/api.ts` | own |
| `server-places` (`sessionStorage`) | `web/src/features/servers/places.ts` | own |
| `adopted` (no `code-conductor:`; both storages) | `shared/pageScope.ts` | own; see below |

A plugin page's own keys are not scoped: every cc on the address shares them ([plugin-ui.md](../plugin-ui.md)).

### The one-time copy

Unscoped entries can belong to a cc under a base path. When `shared/pageScope.ts` is evaluated, before any store that reads at import:

| Base path | Copies |
|---|---|
| `/` | nothing: its keys are the unscoped ones |
| contains `/servers/<segment>/` | nothing: the unscoped entries are the forwarding cc's |
| any other | each unscoped `code-conductor:*` entry and `cc:session-stash`, except `SHARED_KEYS`, to its scoped name when that name is absent |

- Once per storage: the scoped key `adopted`, written last, marks it done. A copy that fails (quota) logs one warning and the next load finishes it.
- The originals stay. A cc at the root of the same address may own them.

## Theme

`web/src/app/theme.ts` keeps the choice in the shared key and listens for `storage` events, so a change in one page applies in every other page of the address without a reload. Plugin frames follow their host page's `.dark` class.

The listener re-reads the key and never uses the event's `newValue`. The VS Code embed hides the stored theme by patching `getItem`, so that it follows VS Code; `newValue` would bypass that.

## Notifications

`web/src/features/notifications/notifications.ts` fires them, `web/public/sw.js` handles their clicks. What fires and when: [features/settings.md](../features/settings.md#settings-page-and-app-controls) → Notifications.

- **Tags.** The tray is per address, and an equal tag replaces. `session:<sessionId>` and `cc-summary` go through `pageScoped` at every point they meet the browser: showing, finding, closing, and the clear on focus.
- **`data.page`.** Every notification, the summary included, carries the directory of the page that fired it.
- **Clicks.** A service worker's `matchAll` lists every page of the address: other ccs, host pages, plugin frames. A click considers only a page whose directory **equals** the worker's `registration.scope` or `data.page`. Equality and not a prefix, because `/servers/<id>/` lies under the root cc's scope. `data.page` admits a page of this cc served outside the scope (the `<base href>` row above). The directory is the whole test: a host document in the cc's own directory (`/embed` beside a cc at the root) qualifies too. With no such page, `openWindow` opens a relative URL, so the cc's own path.
- **Clicks in a forwarded cc.** With none of its own pages open, a cc whose scope is `/servers/<id>/` tries the forwarding cc's page: at that cc's directory, without `view` or `focus` in its query. The message then carries `server: <id>`, and that page shows the server on the session. Else `openWindow` opens the forwarding cc at `#server/<id>/session=<sessionId>`. A framed page that is clicked asks its host to show it (`serverShow`, [embedding.md](../embedding.md#server-page)).
- **Titles** carry the cc's name (`ccPageStore`, `web/src/state/ccPage.ts`) when it is one of several in a page.

## Tests

| File | Pins |
|---|---|
| `web/src/pageScope.test.ts` | the scope, the stores, the copy |
| `web/src/pageScopeStores.test.ts` | each key of the table, loaded beside a root cc's value |
| `web/src/storageGuard.test.ts` | no storage use outside the module |
| `web/src/app/theme.test.ts` | the live theme and the re-read |
| `web/src/features/notifications/notifications.test.ts`, `web/src/sw.test.ts` | tags, `data.page`, which page a click reaches |
| `web/e2e/shared-address.spec.ts` | a cc and one it forwards to, on one address in a real browser |

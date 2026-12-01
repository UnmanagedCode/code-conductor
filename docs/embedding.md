# Embedding cc in another app

A host app frames cc's pages in `<iframe>`s: a **sidebar page** (cc's session lists only) and **focus pages** (one session each, `?focus=<sessionId>`), and the two sides talk through `postMessage`. cc names no host: the contract below is host-neutral.

## Contract (cc ⇄ host, version 1)

**Pages.** A host embeds a cc page in an `<iframe>`. "cc page URL" means any URL that serves cc's index document: `/`, the same path under `CC_BASE_PATH`, or a proxy or plugin route that serves that document. cc reads its options from `location.search`, ignores every query parameter it doesn't know (so a host can add its own), and changes only the hash.

| Page | URL | When it is active | Otherwise |
|---|---|---|---|
| Sidebar page | `<cc page URL>?view=sidebar[&options]` | the page is framed (`window.parent !== window`) **and** no focus is in effect (no `?focus=`, and the server is not a headless run or replay) | the ordinary cc UI, exactly as today; nothing is sent and nothing is listened for |
| Focus page | `<cc page URL>?focus=<sessionId>` (already exists) | the page is framed; a headless or replay server's own focus counts too | as today; nothing is sent and nothing is listened for |

- If `?view=sidebar` and a focus are both present, the focus wins and the page is a focus page.
- **Sidebar page layout:** only cc's sidebar, filling the frame's width (designed for 220–560px). There is no main pane, no drawer or hamburger, no resize handle and no session-width control.
- **Inside the sidebar page:** rows, expand/collapse, the Inactive group, status/unread/ago, ↑ persist, archive, the Strip, ⋮ menus and their dialogs, Conduct, notifications, the power menu and the connection status all work in place. Activating a session never opens it inside the sidebar page: cc hands it to the host (`openSession`).
- **Focus page:** shows one session with cc's topbar. The user moves around the session tree there: **Back to …** / Alt+↑ goes up, the Workers panel goes down, and browser Back works.

**Sidebar URL options** (other values fall back to the default):

| Param | Values | Default | Effect |
|---|---|---|---|
| `view` | `sidebar` | — | selects the sidebar page |
| `lenses` | comma list of `conductors`, `projects` | `conductors,projects` | Unknown tokens are ignored; if no valid token remains, the default applies. **One lens:** no lens tabs, and `/` cannot switch lens. **Projects included:** the filter bar and `/` (focus the filter) work as usual. **Both:** the page opens on the user's stored lens choice, and switching lenses is not saved. |
| `hostViews` | `1` | off | **On:** shows the full-page destinations (Settings, Costs, commit history, the app switcher's plugin entries, plugins' ⋮ menu items), and activating one sends `openView`. **Off:** they are hidden and the header shows the plain cc title. |
| `themeToggle` | `0` | on | `0` hides cc's light/dark toggle. |

**Envelope.** Every message is a plain object `{ cc: 1, type: '<name>', ...fields }`, the same envelope as cc's plugin bridge. cc ignores fields it doesn't know. A host should ignore types and fields it doesn't know.

**Messages.**

| `type` | Direction | Page | Fields | Sent / acted on |
|---|---|---|---|---|
| `openSession` | cc → host | sidebar | `sessionId: string`, `rootSessionId: string` | The user activates any session row: a conductor, section lead, worker, project session, Strip entry, or inactive or disk-only session. Also sent when Conduct or a New session dialog has created a session. cc does nothing else: no select and no resume. |
| `openView` | cc → host | sidebar with `hostViews=1` | `route: string`, a cc URL fragment: `#settings`, `#settings/<section>`, `#costs`, `#commits/<project>`, `#commits/<project>/<worktree>` (both segments `encodeURIComponent`-encoded), or `#plugin/<id>/<subpath>`. Appending it to a cc page URL opens that view. | The user activates a full-page destination. |
| `activeSession` | host → cc | sidebar | `sessionId: string \| null` | Tells cc which session the host's focused tab shows. cc highlights every row that the lens(es) the page shows list for that session id, with the normal active-row style. In the Conductors lens that is the conductor row and the rows of its section leads and workers; in the Projects lens it is the session's row in its project or worktree group; a Strip entry carrying the session is highlighted in either. Once such a row is listed, cc also expands what holds it (the conductor, the section lead, the Inactive group for an inactive conductor; or, for a session known only from disk, its workspace, its Worktrees group when it ran in a worktree, and its Sessions group, clearing an owner filter or a typed Projects-lens query that hides it) and scrolls it into view; a host message that arrives before the project list has loaded takes effect when the list arrives. A session no shown lens lists (for example an exited worker on a Conductors-only page) has nothing to highlight, and nothing happens. `null` clears the highlight. Nothing else happens: no select, no "viewed" mark. |
| `sessionShown` | cc → host | focus (framed) | `sessionId: string`, `rootSessionId: string` | Sent once the page shows its first session, then whenever the shown session changes: topbar Back to … / Alt+↑, the Workers panel, browser Back, or `showSession`. It is not repeated for the same session, except as the answer to `showSession`. |
| `showSession` | host → cc | focus (framed) | `sessionId: string` | Switches the page in place and keeps it in focus mode. A live session is selected with a new history entry, as the topbar does. A session that is not live opens read-only with its Resume button, as a focus page's load does; it is never resumed by this message. Always followed by `sessionShown`, which is re-sent when that session is already shown. For an unknown session nothing changes and no `sessionShown` is sent. |

- **`rootSessionId`** is the top-level session of the tree, meaning the topmost ancestor that is not `conducted`. It equals `sessionId` for a top-level session. If a conducted session's recorded lineage is broken (an ancestor's record was removed), cc reports the session itself.
- **Session ids** match `^[A-Za-z0-9_-]+$`.

**Trust rules.**

- **Outgoing.** cc posts only to `window.parent`, and always with an explicit `targetOrigin`, never `'*'`. The origin is the parent's as the browser reports it:
  - `location.ancestorOrigins[0]`;
  - else, in a browser without `ancestorOrigins`, the parent's `location.origin` when the parent is same-origin and readable;
  - else cc sends nothing and logs one console warning.
  - An opaque parent origin (`"null"`, e.g. a sandboxed frame without `allow-same-origin`) gets nothing. A host served on a custom scheme must be one the browser treats as a standard, non-opaque origin.
- **Incoming.** cc acts on a message only when **all** of these hold; anything else is silently ignored:
  - `event.isTrusted` is true (a script can `dispatchEvent` a message with any source and origin; only the browser's own delivery counts);
  - `event.source === window.parent`;
  - `event.origin` equals that same resolved parent origin;
  - `data.cc === 1`;
  - `data.type` is one the current page accepts (sidebar: `activeSession`; focus: `showSession`);
  - every field is well-formed: `sessionId` is a session-id string (or `null` for `activeSession`).
- **Framing is the gate.** cc's own responses allow only same-origin framing (`Content-Security-Policy: frame-ancestors 'self'`, `X-Frame-Options: SAMEORIGIN`), and cc does not widen that. A same-origin host page works as is. A cross-origin host must reach cc through a proxy it controls that admits its origin in `frame-ancestors`.
- **What messages can do.** They carry only ids and route fragments: no transcript text, no tokens. An incoming message can only highlight a row or switch which session is shown. It can never spawn, resume, prompt or change settings.
- **What a host should do:** accept only `event.source === iframe.contentWindow && event.origin === <cc's origin>`, and post with `targetOrigin = <cc's origin>`.

**Timing.**

- cc starts listening before its frame's `load` event. Send `activeSession` / `showSession` after `load`, and again after **every** `load`: cc reloads itself after a restart or an update.
- Install your listener before setting the frame's `src`, because `sessionShown` can arrive before `load`.
- A conductor fresh from Conduct is *pristine*: it is unlisted until its first prompt, and the server reaps it after a grace period if no page views it. Open a focus page for it promptly; that page counts as a viewer.
- Suggested routing: one focus page per `rootSessionId`. Send an `openSession` for a tree that already has a page to that page as `showSession`.

---

## Where it lives

| Module | Owns |
|---|---|
| `shared/sessionId.ts` | `isSessionId`: the session-id rule, shared by the server's path guard and the message validator |
| `shared/conductors.ts` | `rootSessionOf`: the top-level session of a tree |
| `web/src/state/embed.ts` | `parseEmbedOptions`, `sidebarPage()` (framed, `view=sidebar`, no focus), `lensAllowed`, `hostViewsShown` and their hooks |
| `web/src/app/hostChannel.ts` | `readPageEmbed`, `resolveParentOrigin`, `postToHost`, `parseHostMessage`, `onHostMessage`, `startHostChannel`; imports no controller |
| `web/src/app/sessionRoot.ts` | `resolveRootSessionId`: a listed instance's root, else `GET /api/sessions/:sid/spawner` |
| `web/src/app/sessionHandoff.ts` | `handOffInstance` / `handOffSession`: the `openSession` post, a later hand-off overtaking an earlier one |
| `web/src/app/controller.ts`, `web/src/app/sessionActions.ts` | the chokepoint: `selectInstance`, `openEndedSession`, `resumeSessionByAnchor` and `resumeSession` hand a user's pick to the host in the sidebar page and do nothing else there; `resumeSessionByAnchor` takes `push` |
| `web/src/app/focusHost.ts` | `startFocusHost`: the `sessionShown` publisher and the `showSession` handler |
| `web/src/features/sidebar/SidebarPage.tsx` | the page body; `App.tsx` mounts it instead of the shell |
| `web/src/features/sidebar/hostActive.ts`, `reveal.ts` | the `activeSession` highlight (its own store, never `appStore.activeId`) and `revealSession` |
| `web/src/features/views/api.ts` | in the sidebar page every opener posts `openView` (with `hostViews=1`) instead of navigating |
| `web/src/state/route.ts` | `#commits/<project>[/<worktree>]`, the addressable commit history `openView` carries |

- Highlight is keyed by session id, never by selection: selecting would mark the session viewed and register the page as a viewer of a fresh conductor.
- An unframed `?view=sidebar` is the ordinary UI.

## Tests

| Test | Covers |
|---|---|
| `web/src/state/embed.test.ts` | the URL options and when the sidebar page is active |
| `web/src/app/hostChannel.test.ts` | the trust rules: origin resolution, explicit `targetOrigin`, incoming filters, no listener outside the two modes |
| `web/src/app/sessionRoot.test.ts` | the root resolver |
| `web/src/features/sidebar/sidebarPage.test.tsx`, `sidebarPageLens.test.tsx`, `sidebarPageViews.test.tsx` | the page's layout, the `lenses` option, `hostViews` / `themeToggle` |
| `web/src/features/sidebar/sidebarPageOpen.test.tsx`, `sidebarPageSpawn.test.tsx` | `openSession` per row kind, ordering, Conduct and the New session dialogs |
| `web/src/features/sidebar/hostActive.test.tsx` | `activeSession` |
| `web/src/app/focusHost.test.tsx` | `sessionShown` and `showSession` |
| `web/src/features/views/commitsRoute.test.tsx` | the commit-history route |
| `tests/conductors-derive.test.mjs`, `tests/session-id.test.mjs` | `rootSessionOf`, `isSessionId` |
| `web/e2e/embed-sidebar.spec.ts` | geometry at 220 / 300 / 560 px and every menu and dialog at 220 px |
| `web/e2e/embed-messages.spec.ts` | message round trips across origins, and a message from the right origin but the wrong window |

Vitest tests stand in for the parent with `web/src/test/embedHost.ts`; `ancestorOrigins` resolution and real cross-origin delivery are measured only by `embed-messages.spec.ts` (host helper: `web/e2e/harness/embedHost.ts`).

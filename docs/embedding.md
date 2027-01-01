# Embedding cc in another app

A host app frames cc's pages in `<iframe>`s: a **sidebar page** (cc's session lists only) and **focus pages** (one session each, `?focus=<sessionId>`), and the two sides talk through `postMessage`. cc names no host: the contract below is host-neutral.

## Contract (cc ⇄ host, version 1)

**Pages.** A host embeds a cc page in an `<iframe>`. "cc page URL" means any URL that serves cc's index document: `/`, the same path under `CC_BASE_PATH`, `/servers/<id>/` for another cc this one forwards to ([protocol/servers.md](protocol/servers.md)), or a proxy or plugin route that serves that document. cc reads its options from `location.search`, ignores every query parameter it doesn't know (so a host can add its own), and changes only the hash. Browser state is kept per cc, so a cc under `/servers/<id>/` has its own, while a page served from another path with a `<base href>` at cc's root shares that cc's ([components/browser-state.md](components/browser-state.md)).

| Page | URL | When it is active | Otherwise |
|---|---|---|---|
| Sidebar page | `<cc page URL>?view=sidebar[&options]` | the page is framed (`window.parent !== window`) **and** no focus is in effect (no `?focus=`, and the server is not a headless run or replay) | the ordinary cc UI, exactly as today; nothing is sent and nothing is listened for |
| Focus page | `<cc page URL>?focus=<sessionId>` (already exists) | the page is framed; a headless or replay server's own focus counts too, except on a [server page](#server-page) | as today; nothing is sent and nothing is listened for |

- If `?view=sidebar` and a focus are both present, the focus wins and the page is a focus page.
- **Sidebar page layout:** only cc's sidebar, filling the frame's width (designed for 220–560px). There is no main pane, no drawer or hamburger, no resize handle and no session-width control.
- **Inside the sidebar page:** rows, expand/collapse, the Parked and Inactive groups, status/unread/ago, the conductor ⋮ menu (Move to topic, Park, Make persistent, Archive), the topic switcher, its popover and the topic dialogs, topic section menus, the Strip, ⋮ menus and their dialogs, Conduct, notifications, the power menu and the connection status all work in place. Activating a session never opens it inside the sidebar page: cc hands it to the host (`openSession`).
- **Touch rule in a frame:** the topic switcher picks popover or bottom sheet by the device's primary input (`TOUCH_PRIMARY_QUERY`, [features/topics.md](features/topics.md)), not the frame width, so a 220–560 px frame on a desktop gets the popover, clamped to the frame's available width.
- **Focus page:** shows one session with cc's topbar. The user moves around the session tree there: **Back to …** / Alt+↑ goes up, the Workers panel goes down, and browser Back works.

**Sidebar URL options** (other values fall back to the default):

| Param | Values | Default | Effect |
|---|---|---|---|
| `view` | `sidebar` | — | selects the sidebar page |
| `lenses` | comma list of `conductors`, `projects` | `conductors,projects` | Unknown tokens are ignored; if no valid token remains, the default applies. **One lens:** no lens tabs (the lens's name stands in their place as a plain label beside `≡`), and `/` cannot switch lens. **Projects included:** the filter bar and `/` (focus the filter) work as usual. **Both:** the page opens on the user's stored lens choice, and switching lenses is not saved. |
| `hostViews` | `1` | off | **On:** shows the full-page destinations (Settings, Costs, commit history, the header's **Switch app** button (the Apps menu's plugin entries), plugins' ⋮ menu items), and activating one sends `openView`. **Off:** they are hidden and the header shows the plain cc title and no **Switch app** button; a project or worktree row's commit-history slot keeps its width, so row text does not move. |
| `themeToggle` | `0` | on | `0` hides cc's light/dark toggle. |
| `projectsScope` | `encodeURIComponent(JSON.stringify({system, remoteId, paths}))` | off | Scopes the Projects lens to the host's window ([Projects-lens host scope](#projects-lens-host-scope)). A value that is not JSON, or that `parseProjectsScope` refuses, is treated as absent (no scope); on the sidebar page it also logs one console warning. |

**Page options (both pages)** (other values fall back to the default):

| Param | Values | Default | Effect |
|---|---|---|---|
| `hostOpens` | comma list of link kinds (the keys of `LINK_KINDS`, `shared/linkKinds.ts`) | off | The host opens `#open/<kind>/` links of the named kinds itself: cc asks it first ([Link opening](#link-opening)). Unknown tokens are ignored; absent, empty or only unknown tokens is off. Takes effect only while the page is framed **and** is the sidebar page or a focus page; anywhere else it is ignored. |

**Envelope.** Every message is a plain object `{ cc: 1, type: '<name>', ...fields }`, the same envelope as cc's plugin bridge. cc ignores fields it doesn't know. A host should ignore types and fields it doesn't know.

**Messages.**

| `type` | Direction | Page | Fields | Sent / acted on |
|---|---|---|---|---|
| `openSession` | cc → host | sidebar | `sessionId: string`, `rootSessionId: string` | The user activates any session row: a conductor, section lead, worker, project session, Strip entry, or inactive or disk-only session. Also sent when Conduct or a New session dialog has created a session. cc does nothing else: no select and no resume. |
| `openView` | cc → host | sidebar with `hostViews=1` | `route: string`, a cc URL fragment: `#settings`, `#settings/<section>[/<item>]`, `#costs`, `#commits/<project>`, `#commits/<project>/<worktree>` (both segments `encodeURIComponent`-encoded), or `#plugin/<id>/<subpath>`. Appending it to a cc page URL opens that view. | The user activates a full-page destination. |
| `activeSession` | host → cc | sidebar | `sessionId: string \| null` | Tells cc which session the host's focused tab shows. cc highlights every row that the lens(es) the page shows list for that session id, with the normal active-row style. In the Conductors lens that is the conductor row and the rows of its section leads and workers; in the Projects lens it is the session's row in its project or worktree group; a Strip entry carrying the session is highlighted in either. Once such a row is listed, cc also expands what holds it (the conductor, the section lead, the Inactive group of its topic section for an inactive conductor, switching a topic scope that hides it to the conductor's own topic or Other and opening its topic section and Parked group; or, for a session known only from disk, its workspace, its Worktrees group when it ran in a worktree, and its Sessions group, clearing an owner filter or a typed Projects-lens query that hides it) and scrolls it into view; a host message that arrives before the project list has loaded takes effect when the list arrives. A session no shown lens lists (for example an exited worker on a Conductors-only page) has nothing to highlight, and nothing happens. `null` clears the highlight. Nothing else happens: no select, no "viewed" mark. A session whose project the host scope hides is never revealed in the Projects lens: none of its groups open and no owner filter or typed query is cleared for it; its Conductors-lens rows are revealed as usual. |
| `sessionShown` | cc → host | focus (framed) | `sessionId: string`, `rootSessionId: string` | Sent once the page shows its first session, then whenever the shown session changes: topbar Back to … / Alt+↑, the Workers panel, browser Back, or `showSession`. It is not repeated for the same session, except as the answer to `showSession`. |
| `linkOpen` | cc → host | either, only with `hostOpens` naming the link's kind | `reqId: string` (`^[A-Za-z0-9_-]+$`, unique per page load), `verb: 'open'`, `kind: string` (a kind `hostOpens` named), `label: string` (what cc's toast would show), `target`: the resolved link, a `FileTarget` (`shared/linkKinds.ts`) for `file`: `project`, `worktree`, `system`, `remoteId`, `root`, `path` (relative to `root` when `project` is set, else absolute), `absPath`, `line`, `endLine`, `col`, `endCol` | A link of that kind is followed anywhere in the page: a transcript link, a plugin pane or the dock (`openLink`), or an `#open/` hash the page loaded at. Sent after cc resolves the link (`POST /api/links/resolve`). See [Link opening](#link-opening). |
| `linkOpenResult` | host → cc | either, only with `hostOpens` | `reqId: string` (the `linkOpen` it answers), `result: 'handled' \| 'declined'` | `handled` ends the dispatch: cc stays where it is, with no picker and no toast. `declined` sends the link on to cc's plugins at once. An answer whose `reqId` is unknown or already settled is ignored. |
| `projectsScope` | host → cc | sidebar | `scope: {system, remoteId, paths} \| null` | Replaces the Projects lens's host scope ([Projects-lens host scope](#projects-lens-host-scope)); `null` clears it. Takes effect at once; nothing else happens. |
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
  - `data.type` is one the current page accepts (sidebar: `activeSession`, `projectsScope`; focus: `showSession`; either, only with `hostOpens`: `linkOpenResult`; server: [its own](#server-page));
  - every field is well-formed: `sessionId` is a session-id string (or `null` for `activeSession`); `reqId` matches `^[A-Za-z0-9_-]+$` and `result` is `handled` or `declined`; `scope` is `null` or passes `parseProjectsScope` (`shared/projectsScope.ts`).
- **Framing is the gate.** cc's own responses allow only same-origin framing (`Content-Security-Policy: frame-ancestors 'self'`, `X-Frame-Options: SAMEORIGIN`), and cc does not widen that. A same-origin host page works as is. A cross-origin host must reach cc through a proxy it controls that admits its origin in `frame-ancestors`.
- **What messages can do.** They carry only ids and route fragments: no transcript text, no tokens. The one exception is `linkOpen`, which carries a resolved link target (absolute paths, project, worktree and System names, a line range), and only to a host whose page URL opted in with `hostOpens`. An incoming message can only highlight a row, set the Projects lens's host scope (which only narrows what the Projects lens lists, or with `null` returns it to the full list), switch which session is shown, or end or continue a pending link dispatch (`linkOpenResult`). It can never open, spawn, resume, prompt, navigate or change settings.
- **`linkOpen` from a plugin.** A plugin page served on cc's own origin can script cc's page and so make it send `linkOpen` for a link of its choosing. That is no more than its supported `openLink` bridge message already does; the host should treat every `linkOpen` as a request to open that file, nothing more.
- **What a host should do:** accept only `event.source === iframe.contentWindow && event.origin === <cc's origin>`, and post with `targetOrigin = <cc's origin>`.

**Timing.**

- cc starts listening before its frame's `load` event. Send `activeSession` / `showSession` after `load`, and again after **every** `load`: cc reloads itself after a restart or an update. Send `projectsScope` after every `load` too, unless the frame URL carries the current scope.
- Install your listener before setting the frame's `src`, because `sessionShown` can arrive before `load`.
- A conductor fresh from Conduct is *pristine*: it is unlisted until its first prompt, and the server reaps it after a grace period if no page views it. Open a focus page for it promptly; that page counts as a viewer.
- Suggested routing: one focus page per `rootSessionId`. Send an `openSession` for a tree that already has a page to that page as `showSession`.

### Projects-lens host scope

A host window works on one System and a few folders, but the Projects lens lists every project cc knows. A **host scope** narrows the lens to the projects that belong to the window. Set it with the `projectsScope` URL option, and replace or clear it in place with the `projectsScope` message.

| Field | Value |
|---|---|
| `system` | A non-empty string: a System registry id (`local` for cc's own machine). |
| `remoteId` | `null` (the provider's default target, and always for `local`) or a non-empty string. The key is required. |
| `paths` | An array of non-empty strings: absolute paths in cc's terms. May be empty. |

Unknown fields are ignored. In the message, `scope: null` clears the scope, so the Projects lens lists everything again.

**Matching** (`projectInScope`, `shared/projectsScope.ts`), per project:

1. `project.system === scope.system` and `project.remoteId === scope.remoteId`, compared exactly, `null` equal to `null`.
2. If `paths` is empty, step 1 decides.
3. Otherwise the project's **places** are its `path` and each of its worktrees' `worktreePath`; empty strings are skipped, so a degraded row (`path: ''`) never matches a path. The project matches when some place and some scope path are equal, or one lies under the other.
4. Paths compare as lists of segments: split on `/` or `\`, empty segments dropped, each segment compared exactly and case-sensitively. So `/a/b` and `/a/bc` never match, trailing and repeated separators do not matter, and a scope path of `/` (no segments) matches every project on that System that has a place (its path or a worktree path); a degraded row with no places never matches. cc does no other path mapping: the host sends paths in cc's terms (a lower-cased `c:` drive letter does not match `C:`).
5. A matched project is listed whole: all its worktrees and sessions. A window opened on a worktree or on a folder inside one lists that worktree's project.

**Effects.**

- Only the Projects lens's project list is narrowed. A workspace band with no in-scope project is hidden, and a scope that matches nothing shows a "No projects in this window" note when cc has projects but none is in scope (with no projects at all it is "No projects yet", and before the first list has landed "Loading projects…"). A typed workspace-name query does not bring back a band with no in-scope project.
- The typed query and the owner filter apply on top of the scope, and a typed query loads session lists only for in-scope projects. Nothing in cc's UI clears or widens the scope: Clear filter, `/` and switching lens leave it.
- Not affected: the Conductors lens, the Strip, the `lenses` and `hostViews` options.
- The scope is in effect only while the page is the sidebar page; anywhere else the option and the message are ignored.

**Malformed.** An invalid URL option is treated as absent (no scope, full lens) with one console warning. An invalid message is silently ignored (Trust rules → Incoming) and the scope in effect stays.

**Reload.** A scope set by message lives in memory only; a page cc reloads (after a restart or an update) keeps only the URL's scope. Keep the current scope in the frame URL, or re-send `projectsScope` after every `load` (Timing).

### Link opening

A host that opens files itself (an editor framing cc) declares it with `hostOpens=<kinds>` on the page URL. Then, on that page, every `#open/<kind>/` link of a declared kind reaches the host before any plugin:

1. cc validates the link and resolves it (`POST /api/links/resolve`), then posts `linkOpen`.
2. The host answers `linkOpenResult` within `LINK_HOST_TIMEOUT_MS` (`web/src/features/links/hostSlot.ts`), counted from the post.
   - `handled`: done. The host wins outright: cc asks no plugin, even when plugins are willing, and shows no picker.
   - `declined`, no answer by the deadline, or an answer cc ignores (Trust rules above): cc runs its own plugin flow ([plugin-ui.md → Open links](plugin-ui.md#open-links-openkind), What happens on a click), exactly as for a page that declared nothing. An answer arriving after the deadline is ignored, `handled` included.

- **Answer `handled` only once you are committed to opening the link, and before the deadline.** A late `handled` cannot stop the plugin flow cc has already started, so the link would open twice. Decide quickly (a bounded check), answer, then open.
- A newer link supersedes an older one still pending: the older one's answer, whatever it is, changes nothing about the newer one.
- A page without `hostOpens` (or unframed, or in neither mode) sends no `linkOpen` and makes no resolve call.

---

## Server page

The page cc itself frames for each server on its list ([components/servers-ui.md](components/servers-ui.md)). It is a contract between two ccs of one origin, not one for other hosts. The sidebar page and focus pages are unaffected: they take none of these messages.

**URL:** `<cc page URL>servers/<id>/?view=server#<its place>`. Active when the page is framed and its URL has no `?focus=`: with one it is a focus page, and unframed it is the ordinary UI. That is decided once, at page load. A cc that holds one session (a headless run or a replay) names its focus only later, through `GET /api/health`; its page stays a server page, takes and sends the messages below and no focus-page message, and shows that session without a list. The page starts hidden and unnamed until the first `serverView`.

Same envelope as above. A **place** is `hash: string` (`''` or `#…`), `view: boolean` (the entry is a full-page view the app pushed), `from: string | null` (the plugin whose link opened it) and `list?: true` (the entry beneath is the list this item was opened from). `list` is sent only when it holds, and a place without it reads as false.

| `type` | Direction | Fields | Sent / acted on |
|---|---|---|---|
| `serverReady` | server → host | `hash` | Once per page load, when the page listens. Until then the host covers the frame |
| `serverMoved` | server → host | a place, `push: boolean` | The page moved. The host writes the history entry if that server is shown, and holds the place if not |
| `serverBack` | server → host | — | The page wants one step back; ignored unless it is the one shown |
| `serverSelect` | server → host | `server: string \| null` | An icon in the page's phone menu (`null`: the portal, the cc whose page is the host). An id not on the list is ignored |
| `serverManage` | server → host | — | The `+` in the page's phone menu |
| `serverShow` | server → host | — | The user clicked one of the page's notifications |
| `serverPlace` | host → server | a place | The page must go there: Back, Forward, an address, a notification |
| `serverView` | host → server | `shown: boolean`, `name: string`, `portal?: string`, `menu: boolean`, `bar: ServerBarModel \| null` | Whether the user sees the page, the name its notifications carry, the portal's own name (for the house icon and Settings → Servers, so it is sent on a wide screen too; absent from an older cc, and the page then shows the portal's `host:port`), whether to open its phone menu now, and the bar that menu draws (`null` on a wide screen), which also says whether the host's cc can manage its servers (`canManage`). Sent on every change |

**The bar's two old spellings.** In the message, `bar.selected` names the portal as `'main'` and `bar.mainWaiting` is its waiting count; in code they are `null` and `portalWaiting` (`ServerBarModel`; `barFields` and `parseBar` in `shared/serverMessages.ts` translate). Keep them: the two ccs can run different versions, and a page drops a `serverView` whose bar it cannot read, so it would count as hidden and its phone menu would have no bar until both are updated.

**Trust.** The rules above hold on the server page's side. The host acts on a message only when the browser delivered it (`event.isTrusted`), its origin is the host's own, its `source` is the window of a frame the host opened, and its fields are well-formed (`parseServerPageMessage`, `shared/serverMessages.ts`); the server it concerns is the frame's, never one the message names. This validates shapes and is no boundary: every server's page runs on this cc's origin ([protocol/servers.md](protocol/servers.md#limits-and-exposures)).

## Where it lives

| Module | Owns |
|---|---|
| `shared/sessionId.ts` | `isSessionId`: the session-id rule, shared by the server's path guard and the message validator |
| `shared/conductors.ts` | `rootSessionOf`: the top-level session of a tree |
| `shared/projectsScope.ts` | `ProjectsScope`, `parseProjectsScope` (the URL option's and the message's validator), `projectInScope` (the matching rule) |
| `web/src/state/embed.ts` | `parseEmbedOptions`, `sidebarPage()` (framed, `view=sidebar`, no focus), `lensAllowed`, `hostViewsShown` and their hooks; `projectsScope()`, `setProjectsScope`, `inProjectsScope`, `useProjectsScope` (the host scope, null outside the sidebar page); `parseHostOpens` and `hostOpensKinds()` (the declared kinds while framed in either mode, else none); `subscribeEmbed` |
| `web/src/app/hostChannel.ts` | `readPageEmbed`, `resolveParentOrigin`, `postToHost`, `parseHostMessage`, `onHostMessage`, `startHostChannel`; imports no controller |
| `shared/serverMessages.ts`, `web/src/features/servers/` | the server page: shapes and validation, and both sides ([components/servers-ui.md](components/servers-ui.md)) |
| `web/src/app/sessionRoot.ts` | `resolveRootSessionId`: a listed instance's root, else `GET /api/sessions/:sid/spawner` |
| `web/src/app/sessionHandoff.ts` | `handOffInstance` / `handOffSession`: the `openSession` post, a later hand-off overtaking an earlier one |
| `web/src/app/controller.ts`, `web/src/app/sessionActions.ts` | the chokepoint: `selectInstance`, `openEndedSession`, `resumeSessionByAnchor` and `resumeSession` hand a user's pick to the host in the sidebar page and do nothing else there; `resumeSessionByAnchor` takes `push` |
| `web/src/app/focusHost.ts` | `startFocusHost`: the `sessionShown` publisher and the `showSession` handler |
| `web/src/features/sidebar/SidebarPage.tsx` | the page body; `App.tsx` mounts it instead of the shell |
| `web/src/features/sidebar/hostActive.ts`, `reveal.ts` | the `activeSession` highlight (its own store, never `appStore.activeId`) and `revealSession`; `reveal.ts` skips a project the host scope hides |
| `web/src/features/sidebar/hostScope.ts` | `startProjectsScopeHost`: applies `projectsScope` messages. `ProjectsList.tsx` lists only in-scope projects and `sessionSearch.ts` loads sessions only for them |
| `web/src/features/links/embedLinkHost.ts` | `startEmbedLinkHost`: fills the link host slot (`hostSlot.ts`) while `hostOpensKinds()` is non-empty and empties it otherwise; posts `linkOpen` and settles each request by its `reqId` from `linkOpenResult`, or as a decline at `LINK_HOST_TIMEOUT_MS`. `main.tsx` starts it before `consumeOpenHash`, so a link in the page's starting URL reaches the host |
| `web/src/features/views/api.ts` | in the sidebar page every opener posts `openView` (with `hostViews=1`) instead of navigating |
| `web/src/state/route.ts` | `#commits/<project>[/<worktree>]`, the addressable commit history `openView` carries |

- Highlight is keyed by session id, never by selection: selecting would mark the session viewed and register the page as a viewer of a fresh conductor.
- An unframed `?view=sidebar` is the ordinary UI.

## Tests

| Test | Covers |
|---|---|
| `web/src/state/embed.test.ts` | the URL options, `hostOpens` and `projectsScope` included, and when the sidebar page is active and `hostOpens` takes effect |
| `web/src/app/hostChannel.test.ts` | the trust rules: origin resolution, explicit `targetOrigin`, incoming filters, no listener outside the two modes; `linkOpen` / `linkOpenResult` only with `hostOpens`, and `linkOpenResult`'s field rules; the `projectsScope` message and option warning |
| `web/src/features/links/embedLinkHost.test.ts` | link opening: the `linkOpen` post, `handled` / `declined` / no answer, each ignored answer, a superseded request, both pages, and dispatch unchanged without the declaration |
| `web/src/features/servers/frames.test.tsx`, `web/src/features/servers/serverPage.test.ts` | the server page's messages, each side |
| `web/src/app/sessionRoot.test.ts` | the root resolver |
| `web/src/features/sidebar/sidebarPage.test.tsx`, `sidebarPageLens.test.tsx`, `sidebarPageViews.test.tsx` | the page's layout, the `lenses` option, `hostViews` / `themeToggle` |
| `web/src/features/sidebar/sidebarPageOpen.test.tsx`, `sidebarPageSpawn.test.tsx` | `openSession` per row kind, ordering, Conduct and the New session dialogs |
| `web/src/features/sidebar/hostActive.test.tsx` | `activeSession`, including a project the host scope hides |
| `web/src/app/focusHost.test.tsx` | `sessionShown` and `showSession` |
| `web/src/features/views/commitsRoute.test.tsx` | the commit-history route |
| `web/src/features/sidebar/sidebarPageScope.test.tsx` | the host scope in the Projects lens: option and message, matching, bands, empty note, filters on top, Conductors lens untouched, session search confined |
| `tests/projects-scope.test.mjs` | `parseProjectsScope` and `projectInScope` |
| `tests/conductors-derive.test.mjs`, `tests/session-id.test.mjs` | `rootSessionOf`, `isSessionId` |
| `web/e2e/embed-sidebar.spec.ts` | geometry at 220 / 300 / 560 px and every menu and dialog at 220 px, the topic switcher, Conductor menu, its Move to topic submenu and the New topic dialog included; the new topic toast's Switch button at 220 px |
| `web/e2e/sidebar-topics.spec.ts` | the topic switcher's popover (desktop) and bottom sheet (phone), and the Conductor menu with its Move to topic submenu inside the viewport |
| `web/e2e/embed-messages.spec.ts` | message round trips across origins, and a message from the right origin but the wrong window; `linkOpen` from a boot hash answered `handled` by the host, and by a stranger |

Vitest tests stand in for the parent with `web/src/test/embedHost.ts`; `ancestorOrigins` resolution and real cross-origin delivery are measured only by `embed-messages.spec.ts` (host helper: `web/e2e/harness/embedHost.ts`).

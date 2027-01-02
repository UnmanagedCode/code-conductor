# Components: servers UI

Showing other ccs in one page. What the user sees: [features/servers.md](../features/servers.md). The list and the forwarding: [protocol/servers.md](../protocol/servers.md), [servers.md](servers.md). The messages between the pages: [embedding.md](../embedding.md#server-page).

## Page kinds

`web/src/state/embed.ts` decides them; a page is at most one.

| Page | Test | Servers |
|---|---|---|
| host | `hostPage()` | frames them, shows the bar, writes browser history for all |
| server | `serverPage()`: framed, `view=server`, no `?focus=` in its URL | is framed; draws the host's bar in its phone menu |
| sidebar | `sidebarPage()` | none; reads no list |
| focus | a focus is in effect, and it is no server page | no bar and no frames; reads the list for its name in notifications |

The portal (the cc that shows and forwards the others) is the host page itself, not a frame.

A cc that holds one session names its focus after boot (`GET /api/health`):

- **A server page** stays one, because the host wired itself to it. Only what it shows changes: no list, and on a phone a menu that holds the bar alone (`MenuButton` in `web/src/components/MenuButton.tsx`, `MenuDrawer` in `web/src/App.tsx`).
- **A host page** stops being one. Its wiring stays and asks `hostPage()`: the server shown gives way to the portal, every frame closes (`reconcile`), and `selectServer` / `openServerAt` do nothing. Gate any new way to show a server the same way.

## Boundary

The rest of the client does not know this feature. `web/src/serversGuard.test.ts` fails when a file off its `IMPORTERS` list imports `web/src/features/servers/`, types included, and when the feature imports `web/src/features/settings/`. Before adding a file to that list, look for a general value the feature can supply instead:

| What others need | General seam | Supplied by |
|---|---|---|
| what stands beside the sidebar: the width taken to its left, whether the phone menu holds a bar, and how much waits there | `useShell()`, `web/src/app/shell.ts` | `ServerShell`, around the shell in `web/src/App.tsx`; without it there is nothing |
| whether the user can see this cc, and its name | `web/src/state/ccPage.ts` | `places.ts`, `serverPage.ts`, `index.ts` |
| a clicked notification's cc | `showPage`, `web/src/app/events.ts` | `index.ts` listens |

`ServerFrames` wraps this cc's own page and hides it while a server is selected. **Do not decide that by `ccPageStore.shown`:** on a server page it is also false before the host speaks and while the host hides the frame, and a page made `inert` by that would lose its focus.

## Modules

| Module | Owns |
|---|---|
| `shared/place.ts` | `place` (`hash`, `state`, `replace`, `push`, `back`), `onPlace`, `emitPlace`, `setPlaceBackend`: where this page is. `browserPlace` is the browser's own history |
| `shared/servers.ts` | `serverHash` / `parseServerHash`: `#server/<id>/<its place>` |
| `web/src/state/ccPage.ts` | `ccPageStore` (`shown`, `name`), `isPageShown`, `onPageShown` |
| `shared/serverMessages.ts` | the message shapes and their validation, both directions. `barFields` writes the bar as a message spells it ([why](../embedding.md#server-page)) |
| `web/src/features/servers/store.ts` | `serversStore`: the list and this cc's own name, read on every WebSocket open and every `servers` hint |
| `web/src/features/servers/places.ts` | `selectedStore`, each cc's held place, the host's history writes |
| `web/src/features/servers/frames.ts` | `framesStore`, which page is ready, `paneOf`, the host's side of the messages |
| `web/src/features/servers/serverPage.ts` | the server page's side: its place backend and `serverView`; `serverPageStore` holds the bar and the portal's name it was sent |
| `web/src/features/servers/bar.ts` | the bar's model (`ServerBarModel`), for the column and for the phone menu. It carries everything the bar draws, the portal's `canManage` included: a server page draws it, so `ServerBar` never asks the page it is in. `usePortalName()` is the portal's name on any page: a server page uses the one it was sent, and the address without one |
| `web/src/features/servers/actions.ts` | `selectFromMenu`, `manageServers`, `editServer`, `removeServer` |
| `web/src/features/servers/serversDraft.ts` | the unsaved form of Settings → Servers, which a server's message can open |
| `web/src/features/servers/serverKeys.ts` | the keys made in this page and not put away yet, in memory only |
| `web/src/features/servers/uplink.ts` | `uplinkStore`: the connection this cc opens itself, read only while Settings → Servers shows it (`watchUplink`). `uplinkDraftStore`: its unsaved form, apart from the status, so a hint never touches what is typed. Pass what a write answered to `showUplink`: it keeps that attempt in view for `ATTEMPT_SHOWN_MS`, during which `refreshUplink` does nothing, and then reads how it went. A refusal can be back before the page is painted once |
| `web/src/features/servers/uplinkTexts.ts` | `uplinkText`: what each state of that connection says and offers |
| `web/src/features/servers/index.ts` | `startServers`: wiring per page kind, notification clicks |
| `ServerFrames.tsx`, `ServerPane.tsx`, `ServerBar.tsx`, `ServerTile.tsx`, `MenuBar.tsx` (`ServerColumn`, `MenuBar`), same directory | rendering |
| `ServerShell.tsx`, same directory | what the rest of the page is told about the bar |
| `web/src/features/settings/ServersSection.tsx` | Settings → Servers |

## Place and history

- **Every read of the hash and every history write in the client goes through `place`.** `web/src/placeGuard.test.ts` fails on any other use of `location.hash` or `history`; the plugin bridge, which runs in the plugin's own frame, is exempt. Listen with `onPlace`, not to the window's `popstate` / `hashchange`: no guard catches that.
- **Only the host page writes the browser's history.** Frames share the browser's one joint history with the page around them, so an entry pushed inside a frame would be a second, unowned step of Back.
- A server page replaces its own URL and reports the move (`serverMoved`); the host pushes or replaces `#server/<id>/…` when that server is the one shown, and only holds the place when it is not.
- A history entry's state belongs to the cc the entry shows. It crosses to a framed page and back in the place fields (`placeFields` / `placeState`, `shared/serverMessages.ts`), so a new `PlaceState` field needs adding there and to `samePlaceState`, or it is lost in a frame.
- `onPlace` keeps `popstate` and `hashchange` apart, as the browser does. A write through `place` fires neither.
- The portal returning to the place it was left at hears no event: its listeners would select again, and drop an ended session that no list carries.
- A native hash change inside a server page (an anchor's own navigation) is not reported. Navigate through `place`.
- Held places are stored per tab under `server-places` ([browser-state.md](browser-state.md#keys)), and only once a server has a place.

## Frames

- One iframe per server and address (`keyOf`), created when the server is first shown and `ok`. Another address is another page.
- **Never move an iframe in the DOM:** it reloads. `framesStore.frames` keeps the order they were opened in; the bar has the display order.
- **Hide with `visibility` and `inert`, never `display: none`:** a page without a box reports zero sizes, so its scroll position and its virtual lists are lost.
- A frame is **ready** when the document in it said `serverReady`. The check is the document's identity: after a reload, or on the proxy's refusal page, the frame holds another document and is covered again.
- A server that is `checking` again keeps its page showing; any other state covers it with `ServerPane`, and the page stays mounted.
- **Only the user replaces a page** (`openAgain`, a new iframe through `ServerFrame.load`), and only one that is not ready: a ready page can hold unsent text. A frame that holds the proxy's refusal page needs no help: that page loads itself again ([protocol/servers.md](../protocol/servers.md)). Never set `src` again instead: with a `#…` in it, the same address fetches nothing.
- `serverPlace` is sent before `serverView`, so a page is at its place before it counts as seen.
- While a server is shown, `ServerFrames` stops `keydown` at `document`, so the portal's window-level shortcuts stay quiet.

## The phone menu across a switch

A switch opens the menu of the cc switched to, without its slide (`openAtOnce`, `sidebarInstant` in `web/src/app/ui.ts`). A session that then opens by itself (a page load's restore, a cc's one session) leaves that menu open (`closeSidebarOnRestore`); a pick closes it. Picking the cc already shown is no switch and changes nothing (`selectFromMenu`).

## In view

`isPageShown()` is the one test for "the user can see this cc": the tab is visible and no other cc covers it. The unread marker, the notifier's `isOnScreen` and closing pings on return use it or `onPageShown`; `document.visibilityState` alone is wrong for a hidden cc.

`shown` is false for a selected server while a pane covers it.

## Removal

`removeServer` is the only caller of `forgetServer` ([browser-state.md](browser-state.md#sharedpagescopets)). Its order matters: the server confirms, the frame leaves the DOM (its page writes unsent text as it goes), then the entries are deleted. A list that comes back shorter for any other reason closes frames and deletes nothing.

## Tests

| File | Pins |
|---|---|
| `tests/place.test.mjs`, `web/src/placeGuard.test.ts` | `place` and that nothing bypasses it |
| `web/src/serversGuard.test.ts` | who may import the feature, and that it does not import Settings |
| `tests/servers-hash.test.mjs`, `tests/needs-you-waiting.test.mjs` | the address form, the waiting count |
| `web/src/features/servers/places.test.ts` | one entry per switch, Back, a hidden cc never writes history, unknown ids, held places |
| `web/src/features/servers/frames.test.tsx`, `serverPage.test.ts` | frame lifetime, readiness, when this cc's own page is hidden, what each side is told, the trust rules |
| `web/src/features/servers/store.test.tsx` | list answers in order, removal |
| `ServerBar.test.tsx`, `MenuButton.test.tsx`, `ServerPane.test.tsx`, `index.test.ts`, same directory | the bar, the counts, the messages, the portal's name in them, notification names and clicks |
| `web/src/features/settings/servers.test.tsx` | the section, the own name, the form, and the key of a server that connects by itself |
| `web/src/features/settings/serversUplink.test.tsx` | **Show … in**: what its form sends and keeps, certificates, trying again, removal |
| `web/src/features/servers/uplinkTexts.test.ts` | each state's remedy, and that no internal word reaches the user |
| `web/src/appFocus.test.tsx` | the phone menu of a server that holds one session |
| `web/e2e/server-bar.spec.ts` | switching, Back, reload and kept pages in a real browser; a focus learned after boot, in a server and in the portal; a full-length name in the tooltip |
| `tests/servers-proxy.test.mjs` | the refusal page and when it loads itself again |
| `web/e2e/server-states.spec.ts`, `server-settings.spec.ts`, `server-attention.spec.ts` | each state, the section, notifications and unread |

Fixtures: [frontend-testing.md](../frontend-testing.md).

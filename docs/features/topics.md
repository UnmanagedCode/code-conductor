# Features: conductor topics

> See also: [features index](../features.md) · [sessions.md](sessions.md) (the Conductors lens) · REST: [rest.md → Topics](../protocol/rest.md#topics) · store: [store.md → `src/topics.ts`](../components/store.md#srctopicsts)

## Conductor topics

User-named groups of top-level conductors, and a per-browser **scope** that narrows the sidebar to one of them.

- **Topic** — a name (trimmed, 1..`TOPIC_NAME_MAX` characters, unique case-insensitively) and a palette colour (one of `TOPIC_COLORS` in `shared/topics.ts`). The topics, in display order, and every conductor's membership are one document shared by every browser: `<store>/topics.json`, served by `GET /api/topics`.
- **Membership** — a top-level conductor (a non-conducted `.conduct` session) is filed under at most one topic; a conductor filed under none is in **Other**. Hand-spawned sessions (strip entries) count as Other. Section leads and workers have no membership: they follow their root conductor.
- **Parked** — a per-conductor flag beside its topic. A parked conductor leaves its section's main list and the strip (unless it is waiting on you) and sits in its section's **Parked** group.

### Scope

- **Values** — `all` (every topic), `other`, or a topic id. Per browser in `localStorage` `code-conductor:topic-scope`; a garbage value or unavailable storage reads **All**. A scope naming a topic the document no longer lists (deleted, or from another server) falls back to **All** and is rewritten. **Other** reads as **All** (and is rewritten) while no topic exists, since it would hold exactly what All holds; it is a scope again once a topic exists (`resolveScope`).
- **What it narrows** — the needs-you strip (entries whose scope is the active one) and the Conductors lens (that scope's section, its Parked and Inactive groups included). The Projects lens is not scoped.
- **What it does not narrow** — OS notifications and the notifier's population (scope and park are view filters only), and the header counts' `all` total.
- **Conduct adopts it** — `🎼 Conduct` under a topic scope sends `topic` with its spawn (`POST /api/instances`, [rest-instances.md](../protocol/rest-instances.md)), so the new conductor is filed there; under All or Other it sends none and the conductor lands in Other. A topic header's **Conduct** menu item sends that header's topic instead, whatever the scope, and leaves the scope as it is.
- **Reveal switches it** — a selection (or a host's `activeSession`, [embedding.md](../embedding.md)) that the scope hides switches the scope: to the conductor's own topic for a conductor or any of its workers, to **Other** for a hand-spawned session. It also opens the conductor's own topic section and, in it, its Parked group for a parked conductor or its Inactive group for an unparked non-live one. A scope that already shows the session stays.
- **A move does not switch it** — moving the open conductor out of the scope leaves the scope as it is.

### The header switcher

The header's left tile (`TopicSwitcher` in `web/src/features/topics/TopicSwitcher.tsx`) is the switcher's trigger, `aria-label="Switch topic"`.

- **Face** — the app logo on All; the topic's badge (initials on its colour; Other a muted `··` tile) under a topic or Other.
- **Title and subtitle** — on All, the app's own title and live summary; under a topic or Other, its name and `<n> waiting · <n> running` for that scope (finished sessions are not counted).
- **Dot** — while the scope is not All and sessions outside it wait on you: an amber count on the tile's corner (`waitingElsewhere`), described to assistive tech as `<n> waiting in other topics`. None on All, none at 0.
- **List** — `role="menu"` named **Topics**: **All topics**, each topic in order, **Other** (only once a topic exists), then **New topic** (dashed). Each scope row shows its badge, name and `waiting · running` counts; the active row is `aria-checked` with a ✓. Opens focused on the active row; ArrowUp/ArrowDown (wrapping), Home and End move focus. A pick sets the scope and closes the list. Labels wrap; none is cut.
- **Popover or bottom sheet** — keyed on the device's **primary** input, `TOUCH_PRIMARY_QUERY` (`(hover: none) and (pointer: coarse)` in `web/src/lib/useMediaQuery.ts`):

  | Device | Switcher | Row drag |
  |---|---|---|
  | Pointer-primary, a touchscreen laptop with a trackpad included (`hover: hover`, `pointer: fine`, `any-pointer: coarse`) | popover under the tile, left-aligned, clamped to the viewport | yes |
  | A coarse pointer that can hover (`hover: hover`, `pointer: coarse`) | popover | yes |
  | Touch-primary (`hover: none`, `pointer: coarse`) — phones | full-width bottom sheet titled **Topics**; a row tap closes it and leaves the phone drawer open | no |

- No keyboard shortcut switches scope; there are no key hints.

### Sections in the Conductors lens

- **No topic yet** — the list is flat, exactly as without topics.
- **On All** — one section per topic in display order, an empty one included, then **Other** when it holds any conductor, an inactive one included. Under a topic or Other, only that section; a scope with no conductor at all shows `No conductors in this topic · tap Conduct` under its header.
- **Header** (`data-topic-head`, a `SectionHeader`, [sidebar-tree.md → Lists](sidebar-tree.md#lists)) — one toggle (`data-section-toggle`, `aria-expanded`) spanning the caret, the topic's colour bar, the name and the conductor count (live + parked + inactive: everything listed under it); then the `<n> waiting · <n> running` roll-up (`data-topic-rollup`), each part only while non-zero and nothing while both are zero, on the rows' right gutter. Other's header is built the same way. Collapsing hides the section's conductors; the collapsed set persists per browser under `code-conductor:topics-collapsed`.
- **Parked (n)** — a section header after the section's live conductors (`data-parked=<scope key>`, one `data-section-toggle`), closed by default (per page, not persisted), holding the section's parked conductors, live or not, newest activity first.
- **Inactive (n)** — a section header after Parked, at the end of each section (`data-conductors-inactive=<scope key>`, one `data-section-toggle`), closed by default and opened per section (per page, not persisted), holding the section's unparked non-live conductors; a parked one is in Parked instead. With no topic, the one headerless section carries the only Inactive group.
- **Order in a section** — its live conductors, then Parked, then Inactive.

### Menus

- **Conductor menu** (⋮ on a conductor row, overlay mode: hover-revealed over the time and taking no text width, [sidebar-tree.md → Row parts](sidebar-tree.md#row-parts); `aria-label="Conductor menu"`, `ConductorMenu.tsx`) — an item only where it applies; no menu when none does:

  | Item | Shown when | Does |
  |---|---|---|
  | **Move to topic ▸** | a top-level conductor | submenu: each topic then **Other** (once a topic exists), the current one checked, then **New topic…**; with no topic, only **New topic…**. A pick files the conductor (`PUT /api/topics/members/:sid {topic}`); **New topic…** opens the topic dialog for this conductor; drills in place on a narrow screen |
  | **Park** / **Unpark** | a top-level conductor | `PUT /api/topics/members/:sid {parked}` |
  | **Make persistent** | a live normal conductor (section leads included) | the confirm and `POST /api/instances/:id/persist` of [sessions.md](sessions.md) |
  | **Archive session** | a conductor that is not live | the archive of [sessions.md → Close](sessions.md) |

  No pick opens the conductor.
- **Topic menu** (⋮ on a topic section header, overlay mode over the roll-up, `aria-label="Topic menu"`; Other has none) — **Conduct** (starts a conductor as the `🎼 Conduct` button does, filed under this topic; disabled while a conductor is starting), **Edit topic…** (the topic dialog), **Move up** (not on the first topic), **Move down** (not on the last), **Delete topic…** (destructive; confirm `Delete topic "<name>"?` / `Its <n> conductors (<k> inactive) move to Other.`, counting its live, parked and inactive conductors; the `(<k> inactive)` clause, naming how many of them sit in its Inactive group, appears only when there are any).
- **Topic dialog** — **New topic** (from the switcher, or from a conductor's Move to topic) or **Edit topic <name>**: a name field and a colour swatch group; a new topic starts on the first colour no topic uses. Edit sends only the changed fields, and nothing when none changed. A refusal (`TOPIC_NAME_TAKEN`, …) shows in the form.
- **After Create** — the scope stays. A toast `Topic "<name>" created` carries a **Switch** button that makes the new topic the scope. When this browser's copy of the topics does not list it, Switch first refetches them: it switches if the fetched document lists the topic, keeps the scope and toasts `Topic "<name>" no longer exists` if not, and keeps the scope and shows an error toast `Loading the topics failed` if the fetch fails. Opened from a conductor, Create also files that conductor under the new topic. If that move fails the dialog still closes and the topic stays: one error toast gives the server's reason, says the topic was created and carries **Switch**.

### Drag

On a pointer-primary device, once a topic exists, a top-level conductor row is draggable onto any section header, Other included; the header highlights while a conductor drag is over it (`data-drop-target`). A drop files the conductor there; a drop on its own section sends nothing. A drag that is not a conductor row is not taken.

### View mode

`--ui view` removes the Conductor menu, the Topic menu, **New topic** and row drag ([ui-modes.md](ui-modes.md)). The switcher stays: scoping is local.

### Membership lifecycle

| Event | Membership |
|---|---|
| `🎼 Conduct` under a topic scope | filed under it at spawn |
| Topic menu → **Conduct** | filed under that topic at spawn |
| Move to topic / New topic… / drag / Park | `PUT /api/topics/members/:sid` |
| Filed under Other and unparked | the entry is dropped (absent means Other, unparked) |
| Topic deleted | its conductors move to Other, their parked flags kept |
| Session deleted (`DELETE` of its transcript) | dropped |
| Archived, then restored | kept |
| Boot | entries for a sessionId with no `sessions.json` record are dropped |

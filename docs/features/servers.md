# Features: other ccs in one page

## Servers

One cc can show the user's other ccs (**servers**) in its own page, so one address, one tab or one installed app reaches them all. Only that cc has to reach a server, or be reached by it; the browser does not. These docs call it the **portal**; the UI never does: it uses the cc's [own name](#settings--servers).

A **server** is a whole cc with its own projects and sessions. A **system** is a machine or container where a project's files, git repo and commands live ([settings.md](settings.md#settings-page-and-app-controls) → Systems).

Without a server on the list nothing of this shows: no bar, no name in notifications, no counts on the menu button.

Contract of the list and the forwarding: [protocol/servers.md](../protocol/servers.md). Modules: [components/servers-ui.md](../components/servers-ui.md).

## The bar

- **Contents**, top to bottom: the portal (a house), one icon per server in list order (its letters on its colour), and **`+`** (Manage servers), which opens the portal's Settings → Servers. There is no `+` while the portal runs in a read-only UI mode, whichever cc is shown.
- **On an icon:** a badge with the number of sessions that wait on the user there, and a mark on the cc shown. An icon out of reach is grey. The tooltip and the accessible name carry the cc's name (the portal's own on the house), the count and the state; a long name wraps in the tooltip.
- **Counts:** a server's comes from the portal's checks, so it can lag by one `SERVER_POLL_MS` (`src/servers/timing.ts`). The portal's own is live.
- **Wide screen:** a column at the page's left edge, beside whichever cc is shown. The sidebar's widest setting is smaller by the bar's width, so the page beside them keeps its room.
- **Phone:** inside the menu, beside the session list of the cc shown. The menu button counts what waits across all ccs. Picking a cc there keeps the menu open, now with that cc's list.
- **A cc that holds one session** (a headless run or a replay) shows that session as a server too, without a list; on a phone its menu holds the bar. Its own page shows no bar and opens no server.
- **Order** is the list's; it changes in Settings → Servers.

## Switching

- A switch is one step of browser history: **Back** returns to the cc shown before, at the place it was left.
- Every cc keeps its session, scroll position, unsent text and running views while another one is shown, for as long as the page stays open.
- **Address:** `#server/<id>` followed by that cc's own place, such as `#server/<id>/session=<sessionId>`. The portal's places keep their plain form. A reload or a copied address opens the same cc at the same place; an address naming a server that is not on the list opens the portal.
- A server's page loads when it is first shown after a page load, so a server not opened since then raises no notifications. Its count still shows.
- Keyboard shortcuts act on the cc shown only.
- Ctrl+click on a link inside a server opens that cc alone in a new tab, without the bar.

## When a server cannot show

Its icon stays, and a message takes the page's place (`paneText`, `web/src/features/servers/texts.ts`):

| State | The message says | Offers |
|---|---|---|
| `checking` | connecting | — |
| (page loading) | opening; after `OPENING_WAIT_MS` (`web/src/features/servers/ServerPane.tsx`), that it takes long | **Open again**, after that wait |
| `unreachable` | offline, with the cause, and that the portal (by its name) cannot reach it; it opens by itself once it answers. For a server that connects by itself: that it is not connected to the portal, and opens by itself once it is | **Retry** |
| `login_refused`, a login stored | the login was refused | **Retry**, **Edit server** |
| `login_refused`, none stored | it asks for a login | **Edit server** |
| `not_cc` | something else answers there | **Retry**, **Edit server** |
| `outdated` | that server must be updated | **Retry** |
| `self` | the address is the portal's own, by its name | **Edit server** |

- **Retry** tests the address now and says what it found. The portal keeps checking by itself either way.
- **Open again** loads that server's page anew, at its place. The portal never does that by itself, however slow a page is.
- A server that connects by itself has no address, so none is named and no **Edit server** is offered.
- **Edit server** opens the portal's Settings → Servers with that server in the form, or with the form whose test or save is still running.
- A page that was open stays loaded behind the message and shows again where it was. One that reloaded itself or was first opened during the outage opens by itself once the server is back, at the same place.
- On a phone the bar stands beside the message, since there is no list to open.

## Settings → Servers

`ServersSection` in `web/src/features/settings/ServersSection.tsx`.

- **Own name:** what this cc is called: on the house icon, in its notifications and in the texts about servers.
  - It starts as the computer's name (the rule: [protocol/servers.md](../protocol/servers.md#this-ccs-own-name)). At most `SERVER_NAME_MAX` characters (`shared/servers.ts`); saved empty, it goes back to that name.
  - A saved name shows at once in every open browser. What is being typed is never overwritten by a change from elsewhere.
- **The list:** icon, name, state, address, and **Login stored** when one is. Per server: move up, move down, **Edit**, **Remove**. One that connects by itself has no address and no **Edit**; it is added over the API only ([protocol/servers-link.md](../protocol/servers-link.md)).
- **The form:** name, icon letters (blank: taken from the name), address, colour (the first unused one is preselected), user and password.
  - **Test and add** / **Test and save** checks the address first. A finding is shown and nothing is saved; **Add anyway** / **Save anyway** then saves it untested, for a computer that is asleep.
  - A finding or a refusal scrolls into view together with the form's buttons, unless both are visible already. While a test or save runs, the form is dimmed and takes no changes; the focus stays where it was.
  - **Edit** on another server is refused with a notice while a test or save runs, from the list and from a server's message alike. Leaving Settings does not stop it: the form is there with its result on return. Removing the server closes its form, and a late answer changes no other.
  - A stored login is never shown. Editing offers **Keep the stored login**, **Replace it** and **Remove it**.
- **Remove** asks first. It closes that server's page in every open browser and deletes what **this** browser stored for it, unsent text included. The removed server and its sessions keep running. A server that leaves the list any other way loses nothing in the browser.
- Opened inside a server, the section edits that cc's own name and its own list. The bar shows neither: it has the portal's list and the names given there. The section says so, naming both ccs.

## Notifications

- Each cc raises its own; each title carries the cc's name: its own name for the portal, the name on the portal's list for a server. Wording and rules: [settings.md](settings.md#settings-page-and-app-controls) → Notifications.
- Only the cc shown counts as seen: a session open in a cc behind another one notifies and stays unread.
- A click shows the cc it came from, on that session.

## Limits

- The bar appears once the list has loaded, so a reload shifts the page once.
- A plugin page's own history entries join the browser's. One Back at a time is safe; a jump over several steps can move a plugin page in a cc that is not shown.
- After switching away and back, a view opened from a plugin's link closes to the session instead of **Back to** that plugin.
- Only the browser that confirms a removal deletes its entries; others can keep small unused ones.
- A removed server's service worker stays registered in the browser until the browser drops it. It holds no cc data.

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
| `unreachable` | offline, with the cause, and that the portal (by its name) cannot reach it; it opens by itself once it answers. For a server that connects by itself: that it is not connected to the portal, and opens by itself once it is, and to look in Settings → Servers of that server itself for why it is not | **Retry** |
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
- **The list:** icon, name, state, address, and **Login stored** when one is. Per server: move up, move down, **Edit**, **Remove**. One that connects by itself says **Opens the connection itself** in place of an address and also has **New key**.
- **The form:** name, icon letters (blank: taken from the name), who opens the connection, address, colour (the first unused one is preselected), user and password.
  - **Who opens the connection?** is asked when adding only. This cc is preselected. The other answer, named as the new server, is for a computer this cc cannot reach: address, login and test fall away, and **Add and get a key** saves it. What was typed as address or login stays in the form but is not sent.
  - Editing a server that connects by itself changes its name, letters and colour. To make it one with an address, remove it and add it again.
  - **Test and add** / **Test and save** checks the address first. A finding is shown and nothing is saved; **Add anyway** / **Save anyway** then saves it untested, for a computer that is asleep.
  - A finding or a refusal scrolls into view together with the form's buttons, unless both are visible already. While a test or save runs, the form is dimmed and takes no changes; the focus stays where it was. When an edit ends, the focus goes to **Edit** on that server's row.
  - **Edit** on another server is refused with a notice while a test or save runs, from the list and from a server's message alike. Leaving Settings does not stop it: the form is there with its result on return. Removing the server closes its form, and a late answer changes no other.
  - A stored login is never shown. Editing offers **Keep the stored login**, **Replace it** and **Remove it**.
- **The key** of a server that connects by itself shows in its row with the steps to take there, until **Done** or a page reload. It is shown only then; **New key** makes another one, after asking: the old key stops working and the connection is cut at once.
- **Remove** asks first. It closes that server's page in every open browser and deletes what **this** browser stored for it, unsent text included. The removed server and its sessions keep running. A server that leaves the list any other way loses nothing in the browser. One that connects by itself keeps trying until the connection is removed there too.
- **Show … in**, with this cc's own name, is the other end: [below](#show--in).
- Opened inside a server, the section edits that cc's own name and its own list. The bar shows neither: it has the portal's list and the names given there. The section says so, naming both ccs.

### Show … in

Shows this cc in the bar of one that cannot reach it (`UplinkCard` in `ServersSection.tsx`). This cc opens the connection and keeps it open. One per cc. A warning stands there in every state: everyone who can open that address gets full control of this cc.

- **Set up** opens the form: the address that opens the other cc in a browser on this computer, the key made there, and a login if that address asks for one. An `http://` address gets a hint that the key and the login are readable on the way.
- **Connect**, later **Save and connect**, saves and connects at once; the form closes and the result shows in the status. A refused address, key or login keeps the form as typed. So do a changed status and leaving Settings.
- **Edit:** the key is never shown, and left empty it is kept. A stored login offers the same three choices as a server's.
- **The status** names the other cc, by the host and port of the address until its name is known. Each failure says what to do about it and how soon this cc tries again by itself (`uplinkText`, `web/src/features/servers/uplinkTexts.ts`):

| State | What helps |
|---|---|
| Connecting…, Shown in … | — |
| Not connected | check that cc runs there and that the address opens in a browser on this computer |
| Login needed, Login refused | **Edit**, and enter the login |
| Certificate not trusted | compare the fingerprint with that of the share, then **Accept this certificate** |
| Certificate changed | both fingerprints show. **Accept the new certificate** only if somebody made the share again |
| Key refused | **New key** there, then **Edit** here |
| Leads back to … | **Edit**: the address is this cc's own |
| Version too old | update the other cc, then this one |
| Not a cc | check the address; a share with a sign-in page of its own does not work |

- **Try again** connects at once, without waiting for the next attempt. An attempt you start, also by saving or accepting a certificate, shows as "Connecting…" for half a second at least (`ATTEMPT_SHOWN_MS` in `web/src/features/servers/uplink.ts`), so you see that it ran when the same refusal comes back at once.
- **Remove** asks first. It cuts the connection and deletes the key and the login here. This cc stays on the other one's list, offline, until it is removed there.

The meaning of each state: [protocol/servers-link.md](../protocol/servers-link.md#uplink-states).

## Connecting a server that cannot be reached

**Workstation** is the cc whose address you open, **Laptop** the one it cannot reach.

1. On Workstation, in Settings → Servers, add Laptop and choose it at **Who opens the connection?**. **Add and get a key** shows the key; copy it.
2. On Laptop, in Settings → Servers, press **Set up** at **Show Laptop in**. Enter Workstation's address and the key, and press **Connect**.

Which address, by how Laptop gets to Workstation:

| Route | Address | Login | Mind |
|---|---|---|---|
| Tailscale, or the same network | `http://<name or IP>:<port>` | none | Workstation must listen on an address Laptop can reach: start it with `HOST` set. `http://` is fine there: Tailscale encrypts the way itself, and your own network carries it to nobody else |
| A public share with a login, such as Tailscale Funnel or cloudflared | its `https://` address | the share's user and password | Only a login that the browser itself asks for works, not a sign-in page. A cloudflared share that is made again can have a new address: **Edit** on Laptop, and enter it |
| A share with a self-signed certificate | its `https://` address | the share's, if it has one | Compare the fingerprint Laptop shows with what `openssl x509 -noout -fingerprint -sha256 -in <certificate>` prints on the computer that shares, and accept it. A share that is made again has another certificate, to be accepted again |

## Notifications

- Each cc raises its own; each title carries the cc's name: its own name for the portal, the name on the portal's list for a server. Wording and rules: [settings.md](settings.md#settings-page-and-app-controls) → Notifications.
- Only the cc shown counts as seen: a session open in a cc behind another one notifies and stays unread.
- A click shows the cc it came from, on that session.

## Limits

- Laptop's Settings work the same inside Workstation's page as at its own address. Changing or removing the connection there can close the very page it is done in, and a mistake is then put right on Laptop itself.
- Every cc that connects by itself needs a key of its own: two with the same key keep cutting each other off.
- The bar appears once the list has loaded, so a reload shifts the page once.
- A plugin page's own history entries join the browser's. One Back at a time is safe; a jump over several steps can move a plugin page in a cc that is not shown.
- After switching away and back, a view opened from a plugin's link closes to the session instead of **Back to** that plugin.
- Only the browser that confirms a removal deletes its entries; others can keep small unused ones.
- A removed server's service worker stays registered in the browser until the browser drops it. It holds no cc data.

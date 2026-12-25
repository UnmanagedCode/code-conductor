# Plugin system: chat widgets

A plugin tool can show one of the plugin's pages in the chat, right after the call that asked for it. The call returns at once and the agent's turn goes on or ends; what the user does in the page reaches the agent as the user's next message. **The chat is the storage:** cc keeps no widget state, and hands the page the call's arguments, its result and the replies sent so far, live and after every reload, so the plugin can stay stateless. No manifest field: a plugin with a `backend` and an `mcp` tool can show widgets, with or without a `frontend`.

One implementation of both wire formats, server and client: `shared/widget.ts`.

## The reply field

On a **text**-format call, a success body with `text` may add `widget`:

```json
{ "text": "Asked the user: Deploy? The answer arrives as their next message.",
  "widget": { "version": 1, "path": "/widget/ask", "title": "Deploy?", "fit": "stretch" } }
```

| Field | Rule (limits: the constants at the top of `shared/widget.ts`) |
|---|---|
| `version` | `WIDGET_VERSION` |
| `path` | the page, relative to the plugin's mount: starts with exactly one `/`, at most `WIDGET_PATH_MAX` characters, no backslash or control character, and still inside `/plugins/<id>/` once resolved (`..` and `%2e%2e` included). A query string is allowed |
| `title` | a non-empty string: the caption and the frame's accessible name. Put on one line and cut at `WIDGET_TITLE_MAX` characters |
| `fit` | `stretch`, `scale` or `fixed` (below) |
| `height` | an integer number of px in `WIDGET_HEIGHT`; optional under every `fit`. Left out (not `null`), the widget is as tall as its page and follows it ([Height](#height)) |
| `width` | an integer number of px in `WIDGET_WIDTH`; optional under `stretch`, which ignores it |

Unknown fields are ignored.

- **Send `widget` only when the request body carries `widgetVersion`.** cc adds `widgetVersion` (`WIDGET_VERSION`) to a `format: "text"` call from a known session, and to nothing else: not to a json call (`run_code`, the REST alias), nor to a call with no calling session, where there is no chat to show it in. Look at each request; there is no environment variable for it.
- **A bad widget never fails the call.** The text goes out alone and cc logs `mcp: widget ignored — plugin '<id>' tool '<tool>': <reason>`. That covers a broken rule above, a `widget` with no `text` beside it on an untyped tool, and one sent when no `widgetVersion` was offered.
- A typed tool's **json** reply stays `{structured}` alone: `widget` beside it is `PLUGIN_REPLY_INVALID`.
- An `{error}` reply shows no widget.
- **`text` is still the whole answer for the agent.** Say what was asked and that the answer comes as the user's next message, so the agent ends its turn instead of asking again.

The agent also sees one extra text block after the plugin's own, `[[cc:widget]] Shown to the user in the chat: {…}`, which records the widget in the session file. Only cc writes it: a plugin text block that starts with that marker gets one leading space.

## Size and place

`height` here is the declared one, or without one the page's current height.

| `fit` | Box |
|---|---|
| `stretch` | the chat's width × `height` |
| `fixed` | `width` × `height`; where the chat is narrower the widget scrolls sideways inside its own box |
| `scale` | the page always lays out at `width` × `height`, and is shrunk as a whole to the chat's width when that is narrower; never enlarged |

- With a declared `height` the space is held from the first paint, before the page loads, so loading moves nothing.
- A widget taller than a fixed cap (`HEIGHT_CAP_PX`, `web/src/features/widgets/WidgetView.tsx`) scrolls inside its box until the reader presses **Expand widget**. A capped `scale` widget, and a capped `stretch` one with no declared height, scrolls without showing a scrollbar, which would take some of the page's width; the others keep theirs. The cap and the button go by the current height.
- The page loads when the reader comes near it, and stays loaded while the transcript stays open. Switching sessions, a full-page view or a reload loads it again.

### Height

**Leave `height` out for a page whose height comes from its content**: text, buttons, a form, a section that opens. cc's bridge measures the page and the widget takes that height, then follows every change, growing and shrinking. The page does nothing for it, except when it [draws in a child frame](#a-page-that-draws-in-a-child-frame).

- The space is `AUTO_START_PX` (`web/src/features/widgets/WidgetView.tsx`) until the page has loaded and been measured. A widget shown again, such as after a session switch, starts at its last height; a reload of cc forgets it.
- The height is rounded up to whole px and kept inside `WIDGET_HEIGHT`. A page taller than the maximum scrolls inside its frame.
- The page is measured at its own width, which `fit` sets, and at a viewport height of 0, so `100vh` and `height: 100%` add nothing.
- The page's `window` gets no `resize` event from the browser when only its height changed. One that it dispatches itself arrives. For a child frame this holds [with a limit](#a-page-that-draws-in-a-child-frame).
- The page's root shows no scrollbar, the horizontal one included. Put wide content, such as a table, in a box of its own with `overflow-x: auto`.
- While a pointer is held down in the page, such as on a textarea's resize handle, the height waits for the release.
- A CSS transition the page starts itself runs as usual, and the widget follows it, unless it ends on a viewport-tied value ([Known limits](#known-limits)).

**Give a `height` when** the page:

| Page | Without a `height` |
|---|---|
| fills its viewport: a full-height layout, a map, a canvas, a chart sized from its container | it has no height of its own, so it shrinks to the minimum |
| centres its content in a flex box of `height: 100vh` or `height: 100%` | the widget comes out too small, and the top of the content is cut off where no scrolling reaches it. With `min-height: 100vh` instead, the page needs no `height` |
| sizes a canvas by script from a `100vh` box | it may climb to the maximum |
| uses `vh` for part of its layout | that part is measured as 0, so the page is taller than its widget and scrolls inside it |
| uses a height or orientation media query (`max-height`, `orientation: portrait`) | it is measured in another layout than the one it is shown in |
| changes by itself: a timer, live content | the chat below it moves each time |

## What the page receives

The page **must load `/pluginBridge.js`**, relative to its own path: from `/widget/ask` that is `../../../pluginBridge.js` ([plugin-ui.md](../plugin-ui.md) → Host URLs). A page that finishes loading and does not announce itself through the bridge shortly after is taken off, as is cc's error answer for a backend that will not start.

`ccBridge.onToolCall(fn)` → unsubscribe. `fn` runs with the latest message at once if there is one, and again each time cc sends it: on load, and whole again after each reply.

| Field | |
|---|---|
| `toolUseId` | the call's id |
| `tool` | the tool's name as the manifest has it |
| `arguments` | the call's arguments |
| `result` | the call's text, a list joined with newlines, without cc's own block |
| `replies` | the texts sent from this widget so far, oldest first |

`ccBridge.sendReply(text)` → `Promise<{ok, code?}>` sends `text` to the chat the widget is in, as the user's own message: a steer when the session is busy, queued under the overage lockout. It shows as a user bubble with a **From a widget** badge. The next `toolCall` message carries it in `replies`; draw the answered state from that, not from the promise. The promise never rejects. Only `sendReply` makes a reply: no text a message holds, whoever wrote it, reaches `replies`.

| `code` | When |
|---|---|
| `INVALID_ARGUMENT` | `text` is not a string, or is empty after `trim()` |
| `SESSION_NOT_LIVE` | the session has ended, or another one is selected by now |
| `SESSION_NOT_READY`, `VIEW_ONLY`, `SEND_FAILED`, `HOST_ERROR` | as for `sendPrompt` ([runtime.md](runtime.md#bridge-protocol--pluginbridgejs)) |

In a widget, `openSession`, `sendPrompt`, `setChip` and `clearChip` answer `NOT_IN_WIDGET`; `ccBridge.session` stays `undefined`; the page's route is not mirrored; and links to cc views do nothing. On a plugin's ordinary page, `sendReply` answers `NOT_A_WIDGET`. The theme and session-width syncs work as on any plugin page.

### A page that draws in a child frame

`ccBridge.followHeightOf(frame)` → nothing. For a widget with no declared `height` whose page draws in a same-origin iframe: that iframe's page is measured instead of the calling page.

```js
const doc = frame.contentDocument;
doc.open();
ccBridge.followHeightOf(frame);
doc.write(html);
doc.close();
```

- The frame must fill the page: `height: 100%` on `html`, `body` and the frame, with no margin or border. Anything around it is not counted.
- For a written page, call it between `document.open()` and `write()`, and again after each later `open()`. Called later it still follows, but content that redraws on `resize` may keep redrawing.
- It keeps following when the frame reloads or goes to another page; on a page of another origin the last height stays. A document the frame loads from a URL, by `src` or by navigating, adds its listeners before the bridge can: it still gets every `resize`, and keeps redrawing if it redraws on one. Only content written after the call is spared that. A later call with another frame replaces the first.
- With a declared `height`, or on an ordinary plugin page, it does nothing, so a page may always call it.

cc talks to the frame only while it shows a page under the plugin's own mount.

## Rules for a widget page

- **Keep accepting the arguments of old calls.** A chat opened months later loads today's page with that day's `path` and `arguments`.
- **Draw everything from the `toolCall` message.** The page can be loaded any number of times, in several tabs at once.
- **Do not autofocus or scroll into view on load.** The page can load while the user is reading or typing elsewhere in the chat.
- It is same-origin with cc and not sandboxed, like every plugin page: the content rules in [plugin-ui.md](../plugin-ui.md) → Part 2 apply to `arguments` and `result`, which the agent wrote.
- **It goes away when its call is pruned**, since the block that records it goes with the call's result.

## Example: yes/no buttons

`conductor.plugin.json`:

```json
{
  "id": "code-ask",
  "name": "Ask",
  "version": "1.0.0",
  "pluginApi": 1,
  "backend": { "start": "node server.mjs", "healthPath": "/health" },
  "mcp": {
    "endpoint": "/api/mcp",
    "tools": [{
      "name": "ask",
      "description": "Ask the user a yes/no question with buttons in the chat. Returns at once; the answer arrives as the user's next message, so end your turn after calling it.",
      "inputSchema": {
        "type": "object", "additionalProperties": false, "required": ["question"],
        "properties": { "question": { "type": "string" } }
      }
    }]
  }
}
```

`server.mjs`:

```js
import http from 'node:http';
import { readFileSync } from 'node:fs';

const PAGE = readFileSync(new URL('./ask.html', import.meta.url));
const json = (res, body) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  if (pathname === '/health') return json(res, { ok: true });
  if (pathname === '/widget/ask') {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(PAGE);
  }
  if (pathname === '/api/mcp' && req.method === 'POST') {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { tool, arguments: args, widgetVersion } = JSON.parse(raw);
    if (tool !== 'ask') return json(res, { error: `unknown tool ${tool}` });
    if (widgetVersion !== 1) return json(res, { text: `No buttons can be shown here. Ask the user in your reply: ${args.question}` });
    return json(res, {
      text: `Asked the user: ${args.question} The answer arrives as their next message.`,
      widget: { version: 1, path: '/widget/ask', title: args.question, fit: 'stretch' },
    });
  }
  res.writeHead(404).end();
}).listen(Number(process.env.PORT), '127.0.0.1');
```

`ask.html`:

```html
<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Ask</title>
<script src="../../../pluginBridge.js"></script>
<link rel="stylesheet" href="../../../pluginTheme.css">
<style>
body { margin: 0; padding: 12px; font-family: "Geist Variable", sans-serif; color: var(--foreground); }
p { margin: 0 0 8px; }
button { margin-right: 8px; }
</style>
</head>
<body>
<p id="question"></p>
<div id="answer"></div>
<script>
const answer = document.getElementById('answer');
ccBridge.onToolCall(({ arguments: args, replies }) => {
  document.getElementById('question').textContent = args.question;
  if (replies.length) { answer.textContent = `Answered: ${replies.at(-1)}`; return; }
  answer.replaceChildren(...['yes', 'no'].map((text) => {
    const button = document.createElement('button');
    button.textContent = text;
    button.onclick = async () => {
      const r = await ccBridge.sendReply(text);
      if (!r.ok) answer.textContent = `Not sent: ${r.code}`;
    };
    return button;
  }));
});
</script>
</body>
</html>
```

## Known limits

- A widget of a plugin that is disabled or removed shows nothing; the tool card still has the text.
- A `/command` sent from a widget reaches the agent as plain text.
- A result over the CLI's own size limit may be replaced by the CLI, and then shows no widget.
- A sub-agent's widget shows inside the sub-agent's section, and its replies go to the session.
- Rewinding past a reply removes it from `replies`.
- When a history page boundary falls on a user message sent while the tool call was still running, the call and its result load on different pages, and the widget is not shown; the tool card is.
- A widget that fails to load above the reader gives its space back; keeping the text in place then relies on the browser's scroll anchoring, which iOS Safari lacks.
- A widget above the reader that changes height moves the text on iOS Safari, for the same reason.
- `body { min-height: 100vh }` with padding outside it overflows by that padding at any height, so the page scrolls slightly inside its widget, with no visible scrollbar. `box-sizing: border-box` avoids it.
- A page that redraws on `visualViewport`'s `resize` keeps redrawing: only the `window`'s is withheld.
- A CSS transition that ends on a viewport-tied value, such as `transform: translateY(100vh)` or `max-height: 80vh`, jumps to its end when the page is measured. Give such a page a `height`.
- A `transition … !important` that is inline or in a `@layer` of the page's own, on a size tied to the viewport, makes the page measure wrong. Give such a page a `height`.
- Inside a shadow root, a size tied to the viewport that also has a CSS transition is measured wrong. Give such a page a `height`.
- On a page pinned to its viewport (`html, body { height: 100% }`), content that shrinks with no DOM change and no transition behind it, such as a pure-CSS checkbox accordion, is noticed only at the next change.
- A page that reads `innerHeight` and sizes itself by it can grow once on each width change.
- A touch inside a widget is not seen by the transcript's rule against scrolling while a finger is down.
- Not available: state saved without a message, drawing while the arguments still stream, a widget from a `run_code` call, and a "needs you" mark for a waiting widget.

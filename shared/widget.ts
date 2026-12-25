// Chat widgets: a plugin page shown in the chat at the tool call that asked for
// it. The one place both wire formats are written and read — the trailing block
// cc adds to a plugin tool's result, and the tag around a message a widget sent
// — for the server and the web client. The plugin-facing contract is
// docs/plugins/widgets.md. DOM-free.

import { isRecord } from './basics.ts';
import { pluginToolOf } from './toolName.ts';

/** The `version` cc understands, and the `widgetVersion` it offers a plugin. */
export const WIDGET_VERSION = 1;
export const WIDGET_FITS = ['stretch', 'scale', 'fixed'] as const;
export type WidgetFit = (typeof WIDGET_FITS)[number];

export const WIDGET_PATH_MAX = 512;
export const WIDGET_TITLE_MAX = 120;
export const WIDGET_WIDTH = { min: 40, max: 2000 };
export const WIDGET_HEIGHT = { min: 20, max: 2000 };

export type Widget = {
  version: typeof WIDGET_VERSION;
  /** The page, relative to the plugin's mount; `/`-led. */
  path: string;
  title: string;
  /** Absent only under `stretch`, which takes the chat's width. */
  width?: number;
  height: number;
  fit: WidgetFit;
};

const CONTROL = /[\u0000-\u001f\u007f]/;

function pathProblem(path: unknown, pluginId: string): string | null {
  if (typeof path !== 'string') return 'path must be a string';
  if (path.length > WIDGET_PATH_MAX) return `path is longer than ${WIDGET_PATH_MAX} characters`;
  if (!path.startsWith('/') || path.startsWith('//')) return "path must start with exactly one '/'";
  if (path.includes('\\') || CONTROL.test(path)) return 'path holds a backslash or a control character';
  const mount = `/plugins/${pluginId}`;
  let url: URL;
  try { url = new URL(mount + path, 'http://x'); } catch { return 'path is not a valid URL path'; }
  if (url.origin !== 'http://x' || !url.pathname.startsWith(`${mount}/`)) return 'path leaves the plugin';
  return null;
}

const inRange = (v: unknown, r: { min: number; max: number }): v is number =>
  Number.isInteger(v) && (v as number) >= r.min && (v as number) <= r.max;

/** A plugin's `widget` field checked and reduced to the fields cc knows, or why it is refused. */
export function parseWidget(raw: unknown, pluginId: string): { widget: Widget } | { reason: string } {
  if (!isRecord(raw)) return { reason: 'widget must be a JSON object' };
  if (raw.version !== WIDGET_VERSION) return { reason: `unknown version ${JSON.stringify(raw.version)}` };
  const fit = WIDGET_FITS.find((f) => f === raw.fit);
  if (!fit) return { reason: `unknown fit ${JSON.stringify(raw.fit)}` };
  const problem = pathProblem(raw.path, pluginId);
  if (problem) return { reason: problem };
  if (typeof raw.title !== 'string') return { reason: 'title must be a string' };
  // Code points, so the cut never splits a surrogate pair.
  const title = [...raw.title.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim()].slice(0, WIDGET_TITLE_MAX).join('');
  if (!title) return { reason: 'title must not be empty' };
  if (!(fit === 'stretch' && raw.width === undefined) && !inRange(raw.width, WIDGET_WIDTH)) {
    return { reason: `width must be an integer from ${WIDGET_WIDTH.min} to ${WIDGET_WIDTH.max}` };
  }
  if (!inRange(raw.height, WIDGET_HEIGHT)) {
    return { reason: `height must be an integer from ${WIDGET_HEIGHT.min} to ${WIDGET_HEIGHT.max}` };
  }
  return {
    widget: {
      version: WIDGET_VERSION, path: raw.path as string, title,
      ...(raw.width === undefined ? {} : { width: raw.width as number }),
      height: raw.height, fit,
    },
  };
}

// ── The result block ─────────────────────────────────────────────────────

/** Opens the block only cc writes: the MCP bridge keeps a plugin's own text from starting with it. */
export const WIDGET_MARKER = '[[cc:widget]]';
// The model reads this line too: it says what happened, so the model does not repeat the widget in prose.
const BLOCK_LEAD = `${WIDGET_MARKER} Shown to the user in the chat: `;

export function formatWidgetBlock(widget: Widget): string {
  return BLOCK_LEAD + JSON.stringify(widget);
}

const textOf = (b: unknown): string | null =>
  isRecord(b) && b.type === 'text' && typeof b.text === 'string' ? b.text : null;

/**
 * The widget a tool result carries, with the result as it reads without it: `text`, its text blocks
 * joined, and `content`, its blocks. Null unless a plugin tool's successful result ends its text in a
 * block cc wrote, so a widget-shaped result from anything else stays plain text.
 */
export function splitWidgetResult(toolName: string | null | undefined, content: unknown, isError: boolean): { widget: Widget; text: string; content: unknown[] } | null {
  const tool = pluginToolOf(toolName);
  if (!tool || isError || !Array.isArray(content)) return null;
  const at = content.findLastIndex((b) => textOf(b) !== null);
  const block = at < 0 ? null : textOf(content[at]);
  if (!block?.startsWith(BLOCK_LEAD)) return null;
  let raw: unknown;
  try { raw = JSON.parse(block.slice(BLOCK_LEAD.length)); } catch { return null; }
  const parsed = parseWidget(raw, tool.pluginId);
  if (!('widget' in parsed)) return null;
  const rest = content.filter((_, i) => i !== at);
  return { widget: parsed.widget, text: rest.map(textOf).filter((t) => t !== null).join('\n'), content: rest };
}

// ── The reply tag ────────────────────────────────────────────────────────
//
// The tag wraps the text rather than leading or trailing it: cc joins parked
// steers into one message and numbers the ones an overage held back, and a
// self-delimited tag still names its own text there.

/** A tool use id as a `prompt` frame's `widgetReply` may name it. */
export const WIDGET_REPLY_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const REPLY_OPEN = '[[cc:widget-reply:';
const REPLY_CLOSE = '[[/cc:widget-reply]]';

export function composeWidgetReply(toolUseId: string, text: string): string {
  return `${REPLY_OPEN}${toolUseId}]]${text.replaceAll(REPLY_CLOSE, '[[/cc:widget-reply ]]')}${REPLY_CLOSE}`;
}

export type WidgetReply = { toolUseId: string; text: string };

/** Every widget reply in a message, in order, and the message as a person reads it: without the tags. */
export function parseWidgetReplies(message: string): { replies: WidgetReply[]; display: string } {
  const replies: WidgetReply[] = [];
  let display = '';
  let from = 0;
  for (;;) {
    const open = message.indexOf(REPLY_OPEN, from);
    if (open < 0) break;
    const idStart = open + REPLY_OPEN.length;
    const idEnd = message.indexOf(']]', idStart);
    const close = idEnd < 0 ? -1 : message.indexOf(REPLY_CLOSE, idEnd + 2);
    if (close < 0) break;
    const toolUseId = message.slice(idStart, idEnd);
    if (!WIDGET_REPLY_ID_RE.test(toolUseId)) {
      display += message.slice(from, idStart);
      from = idStart;
      continue;
    }
    const text = message.slice(idEnd + 2, close);
    replies.push({ toolUseId, text });
    display += message.slice(from, open) + text;
    from = close + REPLY_CLOSE.length;
  }
  return { replies, display: display + message.slice(from) };
}

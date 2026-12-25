// Chat widgets: a plugin page shown in the chat at the tool call that asked for
// it. The one place both wire formats are written and read — the trailing block
// cc adds to a plugin tool's result, and the block that records a message as a
// widget's reply — for the server and the web client. The plugin-facing contract is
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
  /** Absent: the widget is as tall as its page, and follows it. */
  height?: number;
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

// A refused value as the reason names it. Never serialised whole: a plugin may nest it deeper than JSON.stringify can go.
const shown = (v: unknown): string =>
  typeof v === 'string' ? JSON.stringify(v.slice(0, 40)) : v !== null && typeof v === 'object' ? 'object' : String(v);

const inRange = (v: unknown, r: { min: number; max: number }): v is number =>
  Number.isInteger(v) && (v as number) >= r.min && (v as number) <= r.max;

/** A plugin's `widget` field checked and reduced to the fields cc knows, or why it is refused. */
export function parseWidget(raw: unknown, pluginId: string): { widget: Widget } | { reason: string } {
  if (!isRecord(raw)) return { reason: 'widget must be a JSON object' };
  if (raw.version !== WIDGET_VERSION) return { reason: `unknown version ${shown(raw.version)}` };
  const fit = WIDGET_FITS.find((f) => f === raw.fit);
  if (!fit) return { reason: `unknown fit ${shown(raw.fit)}` };
  const problem = pathProblem(raw.path, pluginId);
  if (problem) return { reason: problem };
  if (typeof raw.title !== 'string') return { reason: 'title must be a string' };
  // Code points, so the cut never splits a surrogate pair.
  const title = [...raw.title.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim()].slice(0, WIDGET_TITLE_MAX).join('');
  if (!title) return { reason: 'title must not be empty' };
  if (!(fit === 'stretch' && raw.width === undefined) && !inRange(raw.width, WIDGET_WIDTH)) {
    return { reason: `width must be an integer from ${WIDGET_WIDTH.min} to ${WIDGET_WIDTH.max}` };
  }
  if (raw.height !== undefined && !inRange(raw.height, WIDGET_HEIGHT)) {
    return { reason: `height must be an integer from ${WIDGET_HEIGHT.min} to ${WIDGET_HEIGHT.max}` };
  }
  return {
    widget: {
      version: WIDGET_VERSION, path: raw.path as string, title,
      ...(raw.width === undefined ? {} : { width: raw.width as number }),
      ...(raw.height === undefined ? {} : { height: raw.height as number }),
      fit,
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

// ── The reply record ─────────────────────────────────────────────────────
//
// A text block of its own beside the prompt's text, written by Instance.prompt
// for a `widgetReply` prompt frame and read by consolidateUserContent
// (src/parser.ts). The prompt's text itself is never searched, so no words in it
// can name a widget, whoever wrote them.

/** A tool use id as a `prompt` frame's `widgetReply` may name it. */
export const WIDGET_REPLY_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const WIDGET_REPLY_MARKER = '[[cc:widget-replies]]';
// The model reads this too.
const REPLY_LEAD = `${WIDGET_REPLY_MARKER} Sent from a widget in the chat: `;

export type WidgetReply = { toolUseId: string; text: string };

export function formatWidgetReplyBlock(replies: readonly WidgetReply[]): string {
  return REPLY_LEAD + JSON.stringify(replies.map(({ toolUseId, text }) => ({ toolUseId, text })));
}

/** The replies a whole text block records, oldest first; null when it is no such block. */
export function parseWidgetReplyBlock(block: unknown): WidgetReply[] | null {
  if (typeof block !== 'string' || !block.startsWith(REPLY_LEAD)) return null;
  let raw: unknown;
  try { raw = JSON.parse(block.slice(REPLY_LEAD.length)); } catch { return null; }
  const ok = Array.isArray(raw) && raw.length > 0
    && raw.every((r) => isRecord(r) && typeof r.toolUseId === 'string' && WIDGET_REPLY_ID_RE.test(r.toolUseId) && typeof r.text === 'string');
  return ok ? raw as WidgetReply[] : null;
}

/** A prompt's text as it may stand in a block of its own: one that opens like the record gets a leading space, so only cc writes the record. */
export function promptTextBlock(text: string): string {
  return text.startsWith(WIDGET_REPLY_MARKER) ? ` ${text}` : text;
}

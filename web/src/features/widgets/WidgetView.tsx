// A chat widget: a plugin's page in a frame, right after the tool call that
// asked for it (docs/plugins/widgets.md). This component owns the frame and the
// messages of that one page; the plugin view's frames are `PluginFrames`
// (features/views/plugins.ts), which knows nothing of these. A widget that declares no
// height takes the one its page reports, which the plugin bridge measures.
import * as React from 'react';
import { AppWindowIcon, ChevronsDownUpIcon, ChevronsUpDownIcon } from 'lucide-react';
import { emit } from '@/app/events';
import { Button } from '@/components/ui/button';
import type { ConversationModel, WidgetNode } from '@/conversation/model';
import { deliverPrompt } from '@/features/views/pluginSession';
import { catalogStore } from '@/features/views/plugins';
import { cn } from '@/lib/utils';
import { activeInstance, appStore } from '@/state/app';
import { useStore } from '@/state/createStore';
import { appUrl } from '@shared/appUrl';
import { WIDGET_HEIGHT } from '@shared/widget';

/** Taller than this, a widget scrolls in its box until the reader expands it. */
const HEIGHT_CAP_PX = 480;
/** The space of a widget that declares no height, until its page has first been measured. */
const AUTO_START_PX = 120;
/** A frame this close to the transcript's viewport starts loading. */
const LOAD_MARGIN = '600px 0px';
/** How long a loaded page has to say `ready`; one that never does (cc's JSON error for a dead backend) is taken off. */
const READY_GRACE_MS = 1000;

/** The calls an ordinary plugin page may make and a widget may not. */
const PAGE_CALLS = new Set(['openSession', 'sendPrompt', 'setChip', 'clearChip']);

/** The last height each widget's page reported, by tool use id: the space it starts with when it is mounted again. */
const pageHeights = new Map<string, number>();

export const WidgetView = React.memo(function WidgetView({ node, model }: { node: WidgetNode; rev: number; model: ConversationModel }) {
  const enabled = useStore(catalogStore, (s) => s.enabled);
  // Not known yet: the space is held and nothing loads. Not enabled: only the tool card shows.
  if (enabled && !enabled.has(node.pluginId)) return null;
  return <WidgetBox node={node} model={model} replies={node.replies} expanded={node.reader.expanded} label={enabled?.get(node.pluginId) ?? node.pluginId} mayLoad={!!enabled} />;
}, (a, b) => a.node === b.node && a.rev === b.rev && a.model === b.model);

function WidgetBox({ node, model, replies, expanded, label, mayLoad }: {
  node: WidgetNode; model: ConversationModel; replies: readonly string[]; expanded: boolean; label: string; mayLoad: boolean;
}) {
  const { title, width, fit } = node.widget;
  const [pageHeight, setPageHeight] = React.useState(() => pageHeights.get(node.toolUseId) ?? AUTO_START_PX);
  const height = node.widget.height ?? pageHeight;
  const onPageHeight = React.useCallback((px: number) => {
    pageHeights.set(node.toolUseId, px);
    setPageHeight(px);
  }, [node]);
  const bodyRef = React.useRef<HTMLDivElement>(null);
  const innerRef = React.useRef<HTMLDivElement>(null);
  const [failed, setFailed] = React.useState(false);
  const near = useNear(innerRef);
  const scale = useScale(bodyRef, fit === 'scale' ? width! : null);
  const bodyId = React.useId();
  const boxRef = React.useRef<HTMLElement>(null);
  const boxHeight = React.useRef<number | null>(null);
  React.useLayoutEffect(() => {
    const now = boxRef.current?.offsetHeight ?? 0;
    const by = now - (boxHeight.current ?? now);
    boxHeight.current = now;
    if (by !== 0) emit('widgetResized', { by });
  });

  if (failed) return null;
  const tall = height * scale > HEIGHT_CAP_PX;
  const capped = tall && !expanded;
  // A scrollbar would cover the edge of a page that fills the whole width or, by narrowing it, undo the cap that caused
  // it: `scale` keeps its ratio, and a followed page wraps anew. A declared height stays whatever the width.
  const bare = fit === 'scale' || (fit === 'stretch' && node.widget.height === undefined);
  // A declared size holds from the first paint: loading the page moves nothing.
  const inner: React.CSSProperties = fit === 'scale' ? { width: '100%', maxWidth: width, aspectRatio: `${width} / ${height}` }
    : { width: fit === 'fixed' ? width : '100%', height };
  const frame: React.CSSProperties = fit === 'scale' ? { width, height, transform: `scale(${scale})`, transformOrigin: '0 0' }
    : { width: '100%', height: '100%' };
  return (
    <section ref={boxRef} data-widget={node.toolUseId} data-fit={fit} aria-label={title} className="overflow-hidden rounded-xl border bg-card/60">
      <div className="flex min-h-8 items-center gap-2 border-b px-3 py-1 text-xs text-muted-foreground">
        <AppWindowIcon className="size-3.5 shrink-0" />
        <span className="max-w-[40%] shrink-0 truncate">{label}</span>
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">{title}</span>
        {tall && (
          <Button variant="ghost" size="icon-sm" className="size-6 shrink-0" aria-label={expanded ? 'Collapse widget' : 'Expand widget'}
            aria-expanded={expanded} aria-controls={bodyId} onClick={() => model.setReader(node, { expanded: !expanded })}>
            {expanded ? <ChevronsDownUpIcon className="size-3.5" /> : <ChevronsUpDownIcon className="size-3.5" />}
          </Button>
        )}
      </div>
      <div id={bodyId} ref={bodyRef} data-widget-body style={capped ? { maxHeight: HEIGHT_CAP_PX } : undefined}
        className={fit === 'scale' && !capped ? 'overflow-hidden' : cn('overflow-auto', bare && capped && '[scrollbar-width:none]')}>
        <div ref={innerRef} data-widget-inner className={cn('relative', fit === 'scale' && 'overflow-hidden')} style={inner}>
          {mayLoad && near && <WidgetFrame node={node} replies={replies} style={frame} onFail={() => setFailed(true)} onPageHeight={onPageHeight} />}
        </div>
      </div>
    </section>
  );
}

/** Whether the element has come near the transcript's viewport; it stays true, so a loaded frame stays loaded. */
function useNear(ref: React.RefObject<HTMLElement | null>): boolean {
  const [near, setNear] = React.useState(false);
  React.useEffect(() => {
    const el = ref.current;
    if (!el || near) return;
    // `loading="lazy"` has no reliable margin inside a nested scroller, so the scroller itself is the root.
    const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) setNear(true); },
      { root: el.closest('[data-conversation]'), rootMargin: LOAD_MARGIN });
    io.observe(el);
    return () => io.disconnect();
  }, [near]);
  return near;
}

/** How far a page of `width` px shrinks to fit the element's outer width, which its own scrollbar never changes; 1 with no `width`. */
function useScale(ref: React.RefObject<HTMLElement | null>, width: number | null): number {
  const [scale, setScale] = React.useState(1);
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el || width === null) return;
    const measure = () => { const full = el.getBoundingClientRect().width; if (full > 0) setScale(Math.min(1, full / width)); };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [width]);
  return scale;
}

function WidgetFrame({ node, replies, style, onFail, onPageHeight }: {
  node: WidgetNode; replies: readonly string[]; style: React.CSSProperties; onFail: () => void; onPageHeight: (px: number) => void;
}) {
  const follows = node.widget.height === undefined;
  const ref = React.useRef<HTMLIFrameElement>(null);
  const mount = new URL(appUrl(`/plugins/${node.pluginId}/`), location.href).pathname;
  // The chat the widget is in: a reply goes there or nowhere, whatever is selected by the time it is sent.
  const [instanceId] = React.useState(() => appStore.get().activeId);
  const [loaded, setLoaded] = React.useState(false);
  const [ready, setReady] = React.useState(false);
  /** The document now in the frame said `ready` before it finished loading. */
  const announced = React.useRef(false);
  const grace = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  React.useEffect(() => () => clearTimeout(grace.current), []);

  /** The frame's window while it still shows a page of this plugin; null once it has gone anywhere else. */
  const ownPage = React.useCallback((): Window | null => {
    const w = ref.current?.contentWindow;
    try {
      return w?.location.pathname.startsWith(mount) ? w : null;
    } catch {
      return null; // another origin's document
    }
  }, [mount]);
  const post = React.useCallback((m: Record<string, unknown>) => { ownPage()?.postMessage({ cc: 1, ...m }, location.origin); }, [ownPage]);

  const latest = React.useRef(replies);
  latest.current = replies;
  const postToolCall = React.useCallback(() => {
    post({ type: 'toolCall', toolUseId: node.toolUseId, tool: node.tool, arguments: node.arguments, result: node.result, replies: [...latest.current] });
  }, [post, node]);

  React.useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== location.origin || !ev.source || ev.source !== ref.current?.contentWindow || !ownPage()) return;
      const d = ev.data;
      if (!d || d.cc !== 1) return;
      if (d.type === 'ready') {
        if (grace.current !== undefined) {
          clearTimeout(grace.current);
          grace.current = undefined;
        } else {
          announced.current = true;
        }
        setReady(true);
        postToolCall();
        // After the call, so the page is drawn before it is measured.
        if (follows) post({ type: 'followHeight' });
        return;
      }
      if (d.type === 'height') {
        if (follows && Number.isFinite(d.height)) onPageHeight(Math.min(WIDGET_HEIGHT.max, Math.max(WIDGET_HEIGHT.min, Math.ceil(d.height))));
        return;
      }
      if (typeof d.id !== 'string') return;
      const answer = (r: { ok: boolean; code?: string }) => post({ type: 'result', id: d.id, ...r });
      if (d.type === 'sendReply') {
        // Exactly one reply per received call: an unexpected throw is HOST_ERROR.
        sendReply(instanceId, node.toolUseId, d.text).catch((e) => {
          console.error('widget reply failed', e);
          return { ok: false, code: 'HOST_ERROR' };
        }).then(answer);
      } else if (PAGE_CALLS.has(d.type)) {
        answer({ ok: false, code: 'NOT_IN_WIDGET' });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [ownPage, post, postToolCall, instanceId, node, follows, onPageHeight]);

  // A new reply goes to a page that has announced itself; an earlier one gets it with its `ready`.
  const posted = React.useRef(replies);
  React.useEffect(() => {
    if (posted.current === replies) return;
    posted.current = replies;
    if (ready) postToolCall();
  }, [replies, ready, postToolCall]);

  const onLoad = () => {
    setLoaded(true);
    clearTimeout(grace.current);
    grace.current = undefined;
    if (announced.current) announced.current = false;
    else grace.current = setTimeout(onFail, READY_GRACE_MS);
  };

  // React sets `src` before it inserts the element, so no initial about:blank load reveals the frame early. It stays
  // hidden until its page is in: until then Safari paints an opaque backdrop, and an error body is not for the reader.
  return (
    <iframe ref={ref} title={node.widget.title} src={appUrl(`/plugins/${node.pluginId}${node.widget.path}`)} onLoad={onLoad}
      className="absolute top-0 left-0 max-w-none border-0 bg-transparent" style={{ ...style, visibility: loaded && ready ? undefined : 'hidden' }} />
  );
}

async function sendReply(instanceId: string | null, toolUseId: string, text: unknown): Promise<{ ok: boolean; code?: string }> {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, code: 'INVALID_ARGUMENT' };
  const s = appStore.get();
  const inst = instanceId !== null && s.activeId === instanceId ? activeInstance(s) : null;
  if (!inst) return { ok: false, code: 'SESSION_NOT_LIVE' };
  return deliverPrompt(inst, { text: text.trim(), widgetReply: toolUseId });
}

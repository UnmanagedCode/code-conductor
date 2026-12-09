// An AskUserQuestion option's `preview`: model-authored text the CLI shows beside the focused option. On a wide
// screen the card shows one shared pane per question; below it, each option's preview opens inline in its tile.
// Which preview shows is view state of the mounted card only: never part of the answer, the model or the saved input.
import * as React from 'react';
import { EyeIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { BUBBLE_BODY_MAX_HEIGHT } from './BubbleBody';
import type { QuestionNode } from './model';

/** An option's preview text, or undefined when it has none: a non-string (raw tool input) or an empty string. */
export function optionPreview(opt: unknown): string | undefined {
  const v = (opt as { preview?: unknown } | null | undefined)?.preview;
  return typeof v === 'string' && v !== '' ? v : undefined;
}

/**
 * A preview as preformatted text, never markdown: previews are whitespace-aligned diagrams and code that
 * markdown would reflow, and React's text node keeps any HTML in them inert. Height is capped like a bubble
 * body; long lines wrap rather than scroll sideways.
 */
export function PreviewBlock({ text }: { text: string }) {
  return (
    <pre
      data-preview
      className="rounded-lg border bg-muted/50 px-3 py-2 font-mono text-xs whitespace-pre-wrap wrap-anywhere"
      style={{ maxHeight: BUBBLE_BODY_MAX_HEIGHT, overflowY: 'auto' }}
    >
      {text}
    </pre>
  );
}

/**
 * An option's Preview control. It sits above the tile's stretched pick layer, so pressing it never picks.
 * `pane`: a toggle button pressed while its option is the one the pane shows. `inline`: a disclosure for the
 * region it controls.
 */
export function PreviewToggle({ label, mode, on, controls, onClick }: {
  label: string;
  mode: 'pane' | 'inline';
  on: boolean;
  controls?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-preview-toggle={label}
      aria-label={`Preview: ${label}`}
      aria-pressed={mode === 'pane' ? on : undefined}
      aria-expanded={mode === 'inline' ? on : undefined}
      aria-controls={mode === 'inline' ? controls : undefined}
      onClick={onClick}
      className={cn(
        'relative z-10 -mx-1 mt-1 inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-xs outline-none transition-colors',
        'focus-visible:ring-[3px] focus-visible:ring-ring/50',
        on ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
      )}
    >
      <EyeIcon className="size-3.5" /> Preview
    </button>
  );
}

/** The wide-screen pane: the shown option's label as a caption above its preview. */
export function PreviewPane({ label, text }: { label: string; text: string }) {
  return (
    <section data-preview-pane aria-label={`Preview: ${label}`} className="min-w-0 space-y-1.5">
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <PreviewBlock text={text} />
    </section>
  );
}

/** An option's preview opened inside its own tile (below the wide breakpoint); above the pick layer, so scrolling it never picks. */
export function InlinePreview({ id, label, text }: { id: string; label: string; text: string }) {
  return (
    <section id={id} data-preview-for={label} aria-label={`Preview: ${label}`} className="relative z-10 mt-1 w-full">
      <PreviewBlock text={text} />
    </section>
  );
}

export type QuestionPreview = {
  /** Whether option `oi` of the showing question has a preview. */
  has: (oi: number) => boolean;
  /** `pane` on a wide screen, `inline` below it; null when the showing question has no preview. */
  mode: 'pane' | 'inline' | null;
  /** The option the pane shows (pane mode only). */
  paneIndex: number | null;
  /** Show option `oi` in the pane (focus, pick); a no-op below the wide breakpoint or for an option without a preview. */
  show: (oi: number) => void;
  /** The Preview control: shows `oi` in the pane, or opens / closes its inline preview. */
  toggle: (oi: number) => void;
  /** Whether option `oi`'s Preview control is on: shown in the pane, or its inline preview open. */
  isOn: (oi: number) => boolean;
  /** The id of option `oi`'s inline preview region. */
  regionId: (oi: number) => string;
};

/**
 * Which preview the card shows, per question. The pane shows the option last focused, picked or pressed;
 * else the picked option (never on a view-only card, whose tiles don't mark the pick); else the first option
 * with a preview. Inline previews start closed and one is open at a time.
 */
export function useQuestionPreview(node: QuestionNode, active: number, { viewOnly, wide }: { viewOnly: boolean; wide: boolean }): QuestionPreview {
  const [shown, setShown] = React.useState<Record<number, number>>({});
  const [open, setOpen] = React.useState<Record<number, number | null>>({});
  const idBase = React.useId();
  const options: unknown[] = Array.isArray(node.questions[active]?.options) ? node.questions[active].options : [];
  const has = (oi: number) => optionPreview(options[oi]) !== undefined;
  const mode = !options.some((o) => optionPreview(o) !== undefined) ? null : wide ? 'pane' : 'inline';

  let paneIndex: number | null = null;
  if (mode === 'pane') {
    const answer = node.answers[active];
    const pickedIndex = !viewOnly && answer?.kind === 'option'
      ? options.findIndex((o) => (o as { label?: unknown } | null)?.label === answer.label)
      : -1;
    const remembered = shown[active];
    paneIndex = remembered !== undefined ? remembered
      : pickedIndex >= 0 && has(pickedIndex) ? pickedIndex
      : options.findIndex((_, oi) => has(oi));
  }

  return {
    has,
    mode,
    paneIndex,
    show: (oi) => { if (wide && has(oi)) setShown((s) => ({ ...s, [active]: oi })); },
    toggle: (oi) => {
      if (wide) setShown((s) => ({ ...s, [active]: oi }));
      else setOpen((s) => ({ ...s, [active]: s[active] === oi ? null : oi }));
    },
    isOn: (oi) => (mode === 'pane' ? paneIndex === oi : mode === 'inline' && open[active] === oi),
    regionId: (oi) => `${idBase}-q${active}-p${oi}`,
  };
}

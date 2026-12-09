import * as React from 'react';
import { CheckIcon, ClipboardListIcon, MessageCircleQuestionIcon, PencilIcon, SendIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { ProseInput, ProseTextarea } from '@/components/ui/prose-field';
import { Markdown } from '@/components/Markdown';
import { cn } from '@/lib/utils';
import { buildApprovePrompt, buildRejectPrompt } from '@shared/planApproval';
import { formatUserQuestionAnswers } from '@shared/userQuestionAnswers';
import { send } from '@shared/ws';
import { appStore, activeInstance } from '@/state/app';
import { useStore } from '@/state/createStore';
import { useSessionViewOnly } from '@/state/viewOnly';
import { useMediaQuery, WIDE_QUERY } from '@/lib/useMediaQuery';
import { ConversationModel, type PlanNode, type QuestionNode } from './model';
import { BubbleBody } from './BubbleBody';
import { InlinePreview, PreviewPane, PreviewToggle, optionPreview, useQuestionPreview, type QuestionPreview } from './questionPreview';

/**
 * Deliver a card answer as a normal user turn, acked so a send that never
 * reaches the CLI (reconnecting socket, killed instance, mid-rewind) re-opens
 * the card instead of leaving it "sending…" forever.
 */
function sendCardAnswer(instanceId: string, text: string, onFail: (reason: string) => void) {
  send('prompt', { id: instanceId, text }, { ack: true }).catch((e: Error) => onFail(e?.message || 'send failed'));
}

/** The shown session has no instance (an ended pane): its cards are read-only. */
const useEnded = () => useStore(appStore, (s) => !!activeInstance(s)?.ended);

/** The shown session's controls are read-only under the UI mode (shared/viewOnly.ts sessionViewOnly). */
const useCardViewOnly = () => useSessionViewOnly(useStore(appStore, (s) => activeInstance(s)?.sessionId ?? null));

export function PlanCard({ node, model }: { node: PlanNode; model: ConversationModel }) {
  const plan: string = typeof node.ev.plan === 'string' ? node.ev.plan : '';
  const ended = useEnded();
  const viewOnly = useCardViewOnly();
  const locked = node.autoApproved || !!node.submitted || ended;
  const status = node.autoApproved ? 'Auto-approved'
    : node.failedReason ? `Couldn't send: ${node.failedReason}`
    : node.submitted === 'approve' ? 'Approving…'
    : node.submitted === 'reject' ? 'Sending refinement…'
    : ended ? 'The session has ended'
    : 'Awaiting your decision';

  async function decide(decision: 'approve' | 'reject') {
    const id = appStore.get().activeId;
    if (!id || locked) return;
    model.planSubmitted(node, decision);
    const fb = node.feedback.trim();
    const onFail = (reason: string) => model.planSendFailed(node.ev.toolUseId, reason);
    if (decision === 'approve') {
      // Leave plan mode first so the approved work isn't auto-denied tool by tool.
      try { await send('mode', { id, mode: 'bypassPermissions' }, { ack: true }); }
      catch (e) { console.warn('plan-approve mode switch failed', e); }
      sendCardAnswer(id, buildApprovePrompt(fb), onFail);
    } else {
      sendCardAnswer(id, buildRejectPrompt(fb), onFail);
    }
  }

  return (
    <div className={cn(
      'rounded-2xl border bg-card shadow-sm',
      node.autoApproved || node.submitted === 'approve' ? 'border-success/30' : node.submitted === 'reject' ? 'border-warning/30' : 'border-plan/35',
    )}>
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-3">
        <Badge variant="plan"><ClipboardListIcon /> Plan</Badge>
        <span className="text-sm font-medium">Ready for approval</span>
        <span className={cn('ml-auto text-xs', node.failedReason ? 'text-destructive' : 'text-muted-foreground')} data-status>{status}</span>
      </div>
      <BubbleBody className="px-4 py-3">
        {node.ev.planPath && <div className="mb-2 font-mono text-xs text-muted-foreground">Saved to {node.ev.planPath}</div>}
        {plan.trim()
          ? <Markdown text={plan} className="whitespace-pre-wrap" />
          : <p className="text-sm text-muted-foreground italic">The plan wasn't sent inline. See the assistant output above.</p>}
      </BubbleBody>
      {!node.autoApproved && !viewOnly && (
        <div className="space-y-3 border-t px-4 py-3">
          <ProseTextarea
            label="Plan feedback"
            value={node.feedback}
            onChange={(e) => model.planFeedback(node, e.target.value)}
            disabled={locked}
            rows={2}
            placeholder="Feedback or refinements (sent with Reject; optional on Approve)"
            className="min-h-0 resize-y text-sm"
          />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={locked} onClick={() => decide('approve')}><CheckIcon /> Approve &amp; implement</Button>
            <Button size="sm" variant="outline" disabled={locked} onClick={() => decide('reject')}><PencilIcon /> Reject &amp; refine</Button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * A question field as display text: a string, or undefined for anything else.
 * The questions come from the model's raw tool input, so a field may hold any
 * JSON value; a non-string is treated as missing, as the answer formatter does.
 */
export const fieldText = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** An option's display label: its `label` string, or its position when that is missing. */
const optionLabel = (opt: any, oi: number): string => fieldText(opt?.label) ?? `Option ${oi + 1}`;

/** An option description: model prose through the transcript's Markdown, at the option's secondary text size. */
const DESCRIPTION = 'text-xs leading-normal text-muted-foreground';

/** An option tile's Preview control, and below the wide breakpoint its inline preview once opened. */
function OptionPreview({ preview, opt, oi, label }: { preview: QuestionPreview; opt: any; oi: number; label: string }) {
  if (!preview.mode || !preview.has(oi)) return null;
  const on = preview.isOn(oi);
  return (
    <>
      <PreviewToggle label={label} mode={preview.mode} on={on} controls={preview.regionId(oi)} onClick={() => preview.toggle(oi)} />
      {preview.mode === 'inline' && on && <InlinePreview id={preview.regionId(oi)} label={label} text={optionPreview(opt)!} />}
    </>
  );
}

export function QuestionCard({ node, model }: { node: QuestionNode; model: ConversationModel }) {
  const active = node.tab;
  const q = node.questions[active] ?? {};
  const header = fieldText(q.header);
  const answer = node.answers[active] ?? { kind: 'none' };
  const ready = ConversationModel.questionReady(node);
  const multi = node.questions.length > 1;
  const answeredCount = node.answers.filter((a) => a.kind !== 'none').length;
  const noteMode = answer.kind === 'option' || answer.kind === 'multi';
  const ended = useEnded();
  const viewOnly = useCardViewOnly();
  const idBase = React.useId();
  const locked = node.submitted || ended;
  const options: any[] = q.options ?? [];
  const preview = useQuestionPreview(node, active, { viewOnly, wide: useMediaQuery(WIDE_QUERY) });
  const paneOption = preview.paneIndex === null ? null : options[preview.paneIndex];
  const status = node.answered ? 'Answered'
    : node.failedReason ? `Couldn't send: ${node.failedReason}`
    : node.submitted ? 'Sending…'
    : ended ? 'The session has ended'
    : multi ? `${answeredCount}/${node.questions.length} answered`
    : ready ? 'Ready to send' : 'Pick an option or write your own';

  function submit() {
    const id = appStore.get().activeId;
    if (!id || !ready || locked) return;
    model.questionSubmitted(node);
    sendCardAnswer(id, formatUserQuestionAnswers(node.questions, node.answers), (reason) => model.questionSendFailed(node.toolUseId, reason));
  }

  const picked = (label: string) =>
    (answer.kind === 'option' && answer.label === label) || (answer.kind === 'multi' && answer.labels.includes(label));

  return (
    <div className={cn('rounded-2xl border bg-card shadow-sm', node.answered ? 'border-success/30' : 'border-info/35')}>
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-3">
        <Badge variant="info"><MessageCircleQuestionIcon /> Question</Badge>
        <span className="text-sm font-medium">The agent is asking you</span>
        <span className={cn('ml-auto text-xs', node.failedReason ? 'text-destructive' : 'text-muted-foreground')} data-status>{status}</span>
      </div>
      {multi && (
        <div role="group" aria-label="Questions" className="flex gap-1 overflow-x-auto border-b px-3 py-2">
          {node.questions.map((qq: any, i: number) => (
            <button
              key={i}
              type="button"
              aria-pressed={i === active}
              data-tab={i}
              onClick={() => model.questionTab(node, i)}
              className={cn(
                'flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-xs transition-colors',
                i === active ? 'bg-foreground text-background' : 'bg-muted text-muted-foreground hover:text-foreground',
              )}
            >
              <span className={cn('flex size-4 items-center justify-center rounded-full text-[10px]', node.answers[i]?.kind !== 'none' ? 'bg-success text-white' : 'bg-background/30')}>
                {node.answers[i]?.kind !== 'none' ? '✓' : i + 1}
              </span>
              {fieldText(qq.header) || fieldText(qq.question)?.slice(0, 24) || `Q${i + 1}`}
            </button>
          ))}
        </div>
      )}
      <div className="space-y-3 px-4 py-3">
        <div>
          {header && <div className="mb-1 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">{header}{q.multiSelect && ' · select any'}</div>}
          <Markdown text={fieldText(q.question) ?? ''} className="font-medium" />
        </div>
        {/* With a preview pane, the options form one column and the pane sits beside it once the card is wide
            enough, else below it; without one, the options keep their two-column grid. */}
        <div className="@container">
          <div className={cn('grid gap-3', preview.mode === 'pane' && '@min-[40rem]:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] @min-[40rem]:items-start')}>
            {viewOnly ? (
              <ul className={cn('grid gap-2', preview.mode !== 'pane' && 'sm:grid-cols-2')}>
                {options.map((opt: any, oi: number) => {
                  const label = optionLabel(opt, oi);
                  const description = fieldText(opt.description);
                  return (
                    <li key={oi} className="flex flex-col items-start gap-0.5 rounded-xl border px-3 py-2 text-left text-sm">
                      <span className="font-medium">{label}</span>
                      {description && <Markdown text={description} className={DESCRIPTION} />}
                      <OptionPreview preview={preview} opt={opt} oi={oi} label={label} />
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className={cn('grid gap-2', preview.mode !== 'pane' && 'sm:grid-cols-2')}>
                {options.map((opt: any, oi: number) => {
                  const label = optionLabel(opt, oi);
                  const description = fieldText(opt.description);
                  const on = picked(opt.label ?? '');
                  const descId = `${idBase}-d${oi}`;
                  return (
                    <div
                      key={oi}
                      className={cn(
                        'relative flex flex-col items-start gap-0.5 rounded-xl border px-3 py-2 text-left text-sm transition-colors',
                        on ? 'border-primary bg-primary/8 ring-1 ring-primary/30' : 'hover:border-foreground/20 hover:bg-muted/50',
                      )}
                    >
                      {/* The button's ::after covers the whole tile, so a click anywhere on it picks; the description's
                          links and the Preview control sit above that layer, so clicking them never reaches the button. */}
                      <button
                        type="button"
                        disabled={locked}
                        data-option={opt.label ?? ''}
                        aria-pressed={on}
                        aria-describedby={description ? descId : undefined}
                        onFocus={() => preview.show(oi)}
                        onClick={() => { model.questionPick(node, active, opt.label ?? ''); preview.show(oi); }}
                        className="text-left font-medium outline-none after:absolute after:inset-0 after:rounded-xl after:content-[''] focus-visible:after:ring-[3px] focus-visible:after:ring-ring/50 disabled:cursor-default"
                      >
                        {label}
                      </button>
                      {description && (
                        <div id={descId} className="w-full">
                          <Markdown text={description} className={cn(DESCRIPTION, '[&_a]:relative [&_a]:z-10')} />
                        </div>
                      )}
                      <OptionPreview preview={preview} opt={opt} oi={oi} label={label} />
                    </div>
                  );
                })}
              </div>
            )}
            {paneOption && <PreviewPane label={optionLabel(paneOption, preview.paneIndex!)} text={optionPreview(paneOption)!} />}
          </div>
        </div>
        {!viewOnly && (
          <>
          <ProseInput
            label="Answer"
            value={node.drafts[active] ?? ''}
            onChange={(e) => model.questionDraft(node, active, e.target.value)}
            // Enter moves to the next unanswered question, or sends once every question is answered.
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.repeat) return;
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              const next = ConversationModel.nextUnansweredQuestion(node);
              if (next !== null) model.questionTab(node, next);
              else submit();
            }}
            disabled={locked}
            placeholder={noteMode ? 'Add a note (optional)' : 'Or write your own answer…'}
            data-custom-input={answer.kind === 'custom' ? 'active' : ''}
            className={cn(answer.kind === 'custom' && 'border-primary ring-1 ring-primary/30')}
          />
          <div className="flex justify-end">
            <Button size="sm" onClick={submit} disabled={!ready || locked}>
              <SendIcon /> {multi ? 'Send all answers' : 'Send answer'}
            </Button>
          </div>
          </>
        )}
      </div>
    </div>
  );
}

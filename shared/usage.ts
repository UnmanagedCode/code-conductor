// Per-instance context-usage tracker. Consumes the same UI event stream
// the conversation + task panel see, surfacing:
//   - currentContextSize(): the most recent turn's prompt size
//     (input + cache_read + cache_creation) — i.e. "how full is the
//     context window right now".
//   - cum: cumulative session totals across every turn_end observed.
//
// Designed to mirror TaskTracker so app.js can drive it with the same
// reset() + apply(ev) shape from the snapshot/event listeners.

// Context capacity is NOT derived here. The server resolves it once from the
// concrete {backend, exact model} pair and ships it as the instance summary's
// `contextWindowTokens`; callers pass that number in.
//
// The client cannot do this itself and must not try: the API reports a dated
// snapshot id in `message_start` (not the catalog id, and without the `[1m]`
// build tag the session actually launched with) and a substitution backend's
// model id is an opaque registry key. The hardcoded family table that used to live here defaulted
// anything it didn't recognise to 200k — a fabricated cap that a real session
// was observed blowing past 256k input tokens without ever hitting.
//

// A usage block, as message_start / context_usage / turn_end carry it.
export type Usage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
};

import type { UiEvent } from './uiEvent.ts';

export type UsageTotals = {
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  cacheCreation: number;
  cost: number;
  turns: number;
  durationMs: number;
  // Set once any summed turn's input / cache-read split was estimated
  // (turn_end.cacheEstimate).
  cacheEstimated: boolean;
};

export class UsageTracker {
  declare model: string | null;
  declare lastUsage: Usage | null;
  declare cum: UsageTotals;

  constructor() { this.reset(); }

  reset(): void {
    this.model = null;        // from system/init.data.model (authoritative)
    this.lastUsage = null;    // last usage-bearing message_start/context_usage block
    this.cum = {
      inputTokens: 0,
      outputTokens: 0,
      cacheRead: 0,
      cacheCreation: 0,
      cost: 0,
      turns: 0,
      durationMs: 0,
      cacheEstimated: false,
    };
  }

  // Seed the current context-size reading from the WS snapshot's
  // `lastContextUsage` (server-held last message_start.usage, or
  // context_usage.usage on a backend whose message_start is all-zero — see the
  // clause for that kind in apply()). Needed because a subscribe rebuilds this
  // tracker from the snapshot TAIL alone, and the tail's quiescent snap can
  // leave every message_start below the window (e.g. a turn whose final tool call
  // has more input deltas than the tail) — without a seed the chip would read `ctx —` until the
  // next turn. A context_usage reading is never in the tail at all, so for that
  // kind the seed is the only path, not a backstop. Called right after reset() and BEFORE the tail
  // replay, so an in-tail message_start still wins.
  seedContext(usage: Usage | null | undefined): void {
    if (usage && typeof usage === 'object') this.lastUsage = usage;
  }

  apply(ev: UiEvent | null | undefined): void {
    if (!ev || typeof ev !== 'object') return;
    if (ev.kind === 'system' && ev.subtype === 'init') {
      const m = ev.data?.model;
      if (m) this.model = m;
      return;
    }
    // model_changed fires on an interactive mid-session switch and on the UI
    // "Change model" picker (both sites go through Instance._announceModelSwitch,
    // src/instances.ts). Flip the model AND drop the reading: the switch moves the
    // window denominator without changing what lastUsage measured, so retaining it
    // renders the old model's used tokens against the new model's window. A
    // known-wrong number is worse than none — `ctx —` until the next usage-bearing
    // message_start/context_usage, which is the same rule the server's prune path
    // applies via _skipUsageSeed. The drop is unconditional, not gated on
    // `ev.data?.to`: a notice whose `to` is missing still means the denominator
    // moved. Never reset() — that would also blank cum.*, which backs the
    // session-totals popover and is genuinely cumulative work a switch does not
    // invalidate.
    // A REPLAYED restart divider (src/transcript.ts → modelSwitchEvent) is the
    // exception: it is spliced into history ahead of any later turns, whose
    // reading the snapshot already seeded — clearing there would blank a valid
    // reading on every reload. Its live twin cleared when it happened.
    if (ev.kind === 'system' && ev.subtype === 'model_changed') {
      const m = ev.data?.to;
      if (m) this.model = m;
      if (!ev.replayed) this.lastUsage = null;
      return;
    }
    // message_start is the AUTHORITATIVE source for "current context
    // size" — it fires once per agent-loop LLM call and its `usage`
    // carries that single call's prompt size (input + cache_read +
    // cache_creation). Each step within a long multi-tool turn sends
    // its own, so currentContextSize tracks the growing prompt live.
    // It also carries the model, which flips at the true turn boundary
    // rather than a turn later once the next init lands.
    if (ev.kind === 'message_start' && ev.usage) {
      this.lastUsage = ev.usage;
      if (ev.model) this.model = ev.model;
      return;
    }
    // The parser's fallback reading for a backend whose message_start usage is
    // all-zero: same per-call prompt size, sourced from that message's
    // message_delta instead (see src/parser.ts). Same latch, same `&& ev.usage`
    // guard; it carries no model, so the window denominator keeps falling back
    // to the instance's tagged model. It must NOT reach cum.* below — this is a
    // context-size snapshot, not per-turn work.
    if (ev.kind === 'context_usage' && ev.usage) {
      this.lastUsage = ev.usage;
      return;
    }
    // turn_end's `usage`, by contrast, is the per-turn SUM across every
    // agent-loop LLM call in that turn. A turn with 100 tool calls each
    // reading 74k from cache lands here as cache_read=7.4M — that's
    // total tokens billed for the turn, not the current context size.
    // So we MUST NOT update lastUsage from turn_end (that's the bug
    // that produced ctx 743% on a 1M window). turn_end only contributes
    // to cum.*, which is genuinely cumulative work over the session.
    // Turn/duration/cost accumulate on EVERY turn_end; token fields only on one
    // that carries `usage` — a turn without it has no per-turn sum to trust
    // (message_start figures are context-size snapshots, not summable totals),
    // so we don't fabricate one. A non-Claude turn whose calls reported no cache
    // read carries the server's re-split of its input (`cacheEstimate`), which
    // replaces the reported input / cache-read pair.
    if (ev.kind === 'turn_end') {
      const u = ev.usage;
      if (u) {
        const est = ev.cacheEstimate;
        this.cum.inputTokens   += est ? est.inputTokens : u.input_tokens ?? 0;
        this.cum.outputTokens  += u.output_tokens ?? 0;
        this.cum.cacheRead     += est ? est.cacheReadTokens : u.cache_read_input_tokens ?? 0;
        this.cum.cacheCreation += u.cache_creation_input_tokens ?? 0;
        if (est) this.cum.cacheEstimated = true;
      }
      // costDelta is the actual cost of this turn; ev.cost is the cumulative
      // session total emitted by the CLI. Use the delta to avoid double-counting.
      this.cum.cost          += ev.costDelta ?? ev.cost ?? 0;
      this.cum.durationMs    += ev.durationMs ?? 0;
      this.cum.turns         += 1;
    }
  }

  // Most recent turn's prompt size, in tokens. Null when no turn has
  // landed yet (just-spawned instance with no usage data).
  currentContextSize(): number | null {
    const u = this.lastUsage;
    if (!u) return null;
    return (u.input_tokens ?? 0)
         + (u.cache_read_input_tokens ?? 0)
         + (u.cache_creation_input_tokens ?? 0);
  }

  // Fraction in [0, 1+], or null when it can't be computed — either no turn has
  // landed yet, or the server reports the model's capacity as unknown. Null
  // renders as `ctx —`; there is deliberately no fallback denominator, because a
  // guessed one is indistinguishable from a measured one in the UI.
  currentFillPct(windowTokens: number | null | undefined): number | null {
    const used = this.currentContextSize();
    if (used == null) return null;
    if (typeof windowTokens !== 'number' || !Number.isFinite(windowTokens) || windowTokens <= 0) return null;
    return used / windowTokens;
  }

  // Effective model used by currentFillPct(), surfaced so the popover
  // can label the limit accurately.
  effectiveModel(modelOverride?: string | null): string | null {
    return this.model || modelOverride || null;
  }
}

// Pure formatters — exported for both the chip body and the popover.
// Kept here (not in app.js) so the test file can assert their output
// without spinning up happy-dom.

export function formatTokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1) + 'M';
  if (n >= 1_000) return (n / 1_000).toFixed(n >= 10_000 ? 0 : 1) + 'k';
  return String(n);
}

export function formatPct(frac: number | null | undefined): string {
  if (frac == null || !Number.isFinite(frac)) return '—';
  const pct = frac * 100;
  if (pct < 1 && pct > 0) return '<1%';
  return Math.round(pct) + '%';
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}m ${rem}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

// USD to 4dp — the granularity a single turn's cost needs. `?? 0` renders a
// missing figure as $0.0000 rather than throwing; only sessionStats reaches it
// (its own/rolled rows may omit a cost), and it already behaved this way.
// Callers that must show nothing at all for an unknown cost keep their own
// `!= null` guard OUTSIDE this helper (blocks.js's turn-end line,
// notifications.js's body, header.js's ollama row).
export function fmtCost(n: number | null | undefined): string { return `$${(n ?? 0).toFixed(4)}`; }

export function fillClass(frac: number | null | undefined): string {
  if (frac == null) return 'ih-usage-empty';
  if (frac < 0.5) return 'ih-usage-low';
  if (frac < 0.8) return 'ih-usage-mid';
  return 'ih-usage-high';
}

// ── Rate-limit tracker ──────────────────────────────────────────────────
// Single global tracker for rate_limit_event payloads (rate limits are
// account-wide, not per-session). app.js instantiates one and feeds all
// events + periodic fetch results through it.

// A rate_limit_event's info (the CLI's rate_limit_info). The fields the
// chip reads are named; the rest pass through the merge untouched.
export type RateLimitInfo = {
  utilization?: number | null;
  rateLimitType?: string;
  isUsingOverage?: boolean;
  resetsAt?: number;
  [k: string]: unknown;
};

// A system/rate_limit_event, nested (rate_limit_info) or flat.
export type RateLimitEvent = {
  kind?: string;
  subtype?: string;
  data?: (RateLimitInfo & { rate_limit_info?: RateLimitInfo }) | null;
};

export class RateLimitTracker {
  declare info: RateLimitInfo | null;

  constructor() { this.reset(); }

  reset(): void {
    this.info = null; // latest merged rate_limit_info (null until first event)
  }

  apply(ev: RateLimitEvent | UiEvent | null | undefined): void {
    if (ev?.kind !== 'system' || ev.subtype !== 'rate_limit_event') return;
    const raw = ev.data ?? {};
    // Accept both nested (rate_limit_info) and flat shapes defensively.
    const incoming = raw.rate_limit_info ?? (Object.keys(raw).length ? raw : null);
    if (incoming) {
      // Merge onto existing info: incoming wins for keys it carries, but skip
      // null/undefined so a field the message didn't know about never clobbers
      // a good value from a prior event (e.g. isUsingOverage survives re-fetch).
      const patch: RateLimitInfo = Object.fromEntries(Object.entries(incoming).filter(([, v]) => v != null));
      this.info = this.info ? { ...this.info, ...patch } : patch;
    }
  }
}

// Format the resetsAt Unix timestamp as a local time string, e.g. "resets 6:40pm".
export function formatResetTime(unixSecs: number | null | undefined): string | null {
  if (!unixSecs || !Number.isFinite(unixSecs)) return null;
  const d = new Date(unixSecs * 1000);
  return 'resets ' + d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

// An overage auto-resume time's clock, e.g. "6:40pm".
function formatAutoResumeClock(unixSecs: number | null | undefined): string | null {
  if (!unixSecs || !Number.isFinite(unixSecs)) return null;
  return new Date(unixSecs * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

// Format an overage auto-resume time, e.g. "resumes at 6:40pm".
export function formatAutoResumeTime(unixSecs: number | null | undefined): string | null {
  const clock = formatAutoResumeClock(unixSecs);
  return clock && 'resumes at ' + clock;
}

// The armed overage auto-resume badge's text and tooltip, shared by the header
// chip and the sidebar's needs-you strip entries. Null when nothing is armed.
// `compact` is the strip-entry form, "2 · ⏸ 6:40pm", sized to leave a 280px
// entry its title; its tooltip leads with the full wording the header chip
// shows.
export function autoResumeBadge(
  { autoResumeAt, queuedCount }: { autoResumeAt?: number | null; queuedCount?: number | null },
  { compact = false }: { compact?: boolean } = {},
): { text: string; title: string } | null {
  if (!autoResumeAt) return null;
  const n = queuedCount || 0;
  const text = formatAutoResumeTime(autoResumeAt) + (n > 0 ? ` · ${n} queued` : '');
  const title = n > 0
    ? `auto-stopped on overage — ${n} message${n === 1 ? '' : 's'} queued; will resume when the window resets`
    : 'auto-stopped on overage — will resume when the rate-limit window resets';
  if (!compact) return { text, title };
  return {
    text: (n > 0 ? `${n} · ` : '') + `⏸ ${formatAutoResumeClock(autoResumeAt)}`,
    title: `${text}\n${title}`,
  };
}

// The rate-limit bucket keys, ordered tightest-window-first. That order serves
// both uses: picking the single most immediate bucket for the chip
// (rlChipSegment, and accountUsage.js's fetch merge) and the row order of the header
// popover's Usage-limits block. A second list would let the chip and the
// popover disagree about which window matters most.
export const RL_BUCKET_KEYS = ['five_hour', 'seven_day', 'seven_day_sonnet', 'seven_day_opus'] as const;
export type RlBucketKey = typeof RL_BUCKET_KEYS[number];

// Long-form window label, for contexts where "5h"/"7d" (RL_BUCKET_LABEL) reads
// too terse — e.g. a parsed rate_limit_event line in the conversation, or the
// header popover's Usage-limits rows.
export const RL_WINDOW_LABEL: Record<RlBucketKey, string> = {
  five_hour:        '5-hour',
  seven_day:        '7-day',
  seven_day_sonnet: '7-day Sonnet',
  seven_day_opus:   '7-day Opus',
};

// Like formatResetTime, but includes the weekday when the reset is more than
// ~24h out (e.g. "resets Sat 5:00pm") — a bare time-of-day is ambiguous once
// it's not "later today".
export function formatResetWhen(unixSecs: number | null | undefined): string | null {
  if (!unixSecs || !Number.isFinite(unixSecs)) return null;
  const d = new Date(unixSecs * 1000);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const farOut = unixSecs * 1000 - Date.now() > 24 * 60 * 60 * 1000;
  if (!farOut) return 'resets ' + time;
  const weekday = d.toLocaleDateString([], { weekday: 'short' });
  return `resets ${weekday} ${time}`;
}

// Like formatResetTime, but always names the date, e.g. "resets Sun, Jun 14, 12:00 PM" —
// for a 7-day window, whose reset can be up to a week out.
export function formatResetDateTime(unixSecs: number | null | undefined): string | null {
  if (!unixSecs || !Number.isFinite(unixSecs)) return null;
  return 'resets ' + new Date(unixSecs * 1000).toLocaleString([], {
    weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

// Pure helper: derive the rate-limit half of the combined chip from the two
// available sources (no DOM, easily testable).
//   info        – globalRLTracker.info (from rate_limit_event; may be null)
//   accountUsage – OAuth fetch result keyed by bucket (may be null)
// Returns { text, frac, isOverage } where frac is 0–1 or null.
const RL_BUCKET_LABEL: Partial<Record<string, string>> = {
  five_hour:        '5h',
  seven_day:        '7d',
  seven_day_sonnet: '7d Sonnet',
  seven_day_opus:   '7d Opus',
};

// An account usage bucket (GET /api/usage): utilization in percent.
export type RlBucket = { utilization?: number | null };
export type AccountBuckets = Partial<Record<RlBucketKey, RlBucket | null>>;

export type RlChipSegment = { text: string; frac: number | null; isOverage: boolean };

export function rlChipSegment(info: RateLimitInfo | null | undefined, accountUsage: AccountBuckets | null | undefined): RlChipSegment {
  if (info) {
    const util = typeof info.utilization === 'number' ? info.utilization : null;
    const label = RL_BUCKET_LABEL[String(info.rateLimitType)];
    const prefix = label ? `rl ${label}` : 'rl';
    const text = util != null ? `${prefix} ${Math.round(util * 100)}%` : `${prefix} --`;
    return { text, frac: util, isOverage: info.isUsingOverage === true };
  }
  // accountUsage fallback — tightest non-null bucket
  const key = accountUsage && RL_BUCKET_KEYS.find(k => accountUsage[k]);
  const bucket = key && accountUsage[key];
  if (!bucket) return { text: 'rl --', frac: null, isOverage: false };
  const util = typeof bucket.utilization === 'number' ? bucket.utilization / 100 : null;
  const label = RL_BUCKET_LABEL[key];
  const prefix = label ? `rl ${label}` : 'rl';
  const text = util != null ? `${prefix} ${Math.round(util * 100)}%` : `${prefix} --`;
  return { text, frac: util, isOverage: false };
}

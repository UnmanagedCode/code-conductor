// The compact duration renderer for agent/conductor-facing text. It never shows
// `ms`, so a reader need not convert a raw millisecond count, and it truncates
// to whole seconds, so a window is never over-reported.
//
// Distinct from `shared/usage.ts`'s `formatDuration`, which is UI-only: spaced,
// capped at two components, and `—` for null. The two contracts stay separate.
export function humanizeDuration(ms: number): string {
  if (typeof ms !== 'number' || !isFinite(ms) || ms <= 0) return '0s';
  const total = Math.floor(ms / 1000);
  if (total === 0) return '<1s';
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return [
    h ? `${h}h` : '',
    m ? `${m}m` : '',
    s ? `${s}s` : '',
  ].join('');
}

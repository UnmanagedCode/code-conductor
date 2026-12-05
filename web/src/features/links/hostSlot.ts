// The link host slot: an embedding host that opens `#open` links itself (an
// editor around cc) is asked first, before any plugin. Empty unless something
// fills it with setLinkHost; dispatch.ts consults it.
import type { FileTarget, LinkVerb } from '@shared/linkKinds';

export type LinkHostRequest = { verb: LinkVerb; kind: string; target: FileTarget; label: string };
/** Resolves true when the host opened the link. */
export type LinkHost = (req: LinkHostRequest) => Promise<boolean>;

/** How long the host may take before the dispatch moves on to the plugins. */
export const LINK_HOST_TIMEOUT_MS = 2000;

let host: LinkHost | null = null;

export function setLinkHost(fn: LinkHost | null): void {
  host = fn;
}

export function hasLinkHost(): boolean {
  return host !== null;
}

/** Whether the host opened the link; a rejection, a non-true answer or no answer within LINK_HOST_TIMEOUT_MS is false. */
export async function askLinkHost(req: LinkHostRequest): Promise<boolean> {
  const fn = host;
  if (!fn) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((r) => { timer = setTimeout(() => r(false), LINK_HOST_TIMEOUT_MS); });
  try {
    return (await Promise.race([fn(req), timeout])) === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

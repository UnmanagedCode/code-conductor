// Backend-scoped usage-window DOMAINS — the seam the overage stop/resume flow
// consults to decide whether an instance is subject to it at all. A usage
// window is an account-provider concept, so each backend maps to one domain.
//
// The `backend:` prefix is load-bearing: backend ids are user-chosen, so an
// un-namespaced mapping would let a row literally named `anthropic` land in the
// MONITORED domain and get auto-stopped and globally queued against a window it
// never touches. With the prefix, no id needs reserving.
//
// The flow STOPS an instance only if its ROOT agent tree touches a monitored
// domain: the unit of stopping is the tree (`InstanceManager.agentTreeRoot`).
// Monitoring another backend's window means adding its domain to
// MONITORED_DOMAINS; no exemption logic elsewhere changes.
//
// `_handleOverageTrip` asks a different question: it tests the EMITTING
// session's OWN backend, because only that backend can say which account's
// window a `rate_limit_event` reports.

import { CLAUDE_BACKEND_ID } from './modelVersions.ts';

export const ANTHROPIC_DOMAIN = 'anthropic';

// Domains with an active usage-window monitor driving the overage stop/resume
// flow.
const MONITORED_DOMAINS = new Set([ANTHROPIC_DOMAIN]);

export function usageDomainOfBackend(backend: unknown): string {
  if (typeof backend !== 'string' || !backend || backend === CLAUDE_BACKEND_ID) return ANTHROPIC_DOMAIN;
  return `backend:${backend}`;
}

export function isMonitoredDomain(domain: unknown): boolean {
  return typeof domain === 'string' && MONITORED_DOMAINS.has(domain);
}

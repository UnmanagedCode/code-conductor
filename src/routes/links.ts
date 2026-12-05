// /api/links/* — the `#open/<kind>/` link dispatch the web client drives
// (web/src/features/links/dispatch.ts). Stateless: every call re-parses and
// re-resolves its `{verb, kind, params}` body (src/links/kinds.ts), and query /
// open fan out to the plugins that declared the kind (src/links/handlers.ts).
// Contract: docs/protocol/rest.md → Links.
import express from 'express';
import type { LinkHandlerDeps, LinkHandlerEntry } from '../links/handlers.ts';
import { openWithHandler, queryHandlers } from '../links/handlers.ts';
import { resolveLinkRequest } from '../links/kinds.ts';
import type { LinkKind, LinkOpenResponse, LinkQueryResponse, LinkResolveResponse } from '../../shared/linkKinds.ts';
import { httpError } from '../httpError.ts';
import { jsonBody } from './shared.ts';

/** The plugin host members the link routes read. */
export interface LinksHostLike {
  linkHandlers(kind: LinkKind): LinkHandlerEntry[];
  ensureStarted(id: string): Promise<void>;
  runtimeInfo(id: string): { port: number | null };
  reportUpstreamFailure(id: string): void;
}

export function mountLinks(r: express.Router, { pluginHost }: { pluginHost?: LinksHostLike | null }): void {
  // Without a plugin host (a server built without plugins) no plugin declares any kind.
  const deps: LinkHandlerDeps = pluginHost
    ? {
      linkHandlers: (kind) => pluginHost.linkHandlers(kind),
      ensureStarted: (id) => pluginHost.ensureStarted(id),
      portFor: (id) => pluginHost.runtimeInfo(id).port,
      reportUpstreamFailure: (id) => pluginHost.reportUpstreamFailure(id),
    }
    : { linkHandlers: () => [], ensureStarted: async () => {}, portFor: () => null, reportUpstreamFailure: () => {} };

  r.post('/links/resolve', async (req, res, next) => {
    try {
      const { target, label } = await resolveLinkRequest(req.body);
      res.json({ target, label } satisfies LinkResolveResponse);
    } catch (e) { next(e); }
  });

  r.post('/links/query', async (req, res, next) => {
    try {
      const { verb, kind, target, label } = await resolveLinkRequest(req.body);
      const { asked, handlers } = await queryHandlers({ verb, kind, target }, deps);
      res.json({ target, label, asked, handlers } satisfies LinkQueryResponse);
    } catch (e) { next(e); }
  });

  r.post('/links/open', async (req, res, next) => {
    try {
      const pluginId = jsonBody(req).pluginId;
      if (typeof pluginId !== 'string' || pluginId === '') throw httpError(400, "invalid link: 'pluginId' is required", { code: 'LINK_INVALID' });
      const { verb, kind, target } = await resolveLinkRequest(req.body);
      res.json(await openWithHandler({ verb, kind, target, pluginId }, deps) satisfies LinkOpenResponse);
    } catch (e) { next(e); }
  });
}

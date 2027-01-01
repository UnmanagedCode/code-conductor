import express from 'express';
import {
  addDialInServer, addServer, ccName, listServers, previewServer, previewServerAddress, removeServer, renewServerKey, reorderServers, setCcName, updateServer,
} from '../servers/store.ts';
import type { DialInServer, ServerAddress } from '../servers/store.ts';
import type { ServerMonitor } from '../servers/monitor.ts';
import type { ServerUplink } from '../servers/uplink.ts';
import { acceptCertificate, removeUplink, setUplink } from '../servers/uplinkStore.ts';
import type { ProbeResult } from '../servers/probe.ts';
import { httpError } from '../httpError.ts';
import { jsonBody } from './shared.ts';

// The list of other ccs (src/servers/store.ts), each one's status, this cc's own name, and the cc it
// dials itself so that one can show it (src/servers/uplink.ts). A login
// goes in and never comes out: every answer is a ServerRow. The key of a server
// that dials in comes out once, in the answer that made it. Literal paths ahead
// of the `:id` twins. Contract: docs/protocol/servers.md.
export function mountServers(r: express.Router, { monitor, uplink }: { monitor: ServerMonitor; uplink: Pick<ServerUplink, 'row' | 'sync'> }): void {
  const rows = () => listServers().map(monitor.row);

  // Refuses an address that reaches this cc itself, by whatever name or front.
  // One that does not answer passes: a sleeping computer can be added.
  async function probeOther(server: ServerAddress | DialInServer): Promise<ProbeResult> {
    const result = await monitor.probe(server);
    if (result.state === 'self') throw httpError(409, 'this address leads back here', { code: 'SERVER_IS_SELF' });
    return result;
  }

  r.get('/servers', (_req, res) => {
    res.json({ name: ccName(), servers: rows() });
  });

  r.post('/servers', async (req, res, next) => {
    try {
      const input = jsonBody(req);
      if (input.dialsIn === true) {
        const { server, key } = await addDialInServer(input);
        res.status(201).json({ server: monitor.row(server), key });
        return;
      }
      await probeOther(previewServer(null, input));
      res.status(201).json({ server: monitor.row(await addServer(input)) });
    } catch (e) { next(e); }
  });

  r.post('/servers/test', async (req, res, next) => {
    try {
      const { id, url, login } = jsonBody(req);
      const { state, detail } = await probeOther(previewServerAddress(id === undefined ? null : String(id), { url, login }));
      res.json({ result: { state, detail } });
    } catch (e) { next(e); }
  });

  r.put('/servers/order', async (req, res, next) => {
    try {
      await reorderServers(jsonBody(req).ids);
      res.json({ servers: rows() });
    } catch (e) { next(e); }
  });

  r.put('/servers/name', async (req, res, next) => {
    try {
      await setCcName(jsonBody(req).name);
      res.json({ name: ccName() });
    } catch (e) { next(e); }
  });

  const uplinkRow = () => ({ uplink: uplink.row() });
  r.get('/servers/uplink', (_req, res) => { res.json(uplinkRow()); });

  // Each write dials at once, one that changed nothing included: the user may have resolved a refusal on the other cc.
  const uplinkWrite = (write: (body: Record<string, unknown>) => Promise<void>, answer: () => unknown = uplinkRow): express.RequestHandler => async (req, res, next) => {
    try {
      await write(jsonBody(req));
      uplink.sync();
      res.json(answer());
    } catch (e) { next(e); }
  };
  r.put('/servers/uplink', uplinkWrite(setUplink));
  r.put('/servers/uplink/certificate', uplinkWrite(({ fingerprint }) => acceptCertificate(fingerprint)));
  r.delete('/servers/uplink', uplinkWrite(removeUplink, () => ({ ok: true })));

  r.patch('/servers/:id', async (req, res, next) => {
    try {
      const { id } = req.params;
      const input = jsonBody(req);
      const changed = previewServer(id, input);
      if (changed.url !== null && changed.url !== listServers().find(s => s.id === id)?.url) await probeOther(changed);
      res.json({ server: monitor.row(await updateServer(id, input)) });
    } catch (e) { next(e); }
  });

  r.post('/servers/:id/key', async (req, res, next) => {
    try {
      res.json({ key: await renewServerKey(req.params.id) });
    } catch (e) { next(e); }
  });

  r.delete('/servers/:id', async (req, res, next) => {
    try {
      await removeServer(req.params.id);
      res.json({ ok: true });
    } catch (e) { next(e); }
  });
}

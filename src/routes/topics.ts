import express from 'express';
import {
  readTopics, createTopic, updateTopic, deleteTopic, reorderTopics, setTopicMember,
} from '../topics.ts';
import { findSessionLocation } from '../projects.ts';
import { isConducted } from '../sessionStore.ts';
import { CONDUCT_PROJECT_NAME } from '../conduct.ts';
import { httpError } from '../httpError.ts';
import type { InstanceManagerLike } from '../instanceTypes.ts';
import { assertValidSid, jsonBody } from './shared.ts';

// Topics (src/topics.ts): the topic list and each top-level conductor's
// membership. Literal paths ahead of the `:id` twins.
export function mountTopics(r: express.Router, { instances }: { instances?: InstanceManagerLike | null }): void {
  // Only a top-level conductor may be a member: a live `.conduct` instance no
  // conductor spawned, else a recorded `.conduct` session that is not conducted.
  async function assertTopLevelConductor(sid: string): Promise<void> {
    const live = instances?.list().find(i => i.sessionId === sid);
    if (live) {
      if (live.project === CONDUCT_PROJECT_NAME && !live.conducted) return;
      throw httpError(400, `session ${sid} is not a top-level conductor`, { code: 'NOT_A_CONDUCTOR' });
    }
    const loc = await findSessionLocation(sid);
    if (!loc) throw httpError(404, `session ${sid} not found`, { code: 'SESSION_NOT_FOUND' });
    if (loc.project !== CONDUCT_PROJECT_NAME || await isConducted(sid)) {
      throw httpError(400, `session ${sid} is not a top-level conductor`, { code: 'NOT_A_CONDUCTOR' });
    }
  }

  r.get('/topics', (_req, res) => {
    res.json(readTopics());
  });

  r.post('/topics', async (req, res, next) => {
    try {
      const { name, color } = jsonBody(req);
      res.status(201).json({ topic: await createTopic({ name, color }) });
    } catch (e) { next(e); }
  });

  r.put('/topics/order', async (req, res, next) => {
    try {
      res.json(await reorderTopics(jsonBody(req).ids));
    } catch (e) { next(e); }
  });

  r.put('/topics/members/:sid', async (req, res, next) => {
    try {
      const sid = String(req.params.sid || '');
      assertValidSid(sid);
      const { topic, parked } = jsonBody(req);
      if (topic !== undefined && topic !== null && typeof topic !== 'string') throw httpError(400, 'topic must be a topic id or null');
      if (parked !== undefined && typeof parked !== 'boolean') throw httpError(400, 'parked must be a boolean');
      await assertTopLevelConductor(sid);
      res.json({ member: await setTopicMember(sid, { topic, parked }) });
    } catch (e) { next(e); }
  });

  r.patch('/topics/:id', async (req, res, next) => {
    try {
      const { name, color } = jsonBody(req);
      res.json({ topic: await updateTopic(req.params.id, { name, color }) });
    } catch (e) { next(e); }
  });

  r.delete('/topics/:id', async (req, res, next) => {
    try {
      res.json({ ok: true, ...(await deleteTopic(req.params.id)) });
    } catch (e) { next(e); }
  });
}

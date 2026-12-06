// The boot's topic-membership prune (startHolding in server.ts) is best-effort:
// a topics store that cannot be read or written is logged with context and the
// server still starts. In-process start() on a throwaway root.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { start } from '../server.ts';
import { orchStoreRoot } from '../src/projects.ts';
import { settleSessionWrites } from '../src/sessionStore.ts';
import { _resetTopicsCacheForTest } from '../src/topics.ts';
import { ensureSafeStoreEnv } from './safeStoreRoot.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { rmrf } from './rmrf.mjs';

const SAFE = ensureSafeStoreEnv();

// Invariant: a throwing pruneUnrecordedTopicMembers (here: topics.json is a
// directory, so loading the store throws EISDIR) does not abort startup, and the
// failure is logged naming the topic prune.
test('a boot whose topics store cannot be loaded still starts and warns about the prune', async () => {
  const home = await mkdtemp('cc-topics-boot-');
  const root = path.join(home, 'project');
  await fs.mkdir(path.join(home, '.claude', 'projects'), { recursive: true });
  const env = {
    HOME: home, PROJECTS_ROOT: root,
    CLAUDE_PROJECTS_ROOT: path.join(home, '.claude', 'projects'),
    CLAUDE_CONFIG_DIR: path.join(home, 'claude'),
    CLAUDE_BIN: `${process.execPath} -e 0`,
    ANTHROPIC_API_KEY: 'topics-boot-prune-fake-key',
  };
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  _resetTopicsCacheForTest();
  await fs.mkdir(path.join(orchStoreRoot(), 'topics.json'), { recursive: true });
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => { warns.push(a.map(String).join(' ')); };
  let booted;
  try {
    booted = await start({ port: 0, host: '127.0.0.1', buildWeb: false, syncDeps: false, headless: true });
    console.warn = origWarn;
    const res = await fetch(`http://127.0.0.1:${booted.port}/api/health`);
    assert.equal(res.status, 200);
    assert.ok(warns.some((w) => /topic/i.test(w) && /prune/i.test(w) && /EISDIR/.test(w)), JSON.stringify(warns));
  } finally {
    console.warn = origWarn;
    if (booted) {
      const { server, instances, wss, pluginHost } = booted;
      if (instances) await instances.shutdown();
      if (pluginHost) await pluginHost.stopAll();
      wss.close();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
      await settleSessionWrites();
      booted.rootLock.releaseSync();
    }
    _resetTopicsCacheForTest();
    for (const [k, v] of Object.entries(prev)) {
      if (v !== undefined) process.env[k] = v;
      else if (k === 'PROJECTS_ROOT') process.env[k] = SAFE.projectsRoot;
      else if (k === 'CLAUDE_PROJECTS_ROOT') process.env[k] = SAFE.claudeProjectsRoot;
      else delete process.env[k];
    }
    await rmrf(home);
  }
});

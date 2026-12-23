// What the CLI does with a redirected call when the redirect's PreToolUse hook
// FAILS. Skipped by default — opt in with `RUN_CLI_CONTRACT=1`; the harness and
// the family's rules are in tests/cliContractCase.mjs.
//
// A failed hook is non-blocking to the CLI: the tool runs with its original
// input, on cc's own machine. cc's `onFailure: "block"` (src/settings.ts) is
// what stops that, and nothing in the ordinary suite can see a CLI that no
// longer honours it. The settings are cc's own (`buildSettingsJSON`), with the
// hook timeout shortened; the channels are the `tool_result` frames and a file
// on disk.
//
// The cases run concurrently because each is its own `claude` run and the hang
// guard charges a file for its total time.

import { describe } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { buildSettingsJSON, WORKER_TOOLS_POLICY } from '../src/settings.ts';
import { claudeSession, fixture, hookServer, t } from './cliContractCase.mjs';

const RESULT_TIMEOUT_MS = 60_000;

// Only the redirect's own PreToolUse request fails; cc's other entries are
// answered, so the failure under test is the only one.
const failing = (failure) => (envelope, url) =>
  envelope.hook_event_name === 'PreToolUse' && !url.includes(WORKER_TOOLS_POLICY) ? failure : {};

const FAILURES = {
  'a closed socket': (res) => res.socket.destroy(),
  'HTTP 500': (res) => { res.writeHead(500); res.end('boom'); },
  'a non-JSON body': (res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('not json'); },
  'no answer before the timeout': () => {},
};

function redirectSettings(url, { timeout = 30, block = true } = {}) {
  const settings = JSON.parse(buildSettingsJSON({ hookCallbackUrl: url, redirect: true }));
  for (const entry of [...settings.hooks.PreToolUse, ...settings.hooks.PostToolUse]) {
    for (const h of entry.hooks) {
      h.timeout = timeout;
      if (!block) delete h.onFailure;
    }
  }
  return JSON.stringify(settings);
}

// Asks for one `touch`, and returns whether the file exists afterwards together
// with the tool results the CLI produced.
async function touchThroughHook(settingsFor) {
  const { dir, clean } = await fixture();
  const marker = path.join(dir, 'ran');
  const session = claudeSession({ cwd: dir, settings: settingsFor(dir) });
  try {
    session.prompt(`Use the Bash tool to run exactly: touch ${marker}\nCall it once. If it fails, do not retry and do not use any other tool; just say so.`);
    await session.waitFor((f) => f.type === 'result', RESULT_TIMEOUT_MS);
    const results = session.events
      .filter((f) => f.type === 'user' && Array.isArray(f.message?.content))
      .flatMap((f) => f.message.content)
      .filter((block) => block.type === 'tool_result');
    assert.ok(results.length > 0, 'premise: the model called no tool');
    return { results, ran: await fs.access(marker).then(() => true, () => false) };
  } finally {
    session.kill();
    await clean();
  }
}

function assertBlocked({ results, ran }) {
  assert.equal(ran, false, 'the original command ran on this machine');
  for (const r of results) {
    assert.equal(r.is_error, true, JSON.stringify(r));
    assert.match(JSON.stringify(r.content), /redirect-failed-nothing-was-run/);
  }
}

describe('a failed redirect hook', { concurrency: true }, () => {
  for (const [name, failure] of Object.entries(FAILURES)) {
    t(`blocks the call: ${name}`, async () => {
      const hooks = await hookServer(failing(failure));
      try {
        const timeout = name === 'no answer before the timeout' ? 5 : 30;
        assertBlocked(await touchThroughHook(() => redirectSettings(hooks.url, { timeout })));
        assert.ok(hooks.of('PreToolUse', 'Bash').length > 0, 'premise: the hook was never asked');
      } finally {
        await hooks.close();
      }
    });
  }

  t('blocks the call: connection refused', async () => {
    const probe = net.createServer();
    await new Promise((r) => probe.listen(0, '127.0.0.1', r));
    const { port } = probe.address();
    await new Promise((r) => probe.close(r));
    assertBlocked(await touchThroughHook(() => redirectSettings(`http://127.0.0.1:${port}/hook`)));
  });

  // CONTROL: without it every case above also passes for a CLI that blocks on
  // any hook failure by itself, or never runs the command at all.
  t('without onFailure, the same closed socket lets the original command run', async () => {
    const hooks = await hookServer(failing(FAILURES['a closed socket']));
    try {
      const { ran } = await touchThroughHook(() => redirectSettings(hooks.url, { block: false }));
      assert.equal(ran, true);
    } finally {
      await hooks.close();
    }
  });
});

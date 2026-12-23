// Shared scaffolding for the plugin-system tests (not a .test file — run.mjs
// skips it). Builds a temp PROJECTS_ROOT populated with plugin projects
// cloned from tests/fixtures/fake-plugin/.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtemp } from './tmpRegistry.mjs';
import { rmrf } from './rmrf.mjs';
import { orchStoreRoot } from '../src/projects.ts';
import { waitFor as sharedWaitFor } from './poll.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const FAKE_PLUGIN_DIR = path.join(__dirname, 'fixtures', 'fake-plugin');

export async function readFixtureManifest() {
  return JSON.parse(await fs.readFile(path.join(FAKE_PLUGIN_DIR, 'conductor.plugin.json'), 'utf8'));
}

// Temp projects root with PROJECTS_ROOT pointed at it. Callers MUST await
// restore() in finally. Each test file runs in its own process, so the env
// mutation cannot leak across files.
export async function makePluginRoot() {
  const root = await mkdtemp('plug-root-');
  const prevRoot = process.env.PROJECTS_ROOT;
  process.env.PROJECTS_ROOT = root;

  // Every project is REGISTERED: a directory under the projects root no longer
  // registers one by existing, so discovery — which walks listProjects — would
  // see nothing without this.
  async function register(name, dir) {
    const { readProjectRecord, registerProject } = await import('../src/projects.ts');
    if (await readProjectRecord(name) === null) {
      await registerProject(name, { kind: 'local', path: dir });
    }
    return dir;
  }

  async function addPluginProject(name, { manifest, withFixtureFiles = true } = {}) {
    const dir = path.join(root, name);
    await fs.mkdir(dir, { recursive: true });
    if (withFixtureFiles) await fs.cp(FAKE_PLUGIN_DIR, dir, { recursive: true });
    if (manifest !== undefined) {
      await fs.writeFile(path.join(dir, 'conductor.plugin.json'), JSON.stringify(manifest, null, 2));
    }
    return register(name, dir);
  }

  async function addProject(name) {
    const dir = path.join(root, name);
    await fs.mkdir(dir, { recursive: true });
    return register(name, dir);
  }

  async function restore() {
    if (prevRoot === undefined) delete process.env.PROJECTS_ROOT;
    else process.env.PROJECTS_ROOT = prevRoot;
    await rmrf(root);
  }

  return { root, addPluginProject, addProject, restore };
}

export function waitFor(predicate, { timeout = 15000, interval = 50, ...rest } = {}) {
  return sharedWaitFor(predicate, { timeout, interval, ...rest });
}

// Stop the hosts of a test whose backend may still be running, before its
// restore(). A host records a spawned backend's exit when the exit event
// arrives, which stopAll() does not wait for, and writes it under whatever
// PROJECTS_ROOT is current by then: unawaited, that is the next test's root.
// Where one host adopted another's backend, name the host that spawned it first.
export async function stopHosts(...hosts) {
  const running = Object.entries(await readPluginState('runtime.json'));
  for (const host of hosts) {
    await host.stopAll();
    for (const [id, { pid }] of running) await exitRecorded(id, pid);
  }
}

// The same wait for a backend the test itself stopped.
export function exitRecorded(id, pid) {
  return waitFor(async () => (await readPluginState('exits.json'))[id]?.some(e => e.pid === pid),
    { label: `the exit of '${id}' (pid ${pid}) in exits.json` });
}

async function readPluginState(name) {
  try { return JSON.parse(await fs.readFile(path.join(orchStoreRoot(), 'plugins', name), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
}

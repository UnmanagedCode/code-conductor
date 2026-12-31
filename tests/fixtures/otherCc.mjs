// A real second cc for the forwarding tests, in a process of its own because
// BOOT_ID and PROJECTS_ROOT are per process. Forked: argv[2] is the web build
// to serve. Boots with the fake plugin enabled, sends {url} and lives until its
// parent disconnects.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootServer, registerLocalProject } from '../helpers.mjs';
import { FAKE_PLUGIN_DIR } from '../plugin-helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const boot = await bootServer({ webDistDir: process.argv[2], scenarioPath: path.join(here, 'scenario-basic.json') });
const dir = path.join(boot.projectsRoot, 'fakeplug');
await fs.cp(FAKE_PLUGIN_DIR, dir, { recursive: true });
await registerLocalProject('fakeplug', dir);
await boot.pluginHost.enable('fake-plugin');
process.on('disconnect', async () => { await boot.close(); process.exit(0); });
process.send({ url: boot.baseUrl });

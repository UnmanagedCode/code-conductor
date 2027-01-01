// A real second cc for the forwarding tests, in a process of its own because
// BOOT_ID and PROJECTS_ROOT are per process. Forked by startOtherCc
// (../realCcChecks.mjs) with one JSON argument: `dist` is the web build to
// serve, `serverTiming` overrides limits of src/servers/timing.ts, and `home` is
// an existing tmp home to boot on, which then stays. Boots with the fake plugin
// enabled, sends {t:'up', url} and lives until its parent disconnects. A restart
// or shutdown of it sends {t:'down'} where a real one starts its replacement and
// exits, and it lives on, as the old process of a real restart does for a while.
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootServer, registerLocalProject } from '../helpers.mjs';
import { FAKE_PLUGIN_DIR } from '../plugin-helpers.mjs';
import { SERVER_TIMING } from '../../src/servers/timing.ts';

const { dist, home, serverTiming = {} } = JSON.parse(process.argv[2]);
const scenario = (name) => path.join(path.dirname(fileURLToPath(import.meta.url)), name);
const down = () => { process.send({ t: 'down' }); };
const boot = await bootServer({
  webDistDir: dist, home, keepHome: home !== undefined, scenarioPath: scenario('scenario-basic.json'),
  serverTiming: { ...SERVER_TIMING, ...serverTiming },
  relaunch: { flags: { buildWeb: false, syncDeps: false }, spawnAndExit: down, exitForShutdown: down },
});
const dir = path.join(boot.projectsRoot, 'fakeplug');
if (!existsSync(dir)) {
  await fs.cp(FAKE_PLUGIN_DIR, dir, { recursive: true });
  await registerLocalProject('fakeplug', dir);
}
await boot.pluginHost.enable('fake-plugin');
process.on('message', (m) => { process.env.FAKE_CLAUDE_SCENARIO = scenario(m.scenario); });
process.on('disconnect', async () => { await boot.close(); process.exit(0); });
process.send({ t: 'up', url: boot.baseUrl });

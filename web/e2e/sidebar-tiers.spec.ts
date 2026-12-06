import { test } from './harness/fixtures.ts';
import { bandGeometryFlow, revealBelowBandFlow, screenshotsFlow, seedTiers, stickyBandFlow } from './sidebar-tiers.shared.ts';

test.use({ ccOptions: { server: 'sidebar-tiers' } });

test.beforeAll(seedTiers);

test('a workspace band stays pinned to the top of the sidebar body while its projects scroll, and the next band takes over', stickyBandFlow);
test("a workspace band spans the sidebar body, its project rows and the Other projects rows are inset so each folder sits under the band's icon, and a project's sessions sit one rail step in", bandGeometryFlow);
test('a selected row revealed upward lands below the sticky band', revealBelowBandFlow);
test('the workspace bands in light and dark, and in the drawer, for the visual pass', screenshotsFlow);

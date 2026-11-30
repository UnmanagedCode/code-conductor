import { test } from './harness/fixtures.ts';
import { installProbePlugin } from './harness/pluginProbe.ts';
import { PROBE, barAboveFrameFlow, desktopStripFlow, focusBarFlow, focusTitleSwitcherFlow, overlayBelowBarFlow } from './plugin-topbar.shared.ts';

test.use({ ccOptions: { server: 'plugin-topbar' } });
test.beforeAll(async ({ cc }) => { await installProbePlugin(cc, PROBE); });

test('the plugin view has a top bar above the frame, and nothing covers the frame\'s corner', barAboveFrameFlow);
test('the drawer button stays reachable over the start-failure overlay, which starts below the bar', overlayBelowBarFlow);
test('on desktop the plugin view\'s bar holds Dock to side, the app switcher and Collapse plugin dock, no Close plugin and no drawer button, and the frame fills the rest', desktopStripFlow);
test('in focus mode a plugin\'s full view keeps its bar\'s app switcher, with no Open sidebar button', focusBarFlow);
test('in focus mode a top-level session\'s title is the one app switcher: tap or click opens it, a swipe does not, and a pick round-trips', focusTitleSwitcherFlow);

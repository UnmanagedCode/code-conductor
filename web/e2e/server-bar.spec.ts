import { test } from './harness/fixtures.ts';
import { backFlow, focusedPortalFlow, focusedServerFlow, keepsEverythingFlow, longNameFlow, placementFlow, reloadFlow, totalFlow } from './server-bar.shared.ts';

// Its own cc: every test adds servers to it and takes them off again.
test.use({ ccOptions: { server: 'server-bar' } });

test('placement: no servers, no bar; with one it is beside the page on a wide screen, and on a phone only in the open menu, of the portal and of a server alike, every icon within reach', placementFlow);
test('kept: switching away and back keeps unsent text, the scroll position and a running turn\'s output, with no reload', keepsEverythingFlow);
test('Back: right after a switch it returns to the cc before it, at its place, and never moves a hidden page', backFlow);
test('reload: the server and its session, or its Settings, come back, and so does the portal\'s place', reloadFlow);
test('waiting: what waits in this cc is counted on its icon, or on the phone\'s menu button', totalFlow);
test('a server that holds one session: it shows that session at its place, and the user can switch away and come back, on a phone too', focusedServerFlow);
test('a cc that turns out to hold one session itself drops the server it was showing, its bar and its menu, and opens none again', focusedPortalFlow);
test('a name of the full length without a space: the house\'s tooltip, opened with the keyboard, shows it whole inside the window', longNameFlow);

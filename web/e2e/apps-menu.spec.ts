import { test } from './harness/fixtures.ts';
import { focusFlow, layoutFlow, pinReloadFlow } from './apps-menu.shared.ts';

// Its own cc; the plugin catalog is rewritten per test, so no plugin is installed.
test.use({ ccOptions: { server: 'apps-menu' } });

test('the Apps menu scrolls under a sticky filter and lays every icon, label and pin button inside its row, with no sideways overflow', layoutFlow);
test('a fine pointer lands focus in the filter and Enter opens the first match; a coarse pointer does not, and its field text is 16px', focusFlow);
test('a pinned app stays under Pinned after a reload', pinReloadFlow);

import { test } from './harness/fixtures.ts';
import { conductorMenuFlow, drillFlow, newTopicFocusFlow, newTopicPhoneFlow, popoverFlow, sheetFlow } from './sidebar-topics.shared.ts';

test.use({ ccOptions: { server: 'sidebar-topics' } });

const desktop = () => test.info().project.name === 'desktop';

test('the topic switcher opens a popover under the header tile, aligned and wholly on screen', async ({ page, cc }) => {
  test.skip(!desktop(), 'a pointer-primary layout');
  await popoverFlow({ page, cc });
});

test("the last conductor's menu and its Move to topic submenu fit a short viewport", async ({ page, cc }) => {
  test.skip(!desktop(), 'a pointer-primary layout');
  await conductorMenuFlow({ page, cc });
});

test('on a phone the topic switcher is a full-width bottom sheet, and a pick keeps the drawer open', async ({ page, cc }) => {
  test.skip(desktop(), 'a touch-primary layout');
  await sheetFlow({ page, cc });
});

test("on a phone the Conductor menu's Move to topic drills in place", async ({ page, cc }) => {
  test.skip(desktop(), 'a touch-primary layout');
  await drillFlow({ page, cc });
});

test('New topic… from the Move to topic submenu focuses the name field, and Escape returns to the ⋮', async ({ page, cc }) => {
  test.skip(!desktop(), 'a pointer-primary layout');
  await newTopicFocusFlow({ page, cc });
});

test("on a phone a tap on the new topic toast's Switch scopes to it and leaves the drawer open", async ({ page, cc }) => {
  test.skip(desktop(), 'a touch-primary layout');
  await newTopicPhoneFlow({ page, cc });
});

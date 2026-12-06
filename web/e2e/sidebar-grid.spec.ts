import { test } from './harness/fixtures.ts';
import {
  embedSlotFlow, gridFlow, hitAreaFlow, hoverFillFlow, kebabFlow, seedGrid, stickyProjectFlow, tooltipFlow, widthBarFlow,
} from './sidebar-grid.shared.ts';

test.use({ ccOptions: { server: 'sidebar-grid' } });

test.beforeAll(seedGrid);

test('every row in both tabs sits on one indent grid, and every time and roll-up ends on one right gutter with its badge beside it', gridFlow);
test('the ⋮ costs no width on a pointer device and ends on the time column; on touch every ⋮ shows unhovered on one x', kebabFlow);
test("a chevron and its row's commit history are each a full hit area that never overlap, and on touch a tap near either chevron edge toggles it and opens nothing", hitAreaFlow);
test('the commit-history tooltip opens right of its icon inside its row, and the Topic menu and Strip × tooltips stay in the viewport', tooltipFlow);
test("a hovered row's fill starts right of the rail it hangs on", hoverFillFlow);
test('an open project row sticks under its band and paints over the children scrolled beneath it', stickyProjectFlow);
test("an embedder's host-view setting never moves a project or worktree row's text", embedSlotFlow);
test('at sidebar widths 414 and 288, Projects rows and Conductors worktree workers keep their pre-grid label width, and Conductors direct and lead workers their accepted grid width', widthBarFlow);

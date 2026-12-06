import { test } from './harness/fixtures.ts';
import { geometryFlow, inactiveFlow, treeFlow } from './conductors-lens.shared.ts';

test.use({ ccOptions: { server: 'conductors-lens' } });

test('the expanded conductor tree carries the project and worktree menus, ↑ sits on exactly the live normal worker rows, and a stage line shows only on a bound worker', treeFlow);
test('a killed conductor moves under a collapsed Inactive (1), an archived normal conductor is in no group, the Conductor menu makes a conductor persistent in place and archives an inactive one', inactiveFlow);
test("a conductor's dot, chips and tree folders share one column, a section lead's dot and folders share one, the tree rows sit one rail step apart, and the caret's hit area widens on touch only", geometryFlow);

import { test } from './harness/fixtures.ts';
import { inactiveFlow, treeFlow } from './conductors-lens.shared.ts';

test.use({ ccOptions: { server: 'conductors-lens' } });

test("the expanded conductor tree carries the project, worktree and session menus, every worker row's ⋮ offers a close and Make persistent exactly on the live normal ones, and a stage line shows only on a bound worker", treeFlow);
test('a killed conductor moves under a collapsed Inactive (1), an archived normal conductor is in no group, the Conductor menu makes a conductor persistent in place and archives an inactive one', inactiveFlow);

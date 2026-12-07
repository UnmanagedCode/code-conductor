# Features: the sidebar tree grid

Both sidebar lenses (Conductors and Projects, [sessions.md](sessions.md) → **Sidebar lenses**) draw every row on one indent grid with one row grammar. The primitives live in `web/src/features/sidebar/tree.tsx`; the rows built on them in `rows.tsx`, `ConductorsList.tsx` and `ProjectsList.tsx`.

## The grid

- **Columns, left to right:** chevron (`CHEV`), gap (`GAP1`), slot (`SLOT`: the row's dot, folder, branch icon or topic mark), gap (`GAP2`), text; one depth step is `STEP`. Constants and the derived x positions (`slotX`, `textX`, `railX`, `chevX`) are exported from `tree.tsx`.
- **One step per level:** a depth-d row's slot starts at `slotX(d)`; a child's slot sits under its parent's text (`textX(d) === slotX(d + 1)`). The chevron sits left of the slot, so a row without one keeps its slot where it was.
- **Rails:** each list of children (`TreeKids`) hangs on a one-pixel grey rail (`data-tree-rail`) under its parent's slot, or, for a child with an owner, on a bar in that conductor's colour (`data-tree-bar`, unbroken across same-owner neighbours). Owner bars are drawn only by the parent list: on conductor and section-lead blocks, and on Projects-lens worktree and session rows by live ownership (sessions.md → **Conductor colour**). A row's hover and selection fill (`data-row-bg`) starts right of the rail it hangs on.
- **Right gutter:** a row's time cell (`data-col="time"`, `TimeCell`), a container's roll-up (`data-col="rollup"`, `RollUp`) and a section header's roll-up all end on one x. An unread badge (`data-col="badge"`) sits just left of the time cell.
- **Test hooks:** every row but a note carries `data-tree-row`, `data-depth`, `data-kind` (`project`, `worktree`, `session`, `conductor`, `section`), a `[data-line]` holding its parts, and `[data-lead]` / `[data-text]` for its slot and text boxes. A note row (`NoteRow`) carries `data-depth`, `data-kind="note"`, `data-note` (`muted` or `error`) and `[data-lead]` / `[data-text]`, but no `data-tree-row` and no `[data-line]`. A row with no ⋮ keeps the ⋮ column on touch with an `ActSpacer` (`data-act-spacer`), which shares the ⋮'s outer width and margin (`index.css`).

## Row parts

| Part | Where | Behaviour |
|---|---|---|
| Chevron (`Chevron`, `data-chevron`) | project, worktree, conductor rows; section headers (inside their one toggle) | `aria-expanded`; its own touch box grows on a coarse pointer (`pointer-coarse:`): taller at every depth, and wider too below depth 0 (a depth-0 chevron starts at the list's edge, so it keeps its width rather than leave the sidebar or reach into the slot), so a tap beside the glyph toggles and never opens the row. |
| Slot button (`SlotButton`) | project row (`Commit history`, git projects), worktree row (branch icon) | Shown only where full-page views are (`hostViews`, [embedding.md](../embedding.md)); with them hidden the slot keeps its width, so the text never moves. Its tooltip opens to the right. |
| Time (`TimeCell`) | session, conductor and section-lead rows | Relative age, ticking. |
| Stage line (`data-stage`) | session rows in both tabs, conductor and section-lead rows | `playbook · stage` (`stageText`) under the title, while the row's instance carries a playbook binding, running or exited; it is part of the row's accessible name. A cached disk row takes it from its instance. |
| Roll-up (`RollUp`) | project and worktree rows (Projects and Conductors trees), topic and **Other** headers | `N · R running · W waiting` for a place (`placeParts`), `W waiting · R running` for a topic (`topicParts`); **zero parts are omitted**, and no roll-up shows when every part is zero. `R` counts running dots only (`turn` / `running`, `isRunningDot`), never merely live ones; `W` counts live needs-you sessions and takes precedence over running. The long form is the tooltip (`rollupTitle`: `7 sessions: 3 running, 1 waiting, 3 idle`). A project's roll-up sums the places it lists: its main checkout (when listed) and each listed worktree. While the text filter is active, `N` and the running and waiting counts cover the matching rows only. |
| ⋮ (`RowMenu`) | every row with actions | One per row. **Overlay** mode (`data-kebab-mode="overlay"`) on a pointer device: hidden until the row is hovered, has keyboard focus inside, or its menu is open, drawn over the time or roll-up, which hide meanwhile, so it costs the text no width. **Column** mode (`"column"`) when its ⋮ carries a notice (the conventions warning dot): always shown, in its own column. On touch (`(hover: none)`) every ⋮ shows, in its own column, and a row without one keeps that column empty so its time stays aligned. Tooltip opens to the left. |
| Note row (`NoteRow`) | under a place | `Loading…`, `No sessions`, `No sessions yet · start one from ⋮` (an empty project, once the user opens it) and the error row `Couldn't load sessions: <message>` (server-off icon, one truncated line, the full message on hover), each under its own place. |

## Session ⋮

A session row's ⋮ (`SessionMenu` in `web/src/features/sidebar/SessionMenu.tsx`, label `Session menu`) holds **Make persistent** (a live normal session only; same confirm and `POST /api/instances/:id/persist` as before), a separator, then the close action, named by `closeActionOf`: **Stop session** or **Archive session** ([sessions.md](sessions.md) → **Close**). It is the same on Projects session rows and on Conductors worker rows. A session row has no other control; the needs-you strip keeps its inline `×`.

## Folding

| Row | Default | State |
|---|---|---|
| Workspace band | closed | `expandedWorkspaces`, persisted (`code-conductor:workspaces-expanded`) |
| Other projects band | open | `otherProjectsCollapsed`, persisted (`code-conductor:other-projects-collapsed`); ignored with no workspace band |
| Project row (Projects) | open when the project has a worktree or a session, closed when it has neither (`projectOpenOf`) | `collapsedProjects` and `openedProjects` (project names): the user's explicit close or open |
| Worktree row (Projects) | closed | `expandedWorktrees` (place keys, `project:worktree`) |
| Tree project / worktree row (Conductors) | open | `collapsedTreeRows`, keyed per conductor: `treeRowKeyOf(holder, placeKey)` = `<holder sid>|<place key>`, so the same project under two conductors folds independently |
| Conductor / section-lead block | closed | `expandedConductors` |

- State is `sidebarStore` (`web/src/features/sidebar/state.ts`), in memory unless noted.
- **Project default:** a project has content when it lists at least one worktree (with or without sessions), or its main checkout or any worktree counts at least one session in the per-place counts its roll-up sums when nothing is filtered (`sessionsTotal`: the non-archived on-disk sessions of `sessions.count`, plus live ones not yet in that list); archived sessions (Settings → Archived) are in neither, so a project with no worktree and only archived sessions is closed. A conductor or text filter changes which rows are listed, never the default. A project the user has not toggled follows it live: it opens when its first worktree or session appears and closes when its last goes. A chevron toggle records the choice and the default no longer applies to that row. A reveal only lifts an explicit close, so the revealed project keeps following its content.
- A closed row requests no session list; a worktree's list loads when it opens.
- A worktree row has a chevron only while it has sessions; a tree worktree row only while it has workers (an idle one is dimmed, `data-idle`).
- The conductor filter forces open the worktree rows it shows, and the text filter the rows above a hit, without recording it (transient keys `p:<project>`, `w:<place key>`), and the Other projects band while it lists unassigned projects (transient key `other`); clearing restores the user's own folds. A reveal ([sessions.md](sessions.md) → **Reveal on select**) opens every fold on the selected session's path in both lenses. It records the workspace (or Other projects band), worktree and Conductors-lens rows it opens; a Projects-lens project row only has its explicit close lifted, and it then follows its content. A reveal to a session that exists only on disk applies its opens and filter clear at once, and re-reads the project list only when the project has no worktree and its summary counts no session, so a summary that predates the session cannot keep its row closed. A newer reveal, live or on disk, supersedes a pending lookup and a pending re-read: their late completion applies nothing.

## Lists

- **One list per place, newest first:** a place's sessions, normal, persistent and conducted alike, are one list sorted by last activity (a spawned session with no transcript yet first). There are no group subheaders and no dividers; a conducted row keeps its label tint.
- **Projects tab:** a project row, then its main checkout's sessions (depth 1), then its worktree rows (depth 1), each worktree's sessions at depth 2.
- **Conductors tab:** a conductor block's tree lists its section leads first (each a nested block), then its chip projects: a project row with its direct workers, then its worktree rows with theirs. Chips show only while a block is collapsed, on a root and a section lead alike; an expanded block names each project once, on its project row.
- **Sticky project row:** an open project row with children sticks under its workspace band (or at the top of a flat list) while its children scroll beneath it.
- **Section headers** (`SectionHeader`): topic sections, **Other**, **Inactive (n)** and **Parked (n)** are depth-0 rows whose single toggle (`data-section-toggle`, `aria-expanded`) spans the caret, the mark and the label. A topic header keeps `data-topic-head`, its count (`data-topic-count`), its roll-up (`data-topic-rollup`), its drop target and its ⋮ (overlay mode); **Other** has no ⋮ ([topics.md](topics.md)).

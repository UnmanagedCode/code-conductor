// MCP tool registry. Each entry is { name, description, inputSchema,
// handler }. Schemas are inline JSON-Schema objects (shallow-validated
// by ../mcp/server.ts). Handlers live in ./handlers.ts and reach into
// the orchestrator's existing modules — no business logic here.
//
// One registry per output format (buildTools(format)): the formats differ in
// their limits, in each description's result clause (`fmt` in coreTools) and
// in whether tools/list shows the outputSchema.

import * as h from './handlers.ts';
import { EFFORT_LEVELS, DEFAULT_EFFORT } from '../effortLevels.ts';
import type { InstanceManagerLike } from '../instanceTypes.ts';
import type { PlatformCapabilities } from '../platform/platform.ts';
import { audienceAdmits, type CallerKind, type ToolAudience } from '../toolAudience.ts';

import { MODES as VALID_MODES } from '../sessionModes.ts';
// The heartbeat window's single source: its default IS the schema ceiling, so
// `idleTimeoutSeconds`/`timeoutSeconds` can only ever shorten it.
import { DEFAULT_SUBSCRIBE_TIMEOUT_SECONDS, NOTIFY_MESSAGE_SCHEMA } from '../idleSubscriptions.ts';
// The summary structure has ONE home (src/sessionRenew.ts) — the request prompt a
// conductor-triggered renewal sends carries the same text.
import { RENEW_SUMMARY_TEMPLATE, RENEW_SESSION_TOOL } from '../sessionRenew.ts';
import { TITLE_SCHEMA } from '../sessionTitles.ts';
import { SLUG_MAX, SLUG_RE } from '../identifiers.ts';
import { limitsFor, type FormatLimits } from './limits.ts';
import type { McpFormat } from '../toolContent.ts';
import { listPlaybooks } from '../playbooks.ts';
import { OUTPUT_SCHEMAS } from './outputSchemas.ts';
import { cancelRun, runCode } from '../codeMode/runCode.ts';
import type { CodeModeCtx } from '../codeMode/ctx.ts';
import {
  RUN_RESULT_CAP, RUN_LOGS_CAP, RUN_CODE_BACKGROUND_DEFAULT_TIMEOUT_MS, RUN_CODE_BACKGROUND_MAX_TIMEOUT_MS, RUN_CODE_DEFAULT_TIMEOUT_MS, RUN_CODE_MAX_TIMEOUT_MS, describeDuration,
} from '../codeMode/limits.ts';

const VALID_THINKING = ['adaptive', 'enabled', 'disabled'];

// The per-dispatch heartbeat override, shared verbatim by the four turn-starting
// tools so their schemas cannot drift. The semantics live once, in
// set_idle_timeout's `timeoutSeconds` schema; the heartbeat itself is described
// in conventions/conductor/core.md.
const IDLE_TIMEOUT_SECONDS_PROP = {
  type: 'integer',
  minimum: 1,
  maximum: DEFAULT_SUBSCRIBE_TIMEOUT_SECONDS,
  description: 'Heartbeat override for this dispatch, in whole seconds — same semantics as set_idle_timeout\'s timeoutSeconds.',
};

// The Bash `description` argument, shared verbatim by project_bash and
// system_bash: it is the transcript's subject line for both
// (web/src/conversation/format.ts),
// so the guidance cannot differ between them.
const BASH_DESCRIPTION_PROP = {
  type: 'string',
  description: 'Clear, concise description of what this command does in active voice. Shown in the transcript in place of the command, so it has to identify it. Brief (5-10 words) for a simple command — `git status` → "Show working tree status". For one that is hard to parse at a glance (piped commands, obscure flags, etc.), say enough to make it clear — `git reset --hard origin/main` → "Discard all local changes and match remote main".',
};

// run_code's own `description` argument: the transcript card's subject line
// (web/src/conversation/format.ts). Not BASH_DESCRIPTION_PROP, whose text is
// about a command.
const RUN_CODE_DESCRIPTION_PROP = {
  type: 'string',
  description: 'Clear, concise description of what this program does in active voice (5-10 words), e.g. "Count dirty files per project". Shown in the transcript in place of the code, so it has to identify it.',
};

// `fmt` (coreTools) picks a description's one per-format clause.
type Fmt = (text: string, json: string) => string;

// The per-call context the MCP server injects next to the args (mcp/server.ts).
interface ToolCtx extends CodeModeCtx {
  instances?: InstanceManagerLike | null;
  callerId?: string | null;
  capabilities?: PlatformCapabilities;
  format?: McpFormat;
  limits?: FormatLimits;
}

interface ToolAnnotations {
  readOnlyHint?: boolean;
  idempotentHint?: boolean;
  destructiveHint?: boolean;
}

// A registered tool. `handler` is declared as a METHOD (not an arrow property)
// so its parameters are checked bivariantly: each handler in handlers.ts narrows
// its own argument shape (e.g. `{project: string}`), and the registry can only
// promise the schema-validated `args` the server passes. `args: unknown` is the
// honest boundary — an interface arg (SpawnArgs) has no implicit index signature
// to satisfy `Record<string, unknown>`. Runtime validation is the tool's
// JSON-Schema inputSchema (validateArgs in src/argValidation.ts), not this type — the
// same boundary mcpBridge.ts draws with `(args: unknown, …)`.
interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  // The JSON-format contract for this tool's structuredContent
  // (src/mcp/outputSchemas.ts). Listed in JSON format only.
  outputSchema: Record<string, unknown>;
  handler(args: unknown, ctx: ToolCtx): Promise<unknown>;
  // Which sessions are offered the tool (../toolAudience.ts). Required, so a new
  // core tool cannot compile without a decision. `conductor` iff the tool spawns,
  // drives, lands or retires a session, or mutates the project/workspace registry.
  audience: ToolAudience;
  annotations?: ToolAnnotations;
  // Omitted from the tool list when the host platform lacks this capability.
  requires?: keyof PlatformCapabilities;
}

// The registry for one output format: the format's limits set project_read's
// maxBytes bound, send_prompt takes `plugin` in JSON format only (plugin backends
// call that one; agents load the other),
// its `fmt` clauses set each description's result clause, and every tool gets
// its outputSchema (in both formats; tools/list shows it in JSON only) — a core
// tool without one is a build-time failure.
export function buildTools(format: McpFormat = 'text', remote = false): Tool[] {
  return coreTools(format, remote).map(t => {
    const outputSchema = OUTPUT_SCHEMAS[t.name];
    if (!outputSchema) throw new Error(`mcp: core tool '${t.name}' has no outputSchema (src/mcp/outputSchemas.ts)`);
    return { ...t, outputSchema };
  });
}

const RUN_CODE_WORKERS =
  "In a foreground program you cannot wait for a worker: spawn_instance and send_prompt return at once, and the worker's turn end "
  + 'wakes you as usual. In a background program `await cc.agent(prompt, opts)` runs a worker to its final message; `cc.parallel` '
  + 'and `cc.pipeline` run many. `cc.describe_tools` has their signatures.';

// The registry one host serves one kind of caller: buildTools minus the tools
// whose platform capability is off or whose audience excludes `callerKind`. The
// /mcp router reads it, so every surface agrees on the tool set.
//
// run_code's description ends with what depends on the caller: how to wait for
// a worker, where it may start one, and the core methods it is offered,
// generated here so the list cannot drift from the registry. `remote`: the
// caller's project is on another System, which changes what run_code says of
// where its program runs.
export function capableTools(format: McpFormat, capabilities: PlatformCapabilities, callerKind: CallerKind, remote = false): Tool[] {
  const tools = buildTools(format, remote).filter(t => (!t.requires || capabilities[t.requires]) && audienceAdmits(t.audience, callerKind));
  const methods = tools.map(t => t.name).filter(n => n !== 'run_code');
  return tools.map(t => t.name === 'run_code'
    ? { ...t, description: `${t.description}${methods.includes('spawn_instance') ? ` ${RUN_CODE_WORKERS}` : ''} Core methods (cc.<name>): ${methods.join(', ')}.` }
    : t);
}

function coreTools(format: McpFormat, remote = false): Array<Omit<Tool, 'outputSchema'>> {
  const limits = limitsFor(format);
  // A description's one per-format span. The purpose around it is written once;
  // `text` is the agent view's result clause (renderings, content blocks, the
  // context caps), `json` the application view's. The JSON span is usually ''
  // because outputSchema states the shape.
  const fmt: Fmt = (text, json) => (format === 'json' ? json : text);
  return [
    {
      name: 'list_projects',
      description:
        'List every project' +
        fmt(' as PLAIN TEXT (this tool returns no JSON). ' +
          'One block per project, headed by its name and absolute path, then its workspace when set, session counts, a ' +
          'live-worker count, a no-commits-yet flag',
        ', with its worktrees; `unbornHead:true` flags a project whose HEAD is unborn') +
        ' (an unborn HEAD cannot take a worktree)' +
        fmt(', and each worktree with branch, base, ahead/behind and its path, plus a `locked` marker on a worktree',
          ', and `locked` marks a worktree') +
        ' the user has locked. ' +
        'A project lives wherever its record says — inside the projects root, nested in a container ' +
        'directory, elsewhere on disk, or on a registered system — and every row has the same shape. ' +
        'The NAME is the `project` argument every other tool takes; the path is informational. ' +
        'list_sessions names those workers; this tool only counts them.',
      inputSchema: { type: 'object', properties: {}, required: [] },
      audience: 'all',
      handler: h.listProjects,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'list_sessions',
      description:
        'Every live orchestrator worker and every stopped session it could resume' +
        fmt(', as PLAIN TEXT (this tool returns no JSON),', ',') +
        ' grouped by the directory the sessions live in: each ' +
        'project\'s main checkout first, then its worktrees.' +
        fmt(' A group header carries its branch, ahead/behind, and `live N · inactive N · archived N`.', '') +
        fmt(' Live rows lead their group, marked LIVE; inactive sessions follow as one line each — ' +
          'sessionId, last-activity, playbook/stage, flags, title — newest first. Last-activity',
        ' Inactive sessions are newest first. `lastActivity`') +
        ' is the timestamp on the session\'s own last record, so it is when that session actually ran. ' +
        'Their sessionIds still resume. ' +
        '`playbook`/`stage` say where the session sits in its playbook graph, or null when it is not ' +
        'playbook-tracked; playbook_state gives the full run picture. ' +
        '`conducted:true` marks a session spawned via `spawn_instance` or taken over with `adopt_session`. ' +
        '`displayStatus` reads `running` while an idle worker still has background subagents, and ' +
        '`backgroundJobs` lists the background Bash jobs it still has running (each one\'s exit re-invokes it) — ' +
        'read both, not `status`, to decide whether work is actually finished. ' +
        '`backgroundRuns` lists its background run_code programs, whose end wakes it. ' +
        '`contextTokens` is the context in use — the latest API call\'s prompt — and `contextWindowTokens` the model\'s capacity, in tokens; either is null when unknown (`contextTokens` until a call measures it, including after a prune, compaction, renewal or model switch); after a live switch to an unrecognised model `contextWindowTokens` stays the previous model\'s. ' +
        '`lastResponseAt` separates a long-silent worker from one producing output moments ago. ' +
        '`rotationReason` says whether the session\'s context was last reset by its own ' +
        '`renew_session` or by a prune, and `lastRotatedAt` when — a quiet worker that just ' +
        'rotated has a fresh context, not a stalled one. `segmentCount` is how many times over. ' +
        '`agentName` is a live session\'s `SendMessage` address: the name `ListAgents` prints before its `[ref]`. A prune or resume changes it. Null means none was confirmed; do not guess one. ' +
        '`rootSessionId` is the sessionId of the conductor at the root of a live worker\'s spawn chain; ' +
        '`parentSessionId` is the session that spawned, adopted or last resumed it — for a section lead\'s worker, the ' +
        'section lead — and still names that session after it exits. Both are null for a hand-spawned ' +
        'session and for any session that is not live. ' +
        '`awaitingUser` (`question` | `plan` | null) says the session asked the user something and no ' +
        'real user message has arrived since; `awaitingUserSource` is `tool` (AskUserQuestion / ' +
        'ExitPlanMode) or `text` (a turn that ended asking). It is sticky, never set on a conducted ' +
        'worker, and not derived for an archived row here. A send over MCP (send_prompt, ' +
        'answer_question, approve_plan, reject_plan) counts as a real user message and clears it. ' +
        fmt('The rendering omits pid / createdAt, names a firstPrompt the server or the CLI wrote (`Wake: …`, ' +
          'a forward by its instruction\'s first line, `Context renewed`) rather than printing it raw, and shows ' +
          'persistent / conducted / debug / overage / auto-resume / resumes-hot / root / parent / awaiting-user only ' +
          'when they deviate from ' +
          'their default — so anything on a `flags` line is news. ' +
          '**`resumes-hot` means resuming that session comes up in bypassPermissions**',
        'An inactive row\'s `resumeMode` is the mode resuming it comes up in; ' +
          '**`bypassPermissions` there means it resumes hot**') +
        ' — either it was ' +
        'recorded in that mode, or it has no recorded mode and therefore falls back to it. It reads the ' +
        'session record only.',
      inputSchema: {
        type: 'object',
        properties: {
          project: {
            type: 'string',
            description: 'Restrict to this project AND its worktrees (`.conduct` is legal — it is '
              + 'where conductors run, though list_projects hides it). A name that is not a '
              + 'project soft-refuses PROJECT_UNKNOWN. '
              + 'Omit for everything, which costs a session scan of every project and worktree — '
              + 'pass it when you know the project.',
          },
          worktree: {
            type: 'string', minLength: 1,
            description: 'Narrow to one worktree of `project`, by its exact registered name. Requires `project`.',
          },
          includeArchived: {
            type: 'boolean',
            description: 'List archived sessions instead of '
              + fmt('collapsing them to a per-group `+N archived` count', 'only counting them in each group\'s `archivedCount`')
              + ' (default false).',
          },
        },
        required: [],
      },
      audience: 'all',
      handler: h.listSessions,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'describe_session',
      description:
        'One session\'s row' +
        fmt(' as PLAIN TEXT (this tool returns no JSON): the same row list_sessions prints',
          ': the same row list_sessions lists') +
        ' for it, plus the project and worktree that own it. ' +
        'A RETIRED session ' +
        fmt('renders the single session line instead of the worker block, and carries',
          'is a `retired` session row (plus its `exit`) instead of a `live` worker row, and carries') +
        ' no mode/effort/model — there is no process to read them off; ' +
        fmt('`resumes-hot`', 'its `resumeMode`') + ' is the one mode fact available off-process. ' +
        fmt('`awaiting-user`', '`awaitingUser`') + ' is derived for the described session even when it is archived.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'The session handle.' },
        },
        required: ['sessionId'],
      },
      audience: 'all',
      handler: h.describeSession,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'list_worktrees',
      description:
        'List orchestrator-owned git worktrees for a project' +
        fmt(' as PLAIN TEXT (this tool returns no JSON), oldest-first: the parent project and path as a header, ' +
          'then each worktree\'s name, branch, base branch@sha, creation time and absolute path, plus a `locked` ' +
          'marker on a worktree',
        ', oldest-first; `locked` marks a worktree') +
        ' the user has locked. The name is the ' +
        '`worktree` argument every other worktree tool takes, exactly as ' + fmt('printed', 'listed') + ' — there is one ' +
        'spelling per worktree.',
      inputSchema: {
        type: 'object',
        properties: { project: { type: 'string' } },
        required: ['project'],
      },
      audience: 'all',
      handler: h.listWorktrees,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'get_transcript',
      description:
        'Return the instance UI-event stream. DISK-BACKED & ring-first: events are served from the ' +
        'in-memory ring, and when fromSeq points into a range the ring has already evicted (below ' +
        'trimmedBefore) the dropped range is transparently served from the on-disk session transcript — ' +
        'ring eviction is invisible to you. A RETIRED session (no running process) is served wholly from ' +
        'that transcript instead, reported as source:"disk" with status:"exited"; such a page contains no ' +
        'turn_end. Events carry _seq; poll ' +
        'incrementally by passing the returned `nextFrom` back as the next fromSeq (forward paging, ' +
        'oldest-first). Event kinds: text_delta, tool_use, ' +
        'tool_result (may carry is_error:true), plan_request, user_question, turn_end, etc. — same shape as the WebSocket snapshot. A conducted worker\'s `user_echo` ' +
        'carries `author: "human"|"conductor"`; absent = unknown (an unmarked line, a server- or ' +
        'CLI-injected turn, or not a conducted worker) — never inferred. (Caveat: an in-flight block is ' +
        'served once and then grows in place below nextFrom, so polling never shows it grow — for prose ' +
        'mid-turn use get_recent_messages.) For most decisions get_recent_messages is enough; a drain is paid for ' +
        'on every later turn.' +
        fmt(' A page stops short of `limit` when the next event would push the ' +
          'result past the MCP result budget — hasMore/nextFrom continue from there; an event too large for any ' +
          'page arrives as {_seq, kind, omitted:true, chars} (read its prose via get_recent_messages).', ''),
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Worker sessionId.' },
          fromSeq: { type: 'integer', description: 'Omitted → newest page; n → events with _seq >= n (inclusive), so fromSeq: 0 reaches the very first event. Pass nextFrom back to poll.' },
          limit: { type: 'integer', minimum: 1, maximum: 500, default: 200, description: 'Max events returned per call (clamped to this property\'s minimum/maximum). Use nextFrom + hasMore to page.' },
        },
        required: ['sessionId'],
      },
      audience: 'all',
      handler: h.getTranscript,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'spawn_instance',
      description:
        'Spawn a new Claude subprocess inside a project (optionally inside a new or existing git worktree of it). ' +
        'Returns the worker summary — capture the returned `sessionId`, the stable handle every other ' +
        'worker-addressing tool takes. ' +
        'The session is archived on subprocess exit (transcript retained and still resumable, just out of the ' +
        'default list_sessions view). ' +
        'spawn_instance({resume:sessionId}) alone re-attaches a session at its recorded project + worktree, ' +
        'with its prior history — see `project` for when that holds. ' +
        'A `.conduct` instance you spawn (a section lead) can in turn spawn. ' +
        'PLAYBOOKS: playbook / stage / provenance declare which workflow graph this worker joins and where.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Required for a fresh spawn. On a `resume` with `worktree` also omitted it may be omitted too, but only when the session\'s recorded location resolves — its transcript lies under a registered project or worktree.' },
          mode: { type: 'string', enum: VALID_MODES, description: 'Defaults to plan. A `resume` instead inherits the session\'s recorded mode, or bypassPermissions when it has none — '
            + fmt('list_sessions\' `resumes-hot` flag marks which sessions those are', 'an inactive list_sessions row\'s `resumeMode` is the mode it would resume in')
            + '.' },
          effort: {
            type: 'string', enum: EFFORT_LEVELS,
            description:
              'Reasoning effort. Omit it to use the default effort of the tier or role you spawned on ' +
              `(set per row in Settings → Models; '${DEFAULT_EFFORT}' when that row has none, and for a resume, ` +
              'which has no tier/role). An explicit value here always wins. Spawn-time only.',
          },
          thinking: { type: 'string', enum: VALID_THINKING, description: 'Spawn-time only.' },
          model: {
            type: 'string',
            description:
              'A capability tier (fast / balanced / powerful / frontier — the primary vocabulary), a role, ' +
              'or a specific model id for one exact model. Omit it to use the default tier set in Settings → Models.',
          },
          backend: {
            type: 'string',
            minLength: 1,
            description:
              'Backend registry id to run a specific model id on. Only needed when the id is configured on more ' +
              'than one backend — that spawn is refused MODEL_AMBIGUOUS, which lists them.',
          },
          resume: {
            type: 'string',
            description:
              'Optional sessionId to resume (vs. spawning a fresh session). When the session is ' +
              'playbook-tracked, its recorded playbook + stage are recovered too, alongside the project + ' +
              'worktree above: a resume re-attaches a worker where it already is, so it enters no stage and the ' +
              'entered-stage checks (`needs`, spawnability, capacity) do not apply. A resume with no ' +
              '`model` comes back on the model it last ran.',
          },
          worktree: {
            type: 'string', minLength: 1,
            description: 'Name of an existing worktree to spawn into. To create a fresh one instead, use createWorktree:true.',
          },
          createWorktree: {
            type: 'boolean',
            description: 'If true, create a fresh worktree off the project\'s HEAD and spawn into it. Takes precedence over worktree. Prefer it for any worker that will modify code.',
          },
          baseWorktree: {
            type: 'string', minLength: 1,
            description: 'Requires createWorktree:true (else refused). Same meaning as create_worktree\'s — see that tool\'s schema.',
          },
          name: {
            type: 'string',
            description: 'Requires createWorktree:true (else refused). Names the new WORKTREE, not the session — see create_worktree\'s schema.',
          },
          debug: { type: 'boolean', description: 'If true, raw CLI traffic is mirrored to .code-conductor/debug/<id>/.' },
          title: { ...TITLE_SCHEMA, description: "The worker session's display title — what set_session_title sets." },
          playbook: {
            type: 'string',
            description: 'Playbook id (list_playbooks / describe_playbook). REQUIRED on a run root — a spawn with no `provenance`. On a non-root spawn it is inherited from the workers named in `provenance`, and on a resume of a playbook-tracked session from that session\'s record; supplying a different one is refused PLAYBOOK_MISMATCH.',
          },
          stage: {
            type: 'string',
            description: 'The playbook stage this worker enters. It must declare spawn_instance in its tools map, else STAGE_NOT_SPAWNABLE — transition-only stages cannot be spawned into. The entered stage supplies both the permission and its entry conditions — describe_playbook shows them. On a resume of a playbook-tracked session it is inherited from that session\'s record instead (the worker enters no stage); supplying a different one is refused PLAYBOOK_MISMATCH.',
          },
          provenance: {
            type: 'object',
            description: '{"<stage>": "<sessionId>"} naming the workers that satisfy the entered stage\'s `needs`. Absent ⇒ this spawn starts a new run. sessionId prefixes are accepted, like everywhere else.',
          },
        },
        required: [],
      },
      audience: 'conductor',
      handler: h.spawnInstance,
    },
    {
      name: 'adopt_session',
      description:
        'Take over a live session as your worker, as if you had spawned it: you are woken when its turns end, ' +
        'including one already running. Use it only when the user hands you the session. From then on cc no ' +
        'longer brings the session back by itself after a cc restart or a usage limit: it stays stopped, with ' +
        'its transcript kept, until you or the user resume it.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'The live session to take over.' },
        },
        required: ['sessionId'],
      },
      audience: 'conductor',
      handler: h.adoptSession,
      annotations: { idempotentHint: true },
    },
    {
      name: 'send_prompt',
      description:
        'Send a user turn to a running instance. ' +
        'A mid-turn send_prompt steers a worker in flight rather than waiting out its turn. ' +
        'A send you cannot yet see in the worker\'s transcript has not failed — never re-send. ' +
        'The result carries `humanPrompts` (oldest first, ' + fmt('quoted and truncated', 'each whole') + ') only when the human has prompted ' +
        'this worker directly since its last wake to you — your send joined or followed a turn they started; ' +
        'check it does not contradict them.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Worker sessionId.' },
          text: { type: 'string' },
          idleTimeoutSeconds: { ...IDLE_TIMEOUT_SECONDS_PROP },
          stage: {
            type: 'string',
            description: 'The playbook stage this prompt puts the worker in — always carry it. Equal to the worker\'s current stage ⇒ a self-edge (an ordinary follow-up prompt), always legal. Different ⇒ a transition, checked against the playbook\'s edge set: TRANSITION_ILLEGAL if there is no such edge, or if the edge\'s `via` (describe_playbook) names a tool other than send_prompt, which must drive it instead.',
          },
          provenance: {
            type: 'object',
            description: '{"<stage>": "<sessionId>"} satisfying the DESTINATION stage\'s `needs` when `stage` names a transition. A stage\'s entry conditions apply however it is entered, by spawn or by transition, so a transition into a stage that declares `needs` must supply them here. Ignored on a self-edge (entering the stage you are already in re-checks nothing). sessionId prefixes are accepted.',
          },
          forward: {
            type: 'object',
            description: '{sessionId:"<worker sessionId>"} — inject that worker\'s recent output into this prompt verbatim, server-side: it reaches the worker unedited and never enters your context. The payload is a whole default get_recent_messages selection, framed as context-only — you cannot trim or reorder it. Your `text` is placed LAST, after the forwarded block, as the instruction. The source need not still be live; sessionId prefixes are accepted for a live source only. Use it for output you pass on intact (a research dump, findings); a judged subset stays your own text.',
          },
          ...(format === 'json' ? { plugin: {
            type: 'string', pattern: SLUG_RE.source, maxLength: SLUG_MAX,
            description: 'For plugin backends: your plugin id. Marks the message as the plugin\'s, not the user\'s own.',
          } } : {}),
        },
        required: ['sessionId', 'text'],
      },
      audience: 'conductor',
      handler: h.sendPrompt,
    },
    {
      name: 'set_mode',
      description:
        'Switch a running instance\'s permission mode at runtime via control_request.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Worker sessionId.' },
          mode: { type: 'string', enum: VALID_MODES },
        },
        required: ['sessionId', 'mode'],
      },
      audience: 'conductor',
      handler: h.setMode,
      annotations: { idempotentHint: true },
    },
    {
      name: 'approve_plan',
      description:
        'Approve a worker\'s plan: flips the instance to bypassPermissions and sends the canonical approval ' +
        'prompt as a normal user turn. Mirrors the UI\'s Approve & Implement button — use this rather than ' +
        'driving set_mode + send_prompt by hand. Optional `feedback` is appended to the approval message. ' +
        'May carry `humanPrompts` (see send_prompt). The worker stays in bypassPermissions afterwards: before a ' +
        'substantial follow-up you want to review, set_mode it back to plan; let a small one code.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Worker sessionId of the worker whose plan you\'re approving.' },
          feedback: { type: 'string', description: 'Optional additional notes appended to the approval message.' },
          idleTimeoutSeconds: { ...IDLE_TIMEOUT_SECONDS_PROP },
        },
        required: ['sessionId'],
      },
      audience: 'conductor',
      handler: h.approvePlan,
    },
    {
      name: 'reject_plan',
      description:
        'Reject a worker\'s plan and ask for refinement. The instance stays in plan mode; the worker will ' +
        'produce a revised plan in its next turn. `feedback` is recommended — without it the worker has no ' +
        'guidance for what to change. May carry `humanPrompts` (see send_prompt).',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Worker sessionId of the worker whose plan you\'re rejecting.' },
          feedback: { type: 'string', description: 'What you want the worker to change. Strongly recommended.' },
          idleTimeoutSeconds: { ...IDLE_TIMEOUT_SECONDS_PROP },
        },
        required: ['sessionId'],
      },
      audience: 'conductor',
      handler: h.rejectPlan,
    },
    {
      name: 'answer_question',
      description:
        'Answer a worker\'s AskUserQuestion with a STRUCTURED answer — the same answer text the UI ' +
        'question card sends. Use this rather than a free-text ' +
        'send_prompt when a get_recent_messages message has `questionCount` set (the questions themselves are ' +
        'rendered in that message\'s body, fenced with "--- questions ---" and 1-based numbered). `answers` is ' +
        'aligned by index to those SAME server-side pending questions — 0-based, so body question N is answers[N-1] ' +
        '— each entry is { option } for single-choice, { options: [...] } for multiSelect, ' +
        '{ text } for a custom typed answer, or {} to skip — with an optional `note` on option/options. ' +
        'A pending question does not mean the worker is idle. ' +
        'May carry `humanPrompts` (see send_prompt).',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Worker sessionId whose question you\'re answering.' },
          answers: {
            type: 'array',
            description: 'One entry per pending question, 0-based array index aligned to the body\'s 1-based ' +
              '"--- questions ---" numbering (question 1 → answers[0], question 2 → answers[1], etc).',
            items: {
              type: 'object',
              properties: {
                option: { type: 'string', description: 'The chosen option\'s label exactly as the questions block renders it, byte-for-byte — suffixes such as " (Recommended)" included (single-choice question).' },
                options: { type: 'array', items: { type: 'string' }, description: 'The chosen options\' labels, each exactly as rendered, byte-for-byte (multiSelect question).' },
                text: { type: 'string', description: 'Custom free-text answer (overrides option/options).' },
                note: { type: 'string', description: 'Optional note appended to an option/options answer.' },
              },
            },
          },
          idleTimeoutSeconds: { ...IDLE_TIMEOUT_SECONDS_PROP },
        },
        required: ['sessionId', 'answers'],
      },
      audience: 'conductor',
      handler: h.answerQuestion,
    },
    {
      name: 'set_idle_timeout',
      description:
        'Shorten the HEARTBEAT window on one of your sessions. It re-arms a heartbeat that is ' +
        'already running; `armed:true` in the result means a wake from the target was pending and its live ' +
        'heartbeat was re-armed.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Worker sessionId.' },
          timeoutSeconds: {
            type: 'integer',
            minimum: 1,
            maximum: DEFAULT_SUBSCRIBE_TIMEOUT_SECONDS,
            description: 'Heartbeat window in whole seconds.',
          },
        },
        required: ['sessionId', 'timeoutSeconds'],
      },
      audience: 'conductor',
      handler: h.setIdleTimeout,
      annotations: { idempotentHint: true },
    },
    {
      name: 'set_session_title',
      description:
        'Name your own session: sets the display title that the sidebar, the session header and list_sessions ' +
        'show in place of your first prompt. Choose a short phrase that tells this session apart from others ' +
        'running at the same time. The title is kept across restart, resume and renew_session, so set it once ' +
        'and again only when your task changes.',
      inputSchema: {
        type: 'object',
        properties: {
          title: TITLE_SCHEMA,
        },
        required: ['title'],
      },
      audience: 'all',
      handler: h.setSessionTitle,
      annotations: { idempotentHint: true },
    },
    {
      name: 'notify_conductor',
      description:
        'Tell your conductor something while you keep working: it gets the message now, and your turn goes on ' +
        'without a reply. Use it for news that would change what your conductor does before your turn ends. ' +
        'Not for your final result, which your turn end delivers, and not for a decision you are blocked on: ' +
        'use AskUserQuestion. `held` counts conductors that cannot take a message right now; it is queued for ' +
        'them, so do not send it again.',
      inputSchema: {
        type: 'object',
        properties: {
          message: NOTIFY_MESSAGE_SCHEMA,
        },
        required: ['message'],
      },
      audience: 'all',
      handler: h.notifyConductor,
    },
    {
      name: RENEW_SESSION_TOOL,
      description:
        'Without `sessionId`: renew your OWN session. Hand off a self-authored summary; code-conductor then ' +
        'clears your accumulated context in place — SAME session process, fresh conversation (a managed ' +
        '/clear, not a restart) — and seeds the cleared session with your summary (plus a server-generated ' +
        'block of live instance/subscription state) as its first turn. ' +
        'With `sessionId`: ask THAT worker to renew itself the same way — it writes its own summary. ' +
        'When to use: after landing and cleaning up a job, when history about finished work is dead weight ' +
        'taxing every future turn — renew at lifecycle seams, not because context is "full". ' +
        'Before renewing yourself: flush durable lessons to wherever you keep them (the summary carries ' +
        'operational state, not knowledge), name your plan file\'s path in the summary if you keep one, and ' +
        'tell the user (e.g. "renewing; workers X, Y still live"). ' +
        'The clear happens when your CURRENT turn ends: after calling this on yourself, end your turn WITHOUT ' +
        'starting new work — anything you do after this call is discarded by the clear. Your summary (plus the ' +
        'appended mechanical state block) is the ONLY thing carried across, so write everything the fresh ' +
        'session needs. ' +
        'Caller identity is taken from the MCP URL, so this only works for a code-conductor-managed instance. ' +
        'It stays valid across repeated renewal, so a long-lived session can renew more than once.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            description: 'Worker sessionId to ask for a renewal. Omit to renew your own session.',
          },
          summary: {
            type: 'string',
            minLength: 1,
            description:
              'The handoff summary, seeded as the first user turn of the cleared session (the server appends ' +
              'a mechanical state block after it — do not re-enumerate live instances yourself, carry intent ' +
              'and meaning instead). ' + RENEW_SUMMARY_TEMPLATE,
          },
          directive: {
            type: 'string',
            description: 'With `sessionId`: what that worker should be sure to capture in the summary it writes.',
          },
          followUp: {
            type: 'string',
            description: 'With `sessionId`: its next job, fenced into its reseed — one call instead of a renewal request plus a separate send_prompt.',
          },
        },
      },
      audience: 'all',
      handler: h.renewSession,
    },
    {
      name: 'prune_session',
      description:
        'Shrink a worker\'s context deterministically and at zero token cost: rewrite its transcript with ' +
        'old tool outputs, oversized tool inputs and thinking replaced by size stubs, then respawn that ' +
        'worker against the pruned copy. No LLM pass and no summary — where `renew_session` asks the worker ' +
        'to write its own handoff and starts a turn, this keeps the conversation itself and comes back IDLE ' +
        'with nothing seeded, so you send the next prompt. ' +
        'When to use: a worker that must keep its recent working state, where only its older payloads are ' +
        'dead weight. ' +
        'The worker\'s own prompts and prose answers are never touched. ' +
        'One cost to weigh: a pruned file read re-arms the CLI\'s read-before-edit guard, so the worker may ' +
        'owe one re-Read before its next edit.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Worker sessionId.' },
          keepLatestTurns: {
            type: 'integer', minimum: 0, default: 1,
            description: 'Newest turns left verbatim. 0 prunes every turn including the newest; '
              + 'more than the session has prunes nothing.',
          },
          pruneThinking: {
            type: 'boolean', default: true,
            description: 'Stub thinking in EVERY turn, not just the pruned ones — thinking staleness is '
              + 'categorical, not temporal.',
          },
          inputMode: {
            type: 'string', enum: ['truncate', 'minimal'], default: 'truncate',
            description: 'truncate: keep the first 500 chars of a long tool-input value. '
              + 'minimal: replace any value over 80 chars with a size marker.',
          },
        },
        required: ['sessionId'],
      },
      audience: 'conductor',
      handler: h.pruneSession,
      annotations: { destructiveHint: true },
    },
    {
      name: 'interrupt_turn',
      description: 'Stop the current turn of a running instance. Default (soft) arms a deferred abort: it fires at the next output boundary — nothing mid-stream, every dispatched tool returned — so partial output and finished tool work are preserved. Returns interrupting:true meaning ARMED, not stopped, and the boundary wait is UNBOUNDED — a long-running tool call defers it indefinitely, which is why the soft tier leaves your wake armed and the heartbeat keeps pinging until the turn really ends. Pass force:true to abort immediately, discarding in-progress work: that also CLEARS your pending wake on the target and delivers none, since the turn_end it produces is one you caused rather than the worker finishing. A second heartbeat after a soft interrupt is your signal to escalate to force:true. Only YOURS: a worker can have several owners, and any other conductor waiting on it is woken at that turn_end and told the turn was INTERRUPTED with partial output.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Worker sessionId.' },
          force: { type: 'boolean', default: false, description: 'true = abort now; omitted/false = abort at the next output boundary' },
        },
        required: ['sessionId'],
      },
      audience: 'conductor',
      handler: h.interruptTurn,
    },
    {
      name: 'kill_instance',
      description: 'Terminate a running worker subprocess and remove it from the manager. ' +
        'LIVE-only: addresses the worker by sessionId and only acts on a running instance.',
      inputSchema: {
        type: 'object',
        properties: { sessionId: { type: 'string', description: 'Worker sessionId.' } },
        required: ['sessionId'],
      },
      audience: 'conductor',
      handler: h.killInstance,
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    {
      name: 'create_worktree',
      description:
        'Create a fresh git worktree off the project\'s current HEAD without spawning an instance — rarely ' +
        'needed: usually you want spawn_instance({createWorktree:true}). ' +
        'Use spawn_instance({worktree:<name>}) afterwards to attach an agent to it.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string' },
          baseWorktree: {
            type: 'string', minLength: 1,
            description:
              'Base the new worktree on this existing worktree of the project instead of the project\'s HEAD, ' +
              'so it syncs against and merges into that worktree — how a multi-task feature integrates as a unit ' +
              'before landing. Chains are allowed to any depth, but a base can neither sync nor merge while anything ' +
              'descends from it — land and delete a chain leaf-first.',
          },
          name: {
            type: 'string',
            description:
              'Name for the NEW worktree, slugified into its branch (code-conductor/<slug>) and directory. ' +
              'Omitted ⇒ a random short id. Worth setting for a worktree others will be based on, whose branch ' +
              'is read in git log long after it is created.',
          },
          lock: {
            type: 'boolean',
            description:
              'true ⇒ create it already locked, exactly as if the user had locked it: merging it and deleting it ' +
              '(even with force) are refused WORKTREE_LOCKED, and no tool unlocks it — only the user can, from the cc UI. ' +
              'For a worktree that must never be landed or retired by an agent. Omitted ⇒ unlocked.',
          },
        },
        required: ['project'],
      },
      audience: 'conductor',
      handler: h.createWorktree,
    },
    {
      name: 'delete_worktree',
      description:
        'Remove a worktree (git deregister + branch delete + dir sweep). Refuses if a live instance ' +
        'is attached, the working tree is dirty, or another worktree is based on this one ' +
        '— unless force:true, which kills any attached instance and deletes the branch its children are based on. ' +
        "The project's pre-worktree-delete.sh runs before removal; if it fails the delete is refused " +
        'PRE_DELETE_HOOK_FAILED, even with force. The result carries preWorktreeDelete.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string' },
          worktree: { type: 'string', minLength: 1 },
          force: { type: 'boolean' },
        },
        required: ['project', 'worktree'],
      },
      audience: 'conductor',
      handler: h.deleteWorktree,
      annotations: { destructiveHint: true },
    },
    {
      name: 'sync_worktree',
      description:
        'Bring a worktree up to date with its base branch — server-side fast-forward when possible, ' +
        'otherwise an automatic `git rebase --rebase-merges`. Returns immediately and never prompts a ' +
        'worker. Actions already-in-sync / fast-forwarded / rebased mean it landed; commit-required ' +
        '(the worktree is behind AND has uncommitted changes, so no rebase can even start) and ' +
        'rebase-conflict (the rebase was attempted and ' +
        'aborted, leaving the worktree clean and untouched) are successful measurements, not failures — ' +
        'both are ok:true and carry branch, baseBranch, baseSha, ahead, behind and a ready-to-send ' +
        'rebasePrompt.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Parent project holding the worktree.' },
          worktree: { type: 'string', minLength: 1, description: 'Worktree name (see list_worktrees).' },
        },
        required: ['project', 'worktree'],
      },
      audience: 'conductor',
      handler: h.syncWorktree,
    },
    {
      name: 'merge_worktree',
      description:
        'Merge a worktree\'s branch into its parent repo with a real merge commit (--no-ff), then ' +
        'fast-forwards the worktree\'s own branch onto that merge commit so the same worktree stays ' +
        'mergeable again later. WORKTREE_HAS_DEPENDENTS is about the worktree ' +
        'being merged, never the one being merged INTO: merging a task into a feature succeeds while the ' +
        'feature still has other tasks based on it. On success the result also carries postWorktreeMerge: the ' +
        'report of the project\'s post-worktree-merge.sh, run in the merge target after the merge landed, shaped ' +
        'like postWorktreeCreate. A hook failure, timeout or skip never changes ok — the merge has landed either way.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Parent project holding the worktree.' },
          worktree: { type: 'string', minLength: 1, description: 'Worktree name (see list_worktrees).' },
          allowDirty: { type: 'boolean', description: 'Merge even though the worktree has uncommitted/untracked changes (they will not be included in the merge commit).' },
        },
        required: ['project', 'worktree'],
      },
      audience: 'conductor',
      handler: h.mergeWorktree,
      annotations: { destructiveHint: true },
    },
    {
      name: 'list_workspaces',
      description:
        'List every workspace — both registered (in the central store\'s workspaces.json) ' +
        'and derived (referenced by any project\'s `workspace` field).',
      inputSchema: { type: 'object', properties: {}, required: [] },
      audience: 'all',
      handler: h.listWorkspaces,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'enumerate_remotes',
      requires: 'remoteSystems',
      description:
        'Ask registered Systems which remoteIds (named targets) their providers are configured to route to'
        + fmt(', as PLAIN TEXT (this tool returns no JSON). One block per System: its id and label, whether it is '
          + 'enumerable, then its remoteIds or the reason it is not enumerable or why enumeration failed.',
        '. Each System reports its `state`: `listed` with its remoteIds, or `not-enumerable` / `failed` with a reason.')
        + ' `system` names one registry id; omit it for every '
        + 'registered System, `local` included (never enumerable — cc\'s own machine has no named remotes). A System whose '
        + 'provider does not advertise remote listing is reported ' + fmt('NOT ENUMERABLE', '`not-enumerable`') + ', never as having no remotes — its Remote '
        + 'is named by hand; a failed enumeration is reported per System with its reason, never as an empty list. '
        + 'A listed id is configured, not necessarily reachable, and an '
        + 'unlisted one is not necessarily refused. Unlike a plugin tool that lists one provider\'s own records, this asks '
        + 'every System through cc\'s provider protocol and returns only the remoteIds a project\'s Remote field takes.',
      inputSchema: {
        type: 'object',
        properties: {
          system: { type: 'string', minLength: 1, description: 'A system registry id; omit for every registered System.' },
        },
        required: [],
      },
      audience: 'all',
      handler: h.enumerateRemotes,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'create_workspace',
      description:
        'Register a workspace name so it appears in the sidebar even before any project joins it. ' +
        'Idempotent — calling on an existing name is a no-op (added:false).',
      inputSchema: {
        type: 'object',
        properties: {
          // minLength/maxLength are subsumed by the pattern but kept: they are
          // checked first, so a too-short/too-long name gets a length-specific
          // message instead of a bare pattern dump. The pattern is tested
          // against the UNTRIMMED argument, so " CC-Dev " is refused here,
          // whereas validateWorkspace's trim still accepts it via
          // set_project_workspace — deliberate, so this tool's stated rule is
          // literally true of what it accepts.
          name: {
            type: 'string',
            minLength: 1,
            maxLength: 40,
            pattern: '^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,39}$',
            description: 'Workspace name. See minLength/maxLength/pattern on this property.',
          },
        },
        required: ['name'],
      },
      audience: 'conductor',
      handler: h.createWorkspace,
      annotations: { idempotentHint: true },
    },
    {
      name: 'delete_workspace',
      description:
        'Remove a workspace from the registry and clear the `workspace` field on every project ' +
        'that currently points at it. The projects themselves are untouched; they fall back to ' +
        'unassigned.',
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      },
      audience: 'conductor',
      handler: h.deleteWorkspace,
      annotations: { idempotentHint: true },
    },
    {
      name: 'rename_workspace',
      description:
        'Atomically rename a workspace: rewrites every member project\'s `workspace` field and ' +
        'swaps the entry in the registry. No-op (renamed:false) when old and new names match.',
      inputSchema: {
        type: 'object',
        properties: {
          oldName: { type: 'string' },
          newName: { type: 'string' },
        },
        required: ['oldName', 'newName'],
      },
      audience: 'conductor',
      handler: h.renameWorkspace,
      annotations: { idempotentHint: true },
    },
    {
      name: 'set_project_workspace',
      description:
        'Assign a project to a workspace, or clear the assignment with workspace:null (or ""). ' +
        'Non-null values are auto-registered so a freshly-named workspace appears in ' +
        'list_workspaces immediately. Refuses the hidden `.conduct` project.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string' },
          workspace: {
            type: ['string', 'null'],
            description: 'Target workspace name, or null/empty-string to clear the assignment.',
          },
        },
        required: ['project'],
      },
      audience: 'conductor',
      handler: h.setProjectWorkspace,
      annotations: { idempotentHint: true },
    },
    {
      name: 'set_project_remote',
      requires: 'remoteSystems',
      description:
        'Change WHICH TARGET of its system a project is on, or clear it back to the provider\'s own '
        + 'default with remoteId:null (or ""). One registered system can serve many targets (ten '
        + 'containers behind one docker provider), and the target is chosen per project. '
        + 'A permitted change removes nothing local: a worker reads the project\'s tree through the '
        + 'union mount at its real path on the system, so there is no cc-owned copy of the old target '
        + 'to go stale.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string' },
          remoteId: {
            type: ['string', 'null'],
            description: 'The target on the project\'s system, or null/empty-string to fall back to the provider\'s default target.',
          },
        },
        // REQUIRED, so OMITTING it is a validation failure rather than a silent
        // clear. Clearing is an explicit act — this tool's description says so —
        // and `{project}` with no target named is the shape a caller reaches by
        // accident. An explicit null (or "") still clears.
        required: ['project', 'remoteId'],
      },
      audience: 'conductor',
      handler: h.setProjectRemote,
      annotations: { idempotentHint: true },
    },
    {
      name: 'create_project',
      description:
        'Create a new empty project under ~/project/<name>, or at `systemPath` on a registered `system`. '
        + 'Seeds CLAUDE.md with @CONVENTIONS.md and ' +
        'writes that CONVENTIONS.md, carrying the workspace-wide conventions. ' +
        'First call list_project_conventions, choose the subset that fits the project (e.g. skip ' +
        'Testing for docs-only, Design for non-code), confirm the picks with the user via a multi-select ' +
        'AskUserQuestion — naming any hasScaffold:true pick\'s one-time setup ("this one also sets up X — ' +
        'include it?") — and pass the chosen slugs as `conventions`. Each carries a fragment (composed into ' +
        'CONVENTIONS.md) and/or a one-time scaffold directive: a picked convention flagged hasScaffold:true ' +
        'composes a setup directive that is RETURNED as this tool\'s `scaffold` field (empty when none), which ' +
        'YOU fold into your FIRST send_prompt to the project\'s first worker, combined with your own scoping ' +
        '(it is never auto-sent).',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', pattern: '^[a-zA-Z0-9._-]+$', description: 'Project name. Must match ^[a-zA-Z0-9._-]+$ and must not start with "." — dot-leading names are reserved for orchestrator-managed state and are refused at registration.' },
          conventions: {
            type: 'array',
            items: { type: 'string' },
            description: 'Slugs of project conventions to attach — call list_project_conventions to discover available slugs. Each appends its CLAUDE.md fragment (if any) and, when hasScaffold:true, contributes to the returned `scaffold` directive.',
          },
          noProjectConventions: {
            type: 'boolean',
            description: 'true records that this project deliberately uses no project conventions (refused together with a non-empty `conventions`) — pass it when none fits or the user declines them all. Omitting both leaves the choice unrecorded.',
          },
          system: { type: 'string', description: 'Create the project on this registered system instead of under the projects root. Requires systemPath.' },
          remoteId: { type: 'string', description: 'Which TARGET of `system` to place it on, when that system serves more than one. Omit for the provider\'s own default target. Requires `system`. Refused SYSTEM_NO_REMOTES if the provider does not serve named targets, REMOTE_NOT_FOUND if it does not serve this one.' },
          systemPath: { type: 'string', description: 'Absolute path on `system` to create the project at. Required with `system`, refused without it.' },
        },
        required: ['name'],
      },
      audience: 'conductor',
      handler: h.createProject,
    },
    {
      name: 'adopt_project',
      description:
        'Adopt an EXISTING directory that already lives on disk as a project, by absolute path. Nothing ' +
        'is copied or moved: cc records where it is and every project tool then works on the directory ' +
        'in place. NESTING UNDER THE PROJECTS ROOT IS LEGAL — a container directory there can hold ' +
        'projects at any depth, and only the ones adopted are projects. ' +
        "A plain non-git directory is fine — it becomes an ordinary " +
        "non-git project. Afterwards the project's path is the target's REAL path (symlinks " +
        'resolved), which is what list_projects reports. ' +
        'WRITES INTO THE TARGET, kept out of git: `CONVENTIONS.md` (cc-owned, overwritten) and an ' +
        '`@CONVENTIONS.md` line prepended to `CLAUDE.local.md` (none when `CLAUDE.md` already has one). ' +
        'In a git target cc lists both in `info/exclude` and, when no post-worktree-create hook exists ' +
        'in-tree or in the store, seeds an excluded `.code-conductor/post-worktree-create.sh` that links ' +
        'the conventions into new worktrees. ' +
        "`worktreeWiring.status: 'skipped'` names the existing hook instead: worktree sessions load no " +
        'conventions until it symlinks `CLAUDE.local.md` and `CONVENTIONS.md` to `$CC_PARENT_PATH/CONVENTIONS.md`. ' +
        'A path identifies a tree only together with its (system, remoteId), so the same path on two ' +
        'targets of one system is two adoptable trees. ' +
        'Deleting an adopted project only deregisters it; the directory itself is never touched. ' +
        "`conventions`/`noProjectConventions` work as on create_project, returned `scaffold` included; given, they replace the target's CONVENTIONS.md selection, omitted they keep it.",
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', pattern: '^[a-zA-Z0-9._-]+$', description: 'Project name cc will know the directory by. Must match ^[a-zA-Z0-9._-]+$ and must not start with ".".' },
          path: { type: 'string', description: 'Absolute path to the existing directory to adopt — on `system` when one is given, else on cc\'s own machine.' },
          system: { type: 'string', description: 'Adopt a tree living on this registered system. The path is then validated there, and cc records the placement.' },
          remoteId: { type: 'string', description: 'Which TARGET of `system` the tree is on, when that system serves more than one. Omit for the provider\'s own default target. Requires `system`.' },
          onStaleRecord: {
            type: 'string',
            enum: ['relocate', 'replace'],
            description: 'What to do when the name is held by a record whose path no longer exists '
              + '(the PROJECT_EXISTS_STALE refusal). `relocate` repoints that record at this target and '
              + 'keeps its stored state (attachments, debug captures, worktree registrations); `replace` '
              + 'discards that state and registers the target afresh. Omit to be refused with the counts.',
          },
          conventions: { type: 'array', items: { type: 'string' } },
          noProjectConventions: { type: 'boolean' },
        },
        required: ['name', 'path'],
      },
      audience: 'conductor',
      handler: h.adoptProject,
    },
    {
      name: 'list_project_conventions',
      description:
        'List the available project conventions that can be ' +
        'passed to create_project\'s `conventions` param. Built-in seeds have builtin:true and are read-only; ' +
        'custom conventions (builtin:false) are managed via the Settings → Conventions → Project panel; ' +
        'enabled-plugin conventions have namespaced <plugin-id>/<slug> slugs. hasScaffold:true means picking it ' +
        'also triggers a one-time setup directive returned as create_project\'s `scaffold` field.',
      inputSchema: { type: 'object', properties: {}, required: [] },
      audience: 'all',
      handler: h.listProjectConventions,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'list_conductor_conventions',
      description:
        'List the conductor conventions composed into ' +
        "the conductor's system prompt. Built-in seeds have builtin:true; custom conventions (builtin:false) and the " +
        'enabled selection are managed via the Settings → Conventions → Conductor panel. The always-on core ' +
        'is not listed here.',
      inputSchema: { type: 'object', properties: {}, required: [] },
      audience: 'all',
      handler: h.listConductorConventions,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'list_playbooks',
      description:
        'List the available playbooks — the declarative workflow graphs a worker can be bound to. ' +
        '`errors` lists definitions REJECTED at load time — ' +
        'check it when a playbook you authored does not appear. `entryStages` are the stages a run may ' +
        'start in; `spawnableStages` are every stage a worker can be created directly in (the rest are ' +
        'transition-only). Built-ins ship in-repo; author your own as JSON under ' +
        '<projectsRoot>/.code-conductor/playbooks/; enabled plugins contribute more, ids ' +
        '`<plugin-id>/<slug>`, with `plugin` naming the owner. Call describe_playbook for a graph.',
      inputSchema: { type: 'object', properties: {}, required: [] },
      audience: 'all',
      handler: listPlaybooks,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'describe_playbook',
      description:
        'The full graph of one playbook. ' + fmt('Returns PLAIN TEXT (no JSON). ', '') +
        'Per stage, `needs` names WORKERS that must exist for the stage to be entered, ' +
        fmt('each rendered `<stage>@<liveness> in <stages>`: ', 'each {stage, liveness, position}: ') +
        'the stage that worker must have PASSED THROUGH (and the key you ' +
        'pass its sessionId under), whether it must still be running (live / retired / any), and which ' +
        'stages it may be in NOW. `tools` governs YOUR calls that address a worker in that stage: it maps a tool to allow / ' +
        'deny / ' + fmt('pin {json}', '{pin: {…}}') + ' of enforced argument values — a `*` entry is the fallback for every ' +
        'tool the stage does not name, and with no `*` an unnamed tool is allowed — except ' +
        'spawn_instance, which fails closed: a stage must name it to be spawnable, and a `*` does not ' +
        'confer that. `workerTools` does the same for the worker\'s OWN calls (subagents included, checked live): ' +
        'tool-name patterns (`*` the only wildcard) to allow / deny, the most specific match winning, with the same `*` ' +
        'fallback and default allow; AskUserQuestion and ExitPlanMode are never denied. `workers` is the ' +
        'stage\'s capacity for live workers of one run: `one` refuses a second, `many` permits ' +
        'several live at once. Each stage also reports `spawnable`, the per-stage form of ' +
        'list_playbooks\' `spawnableStages`. On an edge, `via` is the tool that drives it and the ' +
        'ONLY tool that can.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Playbook id, as listed by list_playbooks.' } },
        required: ['id'],
      },
      audience: 'all',
      handler: h.describePlaybook,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'playbook_state',
      description:
        'Where a run actually is, and what it may legally do next — the insight + backtrack surface. ' +
        'Two shapes, chosen by whether you pass sessionId. WITH sessionId: ' +
        '{tracked, worker, run, nextMoves, history, historyTruncated, enforcement}, where `worker` ' +
        'carries {stage, stageHistory (stage changes, never a repeat), provenance, live, runRoot}, `run` is {root, members} (the connected ' +
        'component over `provenance` edges), `nextMoves` is every outgoing edge as ' +
        '{to, via, ok, code?, reason?} — each ANSWERED BY THE SAME CHECK THAT ENFORCES, so a move ' +
        'reported ok:false comes back with the exact code and reason you would get for attempting it — ' +
        'and `history` is the run\'s event-log rows — `call` (one per governed call, with `outcome`; `bind`/`move` ' +
        'when it bound or moved a worker), `session` (start/resume/exit) and your own `config` (enforcement) rows; ' +
        'no turn or wake rows — oldest-first' + fmt(' (capped; see historyTruncated)', '') + '. ' +
        'Each move is evaluated as the BARE call, with no `provenance` supplied, so an edge into a stage ' +
        'that declares `needs` reads ok:false (NEEDS_UNSATISFIED) even when a satisfying worker exists ' +
        '— the `reason` names what to pass and which workers of the run satisfy it, or that none does. ' +
        'WITHOUT sessionId: {tracked:false, runs, enforcement} — every run at once. ' +
        'An untracked worker is a normal {tracked:false} answer, not a refusal. ' +
        'Note the no-argument form names no worker, so it is never subject to a stage\'s tool policy: ' +
        'use it if a stage denies the targeted form.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            description: 'Optional. Worker sessionId (a prefix is fine) to report one run. Omit for every run.',
          },
        },
        required: [],
      },
      audience: 'all',
      handler: h.playbookState,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'get_recent_messages',
      description:
        'Return the most recent assistant message(s) from an instance. ' +
        '`promptedBy:"human"` marks a message whose turn the human prompted directly; absent = conductor-sent or unknown. ' +
        '`blocks` is present only when non-text blocks exist and contains only `tool_use` and ' +
        '`thinking` entries — text content is fully represented by `text` and is not duplicated ' +
        'in `blocks`; ExitPlanMode and AskUserQuestion tool_use blocks are likewise not duplicated ' +
        'in `blocks[]` when their content is represented in the message body ' + fmt('(see OUTPUT)', '(its `text`)') + '. ' +
        '`planPath` (string) is the plan document\'s path when a ' +
        'file backs the plan — prefer handing that path on rather than copying the text, or ' +
        'send_prompt({forward}) relays the whole message verbatim. ' +
        'By default, messages are returned when they have text, narration, a plan, or questions — ' +
        'tool-call-only messages with none of those are excluded. NARRATION — a thinking block Claude sends straight after a ' +
        'redacted one as a progress note — is never in `blocks[]` and needs no flag: it is always in the body ' +
        fmt('(see OUTPUT)', '(its `text`)') + '. ' +
        'Never false-empty: messages the in-memory ring evicted are read back from the on-disk session transcript. ' +
        'A RETIRED session (no running process) is served wholly from that transcript, reported as ' +
        'source:"disk" with retained:{firstSeq:0, lastSeq:-1, trimmed:false}. ' +
        fmt('OUTPUT: a compact-JSON metadata block (content[0]) oldest-first, PLUS one raw, un-escaped text block per message (content[k+1] is ' +
          'messages[k]\'s body: ',
        'Messages are oldest-first; each one\'s `text` is its body: ') +
        'its prose (if any) plus a "--- narration ---" section (the worker\'s progress note, not its answer), a "--- plan ---" (or "--- plan · saved to <path> ---") or a "--- questions ---" fenced section when the ' +
        'turn produced one, in the order those blocks actually occurred' +
        fmt(' — UNLESS more than one message is returned, in ' +
          'which case each body is prefixed with "--- message i/N · msgId · textChars chars ---")', '') +
        '. `omittedToolOnly` counts ' +
        'recent tool-call-only messages excluded by the default filter (on a LIVE session the agent is active even when ' +
        'messages[] is empty; on a RETIRED session neither it nor `hint` means activity); `hint` explains a short/empty result. ' +
        fmt('Large message text is capped (textTruncated), and so is the whole ' +
          'result: over one MCP result\'s budget, text, narration (narrationTruncated), plan (planTruncated), questions (questionsTruncated) and block ' +
          'inputs are cut shorter, then the ' +
          'oldest messages are dropped (omittedForBudget + hint) — a plan/questions message last; ' +
          '`blocks[].input` is a per-ARGUMENT descriptor — each argument up to a few hundred bytes ' +
          '(`TOOL_ARG_VALUE_CAP`) rides verbatim, so pointers like `file_path`, a command or a pattern ' +
          'survive, while a larger one is replaced by an `[omitted: …]` marker and the block carries ' +
          '`inputTruncated:true`. To read an omitted argument: `includeToolCalls:true`. ',
        'Text, narration, plan, questions and `blocks[].input` ride whole. ') +
        'DEFAULT-CALL BONDING: on the default call only (no `count` passed), if the last message is plain prose ' +
        'the selection is bonded back to the turn\'s plan/questions message and spans from it through the end ' +
        'of that turn — so a turn whose trailing prose spans several messages still surfaces the plan/questions ' +
        'together with all of it. The walk-back is scoped to the current turn (a plan from an earlier turn is never ' +
        'pulled in), and a message that already carries its own plan/questions is returned alone. Passing an ' +
        'explicit `count` (including `count:1`) disables this and returns exactly that many messages, literally.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Worker sessionId.' },
          count: { type: 'integer', minimum: 1, maximum: 50, default: 1, description: 'Number of recent messages to return (from the filtered set). clamped to the `count` schema\'s [minimum, maximum].' },
          includeToolCalls: { type: 'boolean', default: false, description: 'When true, include tool-call-only messages (no text blocks)' + fmt(' AND emit tool inputs verbatim instead of as per-argument descriptors', '') + '. Default false.' },
          includeThinking: { type: 'boolean', default: false, description: 'When true, include thinking blocks in blocks[]; narration stays in the body either way. Default false.' },
        },
        required: ['sessionId'],
      },
      audience: 'all',
      handler: h.getRecentMessages,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'project_status',
      description:
        'Read-only introspection for a project (or one of its worktrees): top-level file ' +
        'listing, git branch + HEAD subject ' +
        fmt('(or `no commits yet` on an unborn HEAD)', '(`unbornHead` on an unborn HEAD)') + ', '
        + 'uncommitted lines (`git status --porcelain`), ' +
        'recent commits (`git log`), and — for worktrees — mergeStatus (ahead/behind) plus a ' +
        'diff-stat against the base branch.' +
        fmt(' Returns PLAIN TEXT (no JSON), in sections: header, FILES, DIRTY, ' +
          'DIFFSTAT, COMMITS. The dirty list is capped; its header reports both counts and says ' +
          'truncated when it hits the cap.', ''),
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string' },
          worktree: { type: 'string', minLength: 1, description: 'Optional worktree name to scope into.' },
          logLimit: { type: 'integer', default: 20, description: 'Number of recent commits to include. Default 20. 0 disables.' },
        },
        required: ['project'],
      },
      audience: 'all',
      handler: h.projectStatus,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'project_diff',
      description:
        'Return the unified diff of <baseRef>...HEAD in a worktree, PLUS the working tree\'s uncommitted state — ' +
        'judge a worker\'s output on that full result, not just its committed hunks. Start with summary:true: a ' +
        'full diff pulled into context is paid for on every later turn. ' +
        'The supported modes keep this usable at any size: (1) summary:true returns a ' +
        'structured per-file stat {totals, files:[{path,status,oldPath?,additions,deletions,binary}]} instead of a ' +
        'diff' + fmt(', in one JSON block', '') + '; totals always cover the whole change set, and files pages by offset (a file index in ' +
        'this mode) with truncated/nextOffset like diff mode. (2) the diff is paginated by LINE INDEX: each call returns as many whole lines as fit ' +
        fmt('one MCP result', 'the page ceiling (`JSON_DIFF_PAGE_BYTES`)') +
        ' (a single over-long line is cut, lineTruncated:true).' +
        fmt(' In diff mode the OUTPUT is a compact-JSON metadata block (content[0]) ' +
          'PLUS a separate raw, un-escaped diff text block (content[1]);',
        ' In diff mode the diff text is `body`;') +
        ' when truncated, re-call with offset:nextOffset ' +
        'until truncated:false. Mid-file pages re-emit the file/hunk headers so each page parses standalone, and a ' +
        'truncated page lists includedFiles/omittedFiles. Never silently cuts. Staged + unstaged changes vs HEAD ' +
        '(git diff HEAD) are always appended after the committed diff behind a `@@@ uncommitted working tree changes ' +
        '(git diff HEAD) @@@` separator whenever any exist (absent on a clean tree); untracked files never-git-added ' +
        'are always listed in `untracked`. summary:true likewise always includes `ahead` and an ' +
        '`uncommitted:{totals, files, untracked}` section.' +
        fmt(' untracked, uncommitted.files and includedFiles/omittedFiles ' +
          'are capped, flagged <list>Truncated + <list>Total; project_bash\'s git ls-files --others --exclude-standard / ' +
          'git diff --name-status give the full lists.', '') +
        ' `ahead` is the commit count baseRef..HEAD — ahead:0 plus ' +
        'hasUncommittedChanges:true is the signal that nothing will land if you merge_worktree right now.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string' },
          worktree: { type: 'string', minLength: 1 },
          baseRef: { type: 'string', description: 'Optional ref to diff against. Defaults to the worktree\'s baseBranch.' },
          contextLines: { type: 'integer', minimum: 0, maximum: 50, default: 3, description: 'Lines of context around each hunk (per the schema range/default).' },
          summary: { type: 'boolean', default: false, description: 'Return a per-file stat (totals + files[]) instead of a diff.' },
          paths: { type: 'array', items: { type: 'string' }, description: 'Limit the diff (or summary) to these file paths.' },
          offset: { type: 'integer', minimum: 0, default: 0, description: '0-based line index into the diff to start this page at (default 0); in summary mode, a 0-based index into files. Use nextOffset from the previous call to paginate.' },
        },
        required: ['project', 'worktree'],
      },
      audience: 'all',
      handler: h.projectDiff,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'project_bash',
      description:
        'Read-only inspection only: run non-mutating commands (rg/grep/find, git log/diff, wc, jq, ' +
        '…); anything that writes files, installs dependencies, commits, or starts long-lived ' +
        'processes belongs in a spawned worker instead. Run a bash command inside a project or ' +
        'worktree directory, using the exact same shell environment claude\'s own built-in Bash ' +
        'tool uses — the rg/find/grep shims and shell functions/aliases from the captured shell ' +
        'snapshot (cached per claude version); on a project whose `system` is not `local` that ' +
        'snapshot does not apply and the command runs in a plain login shell there. ' +
        fmt('OUTPUT: a compact-JSON metadata block (content[0]) PLUS a separate raw, un-escaped '
          + 'text block (content[1]) carrying ', '`output` is ') +
        'the combined stdout+stderr output, in arrival order. A non-zero ' +
        'exitCode is a normal result, not a tool error. truncated:true means retained output was capped at ' +
        fmt('the bash output cap (`BASH_OUTPUT_CAP`)', 'the safety ceiling (`JSON_BASH_OUTPUT_CAP`)') +
        ' — the command still ran to completion; assume later output ' +
        'beyond the cap was lost, not that the process was killed. ' +
        'outputMayBeIncomplete:true means a background process the command started held the output open ' +
        'after the command exited, so output it wrote later is missing (on POSIX the process is also stopped unless it detached; on Windows it keeps running). ' +
        'On timeout (the only hard kill) the whole process group is killed, exitCode is null, and timedOut:true ' +
        '— except that descendantsMaySurvive:true means only the direct child could be signalled, so what it ' +
        'started may still be running. stdin is not connected — an interactive command hangs until timeout.',
      inputSchema: {
        type: 'object',
        properties: {
          project:  { type: 'string' },
          worktree: { type: 'string', minLength: 1, description: 'Optional worktree name to scope into.' },
          command:  { type: 'string', description: 'The bash command to run.' },
          description: BASH_DESCRIPTION_PROP,
          timeout:  { type: 'integer', minimum: 1, default: 120000, description: 'Timeout in milliseconds; values above the max enforced in `clampBashTimeoutMs` are clamped.' },
        },
        required: ['project', 'command'],
      },
      audience: 'all',
      handler: h.bashProject,
      // No readOnlyHint: doctrine-only — arbitrary bash isn't sandboxed, so a client shouldn't auto-approve it.
    },
    {
      name: 'system_bash',
      requires: 'remoteSystems',
      description:
        'Read-only inspection only, as project_bash. Run a shell command on a REGISTERED SYSTEM ' +
        'addressed directly — no project in play, so a box can be inspected before anything is ' +
        'placed on it. `system` is a registry id and `remoteId` one of its named targets (omit for ' +
        'the provider\'s own default target). list_projects names a project\'s placement only when ' +
        'it is on a NON-LOCAL system; enumerate_remotes lists every registered System and the ' +
        'remoteIds it is configured for, where its provider can say. ' +
        'The command runs in a plain login shell on that system. ' +
        'Output, truncation and timeout behave as in project_bash.',
      inputSchema: {
        type: 'object',
        properties: {
          system:   { type: 'string', description: 'The system registry id. `local` is refused.' },
          remoteId: { type: ['string', 'null'], description: 'Which named target of that system; omit or null for the provider\'s own default target.' },
          command:  { type: 'string', description: 'The shell command to run.' },
          cwd:      { type: ['string', 'null'], description: 'Absolute path ON THAT SYSTEM to run in; omit or null for `/`.' },
          description: BASH_DESCRIPTION_PROP,
          timeout:  { type: 'integer', minimum: 1, default: 120000, description: 'Timeout in milliseconds; values above the max enforced in `clampBashTimeoutMs` are clamped.' },
        },
        required: ['system', 'command'],
      },
      audience: 'all',
      handler: h.bashSystem,
      // No readOnlyHint, for project_bash's reason: doctrine-only — arbitrary
      // bash isn't sandboxed, so a client shouldn't auto-approve it.
    },
    {
      name: 'system_transfer',
      requires: 'remoteSystems',
      description:
        'Copy ONE regular file from one System to another, verbatim (binary-safe), with its rwx permission ' +
        'bits (setuid/setgid/sticky dropped). `from`/`to` are {system, remoteId?, path}: `system` is a registry ' +
        'id and `local` (cc\'s own machine) is accepted on either side; `remoteId` as in system_bash (omit for ' +
        'the provider\'s default target; refused on `local`); `path` is absolute on that system, used verbatim. ' +
        'A source symlink is followed for its bytes; a directory or special-file source is refused, as is one ' +
        'above the per-file cap (`MAX_FILE_BYTES`). The destination\'s parent directories are created and the ' +
        'write is atomic (temp file + rename) — a destination symlink is REPLACED, never written through. ' +
        'move:true deletes the source (a symlink source: the link only) only after the destination is written ' +
        'and re-checked; any failure keeps the source. ' +
        fmt('An expected failure is a normal result',
          'An expected failure is a refusal') +
        ' {ok:false, code, reason, side?, errno?, written?} — written:true means the ' +
        'destination now holds the file and the source was kept.',
      inputSchema: {
        type: 'object',
        properties: {
          from:      { type: 'object', description: 'Source {system, remoteId?, path} — see the tool description.' },
          to:        { type: 'object', description: 'Destination {system, remoteId?, path}.' },
          overwrite: { type: 'boolean', default: false, description: 'Replace an existing destination file or symlink (never a directory).' },
          move:      { type: 'boolean', default: false, description: 'Delete the source after the destination is written and re-checked.' },
        },
        required: ['from', 'to'],
      },
      audience: 'all',
      handler: h.systemTransfer,
      annotations: { destructiveHint: true },
    },
    {
      name: 'project_read',
      description:
        'Read a file from a project or worktree by its project-relative path. Path-traversal ' +
        'guarded.' +
        fmt(' OUTPUT: a compact-JSON metadata block (content[0]) PLUS a separate raw, un-escaped text block (content[1]) carrying the ' +
          'file body.', ' The file\'s contents are `body`.') +
        ' `lineCountExact` is false when the fast byte-capped read may have a partial final line. ' +
        fmt('Metadata includes', 'The result includes') + ' `startLine`/`endLine` when a range is requested or the byte cap cut a line-param read. Binary files come back as a ' +
        'base64 body with encoding:"base64". A cut line-range ' +
        'read ends on a whole line and endLine names it, so offset:endLine+1 continues — except a single line longer ' +
        'than maxBytes, which (with or without line params) is cut mid-line with an in-band "… [line cut: N bytes]" ' +
        'marker (when it fits within maxBytes), lineTruncated:true and endLine; ' +
        'no offset reaches the rest of that line, so read it with project_bash (e.g. cut/head -c).',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string' },
          worktree: { type: 'string', minLength: 1, description: 'Optional worktree name to scope into.' },
          relativePath: { type: 'string', description: 'Path relative to the project / worktree root.' },
          maxBytes: { type: 'integer', minimum: 1, maximum: limits.readBody, default: limits.readBody, description: 'Cap on bytes returned (default and maximum per the schema). For text with line params, applied as a final byte-cap on the assembled slice.' },
          lineNumbers: { type: 'boolean', default: false, description: 'When true, prefix each line with a right-aligned line number and tab (cat -n style). Numbers are absolute to the full file. Ignored for binary files. Default false.' },
          offset: { type: 'integer', minimum: 1, default: 1, description: '1-based line number to start at (default 1). Ignored for binary files.' },
          limit: { type: 'integer', minimum: 1, description: 'Maximum number of lines to return (default: to end of file). Ignored for binary files.' },
        },
        required: ['project', 'relativePath'],
      },
      audience: 'all',
      handler: h.projectRead,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'run_code',
      description:
        'Code mode — chain or batch cc tool calls in one JavaScript program, filter or aggregate their results, ' +
        'and return only the digest. `code` is the body of an async function with `cc` in scope: ' +
        '`await cc.<tool>(args)` calls a core tool, `await cc.<plugin_ns>.<tool>(args)` a plugin tool (the plugin ' +
        'id with `-` written `_`), `cc.call(name, args)` a computed name. Each call returns the tool\'s JSON result ' +
        'and runs as your own session — your limits and refusals apply unchanged. A refusal throws an error with `status` 200 whose `code` names it; a `status` of 400 or more is a fault, usually in your call. Some "no" answers are not thrown (a non-zero `exitCode` from `project_bash`, `sync_worktree`\'s `action`), so read the result. Leave an argument out rather than passing `null`. Never change a project tree from a program: no file edits, commits, syncs or merges. ' +
        'Look tools up ' +
        'instead of guessing names or result fields: `return await cc.describe_tools({query, namespace, names, ' +
        'detail})` — detail `names`, `summary` (default) or `full`, which adds a TypeScript signature with the ' +
        'result type. A literal call to an unknown tool refuses the whole program before any of it runs. ' +
        `The \`return\` value is the result, a string as is and any other value as JSON, capped at ${RUN_RESULT_CAP} chars — when it is cut, return ` +
        `less; console output comes back separately as logs, capped at ${RUN_LOGS_CAP} bytes. An uncaught throw ` +
        'is reported in `error` (name, message, code), not as a failed call. ' +
        (remote
          ? 'Your project is on another System, but the program runs on cc\'s own machine: your files are not there, ' +
            'and `localhost` is cc\'s machine. Node built-ins load by dynamic import of a `node:` specifier, except ' +
            '`fs`, `fs/promises` and `child_process`, which are not supported here. '
          : 'Node built-ins load by dynamic import of a `node:` specifier; the working directory is your checkout, ' +
            'and in plan mode the program can read but not write files or start processes. ') +
        'The call holds your turn until the program ends. For a long program pass `background: true`: the call ' +
        'returns a `runId` at once, and one message brings you the result and logs when the program ends, also ' +
        'when it failed, timed out or was cancelled. ' +
        `\`timeoutMs\` defaults to ${describeDuration(RUN_CODE_DEFAULT_TIMEOUT_MS)} and is clamped to at most ` +
        `${describeDuration(RUN_CODE_MAX_TIMEOUT_MS)}, or in the background ` +
        `${describeDuration(RUN_CODE_BACKGROUND_DEFAULT_TIMEOUT_MS)} and ${describeDuration(RUN_CODE_BACKGROUND_MAX_TIMEOUT_MS)}; ` +
        'on timeout the whole process group is killed and timedOut is true. ' +
        fmt('OUTPUT: a compact-JSON metadata block (content[0]) {exitCode, timedOut, truncated, durationMs, ' +
          'resultKind?, resultChars?, logsTruncated?, error?} PLUS two raw, un-escaped text blocks: content[1] the result ' +
          '(empty when nothing was returned), content[2] the logs.',
        '`result` is the result text (null when nothing was returned) and `logs` the console output.') +
        ' In the background the call itself answers only {runId, background, timeoutMs, note}.',
      inputSchema: {
        type: 'object',
        properties: {
          code: { type: 'string', minLength: 1, description: 'The body of an async function; `cc` is in scope.' },
          description: RUN_CODE_DESCRIPTION_PROP,
          background: { type: 'boolean', default: false, description: 'true = return a `runId` at once and be woken with the result.' },
          timeoutMs: { type: 'integer', minimum: 1, description: 'Wall-clock limit in milliseconds.' },
        },
        required: ['code'],
      },
      audience: 'all',
      handler: runCode,
      // No readOnlyHint: a program may call any tool, mutating ones included.
    },
    {
      name: 'cancel_run',
      description:
        'Stop a background `run_code` program of yours. Whatever it already did stays done. You are still woken ' +
        'once, with what it logged. list_sessions shows the programs you have running.',
      inputSchema: {
        type: 'object',
        properties: { runId: { type: 'string', minLength: 1, description: 'The `runId` run_code returned.' } },
        required: ['runId'],
      },
      audience: 'all',
      handler: cancelRun,
      annotations: { destructiveHint: true },
    },
  ];
}

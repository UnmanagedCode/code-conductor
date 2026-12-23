# The System provider protocol

The wire contract between code-conductor and a **provider** — a process cc
launches that gives it execution and file access on one System. This document is
complete: a conforming provider can be written from it alone — §1-§9 are the
wire contract, and §10 is the flag-and-environment surface the conformance
harness launches a provider with.

- Executable half of this spec: `src/systems/protocol.ts` (frame types, codec,
  taxonomy), shared by both ends.
- cc's side: `src/systems/providerSystem.ts` + `src/systems/providerConnection.ts`.
- Worked example: `src/systems/referenceProvider.ts` — the local machine over
  this protocol, ~400 lines, no cc-specific dependencies.
- **The definition of a valid provider is `tests/systems-protocol-conformance.test.mjs`.**
  If a claim here and that suite disagree, the suite is right.

A **System** is a remote *execution environment*, not a remote filesystem. cc's
own store, the Claude CLI and everything under `~/.claude/` stay on cc's host; a
System owns a project's tree, its git repo and shell commands run inside it.

## 1. Transport and framing

| | |
|---|---|
| Channel | cc launches the provider as a child process. cc → provider on the provider's **stdin**; provider → cc on its **stdout**. |
| Framing | **NDJSON** — one JSON object per line, UTF-8, `\n`-terminated. |
| stderr | **Diagnostics only. cc never parses it**; it keeps a bounded tail and quotes it when reporting that the provider died. |
| Binary payloads | base64 in a `dataB64` field (~33% overhead). |
| Blank lines | Ignored between frames. Not an error. |
| Line ceiling | `MAX_LINE_BYTES` = 4 MiB. A longer line is `EPROTO`. It is a framing fence, not a payload budget: one chunk frame is `CHUNK_BYTES × 4/3` plus a small envelope, an order of magnitude below it. |
| Payload validity | A `dataB64` on a `stdout`, `stderr`, `data` or `input` frame **MUST be canonical base64** (standard alphabet, correct padding, length a multiple of 4) and **MUST be present**. A payload is part of its frame, so an invalid one is `EPROTO` and fatal exactly as an unparseable line is — decoders in most languages stop at the first bad character and return the prefix, which would turn a corrupted chunk into a silently truncated success. |
| Chunk size | `CHUNK_BYTES` = 64 KiB of raw bytes per `data` frame, before base64. **Both ends MUST chunk at it** — a payload is not permitted to ride as one large frame. A 32 MiB read sent as a single frame breaches the line ceiling below and dies `EPROTO` mid-transfer. |
| Per-file cap | `MAX_FILE_BYTES` = 32 MiB. A read or write above it is `EFBIG`. |
| Paths | **Absolute, on the system.** cc never sends a relative path — **enforced client-side, on both implementations of `System`** (`requireAbsolute`, `src/systems/system.ts`, since the invariant is a property of cc's callers rather than of a transport): every path-taking operation, plus the `cwd` of `exec`, which is the one way a `cwd` reaches the wire. A relative path is cc's own bug, so it REJECTS with the operation named, never a returned refusal and never a frame a provider has to reject. |

Provider MUSTs:

1. Write **nothing but frames** to stdout.
2. Answer cc's `hello` with a `hello` **before any other frame**.
3. **Exit when stdin reaches EOF, taking every operation still open with it.**
   This is the whole of provider lifecycle management on cc's side: cc closes the
   pipe (or dies) and the provider goes away. **A provider whose children are
   not its OS descendants must relay the kill itself** — a `docker exec` child
   is reparented inside the container and outlives the provider, so a docker
   provider has to SIGKILL the `docker exec` processes of its **still-open**
   operations on exit. cc has no way to clean up after a provider that does not.
   **An open pty exec is an open operation**: its program is killed as `close`
   kills one (§5, "pty exec").

   **SCOPED TO OPERATIONS THAT ARE STILL OPEN, and that scope is load-bearing.**
   An `exec` cc has ended with `detach` is closed, and its command — and anything
   that command backgrounded — is deliberately **outside** this reap. Killing it
   here would undo the one thing `detach` exists to say, and would break the
   parity that motivates it: a background job started by a local shell outlives
   the session that started it, so one started by a redirected command must too.
   A `close`d operation is likewise out of the reap: cc has already ASKED for
   that command to be killed. Whether it was is the provider's business — §5's
   rules say cc cannot tell — so there is nothing for exit to re-decide either
   way.
4. Interleave concurrent ids correctly (§4).
5. **Answer every operation it accepts, or refuse it.** Each `id` cc opens
   terminates in a frame for that `id` — `exit` (for a pty exec, after
   `ptyStarted`), `readFileResult` + `end`,
   `writeFileResult`, `remoteDescriptor`, `remoteList`, or an `error` frame from §8's
   taxonomy — unless cc ends it first with `close` or `detach`, after which the
   provider emits nothing for it (§5's rules). Accepting an operation and then
   answering nothing is a breach.

### Non-conformance is a provider defect

The MUSTs above are the contract. This section says what happens when one is
broken, because that boundary is easy to assume wrongly in both directions.

- **What cc guarantees.** An operation cc did not bound itself expires at
  `DEFAULT_OP_TIMEOUT_MS` (`src/systems/providerSystem.ts`; override
  `ORCH_OP_TIMEOUT_MS`, `docs/environment.md`), and **the operation
  fails with a named code** — `{code:124, timedOut:true}` from an `exec`,
  `ETIMEDOUT` from `readFile` / `writeFile` / `describeRemote`. Expiry sends
  `close`, which is this protocol's instruction to kill the command; a provider
  that ignores `close` keeps running it, and cc cannot reap what it started
  (MUST 3). See *Backstop* in §5's rules for the deadlines cc arms and their
  scope.
- **What cc does NOT do.** Model, classify, retry, recover from, or gracefully
  degrade around a breach. cc's only stateful accommodation for a provider is
  the restart backoff for one that **dies** (`ProviderConnection`'s failure
  count and refusal window) — a provider that answers nothing never reaches it,
  because it has not died. Nothing is keyed on slowness, nothing trips on a
  timeout, and nothing remembers that an operation expired. The deadline is the
  whole of it: a liveness fence, so cc's own surfaces stay answerable.
- **Why the boundary is drawn here.** Implementing this protocol is the
  provider's job. Every mechanism cc could add to compensate would also make a
  broken provider look partly usable, which is how a wrong answer reaches a user
  instead of a refusal.
- **What a provider author should expect to see, and it is SPLIT.** For a
  provider that accepts operations and answers nothing:
  - **The project row discloses.** A timed-out git command is a `GIT_TIMED_OUT`
    refusal (504, `src/worktrees.ts`); the project listing **omits `isGitRepo`**
    — absent, never `false`, since "could not look" is not the claim "not a git
    repo" — and carries a `systemUnreachable` reason naming the system, and
    merge / sync convert it to their own returned refusals.
  - **The worktree listing and the session lookup SWALLOW it**, matching exactly
    what they do for a system that is simply unreachable: `listWorktrees`
    applies no git filter, so **every registration lists** (`src/worktrees.ts`),
    and `findSessionLocation` composes a place for each of those unfiltered
    registrations (`src/projects.ts`). Neither says anything.
  - So such a provider **can change what a worktree listing contains — and
    which places a session lookup probes — with nothing on either to say so.**
    That is a property a system that is DOWN already has, and cc does not
    distinguish the two: see *What cc does NOT do* above.

### The POSIX assumption

The target is a **competent POSIX environment with GNU coreutils**: `stat`,
`find` with `-printf` (including `%m`, `%s`, `%T@` and `%l`), `mkdir`, `rm`
(including `rm -d`), `unlink`, `ln -sfn`, `readlink -v`, `realpath`, `chmod`,
`base64`, `tr`, `printf`, `env`, and a POSIX login shell. This is what shrinks the
provider contract to **three** operations: everything else on cc's own `System`
interface (`src/systems/system.ts` — the members beyond `exec`, `readFile` and
`readFileBytes`/`writeFile`) is DERIVED by cc over `exec`, listed in §7. The
interface owns that count; nothing here restates it.

**Non-POSIX targets, and non-GNU coreutils, are out of scope.** cc ships no BSD
dialect: an untested second code path is worse than a refusal.

What §8's classifier actually matches is the **`strerror()` tail** (`No such
file or directory`, `Not a directory`, …), not a tool's prefix — the tested
surface is GNU coreutils 9.x plus both `find` families in use here, GNU
findutils (`find: '/p/.': Not a directory`) and `bfs` (`bfs: error: /p/.: Not a
directory.`). A `find` or `stat` that produces the POSIX message tails will
classify correctly whatever it calls itself; one that translates them will not,
which is what `LC_ALL=C` is for.

## 2. Handshake and capability negotiation

cc sends first:

```json
{"type":"hello","protocol":1,"client":"code-conductor"}
```

The provider answers exactly once:

```json
{"type":"hello","protocol":1,"provider":"docker-exec/0.1.0",
 "capabilities":{"processGroupSignal":true,"remotes":true}}
```

- `protocol` is an integer. **A mismatch is refused** (`EPROTO`) — cc speaks
  `PROTOCOL_VERSION`, currently `1`.
- `capabilities`: a **missing key is `false`**; an **unknown key is ignored**.
- **There is NO `system` descriptor.** The hello carried one — `os`, `pathSep`,
  `shell`, `home`, with `shell` REQUIRED and refused `EPROTO` when absent — and
  it is gone. `shell` was the only field cc ever acted on (it opened the
  long-lived shell) and there is no long-lived shell; the other three had **zero
  readers** even before that, so the claim that cc "reports the rest" was false
  when it was written. Send one anyway if you like: an unknown key is ignored.
  - **This records that nothing reads it today, NOT that cc has decided it never
    will.** A future consumer re-adds the field it needs and cc starts reading
    it; there is no compatibility cost either way, because a provider that
    already sends one is already ignored.
- **THE PROVIDER OWNS THE INTERPRETER, per target.** cc requires a POSIX shell
  and nothing more, and its framing (§5) does not care which one or whether it is
  a login shell — measured on Linux 6.17 / bash 5.2.37 / dash 0.5.12 as
  `/bin/sh`, under `bash -lc`, `bash -c`, `/bin/sh -c` and `/bin/sh`: identical
  `$?` propagation, identical `$PWD` capture, and the opening sentinel discarding
  whatever the interpreter printed before the script in every case. **Four
  interpreters on one host is the whole of the evidence** — nothing here has been
  measured on another OS, another libc, or a non-POSIX shell. So a provider whose targets need different
  shells simply uses different ones; nothing is negotiated and nothing needs to
  be. The one per-target fact cc DOES negotiate is the **mirror advertisement**
  (§2.1), which rides its own frame.
- **An unknown FIELD on a KNOWN frame is ignored too**, and this is stated
  separately because it is a third rule, not a restatement of the two above: cc
  reads the fields it knows off a frame and never rejects one for carrying more.
  It became load-bearing when the hello's `system` descriptor was deleted — every
  provider written before that still sends one, and each must connect unchanged
  rather than be refused for a field cc no longer reads.
  Pinned by `tests/systems-provider-supervision.test.mjs` (a provider still
  sending it connects) and `tests/systems-protocol-codec.test.mjs` (it survives
  decoding).
- Unknown *frame types* are likewise ignored by both ends. Unknown capability
  keys, unknown frame types and unknown fields are the extension point: **the
  contract can grow, and shrink, without a version bump.**

### Capability classification

Everything the protocol carries is in exactly one of these buckets. An optional
capability is only acceptable with all four of: a flag name, an absent-behaviour,
a user-visible difference, **and a test that runs the fallback**.

| Capability | Bucket | Absent-behaviour | User-visible difference | Fallback test |
|---|---|---|---|---|
| `exec`, `readFile`, `writeFile` | **1 — MUST** | Registration fails; there is no cc without them | — | — |
| **`processGroupSignal`** | **2 — OPTIONAL** | A `signal` frame reaches the **direct child only** | On a timeout or an interrupt, grandchildren may survive; every result cc or the provider terminated carries **`descendantsMaySurvive: true`** | `tests/systems-protocol-conformance.test.mjs` → "process-group signalling", run with `--no-process-group-signal` |
| **`remotes`** | **2 — OPTIONAL** | The endpoint serves exactly ONE target. A project that names a `remoteId` on it is refused `SYSTEM_NO_REMOTES` (501) at registration and at every resolution, and **the field is never put on the wire** | The Remote field is refused at create/change time with a message naming the system's provider. A project that names no remote is byte-identical to before the capability existed | ABSENT-behaviour: `tests/systems-remote-id.test.mjs` — the reference provider with no `--remote` flags: a project naming a remote refuses by name and no frame carries the field, one that names none is unchanged. Which is also the whole suite under configurations 2-3 of `npm run gate:systems`. PRESENT-behaviour: configuration 1 of that gate, whose provider carries `--remote` and whose `local` handle is bound to it, so every frame the application emits in that pass is target-bound |
| **`remoteDescriptors`** | **2 — OPTIONAL** | cc **never sends `describeRemote`**. The answer is the NARROWEST mirror root — `mirrorRoot = systemPath`, nothing excluded | None in traffic or geometry: a session on such a system is byte-identical to one before the capability existed. **Known wording defect:** an `outside-mirror-root` refusal still calls that default root "the mirror root that system advertises" and names the one path twice (`outsideMirrorRefusal`, `src/systems/fuse/tierTable.ts`, receives no advertised-vs-defaulted signal) | `tests/systems-mirror-fallback.test.mjs` — the recording provider with no `--mirror` flag: no `describeRemote` frame is on the wire, and the resolved scope is `{mirrorRoot: systemPath, exclude: []}` with no local image composed for it. Plus the `remoteDescriptors:false` row asserted in every configuration of `tests/systems-protocol-conformance.test.mjs`. `npm run gate:systems` does NOT exercise the present-behaviour, on purpose: `mirror()` is unreachable for the system id `local` whatever class backs it, and a `--mirror` gate configuration was measured receiving zero `describeRemote` frames across the whole suite |
| **`remoteListing`** | **2 — OPTIONAL** | Without it cc **never sends `listRemotes`**; the System is reported **not enumerable** — never as having no remotes — and a `remoteId` is named by hand. **Read as absent unless `remotes` is also advertised** — a single-target provider has no `remoteId`s to list | With it, cc's Remote field offers the listed ids, plus a way to type another, and cc's remote enumeration reports them; without it, the Remote field is free text and the enumeration reports the System not enumerable | `tests/systems-remote-listing-fallback.test.mjs` → "no listRemotes frame reaches a provider that does not advertise remoteListing": a recording provider that does not advertise the capability, driven through cc's one sender by every surface on it, receives no `listRemotes` frame, and each surface reports it not enumerable with no list. Also `tests/systems-protocol-codec.test.mjs` → "remoteListing is read only alongside remotes"; the `remoteListing:false` asserted in every configuration's handshake row of `tests/systems-protocol-conformance.test.mjs`; and that suite's reference-only row "a provider without remoteListing refuses listRemotes EUNSUPPORTED, id-addressed". Under `npm run gate:systems` row 1 advertises the capability because it carries `--remote`, but the application never sends `listRemotes` to the gate's `local` stand-in: enumeration decides `local` by id (`enumerateSystemRemotes`, `src/systems/remoteEnumeration.ts`). The suites that do send it register their own providers and run inside every row |
| **`pty`** | **2 — OPTIONAL** | cc **never sends** a pty `exec`, `input`, `resize` or `ack`, and expects no `inputAck`; `System.openTerminal` on that system is refused **`SYSTEM_NO_PTY` (501)** before anything goes on the wire. Flag: `--no-pty` (§10) | Terminals on that system are refused, naming the system and its provider. Everything else on the system is unchanged | `tests/systems-pty-fallback.test.mjs` — a recording provider launched `--no-pty` is refused by name and receives no pty frame, and a reference provider with no python3 on its `PATH` advertises `pty:false` on its own. Plus the `--no-pty` configuration's refusal row in `tests/systems-protocol-conformance.test.mjs`, and row 2 of `npm run gate:systems`, whose fold is made meaningful by `tests/systems-terminal-seam.test.mjs` (a terminal through the `local` handle) |
| `watch` | **3 — NOT SUPPORTED** | Absent from the protocol | cc has no filesystem watching to replace | — |
| `rename` | **not in the protocol** | — | cc never renames on a system: a cross-tier rename is `EXDEV` and a project-tier directory rename refuses, so nothing can ask for one | — |
| `symlink` | **not in the protocol — a DERIVATION** | — | cc does create symlinks on a system (the union's reconcile carries one), but over `exec` as `ln -sfn` (§7). Still not a frame and still not a capability: a provider implements nothing for it | — |

### 2.1 The mirror advertisement

**How much of a target's filesystem the union's remote tier serves,**
and which prefixes cc must not carry across. One request/response pair, gated on
`remoteDescriptors`, resolved **per target**:

```
cc  →  {"type":"describeRemote","id":"d1","remoteId":"ctr-a"}
   ←  {"type":"remoteDescriptor","id":"d1","mirrorRoot":"/","exclude":["/proc","/dev","/sys"]}
```

- **A frame, not a handshake field**, because the handshake's `system`
  descriptor is one-per-connection (§2) and a `remotes` provider's targets
  plausibly differ — `/app` on one target, `/srv/thing` on another.
- `remoteId` **omitted** asks about the provider's default target, the same
  convention the other three request frames use. It is the **fourth** request
  frame carrying `remoteId`, and the only one with no follow-on frames, so §4's
  id-binding rule has nothing to bind.
- **Both response fields are optional.** A `remoteDescriptor` with neither is a
  valid "I advertise nothing" and takes the same path as a provider that never
  heard of the frame.
- **Sent once per connection generation.** cc memoises the answer on the
  handshake, so a provider restart re-asks and nothing else does.
- **Every no-advertisement route lands on the narrowest geometry** —
  `remoteDescriptors` falsy (`NO_ADVERTISEMENT`, `src/systems/providerSystem.ts`),
  `EUNSUPPORTED`, or `mirrorRoot` absent/`null` all resolve `noMirror(systemPath)`
  (`src/systems/mirror.ts`). A wider-root remote tier and the `exclude` → `fail`
  tier are unreachable through such a provider. The reference provider advertises
  only when given `--mirror` (`remoteDescriptors: mirrors.size > 0`,
  `src/systems/referenceProvider.ts`).
- Error answers: **`ENOREMOTE`**, id-addressed (§9); **`EUNSUPPORTED`** if a
  provider answers it despite advertising the capability — cc treats that as "I
  advertise nothing" rather than failing the session.
- **An unrecognised field on a `remoteDescriptor` is ignored.** This direction is
  safe to grow without a version bump in a way the cc → provider direction is
  not: cc decodes every line into `{type} & Record<string, unknown>` and reads
  named fields off it, so a field it does not know is inert on arrival. The
  hazard the `remotes` capability row exists to prevent is the opposite — cc
  optimistically *sending* a field to a provider that predates it, which
  silently misroutes.

**What cc will not believe** (`src/systems/mirror.ts`, refusal
`MIRROR_ADVERTISEMENT_INVALID`, **502** — the far side answered, and answered
badly; the message quotes the offending value):

| Advertisement | Verdict |
|---|---|
| `mirrorRoot` absent or `null` | **Valid** — no advertisement |
| `mirrorRoot` not a string, empty, or whitespace-only | refused |
| `mirrorRoot` relative (`"app"`, `"./app"`, `"../x"`) | refused — the same absolute-paths-only rule §1 puts on cc's own callers |
| `mirrorRoot` containing a NUL byte, longer than `MIRROR_PATH_MAX` (`src/systems/protocol.ts`), or not in POSIX normal form (contains `.`, `..`, `//`, or a trailing `/` other than the root itself) | refused — **cc does not normalise on a provider's behalf**, because a normalised-away `..` is how a hostile root would be smuggled past a containment test |
| `exclude` absent | **Valid** — `[]` |
| `exclude` not an array; any entry not a string, empty, relative or non-normalised | refused, naming the entry and its index |
| `exclude.length > MIRROR_EXCLUDE_MAX` (`src/systems/protocol.ts`) | refused |

**What cc refuses about the project** (raised at **spawn**, not at project
resolution — a bad advertisement breaks worker sessions only; git, status, diff,
worktrees and every `project_*` tool run at the project path and never consult
the mirror):

| Condition | Refusal |
|---|---|
| the mirror root is not an ancestor of, or equal to, the project path | **`MIRROR_ROOT_EXCLUDES_PROJECT`** (501) |
| an exclude entry covers or equals the project path | **`MIRROR_EXCLUDE_COVERS_PROJECT`** (501) |
| an exclude entry lies outside the mirror root | **inert** — reported on the session's event stream as `system/stderr`, once at create (before the first launch, so it precedes the CLI's own events in the ring), never a refusal |

Containment throughout is `path.posix.relative`, never a string prefix, so
`/app-backup` is not inside `/app`. cc **never stats the mirror root**: it is a
prefix for path arithmetic and is never opened, so a non-directory root fails at
whatever operation touches it, carrying the far side's own reason.

**What it changes locally.** The advertised root becomes the boundary of the
union's **remote tier** — the slice of the system served from the system rather
than from the orchestrator (`src/systems/fuse/tierTable.ts`). The **CLI's cwd
does not move**: it is the project's own path on the system whatever the mirror
root is, which is why an advertisement that changes under a live session is
refused rather than followed (`MIRROR_ADVERTISEMENT_CHANGED`). Pinned in
`tests/systems-mirror-wide.test.mjs`; the absence of any local image in
`tests/systems-session-root.test.mjs`.

### 2.2 Remote enumeration

**Which `remoteId`s a provider is configured to route to.** One request/response
pair, gated on `remoteListing`:

```
cc  →  {"type":"listRemotes","id":"l1"}
   ←  {"type":"remoteList","id":"l1","remotes":[{"remoteId":"ctr-a"},{"remoteId":"ctr-b"}]}
```

- **Gated on `remoteListing`, which requires `remotes`.** cc never sends
  `listRemotes` to a provider that does not advertise it. A provider advertising
  `remoteListing` without `remotes` is read as not advertising it
  (`readCapabilities`, `src/systems/protocol.ts`).
- **A request frame carrying no `remoteId`.** The set of targets is a fact about
  the provider, not about any one target, so the frame names none — a provider
  MUST NOT refuse it `ENOREMOTE` for naming no remote. It is not a §7
  derivation for the same reason: every derivation is an `exec` on one target.
- **One exchange, multiplexed by id.** `remoteList` or an `error` is its
  terminal frame and nothing follows either, so §4's id-binding rule has nothing
  to bind. It may be open alongside any other operation, including another
  `listRemotes`. A `close` for it is honoured: the provider emits nothing
  further for that id.
- **Membership — a MUST: the configured set.** The listed set is exactly the
  ids the provider's own **configuration** maps to a target, at the moment it
  composes the answer. Its configuration is state it holds independently of
  its targets — declared to it, or otherwise authoritative — and **never
  learned by asking a target, or the service hosting one, which targets
  exist**. A set discovered by polling and cached is not configuration,
  however it is stored. Whether a configured target is reachable right now is
  **not consulted**, so composing the list attempts no target.
- **Two refusals share `ENOREMOTE`; only one decides membership.** A
  *configuration refusal* is decided from that configuration alone, before any
  attempt, and such an id is never listed. A *reachability refusal* is learned
  by an attempt that finds the target absent or unreachable. It is a
  per-operation outcome that a listed id may hit. The wire carries no
  distinction and cc reads neither as a membership statement, so a provider
  owes cc none. What it owes is that its list and its configuration refusals
  come from the same configuration: it lists every id that configuration
  admits and none that configuration refuses.
- **A provider whose configured set it cannot list completely MUST NOT
  advertise `remoteListing`.** The worked case is one whose ids are themselves
  addresses it attempts, so it learns whether a target exists only by trying:
  it refuses no well-formed id from configuration, so its configured set is
  every well-formed id. A configuration that is a rule admitting an unbounded
  set — a name pattern, say — is the same. Listing the targets that happen to
  be reachable now does not license the capability: that set is learned by
  asking the targets, or the service hosting them, which exist, so it is a
  reachability snapshot, not configuration. Neither does keeping a
  configuration while also attempting ids outside it.
- **An entry is an object carrying `remoteId` only.** Each `remoteId` MUST be one
  cc accepts as a project's Remote — non-empty, no whitespace or control
  characters, at most `REMOTE_ID_MAX` characters; the rule is `remoteIdDefect`
  in `src/systems/protocol.ts`, the same one the Remote field enforces. No id is
  listed twice.
- **No order is defined**, and cc reads no meaning into one. **The whole list
  rides in one frame**, bounded by `MAX_LINE_BYTES` (§1); there is no paging.
- **An empty list is valid**: `"remotes": []` means "no target is configured
  right now". **An absent or non-array `remotes` is invalid, never read as
  empty** — unlike `remoteDescriptor`'s absent fields, which mean "nothing advertised",
  confusing a malformed list with "none" is a wrong answer, not a safe default.
- **A provider whose configuration is unreadable** answers an
  **id-addressed** `error`, `EUNKNOWN`, with the reason in `message` and
  `exitCode`/`stderr` when a command it ran failed. It **MUST NOT answer a
  partial list.** A target being unreachable is not such a case: the
  configuration still reads, and its targets stay listed. An id-less error
  would tear down every other target's work (§9).
- **A provider that does not advertise `remoteListing`** may ignore the frame
  (an unknown type, §2) or answer an id-addressed `EUNSUPPORTED`. The reference
  provider answers `EUNSUPPORTED`.
- **cc treats every `error` answer as a failed enumeration, never as an empty
  list** — `EUNSUPPORTED` from a provider that advertised the capability
  included. Unlike §2.1, where `EUNSUPPORTED` falls back to "no advertisement",
  a list has no safe narrowest default.
- **Each answer is a snapshot** of the configuration, true when composed. Two
  asks on one connection may differ — the configuration changes — so
  **cc does not memoise it** (unlike `describeRemote`, pinned per connection
  generation). The provider sends no unsolicited "changed" frame. A cc caller
  bounds the request like any other (§5's backstop).
- **cc has one sender**: `listRemotes` on `ProviderSystem`
  (`src/systems/providerSystem.ts`). It is bounded by `DEFAULT_OP_TIMEOUT_MS`
  and fails `ETIMEDOUT` past it, and a list `readRemoteList` refuses surfaces
  as a failed enumeration.
- **An unrecognised field on `remoteList`, or on an entry, is ignored**, as on
  every provider → cc frame (§2.1).

**What cc will not believe** (`readRemoteList`, `src/systems/protocol.ts`):

| `remoteList` | Verdict |
|---|---|
| `remotes` is `[]` | **Valid** — no target is configured right now |
| `remotes` absent, `null`, or not an array | refused |
| an entry that is not a plain object (`null`, an array, a string included) | refused, naming its index |
| an entry's `remoteId` absent or not a string | refused, naming its index |
| an entry's `remoteId` empty, longer than `REMOTE_ID_MAX`, or carrying whitespace or a control character (`remoteIdDefect`) | refused, naming its index and the value |
| a `remoteId` listed twice | refused, naming the repeat's index and the value |

**A refusal fails the whole enumeration**: the message names the offending
value, and **nothing is salvaged** — a silently shortened list cannot be told
apart from a true one. It is not `EPROTO`: the line framed, so **the connection
stays up**.

**What cc must not assume:**

- that a provider not advertising `remoteListing` serves no remotes;
- that a listed id is reachable, or that an operation on it will succeed — a
  reachability refusal (`ENOREMOTE`), a fence, a toolchain refusal or a
  transport failure can still fail it;
- that `ENOREMOTE` on a listed id means the id left the configuration — it
  may be a reachability refusal;
- that an unlisted id will refuse `ENOREMOTE`. The operation's own answer
  stays authoritative for that id.

## 3. Frames

Every request carries a unique string `id`. Stream frames echo it with a `seq`
that is monotonic per id across both streams.

**What cc actually relies on is arrival order on the single stdout pipe**, which
is what preserves stdout/stderr interleaving; `seq` is a diagnostic for a
provider author and for anyone reading a captured stream, and cc does not check
it. A provider that emits wrong `seq` values cannot desynchronise or corrupt
anything — but it is lying in its own logs.

### cc → provider

| Frame | Fields | Meaning |
|---|---|---|
| `hello` | `protocol`, `client` | Opens the connection |
| `exec` | `id`, `cwd`, **`argv`** *or* **`shell`**, `remoteId?`, `env?`, `timeoutMs?`, `killGraceMs?`, `stdin?`, `pty?` | Run a command. With **`pty`** (`{cols, rows, term, envOverlay?}`) it is a **pty exec** (§5): `argv` or neither, never `shell`/`env`/`timeoutMs`/`stdin`. **Requires `pty`** |
| `signal` | `id`, `signal`, `processGroup` | Signal a running command. **`signal` is a POSIX signal NAME in `SIG*` form** (`"SIGTERM"`, `"SIGKILL"`) — never a bare name and never a number |
| `close` | `id` | Abandon the operation **and kill the command** |
| `detach` | `id` | The command is over: stop reporting, **kill nothing**. **`exec` ids only** |
| `readFile` | `id`, `path`, `remoteId?`, `offset?`, `length?` | Read |
| `writeFile` | `id`, `path`, `remoteId?`, `mode?`, `atomic?`, `exclusive?` | Open a write; `data`… then `end` follow |
| `describeRemote` | `id`, `remoteId?` | Ask for a target's mirror advertisement (§2.1). **Requires `remoteDescriptors`** |
| `listRemotes` | `id` | Ask which `remoteId`s the provider is configured to route to (§2.2). **Requires `remoteListing`.** Carries no `remoteId` |
| `listEntries` | `id`, `paths`, `remoteId?`, `maxEntries?` | Look up, or look up and list, many paths (§6.1). **Requires `listEntries`** |
| `data` | `id`, `seq`, `dataB64` | One chunk of a `writeFile` payload |
| `end` | `id` | End of a `writeFile` payload |
| `input` | `id`, `dataB64` | Bytes for a pty exec's terminal, chunked at `CHUNK_BYTES` and sent only against input credit (§5, "Input credit") |
| `resize` | `id`, `cols`, `rows` | Resize a pty exec's terminal |
| `ack` | `id`, `bytes` | Return `bytes` of credit for a pty exec's `stdout` (§5) |

**`remoteId` is carried by those four REQUEST frames and by nothing else.**
It names which of the provider's targets the operation is for, and it is sent
only to a provider that advertises `remotes` — see §4 for why every follow-on
frame omits it, and the `remotes` row in §2 for why an optimistically-sent field
would be unsafe. `listRemotes` is a request frame that carries none: it asks
about the provider, not a target (§2.2).

### provider → cc

| Frame | Fields | Meaning |
|---|---|---|
| `hello` | `protocol`, `provider`, `capabilities?` | Handshake reply |
| `stdout` / `stderr` | `id`, `seq`, `dataB64` | Output of a running command |
| `exit` | `id`, `code`, `signal`, `timedOut`, `descendantsMaySurvive?` | Terminal for an `exec`. For a pty exec `code` is `null` when a signal ended the program |
| `ptyStarted` | `id` | A pty exec's program was exec'd; sent once, before any `stdout` |
| `inputAck` | `id`, `bytes` | Return `bytes` (a positive integer) of input credit for a pty exec: that many more `input` bytes were written into its terminal (§5, "Input credit"). Not terminal for the id |
| `readFileResult` | `id`, `size`, `mode`, `isBinary` | Opens a read; `data`… then `end` follow |
| `data` | `id`, `seq`, `dataB64` | One chunk of a read |
| `end` | `id` | Terminal for a `readFile` |
| `writeFileResult` | `id`, `ok:true` | Terminal for a `writeFile` |
| `remoteDescriptor` | `id`, `mirrorRoot?`, `exclude?` | Terminal for a `describeRemote`; both fields optional (§2.1) |
| `remoteList` | `id`, `remotes` | Terminal for a `listRemotes`; `remotes` is `[{remoteId}]` (§2.2) |
| `error` | `id?`, `code`, `message`, `exitCode?`, `stderr?` | Terminal for the id; **id-less means the whole connection failed** |

## 4. Multiplexing

Multiple `id`s are open concurrently. Frames for **one** id arrive in `seq`
order; **cc assumes no ordering across ids.** A provider that cannot parallelise
must still interleave correctly rather than serialise cc behind one slow
command.

Ids are generated by cc, are never reused, and are opaque to the provider.

**AN ID IS BOUND TO ONE REMOTE FOR ITS WHOLE LIFETIME.** The `remoteId` on the
opening `exec` / `readFile` / `writeFile` is the operation's target for every
frame that follows it (`describeRemote`, the fourth request frame, has no
follow-on frames — it opens and closes in one exchange — and neither has
`listRemotes`, which names no remote at all) — `signal`, `close`,
`detach`, `data`, `end`, `input`, `resize`, `ack` carry no `remoteId` and a provider must not look for one on them; nor does the provider's `inputAck`. A provider
that re-derived the target per frame would have to answer "which target" for a
frame that never names one.

- A frame for an id cc has already closed is **dropped**, not an error: cc's
  `close` and the provider's last frames cross on the wire by design.
- A **second terminal frame** for a settled id is likewise dropped; the first
  one is the answer.

## 5. `exec` — the lifecycle

```
cc  →  {"type":"exec","id":"e7","remoteId":"ctr-a","cwd":"/app","argv":["git","status"]}
   ←  {"type":"stdout","id":"e7","seq":0,"dataB64":"…"}
   ←  {"type":"stderr","id":"e7","seq":1,"dataB64":"…"}
   ←  {"type":"exit","id":"e7","code":0,"signal":null,"timedOut":false}
```

| Field | Contract |
|---|---|
| `argv` | Run the binary directly, no shell. `argv[0]` is the executable. |
| `shell` | Run the string through a shell (`bash -lc <string>` in the reference provider; `sh -c` is equally valid — see §11). **The interpreter is the provider's choice, per target**: cc requires a POSIX shell and nothing more, and cc's own framing (§5) is interpreter-agnostic and does not require a *login* shell. Whichever is picked must give a user-authored hook or start command what it expects: pipes, `&&`, a usable PATH. In the reference provider an unqualified interpreter is resolved through the `env` the frame carried rather than through the provider's own; a runtime that resolves the name before applying the new environment may do the opposite. Either way, naming the interpreter absolutely removes the dependence on either side's `PATH`. |
| `cwd` | Absolute. The command's working directory. |
| `env` | **REPLACES** the environment, exactly as `posix_spawn` does — not an overlay. Absent means the provider's own environment. |
| `timeoutMs` | The **provider** enforces it: SIGTERM the command (its whole group where the capability allows), SIGKILL after `killGraceMs`, then report `{"code":124,"timedOut":true}`. 124 is `timeout(1)`'s convention. |
| `killGraceMs` | SIGTERM → SIGKILL delay. Default 100 ms. |
| `stdin` | `"ignore"` gives the command a **closed stdin**, so an interactive one sees EOF instead of blocking until the timeout. Default `"pipe"`. No frame carries bytes into an exec: cc delivers a caller's stdin as a staged file the command is redirected from (§7), so a provider needs nothing beyond `writeFile` for it. |

Rules:

- **A command that never started is an `error` frame, not an `exit` frame** —
  a missing binary, an unreadable cwd, an argv entry containing a NUL. Its
  `code` comes from the taxonomy (usually `ENOENT`). cc turns it into a result
  carrying a `spawnError` rather than a throw, so the two are distinguishable at
  every call site.
- A `signal` frame delivers exactly that signal, named in `SIG*` form. When it is `SIGTERM`
  the provider also **arms a SIGKILL backstop** after `killGraceMs`, because a
  script that traps or ignores SIGTERM would otherwise never die.
- `processGroup:true` means "the whole group". A provider without
  `processGroupSignal` signals the direct child and **sets
  `descendantsMaySurvive: true`** on the eventual `exit`.
- `close` means cc has stopped listening: kill the command (hard) and emit
  **no further frames** for that id.
- `detach` means **the command is over and nothing is to be killed**: drop the
  operation, cancel any deadline armed for it, and emit no further frames for
  that id — but leave the process, and anything it backgrounded, running.
  **`exec` ids only.** Keep reading the command's streams and discard what
  arrives: pausing them blocks a survivor still writing, and destroying them
  kills it with SIGPIPE (both measured), and either is a
  divergence from what a local background job gets.
  - cc sends it when a **redirected shell command** settles on cc's own framing
    sentinel (below), which may be long before — or instead of — the command's
    exit being reported.
  - **A provider that ignores it** falls through to whatever it does with an
    unknown frame (§2: ignore it), so the operation stays open on its side with
    its deadline still armed, and it reaps the command when that fires. **cc
    cannot detect that**, and does not try: it is MUST 5's breach, reported by
    nothing.
- **Backstop: no operation is unbounded, with ONE exception — a pty exec's
  life, which belongs to its owner** (below). cc arms its own
  deadline on every other `exec` — at `timeoutMs + EXEC_TIMEOUT_SLACK_MS`
  (`src/systems/providerSystem.ts`) when the caller named one, and at
  `DEFAULT_OP_TIMEOUT_MS` when it did not (`runGit` and the §7 derivations
  deliberately carry no timeout, because locally there is nothing to time out
  against). For a redirected shell command, whose `timeoutMs` is
  `DEFAULT_COMMAND_TIMEOUT_MS`, that sum is 610 000 ms — **measured at
  610 083 ms**. Read the sum from the constants rather than
  the number: `timeoutMs` is per-command and `ORCH_SHELL_COMMAND_TIMEOUT_MS`
  moves it. Expiry sends `close`, which is the provider's instruction
  to kill the command, and reports `{code:124, timedOut:true}` with
  `abandonedAfterMs` carrying that timer's own value —
  **the bound cc actually waited, which is longer than the deadline the provider
  was given**. Every non-`exec` request — `readFile`, `writeFile`,
  `describeRemote`, `listRemotes` — carries the same ceiling and fails
  `ETIMEDOUT`. The ceiling is a
  liveness fence, not a performance budget: it sits above the slowest legitimate
  operation cc issues, so it can only ever turn a hang into a reported failure.
  **No other operation is an exception**: a redirected shell command is an ordinary
  bounded `exec`, carrying the per-command ceiling of §5 as its `timeoutMs`.
  A pty exec's OPEN (`exec` → `ptyStarted` or `error`) carries the same
  `DEFAULT_OP_TIMEOUT_MS` ceiling, and expiry sends `close` and fails it
  `ETIMEDOUT`.

### pty exec

A terminal: one program under a pseudo-terminal, bytes both ways. Sent only to
a provider advertising `pty` (§2). It is what `System.openTerminal`
(`src/systems/terminal.ts`) is on the wire.

```
cc  →  {"type":"exec","id":"t3","cwd":"/app","pty":{"cols":80,"rows":24,"term":"xterm-256color","envOverlay":{"HISTFILE":"/app/.hist"}}}
   ←  {"type":"ptyStarted","id":"t3"}
   ←  {"type":"stdout","id":"t3","seq":0,"dataB64":"…"}
cc  →  {"type":"ack","id":"t3","bytes":412}
cc  →  {"type":"input","id":"t3","dataB64":"bHMK"}
   ←  {"type":"inputAck","id":"t3","bytes":3}
cc  →  {"type":"resize","id":"t3","cols":120,"rows":40}
   ←  {"type":"exit","id":"t3","code":0,"signal":null,"timedOut":false}
```

| Field / frame | Contract |
|---|---|
| `argv` | The program, run under the terminal as its session leader and controlling tty. **Absent → the target user's login shell**: the provider owns the interpreter (§2). Never `shell`. |
| `pty.cols`, `pty.rows` | Integers in `1..PTY_DIM_MAX` (`src/systems/protocol.ts`). The terminal has this size **before** the program starts. |
| `pty.term` | Becomes `TERM`, over anything `envOverlay` says. |
| `pty.envOverlay` | **ADDED** to the provider's own environment — never a replacement, unlike `exec.env`, which a pty exec never carries. Order: the provider's environment, then the overlay, then `TERM`. It rides the frame rather than `env(1)` because cc cannot wrap a login shell it does not know. **It reaches the program only.** A provider MUST NOT apply it to any process of its own that hosts the terminal — an interpreter, a `docker`/`ssh` client, a pty helper, or a wrapper or trampoline it runs on either side before the program. It is applied at the final exec of the program itself. |
| `ptyStarted` | Sent **once**, after the program was exec'd. Before it only `error` may arrive for the id — a missing `cwd` or program (`ENOENT`, `ENOTDIR`, `EACCES`), or `EPTY` when no terminal could be allocated. After it, `stdout` frames and one `exit`. |
| `stdout` | The terminal's output. **There are no `stderr` frames**: the terminal merges the two. |
| `input` | Bytes written to the terminal. `^C` is byte `0x03`, which the terminal turns into SIGINT for the foreground job — **cc never sends `signal` or `detach` for a pty id**, and a provider MAY ignore them. Sent only against input credit: see "Input credit" below. |
| `inputAck` | Input credit returned for bytes **written into the terminal** — see "Input credit" below. |
| `resize` | Sets the terminal's size; the program's foreground job gets SIGWINCH. |
| `ack` | **CREDIT FLOW CONTROL.** For a pty id the provider's **unacked raw `stdout` bytes MUST NOT exceed `PTY_WINDOW_BYTES`**; each `ack` returns `bytes` of credit. cc acks a chunk once it has handed it to its owner, and acks nothing while the owner has paused it. So a flooding terminal holds at most one window of the provider pipe ahead of every other operation on it. **cc enforces it**: when the bytes it has received for a pty id less the bytes it has acked exceed `PTY_WINDOW_BYTES`, cc sends `close` and ends that terminal `failed` with `EPROTO` — at once, even while its owner has it paused, delivering none of the held output. Id-addressed: the connection and every other operation on it carry on. |
| `close` | The owner closed the terminal: hang the terminal up (SIGHUP to its session), then SIGKILL what is left of the session's process groups after a grace; emit nothing further. A job that left the session (`setsid`) survives, as it does when a local terminal window closes. |
| `exit` | The program ended: `code`, or `code: null` and the `signal` that ended it. `timedOut` is always `false`. **Every `stdout` byte the program wrote before exiting arrives before it.** |

**The lifetime is the owner's.** After `ptyStarted` cc arms **no abandon
timer**: a terminal ends when its owner closes it, when its program exits, or
when the connection dies (cc then reports it lost, `ETRANSPORT`). MUST 3 covers
an open pty exec like any other open operation.

#### Input credit

`ack` bounds the output a provider holds ahead of cc; **`inputAck` bounds the
input cc puts on the wire ahead of the program**. Part of `pty`: no flag of its
own, no protocol bump. The window is `PTY_INPUT_WINDOW_BYTES`
(`src/systems/protocol.ts`), spec-fixed like `PTY_WINDOW_BYTES`.

1. **Initial window.** At `ptyStarted` cc holds `PTY_INPUT_WINDOW_BYTES` of input
   credit for the id. cc sends no `input` before `ptyStarted`.
2. **cc's obligation.** For a pty id, the raw (decoded) `input` bytes cc has
   sent, minus the `inputAck` bytes it has received, **never exceed
   `PTY_INPUT_WINDOW_BYTES`**. cc chunks `input` at `min(CHUNK_BYTES, remaining
   credit)`. A provider therefore buffers at most one window of input per
   terminal.
3. **When the provider grants credit.** Only **after the bytes have been written
   into the terminal device the provider owns** — accepted by its pty master's
   `write`, or by whatever pty it hosts the program under. Receipt does not
   count. A program that stops reading fills the terminal's input queue; writes
   then stop being accepted, credit stops, and cc stops sending. That is the
   backpressure.
4. **Granting freedom.** A provider MAY coalesce several writes into one
   `inputAck`, or split one `input` frame's bytes across several. It MUST
   eventually grant credit for every byte it wrote. It MUST NOT grant credit
   for bytes it has not written.
5. **No credit after the end.** After `exit`, or after cc's `close`, no
   `inputAck` is owed. One that arrives is dropped (§4, a frame for a closed
   id).
6. **Over-grant is a violation.** If cc receives an `inputAck` whose `bytes` is
   not a positive integer, or that would take its un-credited count below zero,
   cc sends `close` and ends that terminal `failed` with `EPROTO`. Id-addressed:
   the connection and every other operation on it carry on. It mirrors the
   `ack` rule.
7. **A provider that never grants.** After one window, input stalls. The
   terminal stays open: its `stdout`, `ack`, `resize` and `close` are
   unaffected, because none of them consumes input credit. cc keeps the
   caller's further writes in its own buffer and reports backpressure to the
   caller (`Terminal.write` returns `false`), so a well-behaved caller stops
   reading its own source. cc **never** times out or fails a terminal for
   missing credit; the terminal's life is its owner's. For the user it looks
   like a frozen keyboard on a live screen.
8. **Conformance.** Rows in `tests/systems-protocol-conformance.test.mjs`,
   gated on `pty`: "input credit is granted for bytes written to the terminal,
   not bytes received, and every byte's credit returns", and the battery row
   "input past one window arrives intact". A provider that acks on receipt
   fails the first; one that never acks fails the second.

```
cc  →  {"type":"input","id":"t3","dataB64":"…CHUNK_BYTES…"}   credit: PTY_INPUT_WINDOW_BYTES − CHUNK_BYTES
cc  →  … more, until the credit is 0; then nothing further for t3
   ←  {"type":"inputAck","id":"t3","bytes":4096}            4096 more bytes are in the terminal
cc  →  {"type":"input","id":"t3","dataB64":"…4096 bytes…"}
```

### The pty helper

`src/systems/ptyHelper.py` is the reference provider's terminal and
`LocalSystem`'s, and it is a **reusable contract**: a provider MAY run a
byte-for-byte copy of it and drive it over the stdio protocol below, granting
`inputAck` from the helper's own `w` frames. cc's `src/systems/ptyHost.ts` does
exactly that for the reference provider. The header comment in the file
restates this table; this section is its home.

**Invocation:** `python3 -I ptyHelper.py <cols> <rows> -- <argv...>`

- `cols` and `rows` are decimal integers in `1..PTY_DIM_MAX`.
- `argv` is the program and is required. A login shell is the spawner's choice
  of argv (e.g. `["/bin/bash","-l"]`).
- The helper's cwd is the program's cwd.
- The helper's environment is the **base** environment and must **not** carry
  the caller's overlay (`pty.envOverlay` above).

**Framing, both directions:** 1 type byte (ASCII), a u32 big-endian payload
length, then the payload.

| Dir | Type | Payload | Meaning |
|---|---|---|---|
| spawner → helper | `v` | UTF-8 JSON object of string → string | **Required, and the FIRST frame.** The env overlay the program runs with, merged over the helper's own environment (`{**os.environ, **v}`), with `TERM` included by the spawner. `{}` for none. The helper reads it before forking. EOF before it means the helper starts nothing and exits 0. Any other first frame, or a payload that is not a JSON object of strings, produces `e` with `EPROTO` and no start |
| spawner → helper | `d` | Raw bytes | Bytes for the terminal. The helper queues them and writes them to the pty master as it accepts them |
| spawner → helper | `r` | u16 BE cols, u16 BE rows | Resize (TIOCSWINSZ on the master; the program's foreground job gets SIGWINCH) |
| spawner → helper | EOF | — | **Close.** Hang the terminal up (SIGHUP to the session), then SIGKILL what is left of the session's process groups after `CLOSE_GRACE_S` |
| helper → spawner | `S` | — | The program was exec'd. Sent once. Before it only `e` can arrive |
| helper → spawner | `o` | Raw bytes | Terminal output (stdout and stderr merged) |
| helper → spawner | `w` | u32 BE `n`, n ≥ 1 | **The drain report.** `n` more bytes of `d` payload have been written into the pty master, counted after each successful `write(2)` to it. Reports arrive in order and their sum never exceeds the `d` bytes received. Bytes the helper discards because the master is gone (the program's terminal closed) are never reported. **Grant `inputAck{bytes: n}` per `w`**, or coalesce several |
| helper → spawner | `x` | JSON `{code, signal}` | The program exited (`code` is null when a signal ended it). All `o` frames precede it. The last frame |
| helper → spawner | `e` | JSON `{code, message}` | Failure, with `code` a §8 code name (`ENOENT`, `EACCES`, `EPTY`, `EPROTO`, …). The last frame |

**Bounding the helper.** The helper reads its stdin eagerly — it must, so that
`r` frames are never stuck behind input — so its own input queue holds whatever
`d` bytes the spawner has sent and `w` has not yet reported. A spawner bounds
that queue by holding sent-minus-reported `d` bytes under a window of its own:
`ptyHost.ts` uses `HELPER_INPUT_WINDOW_BYTES`; a provider that forwards cc's
`input` straight to the helper is already bounded by `PTY_INPUT_WINDOW_BYTES`.

`tests/systems-pty-helper.test.mjs` drives the helper over raw stdio, with no
`ptyHost.ts`, the way a provider running a copy does — `v`, the bad-first-frame
refusal, and the `w` totals.

**The reference provider's terminal** is `src/systems/ptyHost.ts` running
`src/systems/ptyHelper.py` — the same code `LocalSystem` runs in-process — and
needs **python3** on the target: without it the provider advertises
`pty:false`. Measured on Linux only; its behaviour on macOS and Termux is
unmeasured.

### The redirected shell command (cc-side framing)

There is **no shell operation in this protocol**, and nothing long-lived. A
redirected shell command is **one `exec` per command** of a script cc frames
itself (`src/systems/shellFraming.ts`) — the shape a LOCAL `Bash` call already
has, where nothing outlives the command either. A provider implements nothing
for it beyond `exec`.

For each command cc sends:

```sh
printf '\n__CC_<nonce>_BEGIN__\n'; printf '\n__CC_<nonce>_BEGIN__\n' >&2
{ <user command>
} < /dev/null
__cc_rc=$?; printf '\n__CC_<nonce>__ %d %s\n' "$__cc_rc" "$(printf %s "$PWD" | base64 | tr -d '\n')"
printf '\n__CC_<nonce>__\n' >&2
```

Braces rather than a subshell, so a `cd` inside the command is the shell's own
and `$PWD` reports it; `$PWD` rides as base64 because a path may contain spaces
or newlines. Each stream is bracketed by its OWN pair of sentinels, so cc knows
both where a command's output starts and when it is done.

**THE SENTINEL'S `$?` IS THE ONLY EXIT CODE THERE IS**, and it is not redundant
with the `exit` frame. Measured: the framed script's own `exec` exits **0** while
the user command exits **2** (`ls /nope`) — the script's last statement is a
`printf`. A provider MUST NOT synthesise a command's exit code from the `exec`'s.

**THE CLOSING SENTINEL — NOT THE `exit` FRAME — IS WHAT SETTLES A REDIRECTED
COMMAND.** Once it has arrived at the start of a complete line on **both**
streams, cc has the command's whole output and its exit code, sends `detach`,
and returns. The `exit` frame may arrive later, or never.

**So cc does NOT require a provider to report `exit` promptly after the process
exits — and this protocol deliberately does not ask for it.** Measured on the
reference provider, both same-host and across a real container boundary, in
both capability configurations:

- A provider that reports `exit` when the child's **streams close** never
  reports it for a command that backgrounded a job, because the job inherits the
  command's stdout pipe and holds it open: `cmd &`, `cmd & disown`,
  `setsid cmd &`, and `nohup cmd &` **without** an explicit output redirect all
  produce **zero** `exit` frames.
- A provider that reports `exit` on the child's **process exit** instead drops
  output: measured, up to 64 KB of a command's stdout was silently lost because
  the streams had not drained. There is **no zero-heuristic way for a provider
  to know a drain is complete**, so demanding promptness would demand a magic
  number the reference implementation could not supply.

**Known limitation: an ordinary `exec` has no sentinel, so a background process
that keeps its output holds it.** This covers `project_bash`, `system_bash` and
the worktree hooks on a system. A command like `server & exit 0` returns only
when the process ends, or at `timeoutMs` — then reported
`{"code":124,"timedOut":true}` although the command itself finished — or, where
the provider's kill cannot reach the process, at cc's backstop. Redirecting the
process's output (`>/dev/null 2>&1`) avoids it. On cc's own machine the runner
settles on the command's exit instead and flags `outputMayBeIncomplete`
([components/platform.md](components/platform.md), "The stdio drain").

The backstop above is still what bounds a command that produces **no sentinel at
all** — the shell died, the provider wedged. That is a different failure mode,
not a redundant guard. It is also the only bound on a stream-held `exec` the
provider cannot reap: measured on the reference provider, its own `timeoutMs`
does not settle one under `processGroupSignal: false`, and a `setsid` job
escapes the group kill in both configurations.

**Why a background job outlives its command locally:** the CLI's local Bash
hands the command's stdout a deleted file, not a pipe, so the command returns
at process exit, the job survives at ppid 1 and its later output is dropped.
Settling on the sentinel and sending `detach` is what reproduces that over a
provider.

**CAPTURE, NOT CARRY.** cc reads `$PWD` back so it can TELL the worker where its
command ended; it never feeds that value into the next command's `cwd`. Every
command starts at the project root, and a command that ended elsewhere gets a
notice saying so — because a discarded `cd` that is never mentioned is the
silent divergence this whole layer exists to prevent.

Five rules, each earned by a measured or reasoned failure:

1. **The nonce is random and unguessable** — 128 bits, so a command cannot emit
   the sentinel by accident. A CONSTANT nonce is forgeable: a command that echoed
   it was measured desynchronising the parser — five frames for four commands,
   the forgery parsed as `rc=999`. cc generates one per command, but that
   FRESHNESS is no longer what makes anything safe: it mattered when one byte
   stream carried every command, and each command now has its own `exec`, its own
   stream and its own parser, so a forgery is confined to its own command by
   construction. What IS load-bearing is that a command is parsed with the nonce
   it was framed with.
2. **First match wins, then stop parsing.** A forgery can then truncate only its
   own output; **a desync cannot propagate past one command.**
3. **`< /dev/null` on the command group**, matching `project_bash`'s
   `stdin:'ignore'` and the CLI's own Bash tool, which has no stdin parameter.
4. **EVERY sentinel line — opening and closing, on BOTH streams — is emitted
   with an injected leading newline.** A sentinel only counts when it STARTS a
   line, and whatever precedes it may have no trailing newline of its own: a
   command ending in `printf err >&2`, or a login profile printing an
   unterminated banner. Without the injected newline the marker glues itself to
   that text, never matches, and the command runs to its deadline instead of
   returning — on EVERY command, because every command gets its own shell and its
   own copy of that banner. This is the rule to keep if any line of the script is
   ever edited; the four sentinels are just today's instances of it.
5. **cc strips the injected newline back off the CLOSING sentinels**, so a blank
   line is never attributed to the command. The opening ones need no strip:
   everything before them is discarded by definition.

**The opening sentinel is what separates the shell's output from the command's**,
and it is load-bearing on EVERY command. Whatever the interpreter prints before
cc's first `printf` — a login shell's MOTD, an `nvm` banner — arrives on the
stream ahead of the command's own output, and everything up to and including the
opening sentinel line is discarded. This is why the interpreter is the provider's
choice (§2): a login shell is safe because the banner is discarded, and a
non-login shell is safe because there is nothing to discard.

**THE WEDGE CLASS IS GONE.** A command that destroys its own framing — an
unterminated quote, a syntax error, an `exit` — takes its own shell with it and
fails `ESHELLGONE`, immediately (measured: 17 ms, against the 1504 ms full
deadline the long-lived shell took to notice the same input). It costs the next
command nothing, because the next command has its own shell. **Nothing is
serialised**: N commands of one session are N independent processes, exactly as
a local fan-out produces, bounded by the same thing that bounds it locally.

**The deadline is PER COMMAND, it is cc's, and no caller can move it.**
`DEFAULT_COMMAND_TIMEOUT_MS` is 605 000 ms = the built-in Bash tool's documented
600 000 ms max plus 5 s of slack, so that for any tool timeout **up to that
documented max** the caller's own timer expires first and cc's never decides the
outcome; `ORCH_SHELL_COMMAND_TIMEOUT_MS` overrides it. A tool timeout **above**
the documented max is unmeasured; if the CLI honours one it outruns this ceiling,
and raising that var is what restores the ordering.

It is enforced by the **provider**, as the `exec` frame's own `timeoutMs`, and
expiry kills the command and reports `{code:124,timedOut:true}` exactly as any
other bounded `exec` does — **except when the provider reports nothing**, where
what fires is cc's own backstop at `timeoutMs + EXEC_TIMEOUT_SLACK_MS` and the
failure carries `abandonedAfterMs` instead (§5's rules). It does **one** job — the longest a command may run.
It is not also a cap on how long a wedged shell stays wedged or how long a
queued command waits for its turn: there is no long-lived shell and no queue
for it to bound.

The tool timeout a redirected `Bash` carries reaches cc **not at all**, and cc
needs it for nothing. At the tool timeout the CLI **detaches** the forwarder and
hands the agent a background task — measured at CLI 2.1.258, for a rewritten
forwarder command and for the same command left un-rewritten alike, and whether
its output was flowing or silent. The command keeps running, bounded by this
ceiling, which is why the ceiling sits **above** the documented max rather than
at it. The CLI's **kill** of the forwarder, on an
interrupt or a stopped background task, closes the socket, and that is cc's
cancellation channel; it carries no number either. Cancellation is a **kill,
not a rollback**: cc makes no claim about effects the command had already
produced, and nothing in cc inspects or undoes them.

## 6. `readFile` and `writeFile`

```
cc  →  {"type":"readFile","id":"r3","remoteId":"ctr-a","path":"/app/README.md","length":4096}
   ←  {"type":"readFileResult","id":"r3","size":18211,"mode":33188,"isBinary":false}
   ←  {"type":"data","id":"r3","seq":0,"dataB64":"…"}
   ←  {"type":"end","id":"r3"}
```

- `size` and `mode` describe the **whole file** (`mode` as `stat(2)` reports it,
  file-type bits included), not the returned range.
- `isBinary` describes **the returned data, not the file**: "a NUL byte within
  the first `BINARY_SNIFF_BYTES` (8 KiB) of what this call returns". cc's only
  reader asks for the head of a file, so the two coincide in practice — but a
  ranged read from an offset answers about that range, and a provider author
  reading it as "is this file binary" would be implementing something else.
- `offset`/`length` bound the read; both absent means the whole file.
- A requested extent above `MAX_FILE_BYTES` is `EFBIG`.

```
cc  →  {"type":"writeFile","id":"w4","remoteId":"ctr-a","path":"/app/x","atomic":true}
cc  →  {"type":"data","id":"w4","seq":0,"dataB64":"…"}
cc  →  {"type":"end","id":"w4"}
   ←  {"type":"writeFileResult","id":"w4","ok":true}
```

- `atomic:true` — write a **uniquely named** temp file beside the target and
  rename over it, so a reader never sees a torn write. The temp name must be
  unique per call (pid + counter): a shared one lets one writer's rename delete
  another's source file. Creates the parent directory.
- `exclusive:true` — fail `EEXIST` rather than overwrite. Callers catch EEXIST;
  that is how "create if absent" stays safe against a concurrent writer.
- `atomic` and `exclusive` together are refused: an atomic write ends in a
  rename, which overwrites by definition.
- `mode` sets the permission bits (masked to `0o7777`). It is what makes an
  `atomic` write mode-PRESERVING: the rename installs the temp file, so without
  it an edited script comes back 0644 and silently stops being executable. cc's
  write-back path sends the mode it read at the matching `readFile`. Every write
  that creates a file — an `atomic` write's temp file, or the target of any
  other write — creates it with `mode`, so the bytes are never readable more
  widely than the target allows while they land.

**Both frames are WHOLE-FILE on cc's side, and both carry BYTES.** `data` frames
have always been base64 of raw bytes; the distinction is entirely in cc's own
`System` interface, and it is worth stating because it was got wrong once:

| cc-side member | Carries | Cap |
|---|---|---|
| `readFile` | text — the bytes decoded UTF-8 | `MAX_FILE_BYTES` (32 MiB), `EFBIG` above it |
| `readFileBytes` | bytes, verbatim; `length` bounds the read | same |
| `writeFile` | text — encoded UTF-8 on the way in, so a NUL or a lone 0xFF does **not** survive it | same |
| `writeFileBytes` | bytes, verbatim | same |

cc never sends the read frame's `offset`, so every transfer it makes is the
whole file and the 32 MiB cap is a real ceiling rather than a chunking hint.

## 7. Everything else, derived from `exec`

These are **cc-side helpers, not provider surface** — a provider implements none
of them. They are listed so a provider author knows what its `exec` will be
asked to run, and so the POSIX assumption is concrete.

| Operation | Command cc runs |
|---|---|
| `stat` | `env LC_ALL=C stat -L -c '%f %s %.3Y' -- <path>` — `-L` follows symlinks (matching `fs.stat`), `%f` is the raw mode so the kind comes from the type bits rather than a locale-dependent word |
| `lstat` | `env LC_ALL=C find <path> -maxdepth 0 -printf '%y\t%m\t%s\t%T@\t%l\n'` — `-P` is `find`'s default, so `%y` of a symlink is `l` and `%l` is its target. ONE round trip for kind, permission bits, size, ms-precision mtime and the target. `ENOENT` **and `ENOTDIR`** resolve to `null` |
| `readDir` | `env LC_ALL=C find <path>/. -mindepth 1 -maxdepth 1 -printf '%y\t%m\t%s\t%T@\t%l\t%f\n'` — the same five fields plus the **name last**, so one `exec` lists a directory rather than 1 + N. The trailing `/.` is what makes a **file** report `ENOTDIR` instead of an empty listing. For `/` the operand is `/./.`, never `//.` |
| `readDirs` | `env LC_ALL=C sh -c READ_DIRS_SCRIPT sh <fields> READ_DIRS_MAX_ENTRIES L<dir>\|S<path>…` — ONE `exec` answering many paths, in request order: `L` asks for the path's own entry and, when it is a directory, its listing; `S` asks for the entry alone. An `L` request for `/` is sent as `L/.`, so the script never builds `//.`. Output is NUL-framed (below), so a tab or a newline in a name or a symlink target is carried exactly. The whole output is fenced at `READ_DIRS_MAX_BYTES`: past it the call fails `EFBIG` as a whole, never a clipped answer |
| `readlink` | `env LC_ALL=C readlink -v -- <path>` — `-v` is what makes a failure say why; without it `readlink` exits 1 in silence and every failure classifies `EUNKNOWN`. A path that is not a symlink is `EINVAL`, distinct from `ENOENT` for one that is not there |
| `symlink` | `env LC_ALL=C ln -sfnT -- <target> <path>` — `-f` REPLACES an existing entry, `-n` stops an existing symlink-to-directory at `<path>` swallowing the new link inside it, and **`-T` stops a REAL directory doing the same**: without it, `ln -sfn -- t d` on a directory `d` exits 0 having created `d/t`, a success reported having landed somewhere else. A directory at `<path>` is `EISDIR` — translated by the derivation rather than by §8's classifier, because `ln`'s wording carries no `strerror()` tail to match |
| `removeEntry` | `env LC_ALL=C rm -d -- <path>` — ONE entry, non-recursively: unlinks a file or symlink, `rmdir`s an EMPTY directory, refuses a non-empty one `ENOTEMPTY`. An absent `<path>` **resolves**: the declared intent is "hold nothing here" |
| `realpath` | `env LC_ALL=C realpath -e -- <path>` — `-e` requires every component to exist, matching `fs.realpath` |
| `mkdir` | `mkdir -- <path>`, or `mkdir -p -- <path>` when recursive |
| `removeTree` | `rm -rf -- <path>` |
| `unlink` | `unlink -- <path>` — one directory entry, never followed, never recursed |
| `chmod` | `chmod <octal> -- <path>` |

That is the whole list — it is what `System`'s derived members compile to, and a
provider's `exec` is asked to run nothing else on cc's behalf.

**cc reads a listing as complete, so a name it lacks is absent.** If a target
resolves names in a directory that its own listing omits (for example a volume
attached at a path with no directory entry), the provider MUST add those entries
to its `readDir` and `readDirs` answers in the same output format, or not
advertise a `mirrorRoot` (§2.1) that covers the directory. An entry that cannot
be stat'd is left out, not reported as a failure.

**A caller's command with stdin or an env overlay** (`ExecOptions.stdin` as
bytes, `ExecOptions.envOverlay`; `POST /api/exec` is the surface that sets them)
is the one caller command cc rewrites, and it needs nothing new from a provider —
only `writeFile` and `exec`:

| Step | What crosses the wire |
|---|---|
| stage stdin (non-empty only) | one `writeFile` of `/tmp/cc-stdin-<32 hex>`, `exclusive: true`, `mode: 0o600`. A provider that fences paths (a remote root that excludes `/tmp`) refuses it, and the caller's command is reported as never started with that code |
| argv form | `exec` of `env NAME=VALUE… /bin/sh -c <script> sh <nonce> <staged path or ''> <argv…>`, `stdin: "ignore"`. The script opens the staged file onto fd 0 and `rm -f`s it, pre-checks `argv[0]` the way execvp resolves it (missing → `ENOENT`; a directory or a non-executable file — for a bare name, when PATH holds no executable regular file of that name — → `EACCES`; a PATH directory the caller may not search reads as empty, so it is `ENOENT` where local spawn says `EACCES`; reported as one `<nonce> <ERRNO>` stderr line, exit 127), then `exec "$@"` — so the process a `signal` or a timeout reaches is the caller's command |
| shell form | `exec` of the shell string prefixed with `export NAME='value'` lines and, with stdin, `if [ -r F ] && exec <F; then rm -f -- F; else …ESTDIN…; exit 125; fi` |
| cleanup | after a result that is not a clean exit, a `removeEntry` (`rm -d`) of the staged path, not awaited |

The staged file is unlinked before the command runs, so it outlives the call only
when the provider dies between the `writeFile` and the wrapper's `rm`.

**`readDirs`'s output.** Every token ends in a NUL. Per request, in order:
`#r`; the path's own entry or nothing; `#s<rc>` and `find`'s stderr for it; then,
for an `L` request on a directory that is not a symlink, either `#o` (more than
`READ_DIRS_MAX_ENTRIES` entries — not listed) or its entries followed by
`#l<rc>` and `find`'s stderr. An entry is three tokens: `%y\t%m\t%s\t%T@`, the
target `%l`, the name `%f`. Each request resolves to one status (`ReadDirsResult`
in `src/systems/system.ts`):

| Status | When |
|---|---|
| `ok` | a directory, listed — its own entry and every child |
| `absent` | `ENOENT` or `ENOTDIR` on the path |
| `notdir` | the path is not a directory (a symlink to one included: never followed) |
| `over-fence` | a directory past `READ_DIRS_MAX_ENTRIES` entries — its own entry, no listing |
| `unreadable` | the path or its listing failed for any other reason, with the classified code |
| `stat-only` | an `S` request — the entry, or `null` when absent |

Output cc cannot attribute to a request — a missing `#r`, a truncated entry, a
record past the last request — fails the call `EUNKNOWN`. `LocalSystem` answers
the same statuses from `fs`, and `tests/systems-provider-parity.test.mjs` →
"readDirs agrees on every status, in request order, on both" holds the two to it.

**`find -printf '%m'` is permission bits alone**, so `lstat` and `readDir`
reconstruct the file-type bits from `%y` and report the SAME full `mode` that
`stat`'s `%f` carries. A kind cc cannot name (`b`, `c`, `p`, `s` → `other`) has
no bits to reconstruct and reports permission bits alone — on both
implementations, so the two stay comparable. `%T@` is `seconds.nanoseconds`,
rounded to whole milliseconds; `LocalSystem` rounds too, for the same reason.

**No `exec` cc issues carries an `env` frame field** — a caller's command and
cc's own plumbing alike. Every command therefore runs in **the provider's own
environment**, which is what §5's `env` row says an absent field means: the far
side's PATH and toolchain, not cc's. The derived ones additionally get `LC_ALL=C` from
`env(1)`, which ADDS a variable to that environment where a frame `env` would
replace it, so the `strerror()` text stays untranslated for §8's classifier. A
caller needing a variable on the far side ships it the same way, in argv — which is
exactly what `envOverlay` does: `env(1)` assignments in argv, or `export` lines in a
shell string (the table above), never a frame `env`.

### Every derivation is sent with `cwd: "/"`, and a provider MUST accept it

**`cwd` on a derived command is a PLACEHOLDER, not a location.** Each command
above carries its real target as an absolute path in `argv`; the far side's
notion of "here" is not cc's, so there is no meaningful directory for cc to
name. It sends `/` — chosen precisely because cc has no expectation about it.

**A provider MUST NOT refuse `cwd: "/"`**, and in particular must not fence it
against a remote's root. That matters most for exactly the provider §11
describes: a `docker exec -w <cwd>` mapping that scoped `<cwd>` to a container's
project root would refuse **every** derived operation — `stat`, `readDir`,
`realpath`, `mkdir`, `removeTree`, `unlink`, `chmod`, all of them — while `exec`
and the two file primitives kept working, which reads as cc being broken rather
than as a fence doing its job. Fencing it also buys nothing: a provider cannot
fence `argv`, and `argv` is where the real path is.

**What routes a derivation instead is `remoteId`,** which every one of these
frames carries like any other `exec` (§3). That is the compensating guarantee,
and it is asserted on the wire rather than inferred from an operation
succeeding: see `tests/systems-remote-id.test.mjs` → "every derived operation
carries its binding on the wire". A provider that wants to scope a remote should
scope `readFile`/`writeFile` `path` and a **non-placeholder** `exec` `cwd`; cc's
own reference provider does exactly that.

Costs cc accepts for the shrink, stated rather than hidden:

- Text parsing instead of typed records.
- A filename containing a newline produces an unparseable listing line. **cc
  treats it as an error, never a silent skip** — a listing that quietly drops an
  entry is indistinguishable from one that does not have it.
- `realpath` is a round trip on a path that is load-bearing for session
  identity, and it is **not cached** — a project's realpath is resolved afresh
  on every call. Caching it would trade a round trip for a class of bug that is
  much worse than the round trip: a stale entry survives the user moving or
  re-linking a checkout, and the value keys the session directory, so a wrong
  one strands every resume for that project. If the round trips ever become the
  bottleneck, the cache has to be invalidated by something — not merely added.

## 8. Error taxonomy

Split by layer, because that is the only split that survives contact with a
shell.

### Protocol-level — properties of the channel, carried as `error` frames

| Code | Raised when |
|---|---|
| `EPROTO` | A malformed frame: not JSON, not an object, no `type`, or past the line ceiling. **A malformed line is fatal to the connection, not skipped** — a stream that has proved it cannot be framed cannot be trusted for what follows. Also a protocol-version mismatch. |
| `ETRANSPORT` | The connection is gone: the provider exited, the pipe broke, or the launch failed. Every in-flight operation fails with it **immediately**. |
| `ETIMEDOUT` | A bounded wait elapsed: the handshake, or a shell command's deadline. |
| `EUNSUPPORTED` | An optional capability the provider does not advertise was asked for. |
| `ESHELLGONE` | A redirected command destroyed its own framing, so no sentinel could arrive. |
| `EFBIG` | A read or write above `MAX_FILE_BYTES`. |
| `ECANCELLED` | The caller went away: an interrupt, or a tool timeout. **cc raises this one itself**, from the caller's cancellation channel (see §5), in `src/systems/providerShell.ts`. The provider-produced table below has no row for it. |
| `EPTY` | A pty exec's target could not allocate a pseudo-terminal — `openpty` failed, or the transport refuses a tty (an sshd with `PermitTTY no`). **id-addressed**, before `ptyStarted`. |
| `ENOREMOTE` | The request named a `remoteId` this provider does not serve — one it is not configured to route to, or one whose target an attempt found absent or unreachable (§2.2) — or named none, on a provider that advertises `remotes` and therefore has no default. cc converts it to `REMOTE_NOT_FOUND` (502) at the registry. **It MUST be id-addressed** — see §9. |

### What a provider puts in an `error` frame

An `error` frame carries a code from **either** group above. Which one is not a
provider's choice — it follows from what failed:

| The provider is answering… | with |
|---|---|
| `readFile` / `writeFile` that the filesystem refused | **the FS code the local filesystem would have raised**, from `FS_ERROR_CODES` (`src/systems/protocol.ts`) — e.g. `EEXIST` (an `exclusive` write over an existing file), `EISDIR` (a read of a directory) |
| `readFile` / `writeFile` above `MAX_FILE_BYTES` | `EFBIG` |
| an `exec` whose command **never started** | the FS code of the spawn failure — usually `ENOENT` (no such binary, or a cwd that is gone), `EACCES` |
| a pty exec that could not get a terminal | `EPTY`, **id-addressed** |
| an `exec`, `readFile`, `writeFile` or `describeRemote` naming a `remoteId` it does not serve (§2.2's configuration or reachability refusal), or naming none while it advertises `remotes` — never a `listRemotes`, which names no remote by design (§2.2) | `ENOREMOTE`, **id-addressed** |
| a `listRemotes` it cannot answer completely this time, because its configuration is unreadable — a provider that can never list its configured set completely does not advertise `remoteListing` and falls under the next row | `EUNKNOWN`, **id-addressed**, the reason in `message` — never a partial list (§2.2) |
| a `listRemotes` while not advertising `remoteListing`, if it answers at all | `EUNSUPPORTED`, **id-addressed** |
| a frame it could not read at all | `EPROTO`, **id-less** — that is a connection-level failure |
| a filesystem failure it has no code for | `EUNKNOWN`, with `exitCode`/`stderr` filled in |

**This is a MUST, not a courtesy.** cc's callers branch on these exact codes —
"create the file unless it already exists" is written as *catch `EEXIST` and
re-read*, and a missing path resolves to *absent* rather than to an error — so a
provider that answered `EUNKNOWN` for everything would not be wrong on the wire,
it would change what the application does. It is what makes a System reached
over the protocol behave like the local one, and it is asserted per code in the
conformance suite.

A code cc does not recognise is treated as `EUNKNOWN` rather than as a framing
violation: inventing a code is a provider being unhelpful, not a stream cc
cannot read.

### cc-side interpretation — an exit code plus stderr text

A derived command that **ran and failed** is classified by matching its stderr
against a small table of well-known `strerror()` strings (substring, under
`LC_ALL=C`): `STDERR_TABLE` in `src/systems/protocol.ts`, one row per
non-catch-all code in `FS_ERROR_CODES`.

**An unmatched failure is `EUNKNOWN`, carrying the exit code and the raw stderr
verbatim, and it is surfaced to the user.** cc never guesses silently at a
message it does not know.

**"Absent" is a value, not an error.** A `stat` that fails with a no-such-file
line resolves to `null`, matching cc's own ENOENT→null contract for project
resolution. Every *other* failure throws, because reading a broken installation
as "no such file" turns one fixable fault into a fleet of misses.

### Named, and the known remainder

- **Every path-resolution errno is named.** path_resolution(7) lists the
  errnos any path argument can produce — `ENOENT`, `ENOTDIR`, `EACCES`,
  `ENAMETOOLONG`, `ELOOP` — and each is in `FS_ERROR_CODES`, so a path a caller
  passes always gets its real code, on the derived path and in an `error` frame
  alike.
- **The op/environment errnos `FS_ERROR_CODES` does not name** — `EPERM`,
  `EROFS`, `EXDEV`, `EBUSY`, `EMLINK`, `ETXTBSY`, `EDQUOT`, `EIO`, `EMFILE`,
  `ENFILE` — arrive as `EUNKNOWN`, with the raw stderr and exit code.
- **Resource errnos stay out on purpose.** `runGit` (`src/worktrees.ts`) reads a
  spawn error `classifySpawnError` names as git's own answer — except a code in
  `SPAWN_CODES_SILENT_ON_CWD`, a refusal to resolve the path that says nothing
  about whether the cwd exists (`EACCES` is left out on purpose: it can equally
  mean a non-executable git, which must still be returned) — and anything else
  as `GIT_DID_NOT_RUN`; naming `EMFILE` or `E2BIG` would turn fd pressure or an
  over-long argv into a fact about a repository.

## 9. Failure and restart

| Situation | cc's behaviour |
|---|---|
| The provider will not launch, or dies | Every in-flight operation fails `ETRANSPORT` at once. `exec` still resolves (with a `spawnError`) rather than throwing — its callers all branch on the result. The result also carries **`transportFailure: true`**, which is the ONLY way to tell this from the far side answering "I could not start that command": a transport failure's `spawnError` embeds the provider's dying stderr tail, so it may name any errno at all and must never be classified by its text. `runGit` reads exactly that flag to decide between refusing by system and reporting a git answer. |
| The next operation after a death | Relaunches and redoes the handshake. Supervision is **restart-on-demand**: nothing reconnects a channel nobody is using. This is for a provider that **died**; a connection cc **disposed** is terminal, and every later operation on it fails `ETRANSPORT` without relaunching. |
| Repeated failures | Exponential backoff, 100 ms doubling to a 5 s ceiling. **Inside the window an operation is refused, not queued** — a caller told "unreachable" now beats one held open across a restart storm. |
| A malformed frame | The connection is torn down and restarted like a death. |
| cc tears the connection down (`dispose`, a protocol violation, a handshake timeout) | cc **closes the provider's stdin** and lets MUST 3 do the work, then **SIGKILLs** it if it has not exited within a bounded grace. A provider that ignores EOF is still terminated — but cc cannot reap what such a provider started, which is what MUST 3 exists to prevent. After `dispose` the connection is **not reusable**: a caller still holding the handle is refused, not reconnected. |
| An id-less `error` frame | Connection-level: everything in flight fails with that code. |
| **One dead remote is not a dead connection** | On a provider serving many targets, one connection carries every target's work. So a refusal ABOUT a target — `ENOREMOTE`, or any FS code from an operation on it — **MUST be id-addressed**. A provider that answered a bad `remoteId` id-lessly would tear the connection down and fail every OTHER target's in-flight operation with it. A failed enumeration (§2.2) is likewise id-addressed. Pinned by `tests/systems-protocol-conformance.test.mjs` → "ENOREMOTE is id-addressed". |

## 10. Verifying a provider

```
# the reference provider
node tests/run.mjs tests/systems-protocol-conformance.test.mjs

# YOUR provider, same battery, no test edits
CC_CONFORMANCE_PROVIDER='["python3","my_provider.py"]' \
  node tests/run.mjs tests/systems-protocol-conformance.test.mjs
```

A passing battery prints its counts and skip lines only; prefix
`CC_TEST_VERBOSE=1` to list every case. A failing one prints its whole report.

`CC_CONFORMANCE_PROVIDER` is a JSON argv array. The suite **appends flags** to
it: the `flags` of every entry in `CAPABILITY_CONFIGS`
(`tests/referenceProviderHarness.mjs` owns that list) for the core battery, and
the target/mirror flags below in the `remotes` and `remoteDescriptors` fixtures,
which launch providers of their own. **Every configuration runs whatever the
provider does with those flags**: one that accepts a flag and ignores it fails
the rows the flag toggles, and one that exits on an unknown flag fails that
whole configuration at the handshake. Neither is skipped. The suite
builds its fixtures with node's own `fs` and then asks the provider about them,
so it verifies a provider that reaches **the same filesystem as the test
process**.

### The launch surface — what the suite sends beyond the wire contract

Every flag is repeatable, and its capability is advertised **iff** at least one
is given. The names are pinned by the reference provider and by every fixture
that passes them, so renaming one reds the suite.

| Flag / variable | The provider must | Effect on the handshake |
|---|---|---|
| `--no-process-group-signal` | send a `signal` to the direct child only (§5) | `processGroupSignal: false` |
| `--no-pty` | advertise no terminals. A provider without pty support simply accepts the flag | `pty: false` |
| `--remote <id>=<absolute root>` | serve that target — the id is its whole address; the root is where the suite places that target's fixtures, not a fence it asks you to enforce. An unknown or absent id is an id-addressed `ENOREMOTE` (§8, §9) | `remotes: true`, and `remoteListing: true` if the provider implements §2.2 — its `remoteList` must then be exactly the `--remote` ids — its configured set (§2.2) |
| `--mirror <[id=]absolute root>` | answer `describeRemote` with that `mirrorRoot` (§2.1) | `remoteDescriptors: true` |
| `--exclude <[id=]absolute path>` | add that path to the same descriptor's `exclude` | `remoteDescriptors: true` |
| `CC_REMOTE=<id>` | be in the environment of **every child an `exec` starts**, naming the target it ran on | — (asserted directly, not negotiated) |

**The terminal rows are gated on the handshake too.** A provider that does not
advertise `pty` gets them skipped with a printed reason; one that does is held
to the whole terminal battery (`tests/terminalBattery.mjs`) and the wire rows
beside it — the output credit window, input credit granted for written bytes
only (§5, "Input credit"), the open-only ceiling, the shared cap. The battery's
env-overlay row reads the pty helper's environment from `/proc` and so holds a
provider whose program's parent is a copy of `ptyHelper.py` on the test
process's own machine. Under
`--no-pty` it must advertise `pty: false`, which the handshake row asserts.

**The enumeration rows (§2.2) are gated on the handshake.** A provider that does
not advertise `remoteListing` gets them **skipped with a printed reason** — the
capability is optional, so there is nothing to verify; one that does is held to
them. They verify membership only with every configured target reachable: each
`--remote` root is a directory the suite made. So they cannot tell the
configured set from a reachability snapshot, and a provider that drops an
unreachable target from its list passes them. The suite has no portable way to
make a provider's target unreachable and adds no launch flag to fake one, so
that half of §2.2 is the provider's own to test.

**`CC_CONFORMANCE_REMOTE_ID` (below) presupposes `--remote`**, and the two ids
must match. cc refuses a `remoteId` on its own side whenever the handshake
reports `remotes:false` (§2), so binding a handle to a target the launch never
declared loses most of the battery to bare value diffs that name neither the
flag nor the variable. The shape that trips on this is a provider launched with
`--mirror`/`--exclude` alone: it advertises `remoteDescriptors` and, correctly
by the rule above, `remotes:false`. **The handshake row refuses that combination
outright and names the flag**, so that half of the rule is enforced rather than
remembered.

**The id match itself is NOT checked.** A *declared but different* id — the
launch says `--remote u=/`, the variable says `t` — advertises `remotes:true`,
so it clears the handshake and fails the rest of the battery as value diffs.
What identifies it is your own provider's `ENOREMOTE` text naming the unknown
target, carried on the **actual** side of each diff; the assertions themselves
name neither the flag nor the variable.

### If your provider serves only NAMED targets

**The core fixtures build an UNBOUND handle**, so every frame they send names no
remote — and §8 requires a provider with no default target to refuse exactly
those `ENOREMOTE`. A provider whose every kind serves named targets therefore
loses most of the battery, and the failures are about binding, not about
anything it got wrong. **That is this document's own rule meeting a fixture that
never binds**, not a reference-specific assertion the suite could drop.

`CC_CONFORMANCE_REMOTE_ID=<id>` binds every fixture handle to one target — to
the conformance suite what `CC_LOCAL_SYSTEM_REMOTE_ID` (below) is to `npm test`:

```
CC_CONFORMANCE_PROVIDER='["node","my_provider.js","--remote","t=/"]' \
  CC_CONFORMANCE_REMOTE_ID=t \
  node tests/run.mjs tests/systems-protocol-conformance.test.mjs
```

**A bound run proves strictly less than the reference run**, and none of what it
gives up is silent — each row is either relaxed here or skipped in the output
with its own reason:

- **The capability assertion is relaxed on one axis.** The capabilities
  `CAPABILITY_CONFIGS` toggles must still match the flags exactly; `remotes`,
  `remoteDescriptors` and `remoteListing` may be a **superset** of the
  configuration. So the suite stops being the verifier for those rows of §2's
  capability table.
- **The CC-SIDE rows are SKIPPED.** They use a provider as a fixture to assert
  what *cc* does — what it sends a provider that advertises a capability off,
  what this suite's own defaults are — so they are pinned to the reference
  provider and skip for any third-party one whatever its shape. **Read the
  printed `skip` reasons off your run: they are the list, and none of them is a
  statement about your provider.** (The shape that motivates the pin: a kind
  that always serves named targets cannot supply a `remotes:false` fixture at
  all, and must not be made to lie about it — that would be a test-only
  divergence in the one field cc negotiates on.)

Run it anyway, because the alternative is weaker. Without the bound path a
provider whose kinds all serve named targets is verified only by a
**generalisation** — that the protocol core and the file operations are
kind-agnostic, and each kind's command builder is a pure function — while only a
differently-shaped kind ever runs the battery. The bound path turns that
generalisation into a **measurement against the shipped kind itself**. The
`docker exec` provider of §11, one process serving every container, is precisely
that shape.

Then run the whole application over it:

```
CC_LOCAL_SYSTEM_PROVIDER='["your-provider","--flags"]' npm test
npm run gate:systems     # the reference provider, in each of the gate's capability configurations
```

`CC_LOCAL_SYSTEM_PROVIDER` replaces the in-process `local` system with a
ProviderSystem over the named command, so **every project-scoped operation in cc
runs over the protocol**. That is the strongest available statement that the
three primitives are sufficient — nothing in the suite knows it is talking to a
provider.

**If your provider serves NAMED targets, it needs `CC_LOCAL_SYSTEM_REMOTE_ID`
too.** It names which target the stand-in `local` handle is bound to; without it
every request frame is unnamed and a provider advertising `remotes` refuses all
of them `ENOREMOTE`. It is inert on its own — with no `CC_LOCAL_SYSTEM_PROVIDER` set, cc
stays on its own in-process machine. The gate's first configuration uses exactly
this pair: `--remote gate=/` on the provider argv and
`CC_LOCAL_SYSTEM_REMOTE_ID=gate` on cc. The gate's own capability matrix — which
capabilities it toggles, why `remotes` is folded into an existing
configuration and why `remoteDescriptors` is absent — is documented at the top of
`tests/systems-gate.mjs`, which owns it.

## 11. A `docker exec` provider, as a sanity check

Docker is the exemplar the contract is checked against, never implemented or
special-cased here. **It is also the motivating case for `remotes`:** the
container id IS the `remoteId`, and one provider talks to the daemon on behalf
of every container — so ten containers are one registry row and one process, not
ten of each.

| Protocol | Docker |
|---|---|
| `exec` | `docker exec -w <cwd> -e … <ctr> sh -c …`, where `<ctr>` is the frame's `remoteId` |
| `remotes` | `true` — the daemon serves every container it knows. An unknown `<ctr>` is `ENOREMOTE`, id-addressed |
| `signal`, `processGroup:true` | `docker exec … kill -- -<pgid>` → `processGroupSignal: true` |
| `detach` | Drop the exec from the provider's bookkeeping and stop forwarding its frames. **Signal nothing** — this frame's whole content is that the command is over and is not to be killed. It is then **out of MUST 3's exit reap too**, which covers operations still open: a detached `docker exec` keeps running, exactly as a detached local one does |
| `readFile` / `writeFile` | `cat` / `cat >`, with a companion `stat` for `size`/`mode`, each against the frame's `<ctr>` |
| `pty` | `docker exec -it <ctr> …`, run under a pseudo-terminal the provider allocates on its own host side so `-t` has a tty to copy; `resize` sets that terminal's size and docker forwards the SIGWINCH. `input` writes to it, `stdout` reads from it. **Input credit** (§5) is granted once bytes are written into that **host-side** pty master — from the helper's `w` frames, if the provider runs a copy of `ptyHelper.py` there. **The env overlay reaches only the program**, applied at the far side's final exec — never the host-side `docker` client's environment, and never a far-side wrapper the provider runs before the program. **The transport's own buffers sit past that host-side pty** when it hosts a client (`docker exec -t`, `ssh -tt`): a program that stops reading absorbs one input window plus those fixed buffers before input stalls — measured at about 270–300 KiB on docker's attach path and about 2 MiB on ssh (its channel window). The bound stays fixed, and the conformance input-credit row is expected to fail on such a transport, recorded in the provider's own manifest |
| `remoteDescriptors` | `true` if the provider knows its containers' layouts: `mirrorRoot` = the container's project root, or `/` to let a worker read and edit anywhere in it; `exclude` = the container's pseudo-filesystems (`/proc`, `/dev`, `/sys`) |
| `remoteListing` | `false` for the shape above: it attempts any container name and learns from the daemon whether one exists, so it cannot list its configured set completely (§2.2). `true` only for a provider that keeps its own configuration of the containers it routes; it lists them whether reachable or not, and an unreachable one is then an `ENOREMOTE` on the operation, not an absence from the list |

The three primitives and every optional capability above; a `docker exec`
provider satisfies all of them (`remoteListing` only with a configuration of
its own, per its row). **Three things it is not thin about**, worth knowing before starting one:

1. **Reaping.** MUST 3 does not come free: `docker exec` children live in the
   container and are not reparented to the provider, so stdin-EOF ends the
   provider and leaves them running. The provider must SIGKILL the `docker exec`
   processes of its **still-open** operations on exit itself — and only those.
   MUST 3's scope is the carve-out: an exec cc ended with `detach` is closed, so
   killing its `docker exec` here would breach MUST 3 rather than satisfy it,
   and would reap a background job that is supposed to outlive its command.
2. **`processGroupSignal: true` is work.** It needs `setsid` inside the
   container, discovery of the resulting pgid, and `kill -- -<pgid>` — not just
   a flag in the handshake. Advertising it without doing that is the one lie
   this protocol cannot detect; a provider that cannot is expected to advertise
   `false` and let cc take the documented fallback.
3. **The base image has to satisfy §1's POSIX assumption.** Alpine — the most
   likely image a reader reaches for — is busybox, and it fails that assumption
   in three ways, only two of which announce themselves. Measured against
   **BusyBox v1.38.0**, running each §7 derivation in the exact form cc sends it
   (busybox's getopt honours `--` throughout, so the `--` is never what breaks):
   - `env LC_ALL=C find <p>/. -mindepth 1 -maxdepth 1 -printf '%y\t%f\n'` →
     `find: unrecognized: -printf`, exit 1. **`readDir` fails outright.**
   - `env LC_ALL=C realpath -e -- <p>` → busybox `realpath` implements neither
     `-e` nor `--`, so it reads both as operands and reports each as missing
     before resolving the real one: exit 1. **`realpath` fails outright.**
   - `env LC_ALL=C stat -L -c '%f %s %.3Y' -- <p>` → **succeeds, and is wrong.**
     busybox `stat` does implement `-c`, but ignores the `.3` precision. On one
     file: GNU answers `81a4 2 1788194735.064`, busybox `81a4 2 1788194735`, so
     `mtimeMs` comes back at one-second granularity with no error anywhere. This
     is the dangerous one — a silent degradation, not a refusal.

   The other four derivations are fine, measured in the same forms: `mkdir --`,
   `mkdir -p --`, `chmod <octal> --` and `rm -rf --` all exit 0, and `unlink --`
   removes a symlink without following it and refuses a directory with the
   POSIX `Is a directory` tail §8's classifier already matches. So busybox is a
   PARTIAL failure, not a total one, which is exactly what makes it worth
   stating. It is out of scope by §1 rather than a gap in the mapping, but it is
   exactly where a reader will discover it.

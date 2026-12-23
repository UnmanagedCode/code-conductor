# The redirected shell command (cc-side framing)

How cc runs a redirected `Bash` command over a System provider. Section numbers
(§) are those of [systems-protocol.md](systems-protocol.md).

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

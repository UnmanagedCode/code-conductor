# code-conductor — Docker Compose deployment

Run the code-conductor orchestrator on any host with Docker, self-contained — one `docker/.env` plus the Makefile drive it. The container bind-mounts this checkout (the running code) and a projects directory (the state) and boots exactly what `npm start` boots.

The **Makefile in this directory is the canonical invocation**. Raw `docker compose` from this directory with an explicit `-f` list is the documented equivalent; never mix raw compose with a `COMPOSE_FILE` env var (a `-f` flag silently overrides it).

## Quick start

```bash
cd <repo>/docker
cp .env.example .env         # set CC_PROJECTS_DIR
set -a; . ./.env; set +a     # put CC_PROJECTS_DIR in the shell (compose reads .env itself)
mkdir -p "$CC_PROJECTS_DIR"  # OUTSIDE the cc repo, writable by CC_UID/CC_GID
make up                      # = docker compose -f compose.yaml up -d --build
make login                   # sign in inside the container: `claude auth login` (credentials persist; or Settings → Account in the web UI)
open http://127.0.0.1:8787   # logs: make logs · start/stop/restart: make start|stop|restart · remove: make down
```

Optional stacks:

```bash
make CC_GPU=1 up             # + host GPU via gpus: all (needs nvidia-container-toolkit; pair with CC_WITH_OLLAMA=1)
```

Two `.env` flags each drive a build **and** a compose-chain half from one knob; set them and run plain `make up`:

- `CC_WITH_SYSTEMS=1` — bakes the packages cc's Systems feature needs and chains `compose.systems.yaml` (`/dev/fuse` + `SYS_ADMIN` + `apparmor=unconfined`). See "cc's Systems feature in the container".
- `CC_WITH_DOCKER=1` — installs the docker client and chains the docker.sock mount (`compose.docker.yaml`). Pair it with `CC_DOCKER_GID` — see "Docker from inside the container".

Older setups: `make DOCKER_COMPOSE=docker-compose up` (or an exported `DOCKER_COMPOSE`).

## Variables (see `.env.example` for the full commented list)

| Variable | Default | Meaning |
|---|---|---|
| `CC_PROJECTS_DIR` | *(required)* | Absolute host projects root. Must exist, be outside the cc repo, and be writable by `CC_UID`/`CC_GID`. |
| `COMPOSE_PROJECT_NAME` | `code-conductor` | Read by compose itself (not a `CC_` var). Sets the container/volume/network prefix, e.g. `mybox` → `mybox-conductor-1`. Changing it after containers/volumes exist orphans the old-named ones. Without `CC_HOSTNAME` it is also the name cc starts with in Settings → Servers. |
| `CC_HOSTNAME` | *(empty — docker's default)* | The container's own hostname (compose `hostname:`). Empty/unset leaves docker's default unchanged — compose drops the key entirely rather than setting an empty one. When set, it is also the name cc starts with in Settings → Servers (`CC_DEFAULT_NAME`). |
| `CC_PORT` | `8787` | Host port (container side is fixed 8787). |
| `CC_BIND` | `127.0.0.1` | Host IP the port publishes on. Loopback by default on purpose — widen deliberately. |
| `CC_USER` | `node` | The **account** the container runs as (compose `user:`). A name, so docker resolves it through the image's passwd/group files at container creation and loads the account's supplementary groups — an all-digit value is refused at build. Changing it needs a **rebuild**: `docker compose start` against the old image fails with a raw `unable to find user`; `make up` always rebuilds. |
| `CC_UID` / `CC_GID` | `1000` / `1000` | The ids `CC_USER` carries; set to the owner of `CC_PROJECTS_DIR`. The build moves `CC_USER` onto them, creating the account if absent, and fails naming the holder if another account holds `CC_UID` or another group holds `CC_GID` — except that a new account simply joins the group already holding `CC_GID`. |
| `CC_HOME_DIR` | `<root>/.cc-home` | Container `$HOME` — credentials, transcripts, `.claude.json`, `.gitconfig`, npm cache. |
| `CC_TZ` | `UTC` | Container timezone. |
| `CC_BASE_IMAGE` | `node:24-trixie` | Docker base image (passed to the build as `BASE_IMAGE`). Must provide Node ≥ 24 (cc's engines requirement); the claude CLI installs via npm into the user-owned prefix `/opt/npm-global` on whatever base is chosen. An older base is fine **except** with `CC_WITH_CLAUDE_CODE_PROXY=1` — the proxy's prebuilt binary is dynamically linked and needs GLIBC ≥ 2.39 (`node:24-bookworm` ships 2.36, trixie 2.41). Second suite caveat: `docker-cli` exists from trixie onward only, so on bookworm/bullseye `CC_WITH_DOCKER=1` falls back to the bulkier `docker.io` — see the size table below. |
| `CC_BASE_IMAGE_FILE` | *(empty)* | A Dockerfile the Makefile pre-builds into `code-conductor-base:local` and feeds to the service build as its base. Build context is the **directory containing** the file (that directory's own `.dockerignore` applies, not `docker/.dockerignore`); a relative path resolves against `docker/`. Setting it together with `CC_BASE_IMAGE` fails `make build`/`make up`. **Makefile only.** |
| `CC_BUILD_SCRIPTS_DIR` | `build-scripts` (i.e. `docker/build-scripts/`, gitignored) | Host dir of build-time customization: an optional `packages.txt` plus `*.sh`, applied after every `CC_WITH_*` layer. Absolute, or relative to `docker/`; unquoted, no spaces; empty means the default. **Makefile only** (raw compose builds without it). See "Customizing the image". |
| `CC_DOCKER_GID` | `${CC_GID}` | Gid of the **host** docker socket, added to `CC_USER`'s groups when `CC_WITH_DOCKER=1`. See "Docker from inside the container". |
| `CC_COMPOSE_EXTRA` | *(empty)* | Extra compose file(s) chained **last**, so they override the built-in chain. Space-separated and **unquoted** (make keeps quote characters literally); paths relative to `docker/`. **Makefile only.** |
| `CLAUDE_BIN` | *(empty)* | Alternative claude binary inside the container. Empty (and whitespace-only) means the stock `claude` on `$PATH`. |
| `CC_WITH_SUDO` | `1` | **On by default**, unlike every other `CC_WITH_*`. See below. |
| `CC_WITH_DOCKER` / `CC_WITH_SYSTEMS` / `CC_WITH_CLOUDFLARED` / `CC_WITH_TAILSCALE` / `CC_WITH_OLLAMA` / `CC_WITH_CLAUDE_CODE_PROXY` | `0` | Build-time tooling flags — see below. `CC_WITH_DOCKER` and `CC_WITH_SYSTEMS` are **also** compose-chain triggers (they pull in `compose.docker.yaml` / `compose.systems.yaml`). `CC_WITH_OLLAMA`, `CC_WITH_CLAUDE_CODE_PROXY`, and `CC_WITH_TAILSCALE` also start their service detached at boot. |

Make variables: `CC_GPU`, `CC_MOUNT`, `DOCKER`, `DOCKER_COMPOSE`, `CC_REPO_TARGET`, `CC_BASE_IMAGE_TAG`. The Makefile `-include`s `.env`, so **any** of them may be set there too; a make command-line assignment overrides `.env`, an exported environment variable does not. `DOCKER` (default `docker`) is used only for the `CC_BASE_IMAGE_FILE` pre-build, which compose cannot do.

## What lives where

| Host path | Container path | What |
|---|---|---|
| `${CC_PROJECTS_DIR}` (required) | `/workspaces/projects` | Projects root: user projects, worktrees, cc's store `.code-conductor/`, `.conduct/`. |
| The tree containing `docker/` | `${CC_REPO_TARGET}` — `/workspaces/code-conductor` (default) or `/workspaces/projects/code-conductor` | The running cc checkout, served in place. |
| *(derived, no extra mount)* `<root>/.cc-home` | `$HOME` | `~/.claude` (credentials, transcripts, settings), `~/.claude.json`, `~/.gitconfig`, npm cache, `.ollama` model data, `.tailscale` (tailscaled state / node key). |
| *(image, not a mount)* | `/opt/npm-global` | The claude CLI's npm global prefix, owned by `CC_UID:CC_GID`; `NPM_CONFIG_PREFIX` and `PATH` point at it. A rebuild replaces it. |
| *(override file, chained by `CC_WITH_DOCKER=1`)* `/var/run/docker.sock` | `/var/run/docker.sock` | Optional: docker usable from inside the container. Containers you run from inside then get `HOST_PROJECTS_DIR` = the host path you set in `CC_PROJECTS_DIR` — use it as the `-v` source for their mounts (bind sources resolve on the HOST, not in this container). |
| *(manual, post-boot)* any host dir | `/workspaces/<basename>` | One-off extra bind via `make PROJECT=… mount` (`docker/cc-mount.py`) — see "Mounting an extra host directory" below. Not visible to `docker inspect .Mounts`; gone on container restart unless recorded with `PERSIST=1`. |
| *(host-local override, chained when present)* each source in `compose.mounts.yaml` | `/workspaces/<basename>`, or the entry's own target | Persistent extra binds, recorded by `make PROJECT=… mount PERSIST=1` or hand-edited (see `compose.mounts.example.yaml`). Applied at `make up`, and visible to `docker inspect .Mounts`. See "Persisting a mount". |

No named volumes in the default path — everything durable sits on the two host bind mounts, so `docker compose down` keeps everything and the state is directly inspectable/backable.

## Auth

**Sign in inside the container.** After `make up`, either use **Settings → Account → Claude login** in the web UI (it runs the same `claude auth login` in the container; open the link it shows on any device and paste the code back), or run `make login` (= `docker compose -f compose.yaml exec conductor claude auth login`): it starts the claude sign-in flow directly in the container — open the URL it prints in your host's browser, complete the sign-in, then exit. Other services sign in the same way, inside the container. Credentials land under `<CC_PROJECTS_DIR>/.cc-home/.claude` on the host projects-root bind, so they persist across container recreation (`down` + `up -d`); spawned claude sessions inherit the orchestrator's `$HOME`, so they see them.

Escape hatch: **`CLAUDE_BIN`** — point at a different claude-compatible binary inside the container. `make login` signs in the stock `claude`; a `CLAUDE_BIN` binary manages its own auth.

The server boots regardless of auth state (banner warning only); `claude` is needed at session spawn.

**claude-code-proxy (with `CC_WITH_CLAUDE_CODE_PROXY=1`).** The flag installs the `claude-code-proxy` binary (an Anthropic-compatible API backed by a ChatGPT sign-in) and the entrypoint starts `claude-code-proxy serve` detached at boot; it restarts with the container (log: `<projects dir>/.cc-home/logs/claude-code-proxy-serve.log`, default HOME). Its **authentication** stays in-container and the `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` **routing** is configured in **cc's backends feature** — see `docs/models.md` → Backends and Settings → Backends for the template/env rules:

1. **Sign in** — ChatGPT Plus or Pro account, not an OpenAI API account:
   ```bash
   docker compose -f compose.yaml exec conductor claude-code-proxy codex auth login
   ```
   Credentials persist under `$HOME` (`.cc-home` on the host bind) like the claude sign-in.
2. **The proxy is already serving** — started by the container at boot when the flag is on, detached, and it restarts with the container; no manual serve step. It binds `127.0.0.1:18765` (verified default).
3. **Route sessions through it** — in the orchestrator's **Settings → Backends**, add a user backend row whose env pairs carry `ANTHROPIC_BASE_URL=http://127.0.0.1:18765` and `ANTHROPIC_AUTH_TOKEN=unused` (upstream model-routing envs — `ANTHROPIC_MODEL` etc., documented at claude-code-proxy.raine.dev — ride the same pairs).

**tailscale (with `CC_WITH_TAILSCALE=1`).** The entrypoint starts `tailscaled --tun userspace-networking` detached at boot (it restarts with the container; log: `<projects dir>/.cc-home/logs/tailscaled.log`, default HOME). Starting the daemon does **not** join the tailnet — authenticate once, then approve the node in the browser:

```bash
make login/tailscale
```

(= `docker compose -f compose.yaml exec conductor tailscale up`.) State lives under `$HOME` (`<projects dir>/.cc-home/.tailscale/`), so the node key persists across container recreation: after the first join, later boots come up connected automatically.

`make HOSTNAME=<name> login/tailscale` passes `--hostname=<name>` for that one join; `tailscale up` otherwise names the node after the OS hostname, i.e. `CC_HOSTNAME` when you've set one. A bare `make login/tailscale` is unaffected, and an ambient `HOSTNAME` environment variable is deliberately ignored — only a command-line or `.env` value counts.

**ollama (with `CC_WITH_OLLAMA=1`).** The entrypoint starts `ollama serve` detached at boot. To sign in to ollama's hosted service:

```bash
make login/ollama
```

(= `docker compose -f compose.yaml exec conductor ollama login`.)

## cc mount position (`CC_MOUNT`)

Where this checkout binds inside the container:

- **`CC_MOUNT=outside` (default)** — binds at `/workspaces/projects/../code-conductor`, i.e. `/workspaces/code-conductor`, a *sibling* of the projects root. The checkout is only the runtime code; **it is not a project on the board**, and cc's own development is not driven from that container.
- **`CC_MOUNT=inside`** — binds at `/workspaces/projects/code-conductor`, under the projects root. cc auto-adopts it into workspace `CC-Dev`, so cc's own development can be driven from that container. (The `inside` target shadows that subtree of the projects-root mount — mount specificity wins regardless of order.)

The Makefile resolves `CC_MOUNT` into `CC_REPO_TARGET` (the concrete container path), exported for both the bind target and the `REPO_DIR` env. **A directly-set `CC_REPO_TARGET` wins** — `make CC_REPO_TARGET=/custom up` bypasses the `CC_MOUNT` resolution.

Raw-compose users set `CC_REPO_TARGET` directly instead: `/workspaces/code-conductor` (outside) or `/workspaces/projects/code-conductor` (inside). A `CC_REPO_TARGET` in `.env` is read by make too (it `-include`s `.env`) and wins over the `CC_MOUNT` resolution; the make command line still wins over `.env`.

## Mounting an extra host directory into the running container

Bind-mount one host directory into the **running** conductor container — no container restart, no compose edit:

```bash
make PROJECT=/x/y/project mount    # from this directory; flags via ARGS= (e.g. ARGS=-r)
make PROJECT=/x/y/project mount PERSIST=1   # live now AND from the next make up
sudo python3 cc-mount.py [-r] [--container NAME | --pid PID] [--check] HOST-DIR
python3 cc-mount.py --record FILE HOST-DIR   # what PERSIST=1 runs first: no root, no docker
docker compose -f compose.yaml exec conductor ls /workspaces/<basename>   # verify
```

`HOST-DIR` lands at `/workspaces/<basename>` (name derived from the given path, not its realpath); the container is found automatically via the `com.docker.compose.service=conductor` label, `--container`/`--pid` override that (`--pid` skips docker). Requires host root (CAP_SYS_ADMIN), Linux ≥ 5.2, Python 3; unprivileged `--check` diagnoses platform/kernel/docker/target without mounting. `--record FILE` adds the same bind to compose file `FILE` instead of mounting — see "Persisting a mount". Non-zero exits: 2 bad usage, or (`--record`) an unparseable record file · 3 container not found/running · 4 kernel < 5.2 or missing privilege · 5 target exists/missing, or (`--record`) the target already recorded from another source.

Notes:

- Invisible to `docker inspect .Mounts` and **gone on container restart** — re-run the command to restore; for a permanent bind, add `PERSIST=1`.
- Removal (the container has no SYS_ADMIN): host-side `sudo nsenter -t $(docker inspect --format '{{.State.Pid}}' <container>) -m umount /workspaces/<name>` — the empty mountpoint dir persists in the overlay afterwards.
- The mounted dir is a sibling of the projects root → cc does not auto-adopt it: MCP `adopt_project({name, path: "/workspaces/<name>"})` or `POST /api/projects/external`.

### Persisting a mount

- **What `PERSIST=1` does:** first records `/x/y:/workspaces/<basename>` in `docker/compose.mounts.yaml` as the invoking user (`python3 cc-mount.py --record compose.mounts.yaml HOST-DIR` — no root, no docker; a missing file is created with a `services: conductor: volumes:` skeleton), then does the live mount under sudo.
- **The record stands when the live mount fails** (no running container, target already mounted by the last `make up`): the bind applies from the next `make up` regardless. make still exits non-zero for the failed live mount. A bad `HOST-DIR` (exit 2) is refused by the record step, before sudo runs.
- **Idempotent:** a re-run adds nothing; an entry with the same source and target, in any mode (e.g. a hand-added `:ro`), counts as recorded.
- **Refusals, file untouched:** the same target from a different source, or a long-syntax entry for that target → exit 5. A file without a locatable `services: conductor: volumes:` block (a flow-form `volumes: []` included) → exit 2. A path containing `:` (compose's short syntax splits on it) → exit 2; add a long-syntax entry by hand.
- **Ownership:** the file stays owned by whoever ran make — the record step never runs under sudo, an existing file is rewritten in place (owner, mode and inode kept), and a new file created by a `sudo make …` run is handed to `SUDO_UID:SUDO_GID`.
- **When it applies:** `make up` (container recreation). `make restart` / `make start` keep the existing container's mounts.
- **Recursive:** compose short-syntax binds are recursive whatever `ARGS=-r` says (that flag shapes only the live mount).
- **Stale lines:** docker creates a missing host source dir root-owned at `up` — delete a line before deleting its dir.
- **Hand edits are fine:** a custom target, `:ro`, long syntax — see `compose.mounts.example.yaml`. To remove a bind, delete its line, then `make up`.
- **Chaining:** the Makefile chains the file when it exists, after `compose.yaml` / `compose.systems.yaml` / `compose.docker.yaml` / `compose.gpu.yaml` and before `CC_COMPOSE_EXTRA`; `make headless` runs get the binds too. Raw compose adds `-f compose.mounts.yaml` after the built-in files, e.g. `docker compose -f compose.yaml -f compose.mounts.yaml up -d`.

## Optional tooling

Baked at build time behind `ARG`s via the `CC_WITH_*` env vars (all default OFF except `CC_WITH_SUDO`); **never installed at boot** — to add or remove a flag, set it in `.env` and rebuild (`make up` always builds). To also refresh the base image, run `docker compose -f compose.yaml build --pull` — **except** with `CC_BASE_IMAGE_FILE` set, where the base is a local tag and `--pull` fails; `make build`/`make up` rebuild that base Dockerfile every run, so refresh its own `FROM` with `docker build --pull -f $CC_BASE_IMAGE_FILE …` directly.

`CC_WITH_SUDO` is the one flag defaulting **on** (~4 MB on `node:24-trixie`): `sudo` plus `/etc/sudoers.d/cc-conductor`, a passwordless rule for `CC_USER`, which is what cc's Systems feature probes for (`src/systems/fuse/preflight.ts`). No `SETENV:` tag is needed — nothing cc means the mount bootstrap or the worker to have travels through sudo. A rule that carries the tag anyway works too: `SETENV:` permits `-E`, it does not mandate it, and `env_reset` still applies to a plain `sudo -n` on such a host. With that default the grant is unrestricted and every session cc spawns has it, not just an interactive shell. `CC_WITH_SYSTEMS=1` needs it, and the build refuses the pair.

| Flag | Size | Notes |
|---|---|---|
| `CC_WITH_DOCKER=1` | ~11 MB on `node:24-trixie` · ~109 MB on `node:24-bookworm` | The docker client (`docker-cli` from trixie onward; `docker.io`, which carries the daemon too, on bookworm/bullseye where `docker-cli` does not exist) **and** the `/var/run/docker.sock` mount (the Makefile chains `compose.docker.yaml` from the same flag — one knob; raw compose must add `-f compose.docker.yaml` itself). Also exports `HOST_PROJECTS_DIR` into the container — see What lives where. |
| `CC_WITH_SYSTEMS=1` | ~11 MB on `node:24-trixie` | The packages cc's Systems feature needs **and** the `compose.systems.yaml` runtime deltas, from one flag. On a base carrying no compiler toolchain the cost is ~82 MB — illustrated on `debian:trixie-slim`, which is not itself a usable `CC_BASE_IMAGE` (no Node). See "cc's Systems feature in the container". |
| `CC_WITH_CLOUDFLARED=1` | ~60 MB | cloudflared, via the cloudflare apt repo. |
| `CC_WITH_TAILSCALE=1` | ~120 MB | tailscale, via `tailscale.com/install.sh`. The entrypoint starts `tailscaled --tun userspace-networking` detached at boot (log: `<projects dir>/.cc-home/logs/tailscaled.log`, default HOME); joining the tailnet needs a one-time `make login/tailscale` — see Auth. |
| `CC_WITH_CLAUDE_CODE_PROXY=1` | ~30 MB | `claude-code-proxy`; the entrypoint starts `claude-code-proxy serve` detached at boot (claude runs through the proxy; wired via cc's backends — see Auth below). |
| `CC_WITH_OLLAMA=1` | ~1–2 GB | ollama; the entrypoint starts `ollama serve` detached at boot (log: `<projects dir>/.cc-home/logs/ollama-serve.log`, default HOME). Pulled models persist under `$HOME` (`.cc-home/.ollama`). |

The Debian-package sizes are measured image deltas — `docker image inspect --format '{{.Size}}'` with and without the packages, on the base named in the row. The upstream-installer sizes (cloudflared, tailscale, ollama, claude-code-proxy) remain upstream estimates.

Three override files, none chained by default, a host-local mounts file chained when it exists, plus an operator-supplied tail:

- `compose.docker.yaml` — `/var/run/docker.sock` + `group_add: [${CC_DOCKER_GID}]`. Chained automatically by the Makefile when `CC_WITH_DOCKER=1`; raw compose adds `-f compose.docker.yaml` itself.
- `compose.systems.yaml` — `/dev/fuse` + `SYS_ADMIN` + `apparmor=unconfined` (the runtime deltas cc's Systems feature needs to run — ⚙ Settings → Systems / placing a project on another machine). Chained automatically by the Makefile when `CC_WITH_SYSTEMS=1`; raw compose adds `-f compose.systems.yaml` itself.
- `compose.gpu.yaml` — `gpus: all`. Requires **nvidia-container-toolkit on the host**; ollama auto-detects CUDA devices when present, and falls back to CPU otherwise. Compose ≥ v2.30 (2024-09); the `deploy.resources.reservations.devices` / `driver: nvidia` spelling is in the file's comment for older compose.
- `compose.mounts.yaml` — host-local persistent binds (gitignored), written by `make PROJECT=… mount PERSIST=1` or by hand. Chained after `compose.gpu.yaml` and before `CC_COMPOSE_EXTRA` whenever it exists — see "Persisting a mount".
- `CC_COMPOSE_EXTRA` — the operator-supplied tail of the chain, appended after all of the above so it wins. **Makefile only**; raw compose passes its own `-f` list.

Raw-compose equivalent, from this directory: `docker compose -f compose.yaml -f compose.systems.yaml up -d --build` — and with `CC_WITH_DOCKER=1`, add `-f compose.docker.yaml`; with a `compose.mounts.yaml`, add `-f compose.mounts.yaml` after the built-in files. The `-f` supplies only the **runtime** half; `CC_WITH_SYSTEMS=1` / `CC_WITH_DOCKER=1` must still be set for the **build** half, or the image comes up with none of the corresponding packages in it.

## Customizing the image

Per-host additions to the image, kept out of git: `CC_BUILD_SCRIPTS_DIR` (default `docker/build-scripts/`, gitignored). Start from the committed example: `cp -r build-scripts.example build-scripts`.

- **`packages.txt`** — one Debian package per line; `#` comments and blank lines allowed, CRLF tolerated. Installed with `apt-get install --no-install-recommends` before any script runs; needs an apt-based base image.
- **`*.sh`** — run as root after `packages.txt`, in byte-wise lexical order (`LC_ALL=C`: `10-x.sh` before `2-y.sh`, uppercase before lowercase). The cwd is the scripts dir, so sibling files and subdirectories are usable; only top-level `*.sh` files run. The shebang picks the interpreter (none → `/bin/sh`); the exec bit is not needed.
- **Script env:** `CC_USER`, `CC_UID`, `CC_GID`, and `CC_USER_HOME` (the account's passwd home). `HOME` stays root's, so root-run tools (`npm`, `pip`, `git config --global`) leave nothing root-owned in the user's home.
- **Where to write:** at runtime `$HOME` is `CC_HOME_DIR` on the projects bind, not `CC_USER_HOME` — files a script writes under `CC_USER_HOME` are not under the runtime `$HOME`. Sessions see system-wide paths (`/etc`, `/usr/local`, `/opt`).
- **Order:** after every `CC_WITH_*` layer, before the entrypoint copy. With `CC_BASE_IMAGE_FILE`, the chain is base pre-build → `CC_WITH_*` → these scripts.
- **Failure** fails the build: `FATAL (build-scripts): <name> exited N`, or `FATAL (build-scripts): packages.txt …`. The first failure stops later scripts.
- **Nothing to apply** (no `packages.txt` and no `*.sh`, or no dir) builds the image with no extra layer.
- **Rebuilds:** edit a script and run `make up` (always builds); the changed staged content re-runs the step.
- **Staging:** the build context is `docker/` only, so `make build` / `make up` copy the dir into `docker/.staged-build-scripts/` (gitignored, rewritten every run, symlinks dereferenced) and pass `BUILD_SCRIPTS=1` to the build.
- **Raw compose does not apply them:** run `make build`, then raw `docker compose … up -d` **without** `--build`. A raw `--build` rebuilds with `BUILD_SCRIPTS=0`, i.e. without them — even with a leftover `docker/.staged-build-scripts/`, whose scripts then neither run nor can fail the build.
- **Refused:** a `CC_BUILD_SCRIPTS_DIR` resolving to the filesystem root (`/`, `//`, `/.`, …) fails `make build` / `make up` / `make stage-build-scripts` before anything runs.

## Docker from inside the container

No docker daemon **runs** in this container (the bookworm/bullseye fallback arm installs one but never starts it); `docker` talks to the host's daemon through the bind-mounted `/var/run/docker.sock`.

The socket is group-owned and mode `0660` on the host, so `CC_USER` must carry that group. The gid is a host property, unknowable at build time — read it on the **host** and put it in `.env`:

```bash
stat -c '%g' /var/run/docker.sock    # put the result in docker/.env as CC_DOCKER_GID
```

`compose.docker.yaml` feeds it to `group_add`. Its default is a no-op (`CC_USER` already carries `CC_GID`); with the wrong value, every docker call inside the container fails with *permission denied while trying to connect to the Docker daemon socket*, and the entrypoint says so at boot.

With the default `CC_WITH_SUDO=1`, `sudo docker …` also reaches the socket — a one-off escape hatch when the gid is wrong, **not** the intended path: cc's spawned sessions invoke `docker` as ordinary tool calls, and nothing rewrites those to `sudo`.

Socket access is root-equivalent on the host either way; `CC_WITH_DOCKER=1` is the deliberate choice to grant it.

## cc's Systems feature in the container

`CC_WITH_SYSTEMS=1` makes ⚙ Settings → Systems usable from inside the container: it bakes the packages and chains `compose.systems.yaml`. `src/systems/fuse/preflight.ts` is the authority — it refuses a spawn with `FUSE_UNAVAILABLE: …` naming the first probe that failed, so a refusal maps straight onto a row here:

| Probe | Supplied by |
|---|---|
| `/dev/fuse` is a character device | `compose.systems.yaml`'s `devices:` — **runtime, no package** |
| `sudo -n true` — cc's **only** sudo requirement | `CC_WITH_SUDO` (default on) + an account for the uid |
| `unshare`, `nsenter`, `setpriv` | `util-linux` |
| `mount`, `umount` | `mount` (Debian splits these out of `util-linux`) |
| `chroot`, `stat`, `rm`, `timeout` | `coreutils` |
| `fusermount3` | `fuse3` |
| `fusectl` in `/proc/filesystems` | **the host kernel** — not installable |
| `gcc` | `gcc` (+ `libc6-dev`, for the union daemon's compile) |
| `pkg-config --exists fuse3` | `pkg-config` + `libfuse3-dev` |

Also needed but not probed: `awk`, which the mount bootstrap and teardown's connection abort shell out to, plus `grep` and the other `coreutils`/`util-linux` tools `src/systems/fuse/bootstrap.sh` calls.

**Two of those the image cannot provide.** `/dev/fuse` needs the device passthrough (the same flag chains it — the entrypoint warns at boot if the `-f` is missing), and `fusectl` is a property of the **host kernel**. A green build can therefore still refuse at spawn time on a host whose kernel lacks fusectl support.

## Headless runs

One headless cc run ([docs/features/conduct.md](../docs/features/conduct.md) → Headless mode) in a throwaway container, beside a live `make up` service:

```bash
mkdir -p /abs/headless-root   # a projects root of its own (see below)
make headless CC_HEADLESS_PROJECTS_DIR=/abs/headless-root PROMPT='summarise the repo'
make headless CC_HEADLESS_PROJECTS_DIR=/abs/headless-root PROMPT_FILE=task.md MODE=plan
some-command | make headless CC_HEADLESS_PROJECTS_DIR=/abs/headless-root PROMPT_FILE=-
```

It is `docker compose run --rm -T conductor --prompt …` (`docker/headless.sh`): cc's one JSON result object on stdout — make adds nothing there (silent recipe, no `Entering`/`Leaving directory` lines, also under `make -C docker`), so `make headless … | jq` works — every log line on stderr, the container removed when the run ends.

| Variable | Meaning |
|---|---|
| `CC_HEADLESS_PROJECTS_DIR` | **Required.** Host projects root for the run, bound at `/workspaces/projects` in place of `CC_PROJECTS_DIR` (and given to `HOST_PROJECTS_DIR`). Must exist; refused (exit 2) when it **is**, sits **inside**, or **contains** `CC_PROJECTS_DIR`, compared by real path. Same entrypoint rules as the main one (writable by `CC_UID`/`CC_GID`, not inside a git tree). A fresh root has default settings, no plugins and no projects — carrying them over: [docs/components/headless.md](../docs/components/headless.md#provisioning-a-projects-root) → Provisioning a projects root. |
| `PROMPT` / `PROMPT_FILE` | Exactly one (exit 2 otherwise). make never expands a `$` in `PROMPT`, but it trims the leading whitespace of a command-line assignment; for a byte-exact prompt use `PROMPT_FILE`, or `CC_HEADLESS_PROMPT` with `docker/headless.sh` directly. `PROMPT_FILE` is a host file, mounted read-only at `/run/cc-prompt`; `PROMPT_FILE=-` reads stdin. A relative path resolves against the directory make or the script runs from (`docker/` for `make -C docker`). |
| `MODE` | `code` (default) or `plan`, passed through; cc validates it. |
| `UI` | Optional. `view` (cc's default for a headless run), `interact` or `full`, passed through as `--ui`; cc validates it (exit 2). The UI modes: [docs/features/ui-modes.md](../docs/features/ui-modes.md). |
| `CC_HEADLESS_HOME` | Host `$HOME` for the run, bound at `/workspaces/cc-home`. Default `$CC_PROJECTS_DIR/.cc-home` — the main service's, so the run uses its claude login. **An install with a custom `CC_HOME_DIR` must set this.** Must be an existing directory (exit 2 naming it otherwise), and the login must already exist there. |
| `CC_HEADLESS_PORT` | Optional. Publishes the run's web UI on `${CC_BIND}:<port>` (stderr names the URL). Unset publishes nothing. |

- **`.env` values.** make keeps a value's surrounding quotes and the space before an inline comment (`CC_PROJECTS_DIR="/home/me/my projects"  # main`); the script strips surrounding whitespace and one matching quote pair from every path, port, bind, mode, UI and `DOCKER_COMPOSE` value it reads — never from the prompt text. A `CC_PROJECTS_DIR` that is set but does not resolve to a directory is refused (exit 2), so the equal / inside / contains guard is never skipped.
- **Exit codes.** `docker/headless.sh` exits with cc's exact code (the table in [docs/protocol/headless.md](../docs/protocol/headless.md) → Headless run result); `make headless` collapses every failure to make's own 2. Either way the JSON's `exitCode` carries cc's. Call the script directly when you need the code: it reads the same variables, with the prompt text as `CC_HEADLESS_PROMPT` instead of `PROMPT`, plus `CC_PROJECTS_DIR`, `CC_BIND`, `DOCKER_COMPOSE` and `COMPOSE_FILES` (default `-f compose.yaml`) from its environment.
- **The web UI during the run.** stderr names `headless: UI at http://<container-ip>:8787` — reachable from a Linux docker host without publishing anything. `compose run` drops the service's `restart:` and publishes none of its ports unless `CC_HEADLESS_PORT` asks. The run's UI is read-only by default (`--ui view`); steering the root conductor from a browser needs `UI=interact` (plus `CC_HEADLESS_PORT` where the container IP is unreachable).
- **Off in the run:** tailscale (`CC_WITH_TAILSCALE=0` — a second `tailscaled` on the shared `$HOME/.tailscale` would fight the main node) and the dependency install (`CC_SKIP_DEPS_SYNC=1`: the checkout is shared with the main service, so an incomplete `node_modules` is fatal — run `make up` once first). cc's own headless boot skips the web build too; it serves the existing `web/dist`.
- **Caveats.** The container IP is reachable from anything on that docker network, and cc's API is unauthenticated. One run per projects root: a second on the same `CC_HEADLESS_PROJECTS_DIR` is refused (exit 7) while the first lives.

## Behavior notes

- The container's dep repair runs `npm install --omit=dev` whenever `node_modules` does not satisfy `package.json` — a declared dependency missing or outside its range, a package a dependency needs missing, or a top-level package nothing declared reaches (a removed dependency) (`docker/deps-complete.mjs`, a wrapper over `dependencyDrift` in `src/depsDrift.ts`, the rule cc's own restart and self-update use). Dev dependencies count only when a dev-only one is on disk, so an `--omit=dev` install reads as complete. It may create `node_modules/` in the **host checkout**. It is gitignored; a worktree's broken `node_modules` symlink is removed (the symlink only) before reinstalling.
- An empty/missing projects dir boots with **zero projects**: unset `CC_PROJECTS_DIR` → compose fails with a `:?` message; set-but-missing → `create_host_path: false` errors; the entrypoint pre-flight is the final layer (existence, writability, `.git`-ancestor probe) with remediation text. With `CC_MOUNT=inside`, cc additionally self-adopts the repo into workspace `CC-Dev`.
- `docker compose exec conductor <cmd>` lands in the projects root (`WORKDIR` is `/workspaces/projects`, not the checkout) — convenient for poking at projects. The entrypoint `cd`s into the checkout itself before exec'ing.
- **Don't run cc's self-update from a worktree checkout** — its `.git` is a file, not a directory.
- `HOST=0.0.0.0` is set unconditionally.
- **In-app restart relaunches only the server; in-app shutdown parks.** The container's process tree is `tini → cc-supervisor (docker/supervise.mjs) → conductor.sh → server`. **Restart** in the UI's power menu makes the server release the projects-root lock and exit `75`; the supervisor starts it again. **Shut down** makes the server exit `76`; the supervisor then **parks** — the container stays running with no cc server, and docker's restart policy is not triggered. `make restart` brings cc back (with the resume banner offering to continue its sessions); `make stop` / `docker stop` still stop a parked container cleanly (exit 0). A host reboot restarts a parked container like any running one, and cc boots normally. Container uptime, `ollama`/`tailscaled`/`claude-code-proxy` and the plugin backends survive; the entrypoint's pre-flight checks, services and deps check are not re-run. Any other server exit (crash, boot failure, `docker stop`'s SIGTERM) ends the supervisor and so the container, and the restart policy applies. `make restart` still restarts the whole container. Picking this up needs an image rebuild (`make up` builds). Supervised restarts leave a ~1 s window in which a third server on the same projects root can take it (below); the replacement is then refused with exit 7.
- **One cc server per projects root.** Two containers on one projects dir, or a container and a cc on the host using that same dir, refuse each other: the second exits **7** naming the holder's pid (README → Key defaults). This holds across containers and the host on one kernel, and among Docker Desktop containers (one VM kernel); it does **not** cover a macOS host process sharing a projects dir with a Docker Desktop container. Under `restart: unless-stopped` a refused container keeps restarting and refusing until the holder stops; the next restart then takes the root. A holder killed any way (`make down`, a crash, `kill -9`) frees the root at once. **In-app restart:** the restarting server releases the root and the replacement takes it again at boot, so the root is free for about 1 s; two servers never hold it together. If a third server on the same projects dir (a host `npm start`) wins that gap, the replacement is refused with exit **7** and the container ends (the restart policy then applies).
- `claude update`, the CLI's auto-updater and Settings → claude update work as `CC_USER` without sudo. An in-container update lasts until the next image rebuild.

## Persistence

`docker compose down` keeps everything (no named volumes in the default path); `down` + `up -d` restores projects and settings from the store. Deleting `node_modules` in the checkout is fine — the entrypoint repairs deps on boot.

## Troubleshooting

| Symptom | Meaning / fix |
|---|---|
| `FATAL (cc-entrypoint): the cc checkout is not mounted at …` | Repo bind mount missing or `CC_REPO_TARGET`/`CC_MOUNT` misconfigured. |
| `FATAL (cc-entrypoint): … is inside a git repository` | `CC_PROJECTS_DIR` sits inside a git tree (`.git` present at some ancestor — file or directory). Move it outside the repo; cc refuses such store placements. |
| `FATAL (cc-entrypoint): the projects root … is not writable` | uid mismatch — `chown` the dir to `CC_UID:CC_GID` (find them: `stat -c '%u %g' <dir>`). |
| `another code-conductor server (pid <N>) holds the projects root …; refusing to start` (exit 7, restart loop) | Another cc — a second container or a host `npm start` — runs on the same `CC_PROJECTS_DIR`. Stop one of them. |
| ``FATAL (cc-entrypoint): node_modules incomplete in the shared checkout — run `make up` once first`` | A `make headless` run never installs into the checkout the main service runs from. `make up` (or `npm install` in the checkout) once, then rerun. |
| `WARNING (cc-entrypoint): CC_WITH_DOCKER=1 but /var/run/docker.sock is not a socket` | The `compose.docker.yaml` override isn't in the `-f` list — the Makefile chains it automatically from `CC_WITH_DOCKER=1`; raw compose must add `-f compose.docker.yaml` itself. |
| `error gathering device information … "/dev/fuse"` at `make up`, or `FUSE_UNAVAILABLE: /dev/fuse is missing …` | The **host** has no `/dev/fuse` — `modprobe fuse` there. Nothing in the image or the `-f` chain can supply it. |
| `FUSE_UNAVAILABLE: … fusectl …` | Host kernel; no package fixes it. `modprobe fuse` on the host where FUSE is a module, otherwise run that System elsewhere. |
| `FUSE_UNAVAILABLE: …` naming any other binary or header | `CC_WITH_SYSTEMS=1` was not set for the **build** — an `-f compose.systems.yaml` alone gives the runtime deltas and an image with no FUSE packages. |
| Port already in use | Change `CC_PORT` in `.env`. |
| Health banner at boot | Same readiness codes as native boots (`src/health.ts`) — missing `claude` CLI or credentials. The server starts anyway. |
| GPU absent for ollama | Install nvidia-container-toolkit on the host, or run ollama CPU-only. |
| Compose too old for `gpus: all` | Use the `deploy.resources.reservations.devices` spelling in `compose.gpu.yaml`'s comment. |
| `create_host_path: false` unsupported | Compose ≥ 2.x required; `mkdir -p` the projects dir yourself — the entrypoint pre-flight covers either way. |
| `cc-mount` exit 4 (`EPERM`) | Run it on the host with sudo — CAP_SYS_ADMIN is needed in the user namespace owning the container's mount namespace. |
| `FATAL (build-scripts): <name> exited N` | That script in `CC_BUILD_SCRIPTS_DIR` failed during the build — fix it, then `make up`. |
| `FATAL (build-scripts): packages.txt …` | A line with more than one package, or a package apt cannot install (or a non-apt base image). |
| `cc-mount: … already binds …` exit 5 from `PERSIST=1` | `compose.mounts.yaml` already binds that target from another source (or in long syntax) — edit the file by hand. |
| `cc-mount: … cannot find a services: conductor: volumes: block` exit 2 | `compose.mounts.yaml` has no block `--record` can locate — fix its shape (see `compose.mounts.example.yaml`). |
| `cc-mount` exit 3 (no container) | No running container carries the `com.docker.compose.service=conductor` label — `make up` first, or pass `--container`/`--pid`. |
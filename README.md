# Antigravity plugin for Claude Code

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D18.18-blue.svg)](package.json)
[![Tests](https://img.shields.io/badge/tests-npm-green.svg)](tests/)

## Installation

```text
/plugin marketplace add petems/antigravity-plugin-cc
/plugin install antigravity@antigravity-plugin-cc
/reload-plugins
/antigravity:setup --verify
```

The `/antigravity:setup` command checks whether the Antigravity CLI is installed and signed in. Antigravity CLI ships no npm package, so if `agy` is missing it points you at the official installer:

```sh
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

## Prerequisites

- Claude Code installed and authenticated. Run the install commands above inside a Claude Code session.
- Node.js 18.18 or later on `PATH`.
- Antigravity CLI (`agy`) on `PATH`. The installer puts it in `~/.local/bin`.
- Signed in to `agy`. Credentials live in the OS keyring, so there is no settings file to edit — run `agy` in a terminal and complete the Google sign-in. Confirm with `agy models`, which exits non-zero until you are signed in. An API key via `GEMINI_API_KEY` also works if you set `modelProvider` to `gemini` in `~/.gemini/antigravity-cli/settings.json`.

## What it does

antigravity-plugin-cc gives Claude Code a local Antigravity companion for code
review, adversarial review, and delegated task work. It drives
[Google's Antigravity CLI](https://github.com/google-antigravity/antigravity-cli)
in headless print mode — `agy --input-format stream-json --output-format
stream-json`, one NDJSON message per turn — so Claude and Antigravity can work
side by side on the same repository.

The plugin exposes seven slash commands plus the `antigravity-rescue` subagent.
Reviews withhold `--dangerously-skip-permissions`. Rescue passes it, so it can
actually edit files; use `--plan` for a planning run.

> **On "read-only":** reviews do not use `--mode plan`. Verified against `agy`
> 1.1.21, plan mode makes the agent write an implementation-plan artifact and ask
> for approval instead of answering, which is the wrong shape for a review — and
> it does not remove the write tools. What actually protects the worktree is the
> permission gate: headless `agy` auto-denies any tool without an explicit rule,
> which is a genuine hard denial. That makes the `permissions.allow` list in
> `~/.gemini/antigravity-cli/settings.json` the real boundary in both directions —
> see [Permissions](#permissions-required-for-reviews-to-work).

## Commands

| Command | Purpose |
|---|---|
| `/antigravity:setup` | Verify Antigravity CLI readiness, check auth, and toggle the review gate |
| `/antigravity:review` | Review code changes with structured findings |
| `/antigravity:adversarial-review` | Challenge implementation choices, tradeoffs, and assumptions |
| `/antigravity:rescue` | Delegate investigation, diagnosis, research, or fix work to Antigravity |
| `/antigravity:status` | Check active and recent Antigravity jobs |
| `/antigravity:result` | Show the stored output of a finished job |
| `/antigravity:cancel` | Cancel an active background job |

## Quick Flows

**Verify the install:**

```text
/antigravity:setup --verify
```

**Review current work:**

```text
/antigravity:review --wait
```

**Challenge a feature branch:**

```text
/antigravity:adversarial-review --base main challenge whether this retry logic handles all failure modes
```

**Delegate an investigation:**

```text
/antigravity:rescue --background investigate the N+1 query problem in the user dashboard
/antigravity:status --wait
/antigravity:result
```

**Enable stop-time review:**

```text
/antigravity:setup --enable-review-gate
```

## Detailed Reference

### `/antigravity:review`

Reads your working-tree diff or branch diff and asks Antigravity to review it. Returns structured findings covering correctness, regression risk, and code quality. **Review-only by default:** the write tools are denied unless your `permissions.allow` grants them — see [Permissions](#permissions-required-for-reviews-to-work).

**Flags:** `--base <ref>` (explicit base branch), `--scope auto|working-tree|branch`, `--wait` (foreground), `--background` (detach).

If neither `--wait` nor `--background` is specified, Claude estimates the review size and recommends an execution mode.

```bash
/antigravity:review
/antigravity:review --base main
/antigravity:review --scope branch --background
```

---

### `/antigravity:adversarial-review`

Same target selection as `/antigravity:review`, but challenges the chosen implementation, design choices, tradeoffs, and assumptions. Not just a stricter pass over defects -- it asks whether the current approach is the right one and where the design could fail under real-world conditions.

**Steerable:** accepts focus text after flags to direct the review toward specific concerns.

**Flags:** same as `/antigravity:review`.

```bash
/antigravity:adversarial-review
/antigravity:adversarial-review --base main challenge the error handling strategy
/antigravity:adversarial-review challenge whether this retry logic handles all failure modes
```

---

### `/antigravity:rescue`

Delegates code investigation, fixes, or diagnosis to Antigravity. For exploratory or diagnostic tasks, the forwarded prompt tells Antigravity to map the code first with `grep_search`, `find_by_name` and `view_file` rather than guessing from a shallow read.

**Flags:**

| Flag | Description |
|---|---|
| `--background` | Detach and run as a background job |
| `--wait` | Run in the foreground (block until complete) |
| `--resume` | Continue from the last Antigravity thread in this repository |
| `--fresh` | Start a new Antigravity thread (ignore any prior session) |
| `--model <alias>` | Choose a specific Antigravity model (see model aliases below) |
| `--effort low\|medium\|high` | Set Antigravity's reasoning effort (default `medium`) |
| `--plan` | Planning run (Antigravity proposes rather than edits; not a sandbox) |

**Model aliases:** see [Models](#models). Run `agy models` for the authoritative
list.

Concrete model slugs are also accepted (e.g. `--model gemini-3.7-flash-high`).

**Examples:**

```bash
/antigravity:rescue investigate why the auth middleware returns 403 for valid tokens
/antigravity:rescue --background fix the flaky test in user-service
/antigravity:rescue --plan trace the data flow from API to database for the orders endpoint
/antigravity:rescue --model flash --effort high diagnose the memory leak in the worker pool
```

---

### `/antigravity:status`

Shows active and recent Antigravity jobs for the current repository.

**Flags:**

| Flag | Description |
|---|---|
| `--wait` | Poll until a job finishes; auto-resolves if one active job exists, otherwise pass a job ID |
| `--timeout-ms <n>` | Maximum time to poll (used with `--wait`) |
| `--all` | Include jobs from all sessions, not just the current one |

**Examples:**

```bash
/antigravity:status
/antigravity:status --wait
/antigravity:status --all
```

---

### `/antigravity:result`

Shows the stored output of a finished Antigravity job. Preserves all details including the session ID (useful for `--resume` on follow-up commands).

Accepts an optional job ID. Defaults to the latest finished job.

**Examples:**

```bash
/antigravity:result
/antigravity:result abc123
```

---

### `/antigravity:cancel`

Cancels an active background Antigravity job by terminating its process tree. Print mode has no cancel request; killing the job also kills its `agy` child.

Accepts an optional job ID. Defaults to the latest active job.

**Examples:**

```bash
/antigravity:cancel
/antigravity:cancel abc123
```

---

### `/antigravity:setup`

Checks Antigravity CLI availability and authentication status. Reports the detected auth method (OAuth, API key, Vertex AI, gateway) and whether credentials are present locally. Use `--verify` to confirm credentials work end-to-end.

If `agy` is not on `PATH`, points you at the official installer (`curl -fsSL https://antigravity.google/cli/install.sh | bash`). Antigravity CLI ships no npm package. Also warns if `permissions.allow` in `~/.gemini/antigravity-cli/settings.json` is wide enough to let a review write files.

**Flags:**

| Flag | Description |
|---|---|
| `--verify` | Confirm credentials work end-to-end by calling `agy models` (requires Antigravity CLI) |
| `--enable-review-gate` | Enable the stop-time review gate (Antigravity reviews Claude's work before stopping) |
| `--disable-review-gate` | Disable the stop-time review gate |

The review gate is a `Stop` hook that blocks Claude from finishing until Antigravity has reviewed the work. When the gate cannot reach Antigravity (auth failure, network issue), it blocks and surfaces actionable guidance rather than silently allowing the stop. Disable with `--disable-review-gate` if the block is not resolvable in the current session.

**Limitation:** The gate receives Claude's last response text and the current repository state, not a per-turn diff. In multi-turn sessions with a dirty working tree, Antigravity uses the response text to attribute changes to the most recent turn, but cannot perfectly distinguish this turn's edits from earlier ones.

**Examples:**

```bash
/antigravity:setup
/antigravity:setup --verify
/antigravity:setup --enable-review-gate
/antigravity:setup --disable-review-gate
```

---

## Antigravity Integration

The plugin drives the Antigravity CLI in **headless print mode**. Antigravity CLI
has no Agent-Client Protocol or JSON-RPC-over-stdio mode, so every run is:

```sh
agy --input-format stream-json --output-format stream-json
```

One NDJSON message on stdin starts a turn; `agy` streams back an `init` event,
a series of `step_update` events, and a final `result`. Because print mode has no
mid-session control channel, the model, mode and permissions are fixed when the
process starts and cannot be renegotiated mid-run.

The event shapes are undocumented. Those the plugin relies on were captured from
a live `agy` 1.1.21 and are checked in as fixtures under `tests/fixtures/agy/`,
which the test suite replays. If runs start returning empty output after an `agy`
upgrade, re-capture a trace and diff it against those fixtures first.

### Permissions (required for reviews to work)

Headless `agy` cannot show an approval prompt, so it **auto-denies any tool
without an explicit rule** — including `read_file` and `list_dir`. Out of the
box a review therefore returns nothing at all, and `agy` reports it as a
`SUCCESS` with an empty response. The plugin detects this and tells you what to
add; `/antigravity:setup` reports it too.

A read-only starting point for `~/.gemini/antigravity-cli/settings.json`:

```json
{
  "permissions": {
    "allow": ["read_file(.)", "list_dir(.)", "grep_search(.)", "find_by_name(.)", "command(git)"]
  }
}
```

Two caveats worth knowing:

- `command(git)` is dual-use. Reviews need it to inspect a diff, but the same rule
  permits `git checkout`. Scope it as narrowly as you can.
- Reviews can still fail intermittently, when the model reaches for a shell
  command outside your allowlist. The review prompt steers it towards the read
  tools and `git`, but this is guidance rather than a guarantee. When it happens,
  the error names the exact tool and command that was denied so you can decide
  whether to allow it.

Setting `"toolPermission": "always-proceed"` makes everything work in one step,
but it also removes the gate that keeps reviews from writing. Prefer explicit
rules.

### Authentication

`agy` stores credentials in the OS keyring, so there is no settings file to edit.

| Auth method | How |
|---|---|
| **Google sign-in** | Run `agy` in a terminal and complete the browser flow. Over SSH it prints a URL and code instead. |
| **Gemini API key** | Set `GEMINI_API_KEY` and set `modelProvider` to `gemini` in `~/.gemini/antigravity-cli/settings.json`. |
| **Enterprise** | Connect a GCP project during `agy` setup. |

Readiness is checked by running the CLI rather than by reading config:
`agy --version` proves the binary is present, and `agy models` exits 0 only when
you are signed in. Both are metadata calls and cost no credits.

### Per-job processes

Each review or task spawns its own short-lived `agy`. There is no shared runtime
to keep warm: print mode has no handshake to amortise, and resume works from a
conversation id rather than a live process. Cancelling a job terminates its
process tree, which is what stops `agy`.

### Execution modes

- **Default for rescue** (`--dangerously-skip-permissions`) — Antigravity can read
  and write files. Print mode cannot answer an interactive approval prompt, so
  without this flag a write-capable run would stall.
- **Plan** (`--plan`, i.e. `--mode plan`) — Antigravity writes a plan artifact and
  asks for approval instead of acting. Useful for rescue, but a poor fit for
  reviews, which is why reviews do not use it.

Reviews never pass the approval bypass, and do not use plan mode.

### Models

`agy` bakes the reasoning tier into the model slug, and its catalogue is not
Google-only. Run `agy models` for the authoritative list. Aliases:

| Alias | Resolves to |
|---|---|
| `flash` | `gemini-3.7-flash-<effort>` |
| `flash-3.6`, `flash-3.5` | the matching Flash generation |
| `pro` | `gemini-3.1-pro-<effort>` (only `low` and `high` exist) |
| `sonnet` | `claude-sonnet-4-6` |
| `opus` | `claude-opus-4-6-thinking` |
| `gpt-oss` | `gpt-oss-120b-medium` |

Because it is undefined whether a suffixed slug or a separate `--effort` wins,
the plugin resolves model + effort into a single slug and then withholds
`--effort`. `--effort` defaults to `medium`.

### Session persistence and timeouts

Conversations are indexed in the plugin's state directory (outside the working
tree), so `--resume` continues a prior thread via `agy --conversation <id>` (up to
20 recent conversations are retained).

The default task turn timeout is 30 minutes, passed to `agy` as
`--print-timeout`. Override with `ANTIGRAVITY_TASK_TIMEOUT_MS`:

```bash
export ANTIGRAVITY_TASK_TIMEOUT_MS=3600000  # 60 minutes
```

---

## Attribution

> [!NOTE]
> This plugin is a fork of [gemini-plugin-cc](https://github.com/m-ghalib/gemini-plugin-cc) by Momin Abrar Ghalib, which is itself derived from OpenAI's [Codex plugin for Claude Code](https://github.com/openai/codex-plugin-cc). Both are licensed under the Apache License 2.0. The state management, job control, rendering and arg parsing modules trace back to the Codex plugin; the transport layer is new, because Antigravity CLI provides no ACP mode. See the [NOTICE](NOTICE) file for full attribution details.

---

## FAQ

**Do I need a separate Google account?**
You need Antigravity CLI access. Run `agy` in a terminal and complete the Google sign-in; credentials go to the OS keyring. The setup command checks this for you.

**Does the plugin run a separate process?**
Yes. Each review or task spawns its own short-lived `agy` in headless print mode, talking NDJSON over stdio. There is no shared runtime to keep warm — print mode has no handshake to amortise, and resume works from a conversation id rather than a live process.

**Why not the Agent-Client Protocol, like the Codex and Gemini plugins?**
Antigravity CLI does not implement it. `agy` has no ACP or JSON-RPC-over-stdio mode ([antigravity-cli#31](https://github.com/google-antigravity/antigravity-cli/issues/31) requests one), so this plugin uses the officially supported headless print mode instead.

**A review returned nothing. Why?**
Almost certainly the permission gate. Headless `agy` auto-denies any tool without an explicit rule and still reports success, so a review with no read permissions produces an empty result. See [Permissions](#permissions-required-for-reviews-to-work).

**Can I use this alongside the Codex plugin?**
Yes. Both plugins use separate namespaces (`/antigravity:*` and `/codex:*`) and independent runtimes. They do not interfere with each other.

**What happens if Antigravity is not authenticated?**
The plugin detects this and tells you to run `/antigravity:setup`. Sign in by running `agy` in a terminal outside Claude Code — the flow needs a browser.

**How does the review gate work?**
When enabled via `/antigravity:setup --enable-review-gate`, a `Stop` hook fires every time Claude is about to finish. The hook triggers an Antigravity review of Claude's changes, giving you an automatic second opinion. Disable it with `/antigravity:setup --disable-review-gate`.

**Can I control which Antigravity model is used?**
Yes. Pass `--model <alias>` to `/antigravity:rescue`. See the model aliases table above. If no model is specified, Antigravity uses its default.

> [!WARNING]
> Rescue runs pass `--dangerously-skip-permissions`, which allows Antigravity to modify files in your repository without prompting. Commit or stash your work before running rescue commands. Note that `--plan` reduces the risk but is not a sandbox: the write tools remain available.

---

## License

Apache License 2.0. See [LICENSE](LICENSE).

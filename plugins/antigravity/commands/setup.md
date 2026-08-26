---
description: Check whether the local Antigravity CLI is ready and optionally toggle the stop-time review gate
argument-hint: '[--verify] [--enable-review-gate|--disable-review-gate]'
allowed-tools: Bash(node:*)
---

Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-companion.mjs" setup --json $ARGUMENTS
```

Present the setup output to the user, then follow the rules below.

Do not offer to install or authenticate on the user's behalf. Both steps need a
terminal outside Claude Code:

- Antigravity CLI is distributed as a shell installer, not an npm package. Piping
  a remote script into a shell is the user's decision, not Claude's.
- Sign-in is an interactive browser flow.

If the report says Antigravity is unavailable, tell the user to run this in their
own terminal, then rerun `/antigravity:setup`:

```sh
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

The installer places `agy` in `~/.local/bin`, which must be on `PATH`.

If Antigravity is installed but not signed in, tell the user to run `agy` in a
terminal outside Claude Code and complete the Google sign-in. Credentials are
stored in the OS keyring, so there is no settings file to edit for auth. An API
key is an alternative: set `GEMINI_API_KEY` and set `modelProvider` to `gemini`
in `~/.gemini/antigravity-cli/settings.json`. Do not suggest running the sign-in
via Claude's `!` prefix — it needs a browser.

Relay any `permissions.allow` guidance from the report verbatim. Headless
Antigravity auto-denies any tool without an explicit rule, so reviews return
nothing until read permissions are allowlisted. This is the most common reason
for an apparently empty review.

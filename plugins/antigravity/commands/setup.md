---
description: Check whether the local Antigravity CLI is ready and optionally toggle the stop-time review gate
argument-hint: '[--verify] [--enable-review-gate|--disable-review-gate]'
allowed-tools: Bash(node:*), Bash(npm:*), AskUserQuestion
---

Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-companion.mjs" setup --json $ARGUMENTS
```

If the result says Antigravity is unavailable and npm is available:
- Use `AskUserQuestion` exactly once to ask whether Claude should install Antigravity CLI now.
- Put the install option first and suffix it with `(Recommended)`.
- Use these two options:
  - `Install Antigravity CLI (Recommended)`
  - `Skip for now`
- If the user chooses install, run:

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

- Then rerun:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-companion.mjs" setup --json $ARGUMENTS
```

If Antigravity is already installed or npm is unavailable:
- Do not ask about installation.

Output rules:
- Present the final setup output to the user.
- If installation was skipped, present the original setup output.
- If Antigravity is installed but not authenticated, preserve the guidance to configure auth in `~/.gemini/settings.json` or run `antigravity auth` in a terminal outside Claude Code. Do not suggest running auth commands via Claude's `!` prefix — the auth flow is interactive and requires a browser.

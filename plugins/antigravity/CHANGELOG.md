# Changelog

## Unreleased

### Changed (breaking)

- Migrated from Gemini CLI to Antigravity CLI (`agy`). Google
  [retired Gemini CLI](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/)
  for consumer tiers on 2026-06-18.
- Plugin renamed to `antigravity`; commands moved from `/gemini:*` to `/antigravity:*`.
- Transport replaced. Antigravity CLI has no Agent-Client Protocol mode, so the
  ACP client, the shared broker, its socket and named-pipe transports and its
  PID/lockfile lifecycle are all gone, replaced by `agy` headless print mode over
  NDJSON. Session settings are now fixed at spawn time.
- Environment variables renamed: `GEMINI_COMPANION_SESSION_ID` ->
  `ANTIGRAVITY_COMPANION_SESSION_ID`, `GEMINI_TASK_TIMEOUT_MS` ->
  `ANTIGRAVITY_TASK_TIMEOUT_MS`. `GEMINI_API_KEY` is unchanged, since it is
  `agy`'s own variable.
- **Existing job state and resume history is orphaned.** The plugin rename changes
  `CLAUDE_PLUGIN_DATA`, and ACP session ids are not valid `agy` conversation ids.
- Model aliases rewritten. `agy` bakes the reasoning tier into the slug and also
  offers Claude and GPT-OSS models; run `agy models` for the current list.
- Reviews are no longer described as sandboxed. `--mode plan` is honoured by agent
  convention, but the write tools remain available, so a wide `permissions.allow`
  in `~/.gemini/antigravity-cli/settings.json` can still let a review write.
  `/antigravity:setup` now warns about this.

### Fixed

- `--effort` now actually reaches the CLI; it was previously accepted and silently
  discarded.
- Touched-file reporting works again: `agy` uses PascalCase tool parameters
  (`TargetFile`), which the previous snake_case-only lookup never matched.

### Removed

- The onboarding GIF, which still showed the old `/gemini:*` commands. The
  Remotion source in `media/onboarding-video` is migrated, so regenerate with
  `npm run render:gif` from that directory and re-add the reference to the README.


## 1.0.0

- First public release as a standalone open-source repository.
- Fixed Codex leftover references in stop-review-gate prompt.
- Aligned model alias documentation with verified Antigravity CLI model IDs.
- Added comprehensive README, test suite, CI/CD, and version management tooling.
- Consolidated general-purpose delegation into `/antigravity:rescue` (removed standalone `/antigravity:delegate`).
- Removed hardcoded `DEFAULT_MODEL` fallback; Antigravity now picks its own default when `--model` is unset.
- Fixed remaining `!antigravity` / `GEMINI_API_KEY` auth remediation strings in stop-gate and settings discovery.
- Hardened `.gitignore` to ignore `.antigravity/` and `.env.*` (prevents accidental credential commits).
- Added `/reload-plugins` to README install flow (matches upstream baseline).
- Removed `--worktree` flag (ACP mode does not support Antigravity's `-w` worktree creation).
- Fixed setup auth guidance to use `antigravity auth` instead of nonexistent `!antigravity auth`.
- Added ACP capability probe to readiness check (catches incompatible Antigravity builds).
- Fixed stop-gate auth remediation to use `/antigravity:setup` instead of generic `GEMINI_API_KEY` suggestion.
- Fixed stop-gate review sessions polluting rescue resume state (`--resume` no longer picks up gate threads).
- Fixed `setup --verify` hanging against live Antigravity CLI (switched to async spawn, added `mcpServers: []`).
- Removed false ACP filesystem capabilities (client no longer advertises unimplemented `readTextFile`/`writeTextFile`).
- Added runtime test coverage for stop-gate exclusion, ACP capabilities, and verify connectivity.

## 0.1.0

- Initial version of the Antigravity plugin for Claude Code.
- Codex-parity architecture: background jobs, workspace-keyed state,
  ACP broker for multiplexed concurrent sessions, Stop-hook review gate,
  `/antigravity:setup`, `/antigravity:rescue`, `/antigravity:review`,
  `/antigravity:adversarial-review`, `/antigravity:status`, `/antigravity:result`,
  `/antigravity:cancel` commands.
- `antigravity-rescue` subagent (Bash-only forwarder) with default `--yolo --sandbox`.
- Integrates with Google's Antigravity CLI via `antigravity --acp` (JSON-RPC 2.0 over stdio).
